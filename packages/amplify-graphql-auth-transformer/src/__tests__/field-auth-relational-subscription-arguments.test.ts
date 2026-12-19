import { IndexTransformer, PrimaryKeyTransformer } from '@aws-amplify/graphql-index-transformer';
import { ModelTransformer } from '@aws-amplify/graphql-model-transformer';
import { BelongsToTransformer, HasManyTransformer } from '@aws-amplify/graphql-relational-transformer';
import { testTransform } from '@aws-amplify/graphql-transformer-test-utils';
import { AppSyncAuthConfiguration } from '@aws-amplify/graphql-transformer-interfaces';
import { AuthTransformer } from '../graphql-auth-transformer';

/**
 * Field-level read rules of the related model apply to the `filter` and key condition arguments of a connection field,
 * and the read rules of a model apply to the `filter` argument of its subscriptions. The rendered behaviour is checked in
 * the VTL harness; these tests pin the generated templates.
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

const deptSchema = (patientAuth: string): string => `
  type Dept @model @auth(rules: [{ allow: public, provider: apiKey, operations: [read] }, { allow: owner }]) {
    id: ID!
    name: String
    owner: String
    pats: [Patient] @hasMany(indexName: "byDept", fields: ["id"])
    visits: [Visit] @hasMany(references: ["deptId"])
  }
  type Patient @model @auth(rules: [{ allow: public, provider: apiKey, operations: [read] }, { allow: owner }]) {
    id: ID!
    name: String
    deptId: ID @index(name: "byDept", sortKeyFields: ["ssn"])
    ssn: String ${patientAuth}
    owner: String
  }
  type Visit @model @auth(rules: [{ allow: public, provider: apiKey, operations: [read] }, { allow: owner }]) {
    id: ID!
    deptId: ID
    dept: Dept @belongsTo(references: ["deptId"])
    ssn: String ${patientAuth}
    owner: String
  }`;

const FILTER_CHECK = '$util.toJson($ctx.args.filter)';

describe('relational connection fields', () => {
  const resolvers = transform(deptSchema('@auth(rules: [{ allow: owner }])'));

  test.each(['Dept.pats', 'Dept.visits'])('%s rejects a restricted field of the related model in filter', (field) => {
    const vtl = resolvers[`${field}.auth.1.req.vtl`];
    expect(vtl).toContain('#set( $readableFields = [] )');
    expect(vtl).toContain(FILTER_CHECK);
    expect(vtl).toContain('#set( $restrictedFilterFields = ["ssn"] )');
    expect(vtl).toMatch(
      /#if\( !\$readableFields\.contains\(\$restrictedFilterField\) && \$filterJson\.contains\(\$restrictedFilterKey\) \)\s+\$util\.unauthorized\(\)/,
    );
  });

  test('the check runs after the existing authorization guard', () => {
    const vtl = resolvers['Dept.pats.auth.1.req.vtl'];
    expect(vtl.indexOf('$util.unauthorized()')).toBeLessThan(vtl.indexOf(FILTER_CHECK));
  });

  test('a restricted sort key argument of an index based connection is rejected', () => {
    const vtl = resolvers['Dept.pats.auth.1.req.vtl'];
    expect(vtl).toMatch(/#if\( !\$util\.isNull\(\$ctx\.args\.ssn\) && !\$readableFields\.contains\("ssn"\) \)\s+\$util\.unauthorized\(\)/);
  });

  test('api key can read nothing restricted, the owner role can read ssn', () => {
    const vtl = resolvers['Dept.pats.auth.1.req.vtl'];
    expect(vtl).toContain('$readableFields.addAll([])');
    expect(vtl).toContain('$readableFields.addAll(["ssn"])');
  });

  test('a related model without field-level auth is unchanged', () => {
    const plain = transform(deptSchema(''));
    ['Dept.pats.auth.1.req.vtl', 'Dept.visits.auth.1.req.vtl'].forEach((key) => {
      expect(plain[key]).not.toContain('readableFields');
      expect(plain[key]).not.toContain('restrictedFilterFields');
    });
  });
});

describe('subscriptions', () => {
  const patientSchema = `
    type Patient @model @auth(rules: [{ allow: public, provider: apiKey, operations: [read] }, { allow: owner }]) {
      id: ID!
      name: String
      ssn: String @auth(rules: [{ allow: owner }])
      owner: String
    }`;

  test.each(['onCreatePatient', 'onUpdatePatient', 'onDeletePatient'])('%s rejects a restricted field in filter', (field) => {
    const vtl = transform(patientSchema)[`Subscription.${field}.auth.1.req.vtl`];
    expect(vtl).toContain('#set( $userSubscriptionFilter = $ctx.args.filter )');
    expect(vtl).toContain('$util.toJson($userSubscriptionFilter)');
    expect(vtl).toContain('#set( $restrictedFilterFields = ["ssn"] )');
    expect(vtl).toContain('$readableFields.addAll(["ssn"])');
  });

  test('the check uses the caller filter, before the owner runtime filter is merged into ctx.args.filter', () => {
    const vtl = transform(patientSchema)['Subscription.onCreatePatient.auth.1.req.vtl'];
    expect(vtl.indexOf('$userSubscriptionFilter = $ctx.args.filter')).toBeLessThan(vtl.indexOf('#set( $ctx.args.filter ='));
    expect(vtl.indexOf('$util.toJson($userSubscriptionFilter)')).toBeGreaterThan(vtl.indexOf('#set( $ctx.args.filter ='));
  });

  test('a model without field-level auth is unchanged', () => {
    const vtl = transform(`
      type Plain @model @auth(rules: [{ allow: owner }]) {
        id: ID!
        owner: String
      }`)['Subscription.onCreatePlain.auth.1.req.vtl'];
    expect(vtl).not.toContain('readableFields');
    expect(vtl).not.toContain('userSubscriptionFilter');
  });
});
