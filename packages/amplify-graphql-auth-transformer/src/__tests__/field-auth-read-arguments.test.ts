import { ConflictHandlerType } from '@aws-amplify/graphql-transformer-core';
import { IndexTransformer, PrimaryKeyTransformer } from '@aws-amplify/graphql-index-transformer';
import { ModelTransformer } from '@aws-amplify/graphql-model-transformer';
import { SearchableModelTransformer } from '@aws-amplify/graphql-searchable-transformer';
import { testTransform } from '@aws-amplify/graphql-transformer-test-utils';
import { AppSyncAuthConfiguration } from '@aws-amplify/graphql-transformer-interfaces';
import { AuthTransformer } from '../graphql-auth-transformer';

/**
 * Field-level read rules must also hold for the fields a caller names in `filter`, in key condition arguments and in
 * the search `sort`. The rendered behaviour is checked in the VTL harness; these tests pin the generated templates.
 */
const authConfig: AppSyncAuthConfiguration = {
  defaultAuthentication: { authenticationType: 'AMAZON_COGNITO_USER_POOLS' },
  additionalAuthenticationProviders: [{ authenticationType: 'API_KEY' }, { authenticationType: 'AWS_IAM' }],
};

const transform = (schema: string, withSync = false): Record<string, string> =>
  testTransform({
    schema,
    authConfig,
    ...(withSync ? { resolverConfig: { project: { ConflictDetection: 'VERSION', ConflictHandler: ConflictHandlerType.AUTOMERGE } } } : {}),
    transformers: [
      new ModelTransformer(),
      new PrimaryKeyTransformer(),
      new IndexTransformer(),
      new SearchableModelTransformer(),
      new AuthTransformer(),
    ],
  }).resolvers;

const patientSchema = `
  type Patient @model @searchable
    @auth(rules: [{ allow: public, provider: apiKey, operations: [read] }, { allow: owner }]) {
    id: ID!
    name: String
    dept: String @index(name: "byDept", queryField: "patientsByDept", sortKeyFields: ["ssn", "name"])
    ssn: String @auth(rules: [{ allow: owner }])
    owner: String
  }`;

const FILTER_CHECK = '$util.toJson($ctx.args.filter)';

describe('list / index / sync queries', () => {
  const resolvers = transform(patientSchema, true);

  test('list rejects a restricted field in filter for a caller that cannot read it', () => {
    const vtl = resolvers['Query.listPatients.auth.1.req.vtl'];
    expect(vtl).toContain('#set( $readableFields = [] )');
    expect(vtl).toContain(FILTER_CHECK);
    expect(vtl).toContain('#set( $restrictedFilterFields = ["ssn"] )');
    expect(vtl).toMatch(
      /#if\( !\$readableFields\.contains\(\$restrictedFilterField\) && \$filterJson\.contains\(\$restrictedFilterKey\) \)\s+\$util\.unauthorized\(\)/,
    );
    // the api key role has no read on ssn, so it adds nothing; the owner (dynamic) role adds it
    expect(vtl).toContain('$readableFields.addAll([])');
  });

  test('the owner role may read the restricted field it owns', () => {
    const vtl = resolvers['Query.listPatients.auth.1.req.vtl'];
    expect(vtl).toContain('$readableFields.addAll(["ssn"])');
  });

  test('sync applies the same check', () => {
    const vtl = resolvers['Query.syncPatients.auth.1.req.vtl'];
    expect(vtl).toContain(FILTER_CHECK);
    expect(vtl).toContain('#set( $restrictedFilterFields = ["ssn"] )');
  });

  test('index query rejects the restricted sort key arguments, and the composite sort key argument', () => {
    const vtl = resolvers['Query.patientsByDept.auth.1.req.vtl'];
    expect(vtl).toContain(FILTER_CHECK);
    // composite sort key (ssn#name) is one argument named after its fields
    expect(vtl).toMatch(
      /#if\( !\$util\.isNull\(\$ctx\.args\.ssnName\) && !\$readableFields\.contains\("ssn"\) \)\s+\$util\.unauthorized\(\)/,
    );
    expect(vtl).not.toContain('$readableFields.contains("name")');
  });

  test('unrestricted fields are not checked', () => {
    const vtl = resolvers['Query.listPatients.auth.1.req.vtl'];
    expect(vtl).not.toContain('"name"');
    expect(vtl).not.toContain('"owner"]');
  });

  test('get is unchanged', () => {
    expect(resolvers['Query.getPatient.auth.1.req.vtl']).not.toContain('readableFields');
  });
});

describe('static group roles', () => {
  test('a group without read on the field adds nothing, and all matching groups are visited', () => {
    const resolvers = transform(`
      type Doc @model @auth(rules: [{ allow: groups, groups: ["Staff"] }, { allow: groups, groups: ["Admin"] }]) {
        id: ID!
        title: String
        secret: String @auth(rules: [{ allow: groups, groups: ["Admin"] }])
      }`);
    const vtl = resolvers['Query.listDocs.auth.1.req.vtl'];
    expect(vtl).toContain('"entity":"Staff","readable":[]');
    expect(vtl).toContain('"entity":"Admin","readable":["secret"]');
    expect(vtl).toContain('$readableFields.addAll($groupRole.readable)');
    // no #break: the union over every matched group is needed
    expect(vtl).not.toContain('#break');
  });
});

describe('dynamic roles', () => {
  test('a restricted field is readable only when every dynamic role can read it', () => {
    const resolvers = transform(`
      type Note @model @auth(rules: [{ allow: owner }, { allow: groups, groupsField: "team" }]) {
        id: ID!
        owner: String
        team: String
        body: String @auth(rules: [{ allow: owner }])
      }`);
    const vtl = resolvers['Query.listNotes.auth.1.req.vtl'];
    expect(vtl).toContain('#set( $restrictedFilterFields = ["body"] )');
    // the group role cannot read body, so rows reachable through it must not be probed
    expect(vtl).toMatch(/#if\( !\$isAuthorized \)\s+\$util\.qr\(\$readableFields\.addAll\(\[\]\)\)/);
  });
});

describe('search', () => {
  const resolvers = transform(patientSchema);

  test('filter and sort are checked against the readable fields', () => {
    const vtl = resolvers['Query.searchPatients.auth.1.req.vtl'];
    expect(vtl).toContain('#set( $restrictedSortFields = ["ssn"] )');
    expect(vtl).toContain('$util.toJson($ctx.args.filter)');
    expect(vtl).toContain('#foreach( $sortItem in $ctx.args.sort )');
    expect(vtl).toMatch(/\$restrictedSortFields\.contains\(\$sortItem\.field\)/);
    // owner dynamic role may read ssn
    expect(vtl).toContain('$extraReadableFields.addAll(["ssn"])');
  });

  test('aggregate protection is unchanged', () => {
    const vtl = resolvers['Query.searchPatients.auth.1.req.vtl'];
    expect(vtl).toContain('$allowedAggFields');
    expect(vtl).toContain('ctx.stash.put("allowedAggFields"');
  });
});

describe('no field-level auth', () => {
  test('templates are unchanged', () => {
    const resolvers = transform(`
      type Plain @model @searchable @auth(rules: [{ allow: owner }]) {
        id: ID!
        name: String @index(name: "byName", queryField: "plainByName", sortKeyFields: ["id"])
        owner: String
      }`);
    ['Query.listPlains.auth.1.req.vtl', 'Query.plainByName.auth.1.req.vtl', 'Query.searchPlains.auth.1.req.vtl'].forEach((key) => {
      expect(resolvers[key]).not.toContain('readableFields');
      expect(resolvers[key]).not.toContain('restrictedFilterFields');
      expect(resolvers[key]).not.toContain('restrictedSortFields');
    });
  });
});
