import { IndexTransformer, PrimaryKeyTransformer } from '@aws-amplify/graphql-index-transformer';
import { ModelTransformer } from '@aws-amplify/graphql-model-transformer';
import { BelongsToTransformer, HasManyTransformer } from '@aws-amplify/graphql-relational-transformer';
import { testTransform } from '@aws-amplify/graphql-transformer-test-utils';
import { AppSyncAuthConfiguration } from '@aws-amplify/graphql-transformer-interfaces';
import { AuthTransformer } from '../graphql-auth-transformer';
import { authFilterFields, renderAuth } from './field-auth-vtl-harness';

/**
 * Field-level read rules of the related model apply to the `filter` and key condition arguments of a connection field.
 * These tests render the generated auth functions in the AppSync simulator.
 */
const authConfig: AppSyncAuthConfiguration = {
  defaultAuthentication: { authenticationType: 'AMAZON_COGNITO_USER_POOLS' },
  additionalAuthenticationProviders: [{ authenticationType: 'API_KEY' }, { authenticationType: 'AWS_IAM' }],
};

const transform = (schema: string): Record<string, string> =>
  testTransform({
    schema,
    authConfig,
    transformers: [
      new ModelTransformer(),
      new PrimaryKeyTransformer(),
      new IndexTransformer(),
      new HasManyTransformer(),
      new BelongsToTransformer(),
      new AuthTransformer(),
    ],
  }).resolvers;

const RELATED_AUTH =
  '@auth(rules: [{ allow: public, provider: apiKey, operations: [read] }, { allow: owner }, { allow: groups, groups: ["Viewer", "Doctors"], operations: [read] }])';
const SSN_AUTH = '@auth(rules: [{ allow: owner }, { allow: groups, groups: ["Doctors"], operations: [read] }])';

// `pats` is an index based @hasMany (`indexName` + `fields`), `recs` a fields based @hasMany on the related primary key, and
// `visits` a references based @hasMany. `pats` and `recs` take a composite sort key argument that includes `ssn`.
const deptSchema = `
  type Dept @model ${RELATED_AUTH} {
    id: ID!
    name: String
    owner: String
    pats: [Patient] @hasMany(indexName: "byDept", fields: ["id"])
    recs: [Rec] @hasMany(fields: ["id"])
    visits: [Visit] @hasMany(references: ["deptId"])
  }
  type Patient @model ${RELATED_AUTH} {
    id: ID!
    name: String
    deptId: ID @index(name: "byDept", sortKeyFields: ["ssn", "name"])
    ssn: String ${SSN_AUTH}
    owner: String
  }
  type Rec @model(subscriptions: { level: off }) ${RELATED_AUTH} {
    deptId: ID! @primaryKey(sortKeyFields: ["ssn", "name"])
    ssn: String! ${SSN_AUTH}
    name: String!
    owner: String
  }
  type Visit @model ${RELATED_AUTH} {
    id: ID!
    deptId: ID
    dept: Dept @belongsTo(references: ["deptId"])
    ssn: String ${SSN_AUTH}
    owner: String
  }`;

const apiKey = { kind: 'apiKey' } as const;
const doctor = { kind: 'userPools', username: 'doc', groups: ['Viewer', 'Doctors'] } as const;
const viewer = { kind: 'userPools', username: 'vic', groups: ['Viewer'] } as const;
const SSN_FILTER = { filter: { ssn: { eq: '123-45-6789' } } };

describe('relational connection fields', () => {
  const resolvers = transform(deptSchema);

  test.each(['Dept.pats', 'Dept.recs', 'Dept.visits'])('%s filter on a restricted field of the related model', (field) => {
    const vtl = resolvers[`${field}.auth.1.req.vtl`];
    expect(renderAuth(vtl, apiKey, SSN_FILTER).authorized).toBe(false);
    expect(renderAuth(vtl, apiKey, { filter: { or: [{ owner: { eq: 'x' } }, { not: { ssn: { eq: '1' } } }] } }).authorized).toBe(false);
    expect(renderAuth(vtl, apiKey, { filter: { owner: { eq: 'x' } } }).authorized).toBe(true);
    expect(renderAuth(vtl, doctor, SSN_FILTER).authorized).toBe(true);
    const narrowed = renderAuth(vtl, viewer, SSN_FILTER);
    expect(narrowed.authorized).toBe(true);
    expect(authFilterFields(narrowed.authFilter)).toEqual(['owner']);
  });

  test.each(['Dept.pats', 'Dept.recs'])('%s composite sort key argument that includes a restricted field', (field) => {
    const vtl = resolvers[`${field}.auth.1.req.vtl`];
    const keyCondition = { ssnName: { eq: { ssn: '123-45-6789', name: 'x' } } };
    expect(renderAuth(vtl, apiKey, keyCondition).authorized).toBe(false);
    expect(renderAuth(vtl, apiKey, {}).authorized).toBe(true);
    expect(renderAuth(vtl, doctor, keyCondition).authorized).toBe(true);
    const narrowed = renderAuth(vtl, viewer, keyCondition);
    expect(narrowed.authorized).toBe(true);
    expect(authFilterFields(narrowed.authFilter)).toEqual(['owner']);
  });

  test('a related model without restricted fields is unchanged', () => {
    const vtl = transform(deptSchema.split(SSN_AUTH).join(''))['Dept.pats.auth.1.req.vtl'];
    expect(vtl).not.toContain('referencedRestrictedFields');
    expect(renderAuth(vtl, apiKey, SSN_FILTER).authorized).toBe(true);
  });
});
