import { ConflictHandlerType } from '@aws-amplify/graphql-transformer-core';
import { IndexTransformer, PrimaryKeyTransformer } from '@aws-amplify/graphql-index-transformer';
import { ModelTransformer } from '@aws-amplify/graphql-model-transformer';
import { SearchableModelTransformer } from '@aws-amplify/graphql-searchable-transformer';
import { testTransform } from '@aws-amplify/graphql-transformer-test-utils';
import { AppSyncAuthConfiguration } from '@aws-amplify/graphql-transformer-interfaces';
import { AuthTransformer } from '../graphql-auth-transformer';
import { ADMIN_ROLE, IDENTITY_POOL_ID, authFilterFields, renderAuth, subOf } from './field-auth-vtl-harness';

/**
 * Field-level read rules also hold for the fields a caller names in `filter`, in key condition arguments and in the search
 * `sort`. These tests render the generated auth functions in the AppSync simulator and check which callers are allowed,
 * which are rejected, and which are allowed with the rows narrowed to the dynamic roles that can read the named fields.
 */
const authConfig: AppSyncAuthConfiguration = {
  defaultAuthentication: { authenticationType: 'AMAZON_COGNITO_USER_POOLS' },
  additionalAuthenticationProviders: [
    { authenticationType: 'API_KEY' },
    { authenticationType: 'AWS_IAM' },
    { authenticationType: 'OPENID_CONNECT', openIDConnectConfig: { name: 'oidc', issuerUrl: 'https://oidc.example.com' } },
    { authenticationType: 'AWS_LAMBDA', lambdaAuthorizerConfig: { lambdaFunction: 'authorizer', ttlSeconds: 0 } },
  ],
};

// Each schema (with or without sync) is transformed once and its resolvers shared by every describe that uses it: a full
// transform with @searchable is heavy, and this suite runs in band with the rest of the package's tests.
const transformCache = new Map<string, Record<string, string>>();
const transform = (schema: string, withSync = false): Record<string, string> => {
  const key = `${withSync}:${schema}`;
  if (!transformCache.has(key)) {
    transformCache.set(key, runTransform(schema, withSync));
  }
  return transformCache.get(key)!;
};

const runTransform = (schema: string, withSync: boolean): Record<string, string> =>
  testTransform({
    schema,
    authConfig,
    synthParameters: { adminRoles: [ADMIN_ROLE], enableIamAccess: true, identityPoolId: IDENTITY_POOL_ID },
    ...(withSync ? { resolverConfig: { project: { ConflictDetection: 'VERSION', ConflictHandler: ConflictHandlerType.AUTOMERGE } } } : {}),
    transformers: [
      new ModelTransformer(),
      new PrimaryKeyTransformer(),
      new IndexTransformer(),
      new SearchableModelTransformer(),
      new AuthTransformer(),
    ],
  }).resolvers;

// `ssn` is readable by the owner, the Doctors group and the IAM auth role. `size` (named like a filter operator) only by the owner.
const patientSchema = `
  type Patient @model @searchable
    @auth(
      rules: [
        { allow: public, provider: apiKey, operations: [read] }
        { allow: public, provider: iam, operations: [read] }
        { allow: private, provider: iam, operations: [read] }
        { allow: custom, operations: [read] }
        { allow: groups, groups: ["Viewer", "Doctors"], operations: [read] }
        { allow: owner }
      ]
    ) {
    id: ID!
    name: String
    dept: String @index(name: "byDept", queryField: "patientsByDept", sortKeyFields: ["ssn", "name"])
    ssn: String
      @auth(rules: [{ allow: owner }, { allow: groups, groups: ["Doctors"], operations: [read] }, { allow: private, provider: iam, operations: [read] }])
    size: String @auth(rules: [{ allow: owner }])
    owner: String
  }`;

const SSN_FILTER = { filter: { ssn: { eq: '123-45-6789' } } };
const NAME_FILTER = { filter: { name: { eq: 'x' } } };

const apiKey = { kind: 'apiKey' } as const;
const lambda = { kind: 'lambda' } as const;
const alice = { kind: 'userPools', username: 'alice' } as const;
const doctor = { kind: 'userPools', username: 'doc', groups: ['Viewer', 'Doctors'] } as const;
const viewer = { kind: 'userPools', username: 'vic', groups: ['Viewer'] } as const;

describe('list query', () => {
  const resolvers = transform(patientSchema, true);
  const list = resolvers['Query.listPatients.auth.1.req.vtl'];

  test('api key: rejected on a restricted field, allowed on others', () => {
    expect(renderAuth(list, apiKey, SSN_FILTER).authorized).toBe(false);
    expect(renderAuth(list, apiKey, NAME_FILTER).authorized).toBe(true);
    expect(renderAuth(list, apiKey, {}).authorized).toBe(true);
    expect(renderAuth(list, apiKey, { filter: null }).authorized).toBe(true);
  });

  test('api key: rejected at any and / or / not depth', () => {
    expect(renderAuth(list, apiKey, { filter: { and: [{ name: { eq: 'x' } }, { or: [{ ssn: { beginsWith: '1' } }] }] } }).authorized).toBe(
      false,
    );
    expect(renderAuth(list, apiKey, { filter: { not: { ssn: { eq: '1' } } } }).authorized).toBe(false);
  });

  test('a filter value containing the field name as text is not a match', () => {
    expect(renderAuth(list, apiKey, { filter: { name: { eq: '"ssn":' } } }).authorized).toBe(true);
  });

  test('a restricted field named like an operator is only matched where field names appear', () => {
    expect(renderAuth(list, apiKey, { filter: { name: { size: { gt: 3 } } } }).authorized).toBe(true);
    expect(renderAuth(list, apiKey, { filter: { or: [{ name: { size: { gt: 3 } } }] } }).authorized).toBe(true);
    expect(renderAuth(list, apiKey, { filter: { size: { eq: 'L' } } }).authorized).toBe(false);
    expect(renderAuth(list, apiKey, { filter: { not: { and: [{ name: { eq: 'x' } }, { size: { eq: 'L' } }] } } }).authorized).toBe(false);
    // nested deeper than the walk visits fails closed
    let deep: any = { name: { eq: 'x' } };
    for (let i = 0; i < 12; i++) deep = { and: [deep] };
    expect(renderAuth(list, apiKey, { filter: deep }).authorized).toBe(false);
  });

  test('lambda: rejected on a restricted field, allowed on others', () => {
    expect(renderAuth(list, lambda, SSN_FILTER).authorized).toBe(false);
    expect(renderAuth(list, lambda, NAME_FILTER).authorized).toBe(true);
  });

  test('IAM: the auth role can read ssn, the unauth role cannot, generic IAM and admin roles can', () => {
    expect(renderAuth(list, { kind: 'iam', role: 'auth' }, SSN_FILTER).authorized).toBe(true);
    expect(renderAuth(list, { kind: 'iam', role: 'unauth' }, SSN_FILTER).authorized).toBe(false);
    expect(renderAuth(list, { kind: 'iam', role: 'unauth' }, NAME_FILTER).authorized).toBe(true);
    expect(renderAuth(list, { kind: 'iam', role: 'generic' }, SSN_FILTER).authorized).toBe(true);
    const admin = renderAuth(list, { kind: 'iam', role: 'admin' }, SSN_FILTER);
    expect(admin.authorized).toBe(true);
    expect(admin.returnedEarly).toBe(true);
  });

  test('static groups: the readable fields are the union over every matched group', () => {
    const result = renderAuth(list, doctor, SSN_FILTER);
    expect(result.authorized).toBe(true);
    expect(result.authFilter).toBeNull();
  });

  test('a static group that cannot read the field falls back to the owner rows', () => {
    const narrowed = renderAuth(list, viewer, SSN_FILTER);
    expect(narrowed.authorized).toBe(true);
    expect(authFilterFields(narrowed.authFilter)).toEqual(['owner']);
    const unrestricted = renderAuth(list, viewer, NAME_FILTER);
    expect(unrestricted.authorized).toBe(true);
    expect(unrestricted.authFilter).toBeNull();
  });

  test('owner: allowed on its own rows', () => {
    const result = renderAuth(list, alice, SSN_FILTER);
    expect(result.authorized).toBe(true);
    expect(authFilterFields(result.authFilter)).toEqual(['owner']);
    expect(result.authFilter.or).toEqual(expect.arrayContaining([{ owner: { eq: `${subOf('alice')}::alice` } }]));
  });

  test('sync applies the same check', () => {
    const sync = resolvers['Query.syncPatients.auth.1.req.vtl'];
    expect(renderAuth(sync, apiKey, SSN_FILTER).authorized).toBe(false);
    expect(renderAuth(sync, apiKey, NAME_FILTER).authorized).toBe(true);
    expect(renderAuth(sync, doctor, SSN_FILTER).authorized).toBe(true);
  });
});

describe('index query key condition', () => {
  const resolvers = transform(patientSchema);
  const byDept = resolvers['Query.patientsByDept.auth.1.req.vtl'];
  const compositeKey = { dept: 'cardio', ssnName: { beginsWith: { ssn: '123' } } };

  test('the composite sort key argument names a restricted field', () => {
    expect(renderAuth(byDept, apiKey, compositeKey).authorized).toBe(false);
    expect(renderAuth(byDept, apiKey, { dept: 'cardio' }).authorized).toBe(true);
    expect(renderAuth(byDept, { kind: 'iam', role: 'unauth' }, compositeKey).authorized).toBe(false);
    expect(renderAuth(byDept, doctor, compositeKey).authorized).toBe(true);
    const owner = renderAuth(byDept, alice, compositeKey);
    expect(owner.authorized).toBe(true);
    expect(authFilterFields(owner.authFilter)).toEqual(['owner']);
  });
});

describe('search query', () => {
  const resolvers = transform(patientSchema);
  const search = resolvers['Query.searchPatients.auth.1.req.vtl'];
  const SSN_SORT = { sort: [{ field: 'ssn', direction: 'asc' }] };

  test('filter and sort on a restricted field', () => {
    expect(renderAuth(search, apiKey, SSN_FILTER).authorized).toBe(false);
    expect(renderAuth(search, apiKey, SSN_SORT).authorized).toBe(false);
    expect(renderAuth(search, apiKey, { sort: [{ field: 'name', direction: 'asc' }] }).authorized).toBe(true);
    expect(renderAuth(search, apiKey, NAME_FILTER).authorized).toBe(true);
    expect(renderAuth(search, lambda, SSN_FILTER).authorized).toBe(false);
  });

  test('IAM roles', () => {
    expect(renderAuth(search, { kind: 'iam', role: 'auth' }, SSN_FILTER).authorized).toBe(true);
    expect(renderAuth(search, { kind: 'iam', role: 'unauth' }, SSN_SORT).authorized).toBe(false);
    expect(renderAuth(search, { kind: 'iam', role: 'generic' }, SSN_FILTER).authorized).toBe(true);
    expect(renderAuth(search, { kind: 'iam', role: 'admin' }, SSN_FILTER).returnedEarly).toBe(true);
  });

  test('static groups: union over every matched group', () => {
    const result = renderAuth(search, doctor, { ...SSN_FILTER, ...SSN_SORT });
    expect(result.authorized).toBe(true);
    expect(result.authFilter).toBeNull();
  });

  test('a static group that cannot read the field falls back to the owner rows', () => {
    const result = renderAuth(search, viewer, SSN_SORT);
    expect(result.authorized).toBe(true);
    expect(JSON.stringify(result.authFilter)).toContain('"owner.keyword"');
  });
});

describe('subscription filter', () => {
  const resolvers = transform(patientSchema);

  test.each(['onCreatePatient', 'onUpdatePatient', 'onDeletePatient'])('%s', (subscription) => {
    const vtl = resolvers[`Subscription.${subscription}.auth.1.req.vtl`];
    expect(renderAuth(vtl, apiKey, SSN_FILTER).authorized).toBe(false);
    expect(renderAuth(vtl, apiKey, NAME_FILTER).authorized).toBe(true);
    expect(renderAuth(vtl, { kind: 'iam', role: 'unauth' }, SSN_FILTER).authorized).toBe(false);
    expect(renderAuth(vtl, doctor, SSN_FILTER).authorized).toBe(true);
    // the Viewer group cannot read ssn, so the event filter is narrowed to the caller's own records
    const narrowed = renderAuth(vtl, viewer, SSN_FILTER);
    expect(narrowed.authorized).toBe(true);
    expect(narrowed.args.filter).toEqual({ and: [{ or: [{ owner: { eq: 'vic' } }] }, SSN_FILTER.filter] });
    expect(renderAuth(vtl, alice, SSN_FILTER).authorized).toBe(true);
  });
});

describe('OIDC static and dynamic roles', () => {
  const resolvers = transform(`
    type Note @model
      @auth(rules: [{ allow: private, provider: oidc, operations: [read] }, { allow: owner, provider: oidc, identityClaim: "sub" }]) {
      id: ID!
      title: String
      memo: String @auth(rules: [{ allow: private, provider: oidc, operations: [read] }, { allow: owner, provider: oidc, identityClaim: "sub", operations: [create, update] }])
      secret: String @auth(rules: [{ allow: owner, provider: oidc, identityClaim: "sub" }])
      owner: String
    }`);
  const list = resolvers['Query.listNotes.auth.1.req.vtl'];
  const oidc = { kind: 'oidc', sub: 'o1' } as const;

  test('a field the static role reads is allowed on every row', () => {
    const result = renderAuth(list, oidc, { filter: { memo: { eq: 'x' } } });
    expect(result.authorized).toBe(true);
    expect(result.authFilter).toBeNull();
  });

  test('a field only the owner reads is narrowed to the owner rows', () => {
    const result = renderAuth(list, oidc, { filter: { secret: { eq: 'x' } } });
    expect(result.authorized).toBe(true);
    expect(result.authFilter).toEqual({ or: [{ owner: { eq: 'o1' } }] });
  });

  test('the static role covers its fields on every row, the owner role the rest on its own rows', () => {
    const result = renderAuth(list, oidc, { filter: { memo: { eq: 'x' }, secret: { eq: 'y' } } });
    expect(result.authorized).toBe(true);
    expect(result.authFilter).toEqual({ or: [{ owner: { eq: 'o1' } }] });
  });
});

describe('groupsField role', () => {
  const resolvers = transform(`
    type Ward @model @auth(rules: [{ allow: groups, groupsField: "team", operations: [read] }, { allow: owner }]) {
      id: ID!
      team: String
      note: String
      chart: String @auth(rules: [{ allow: owner }])
      owner: String
    }`);
  const list = resolvers['Query.listWards.auth.1.req.vtl'];
  const nurse = { kind: 'userPools', username: 'nurse', groups: ['A'] } as const;

  test('a field the groupsField role cannot read drops it from the auth filter', () => {
    const result = renderAuth(list, nurse, { filter: { chart: { eq: 'x' } } });
    expect(result.authorized).toBe(true);
    expect(authFilterFields(result.authFilter)).toEqual(['owner']);
  });

  test('a field both roles read keeps both', () => {
    const result = renderAuth(list, nurse, { filter: { note: { eq: 'x' } } });
    expect(result.authorized).toBe(true);
    expect(authFilterFields(result.authFilter).sort()).toEqual(['owner', 'team']);
  });
});

describe('dynamic roles that each read some of the restricted fields', () => {
  // `chart` is read by the owner and the doctor, `vitals` by the owner and the team
  const resolvers = transform(`
    type Bed @model
      @auth(rules: [{ allow: groups, groupsField: "team", operations: [read] }, { allow: owner, ownerField: "doctor", operations: [read] }, { allow: owner }]) {
      id: ID!
      team: String
      doctor: String
      chart: String @auth(rules: [{ allow: owner }, { allow: owner, ownerField: "doctor", operations: [read] }])
      vitals: String @auth(rules: [{ allow: owner }, { allow: groups, groupsField: "team", operations: [read] }])
      owner: String
    }`);
  const list = resolvers['Query.listBeds.auth.1.req.vtl'];
  const nurse = { kind: 'userPools', username: 'nurse', groups: ['A'] } as const;

  test.each([
    [{ chart: { eq: 'x' } }, ['doctor', 'owner']],
    [{ vitals: { eq: 'x' } }, ['owner', 'team']],
    [{ chart: { eq: 'x' }, vitals: { eq: 'y' } }, ['owner']],
  ])('filter %j keeps the roles that read every named field', (filter, fields) => {
    const result = renderAuth(list, nurse, { filter });
    expect(result.authorized).toBe(true);
    expect(authFilterFields(result.authFilter).sort()).toEqual(fields);
  });
});

describe('a role added by a field rule does not block the owner (Doc reviewer)', () => {
  const resolvers = transform(`
    type Doc @model @auth(rules: [{ allow: owner }]) {
      id: ID! @auth(rules: [{ allow: owner }, { allow: owner, ownerField: "reviewer", operations: [read] }])
      title: String
      reviewer: String
      reviewNote: String @auth(rules: [{ allow: owner }, { allow: owner, ownerField: "reviewer", operations: [read] }])
    }`);
  const list = resolvers['Query.listDocs.auth.1.req.vtl'];

  test('the owner filters on a field without @auth: narrowed to the owner rows', () => {
    const result = renderAuth(list, alice, { filter: { title: { eq: 'x' } } });
    expect(result.authorized).toBe(true);
    expect(authFilterFields(result.authFilter)).toEqual(['owner']);
  });

  test('a field the reviewer reads keeps the reviewer rows', () => {
    const result = renderAuth(list, alice, { filter: { reviewNote: { eq: 'x' } } });
    expect(result.authorized).toBe(true);
    expect(authFilterFields(result.authFilter).sort()).toEqual(['owner', 'reviewer']);
  });
});

describe('search and list agree for a group that reads the field (Doc @searchable Admin)', () => {
  const resolvers = transform(`
    type Doc @model @searchable @auth(rules: [{ allow: private, operations: [read] }, { allow: groups, groups: ["Admin"] }]) {
      id: ID!
      title: String
      secret: String @auth(rules: [{ allow: groups, groups: ["Admin"] }])
    }`);
  const admin = { kind: 'userPools', username: 'root', groups: ['Admin'] } as const;
  const member = { kind: 'userPools', username: 'bob' } as const;
  const SECRET_FILTER = { filter: { secret: { eq: 'x' } } };

  test('Admin is allowed in list and search, filter and sort', () => {
    expect(renderAuth(resolvers['Query.listDocs.auth.1.req.vtl'], admin, SECRET_FILTER).authorized).toBe(true);
    expect(renderAuth(resolvers['Query.searchDocs.auth.1.req.vtl'], admin, SECRET_FILTER).authorized).toBe(true);
    expect(
      renderAuth(resolvers['Query.searchDocs.auth.1.req.vtl'], admin, { sort: [{ field: 'secret', direction: 'desc' }] }).authorized,
    ).toBe(true);
  });

  test('a signed-in user outside Admin is rejected in both', () => {
    expect(renderAuth(resolvers['Query.listDocs.auth.1.req.vtl'], member, SECRET_FILTER).authorized).toBe(false);
    expect(renderAuth(resolvers['Query.searchDocs.auth.1.req.vtl'], member, SECRET_FILTER).authorized).toBe(false);
    expect(renderAuth(resolvers['Query.searchDocs.auth.1.req.vtl'], member, { filter: { title: { eq: 'x' } } }).authorized).toBe(true);
  });
});

describe('querying by a guarded owner field next to a static read rule (Task tasksByOwner)', () => {
  const resolvers = transform(`
    type Task @model @auth(rules: [{ allow: owner }, { allow: private, operations: [read] }]) {
      id: ID!
      content: String
      owner: String @index(name: "byOwner", queryField: "tasksByOwner") @auth(rules: [{ allow: owner, operations: [read, delete] }])
    }`);
  const byOwner = resolvers['Query.tasksByOwner.auth.1.req.vtl'];
  const list = resolvers['Query.listTasks.auth.1.req.vtl'];
  const aliceOwner = `${subOf('alice')}::alice`;

  test('the owner lists their own tasks', () => {
    const indexed = renderAuth(byOwner, alice, { owner: aliceOwner });
    expect(indexed.authorized).toBe(true);
    const listed = renderAuth(list, alice, { filter: { owner: { eq: aliceOwner } } });
    expect(listed.authorized).toBe(true);
    expect(authFilterFields(listed.authFilter)).toEqual(['owner']);
  });

  test('another signed-in user cannot probe the owner values', () => {
    expect(renderAuth(byOwner, { kind: 'userPools', username: 'bob' }, { owner: aliceOwner }).authorized).toBe(false);
    // bob's list is narrowed to bob's own tasks, so the filter cannot reveal alice's
    const listed = renderAuth(list, { kind: 'userPools', username: 'bob' }, { filter: { owner: { eq: aliceOwner } } });
    expect(listed.authorized).toBe(true);
    expect(JSON.stringify(listed.authFilter)).not.toContain('alice');
  });

  test('a subscription with the owner argument and an owner filter (DataStore sync expressions, observeQuery)', () => {
    const vtl = resolvers['Subscription.onCreateTask.auth.1.req.vtl'];
    const args = { owner: aliceOwner, filter: { owner: { eq: aliceOwner } } };
    expect(renderAuth(vtl, alice, args).authorized).toBe(true);
    expect(renderAuth(vtl, alice, { filter: { owner: { eq: aliceOwner } } }).authorized).toBe(true);
    expect(renderAuth(vtl, { kind: 'userPools', username: 'bob' }, args).authorized).toBe(false);
    const sync = transform(
      `type Task @model @auth(rules: [{ allow: owner }, { allow: private, operations: [read] }]) {
        id: ID!
        content: String
        owner: String @auth(rules: [{ allow: owner, operations: [read, delete] }])
      }`,
      true,
    )['Query.syncTasks.auth.1.req.vtl'];
    const synced = renderAuth(sync, alice, { filter: { owner: { eq: aliceOwner } } });
    expect(synced.authorized).toBe(true);
    expect(authFilterFields(synced.authFilter)).toEqual(['owner']);
  });

  test('queries that do not name the owner field are unchanged', () => {
    const result = renderAuth(list, { kind: 'userPools', username: 'bob' }, { filter: { content: { eq: 'x' } } });
    expect(result.authorized).toBe(true);
    expect(result.authFilter).toBeNull();
  });
});

describe('get with a restricted primary key field', () => {
  const resolvers = transform(`
    type Secret @model(subscriptions: { level: off }) @auth(rules: [{ allow: public, provider: apiKey, operations: [read] }, { allow: owner }]) {
      code: String! @primaryKey @auth(rules: [{ allow: owner }])
      label: String
      owner: String
    }`);

  test('get and list key arguments get the same check', () => {
    expect(renderAuth(resolvers['Query.getSecret.auth.1.req.vtl'], apiKey, { code: 'x' }).authorized).toBe(false);
    expect(renderAuth(resolvers['Query.listSecrets.auth.1.req.vtl'], apiKey, { code: 'x' }).authorized).toBe(false);
    expect(renderAuth(resolvers['Query.listSecrets.auth.1.req.vtl'], apiKey, {}).authorized).toBe(true);
    const owner = renderAuth(resolvers['Query.getSecret.auth.1.req.vtl'], alice, { code: 'x' });
    expect(owner.authorized).toBe(true);
    expect(authFilterFields(owner.authFilter)).toEqual(['owner']);
  });

  test('get on a model without a restricted key field is unchanged', () => {
    const vtl = transform(patientSchema)['Query.getPatient.auth.1.req.vtl'];
    expect(vtl).not.toContain('referencedRestrictedFields');
  });
});
