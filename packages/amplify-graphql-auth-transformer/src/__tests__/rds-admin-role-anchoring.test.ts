import { ModelTransformer } from '@aws-amplify/graphql-model-transformer';
import { constructDataSourceStrategies } from '@aws-amplify/graphql-transformer-core';
import { mockSqlDataSourceStrategy, testTransform } from '@aws-amplify/graphql-transformer-test-utils';
import { PrimaryKeyTransformer } from '@aws-amplify/graphql-index-transformer';
import { AuthTransformer } from '../graphql-auth-transformer';

describe('SQL resolvers anchor admin role matching on the assumed-role name segment', () => {
  const schema = `
    type Post @model @auth(rules: [{ allow: owner }]) {
      id: ID! @primaryKey
      title: String!
      owner: String
    }`;
  const out = testTransform({
    schema,
    transformers: [new ModelTransformer(), new AuthTransformer(), new PrimaryKeyTransformer()],
    dataSourceStrategies: constructDataSourceStrategies(schema, mockSqlDataSourceStrategy()),
    authConfig: {
      defaultAuthentication: { authenticationType: 'AMAZON_COGNITO_USER_POOLS' },
      additionalAuthenticationProviders: [{ authenticationType: 'AWS_IAM' }],
    },
    synthParameters: { adminRoles: ['MyAdminFn'] },
  });
  const authTemplates = Object.entries(out.resolvers).filter(([name]) => /\.auth\.\d+\.(req|res)\.vtl$/.test(name));
  const adminTemplates = authTemplates.filter(([, vtl]) => (vtl as string).includes('"type": "admin"'));

  it('covers query, mutation and subscription auth templates', () => {
    const names = adminTemplates.map(([name]) => name);
    expect(names).toEqual(
      expect.arrayContaining(['Query.getPost.auth.1.req.vtl', 'Query.listPosts.auth.1.req.vtl', 'Mutation.createPost.auth.1.req.vtl']),
    );
    expect(names.some((name) => name.startsWith('Subscription.'))).toBe(true);
  });

  it.each(adminTemplates.map(([name, vtl]) => [name, vtl as string]))('%s never passes the raw adminRoles list to authRules', (_, vtl) => {
    expect(vtl).not.toContain('"roles": $ctx.stash.adminRoles');
    expect(vtl).toContain('"roles": $matchedAdminRoles');
    expect(vtl).toContain('#if( $callerArnParts.size() == 6 && $callerArnParts.get(0) == "arn" && $callerArnParts.get(2) == "sts" )');
    expect(vtl).toContain('$callerResourceParts.get(0) == "assumed-role"');
    expect(vtl).toContain('&& ($adminRole == $callerRole || $adminRole == $callerRoleWithSession) &&');
    expect(vtl).not.toContain('.contains(');
  });
});
