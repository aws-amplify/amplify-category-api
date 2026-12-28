import { ModelTransformer } from '@aws-amplify/graphql-model-transformer';
import { testTransform } from '@aws-amplify/graphql-transformer-test-utils';
import { ResourceConstants } from 'graphql-transformer-common';
import { AppSyncAuthConfiguration } from '@aws-amplify/graphql-transformer-interfaces';
import { AuthTransformer } from '../graphql-auth-transformer';

test('subscriptions are only generated if the respective mutation operation exists', () => {
  const validSchema = `
      type Salary
        @model
        @auth(rules: [
                {allow: owner},
                {allow: groups, groups: ["Moderator"]}
            ]) {
        id: ID!
        wage: Int
        owner: String
        secret: String @auth(rules: [{allow: owner}])
      }`;
  const authConfig: AppSyncAuthConfiguration = {
    defaultAuthentication: {
      authenticationType: 'AMAZON_COGNITO_USER_POOLS',
    },
    additionalAuthenticationProviders: [],
  };
  const out = testTransform({
    schema: validSchema,
    authConfig,
    transformers: [new ModelTransformer(), new AuthTransformer()],
  });
  // expect to generate subscription resolvers for create and update only
  expect(out).toBeDefined();
  const resources = out.rootStack.Resources;
  expect(resources).toBeDefined();
  expect(resources![ResourceConstants.RESOURCES.GraphQLAPILogicalID]?.Properties?.AuthenticationType).toEqual('AMAZON_COGNITO_USER_POOLS');
  expect(out.resolvers['Salary.secret.res.vtl']).toContain('#if( $operation == "Mutation" )');

  expect(out.resolvers['Mutation.createSalary.res.vtl']).toContain('$util.qr($ctx.result.put("__operation", "Mutation"))');
  expect(out.resolvers['Mutation.updateSalary.res.vtl']).toContain('$util.qr($ctx.result.put("__operation", "Mutation"))');
  expect(out.resolvers['Mutation.deleteSalary.res.vtl']).toContain('$util.qr($ctx.result.put("__operation", "Mutation"))');
});

test('per-field @auth without @model', () => {
  const validSchema = `
    type Query {
      listContext: String @auth(rules: [{ allow: groups, groups: ["Allowed"] }, { allow: private, provider: iam }])
    }`;
  const authConfig: AppSyncAuthConfiguration = {
    defaultAuthentication: {
      authenticationType: 'AMAZON_COGNITO_USER_POOLS',
    },
    additionalAuthenticationProviders: [{ authenticationType: 'AWS_IAM' }],
  };
  const out = testTransform({
    schema: validSchema,
    authConfig,
    transformers: [new ModelTransformer(), new AuthTransformer()],
  });
  expect(out).toBeDefined();

  const resources = out.rootStack.Resources;
  expect(resources).toBeDefined();
  const authPolicyIdx = Object.keys(resources!).find((r) => r.includes('AuthRolePolicy'));
  expect(resources).toBeDefined();
  expect(authPolicyIdx).toBeDefined();
  expect(resources![authPolicyIdx!]).toMatchSnapshot();
  expect(out.resolvers['Query.listContext.req.vtl']).toContain(
    '#set( $staticGroupRoles = [{"claim":"cognito:groups","entity":"Allowed"}] )',
  );
});

test('error on non null fields which need resolvers', () => {
  const invalidSchema = `
    type Post @model @auth(rules: [{ allow: groups, groups: ["admin"] }]) {
      id: ID!
      name: String!
      ssn: String! @auth(rules: [{ allow: owner }])
    }
  `;
  const authConfig: AppSyncAuthConfiguration = {
    defaultAuthentication: {
      authenticationType: 'AMAZON_COGNITO_USER_POOLS',
    },
    additionalAuthenticationProviders: [{ authenticationType: 'AWS_IAM' }],
  };
  expect(() =>
    testTransform({
      schema: invalidSchema,
      authConfig,
      transformers: [new ModelTransformer(), new AuthTransformer()],
    }),
  ).toThrowErrorMatchingSnapshot();
});

test('does not generate field resolvers when private rule takes precedence over provider-related rules', () => {
  const validSchema = `
  type Student @model @auth(rules: [{ allow: private, provider: userPools }, { allow: private, provider: iam }]) {
    id: ID!
    name: String!
    ssn: String @auth(rules: [{ allow: owner }])
  }`;

  const authConfig: AppSyncAuthConfiguration = {
    defaultAuthentication: {
      authenticationType: 'AMAZON_COGNITO_USER_POOLS',
    },
    additionalAuthenticationProviders: [{ authenticationType: 'AWS_IAM' }],
  };
  const out = testTransform({
    schema: validSchema,
    authConfig,
    transformers: [new ModelTransformer(), new AuthTransformer()],
  });
  expect(out).toBeDefined();
  expect(out.resolvers['Student.ssn.req.vtl']).toMatchSnapshot();
  expect(out.resolvers['Student.ssn.res.vtl']).toMatchSnapshot();
  ['id', 'name'].forEach((field) => {
    expect(out.resolvers[`Student.${field}.req.vtl`]).toBeUndefined();
    expect(out.resolvers[`Student.${field}.res.vtl`]).toBeUndefined();
  });
});

test('generates field resolver for other provider rules even if private removes all provided-related rules', () => {
  const validSchema = `
  type Student @model @auth(rules: [{ allow: private, provider: userPools }]) {
    id: ID
    name: String
    ssn: String @auth(rules: [{ allow: owner }, { allow: private, provider: iam }])
  }`;

  const authConfig: AppSyncAuthConfiguration = {
    defaultAuthentication: {
      authenticationType: 'AMAZON_COGNITO_USER_POOLS',
    },
    additionalAuthenticationProviders: [{ authenticationType: 'AWS_IAM' }],
  };
  const out = testTransform({
    schema: validSchema,
    authConfig,
    transformers: [new ModelTransformer(), new AuthTransformer()],
  });
  expect(out).toBeDefined();
  expect(out.resolvers['Student.ssn.req.vtl']).toMatchSnapshot();
  expect(out.resolvers['Student.ssn.res.vtl']).toMatchSnapshot();
  ['id', 'name'].forEach((field) => {
    expect(out.resolvers[`Student.${field}.req.vtl`]).toBeDefined();
    expect(out.resolvers[`Student.${field}.res.vtl`]).toBeDefined();
  });
});

describe('subscription disabled and userPools configured', () => {
  describe('with non-nullable (required) fields', () => {
    describe('top level private and field level owner auth', () => {
      test('generates field resolver for required field with expected owner claim', () => {
        const validSchema = `
          type Student
            @model(subscriptions: { level: off })
            @auth(rules: [
              { allow: private }
            ])
          {
            id: ID
            name: String
            ssn: String! @auth(rules: [{ allow: owner }])
          }`;

        const authConfig: AppSyncAuthConfiguration = {
          defaultAuthentication: {
            authenticationType: 'AMAZON_COGNITO_USER_POOLS',
          },
          additionalAuthenticationProviders: [],
        };
        const out = testTransform({
          schema: validSchema,
          authConfig,
          transformers: [new ModelTransformer(), new AuthTransformer()],
        });
        expect(out).toBeDefined();

        expect(out.resolvers['Student.ssn.req.vtl']).toMatchSnapshot();
        expect(out.resolvers['Student.ssn.req.vtl']).toContain(`#if( $util.authType() == "User Pool Authorization" )
  #if( !$isAuthorized )
    #set( $ownerEntity0 = $util.defaultIfNull($ctx.source.owner, null) )
    #set( $ownerClaim0 = $util.defaultIfNull($ctx.identity.claims.get("sub"), null) )
    #set( $currentClaim1 = $util.defaultIfNull($ctx.identity.claims.get("username"), $util.defaultIfNull($ctx.identity.claims.get("cognito:username"), null)) )
    #if( !$util.isNull($ownerClaim0) && !$util.isNull($currentClaim1) )
      #set( $ownerClaim0 = "$ownerClaim0::$currentClaim1" )
      #set( $ownerClaimsList0 = [] )
      $util.qr($ownerClaimsList0.add($util.defaultIfNull($ctx.identity.claims.get("sub"), null)))
      $util.qr($ownerClaimsList0.add($util.defaultIfNull($ctx.identity.claims.get("username"), $util.defaultIfNull($ctx.identity.claims.get("cognito:username"), null))))
      #if( $ownerEntity0 == $ownerClaim0 || (!$ownerEntity0.contains("::") && $ownerClaimsList0.contains($ownerEntity0)) )
        #set( $isAuthorized = true )
      #end
    #end
  #end
#end`);
      });
    });

    describe('top level private and field level group auth', () => {
      test('generates field resolver for required field with expected group role', () => {
        const validSchema = `
          type Student
            @model(subscriptions: { level: off })
            @auth(rules: [
              { allow: private }
            ])
          {
            id: ID
            name: String
            ssn: String! @auth(rules: [{ allow: groups, groups: ["admin"] }])
          }`;

        const authConfig: AppSyncAuthConfiguration = {
          defaultAuthentication: {
            authenticationType: 'AMAZON_COGNITO_USER_POOLS',
          },
          additionalAuthenticationProviders: [],
        };
        const out = testTransform({
          schema: validSchema,
          authConfig,
          transformers: [new ModelTransformer(), new AuthTransformer()],
        });
        expect(out).toBeDefined();

        expect(out.resolvers['Student.ssn.req.vtl']).toMatchSnapshot();
        expect(out.resolvers['Student.ssn.req.vtl']).toContain(`#if( $util.authType() == "User Pool Authorization" )
  #if( !$isAuthorized )
    #set( $staticGroupRoles = [{"claim":"cognito:groups","entity":"admin"}] )
    #foreach( $groupRole in $staticGroupRoles )
      #set( $groupsInToken = $util.defaultIfNull($ctx.identity.claims.get($groupRole.claim), []) )
      #if( $groupsInToken.contains($groupRole.entity) )
        #set( $isAuthorized = true )
        #break
      #end
    #end
  #end
#end`);
      });
    });
  });

  describe('with nullable fields', () => {
    describe('top level private and field level owner auth', () => {
      test('generates field resolver for field with expected owner claim', () => {
        const validSchema = `
          type Student
            @model(subscriptions: { level: off })
            @auth(rules: [
              { allow: private }
            ])
          {
            id: ID
            name: String
            ssn: String @auth(rules: [{ allow: owner }])
          }`;

        const authConfig: AppSyncAuthConfiguration = {
          defaultAuthentication: {
            authenticationType: 'AMAZON_COGNITO_USER_POOLS',
          },
          additionalAuthenticationProviders: [],
        };
        const out = testTransform({
          schema: validSchema,
          authConfig,
          transformers: [new ModelTransformer(), new AuthTransformer()],
        });
        expect(out).toBeDefined();

        expect(out.resolvers['Student.ssn.req.vtl']).toMatchSnapshot();
        expect(out.resolvers['Student.ssn.req.vtl']).toContain(`#if( $util.authType() == "User Pool Authorization" )
  #if( !$isAuthorized )
    #set( $ownerEntity0 = $util.defaultIfNull($ctx.source.owner, null) )
    #set( $ownerClaim0 = $util.defaultIfNull($ctx.identity.claims.get("sub"), null) )
    #set( $currentClaim1 = $util.defaultIfNull($ctx.identity.claims.get("username"), $util.defaultIfNull($ctx.identity.claims.get("cognito:username"), null)) )
    #if( !$util.isNull($ownerClaim0) && !$util.isNull($currentClaim1) )
      #set( $ownerClaim0 = "$ownerClaim0::$currentClaim1" )
      #set( $ownerClaimsList0 = [] )
      $util.qr($ownerClaimsList0.add($util.defaultIfNull($ctx.identity.claims.get("sub"), null)))
      $util.qr($ownerClaimsList0.add($util.defaultIfNull($ctx.identity.claims.get("username"), $util.defaultIfNull($ctx.identity.claims.get("cognito:username"), null))))
      #if( $ownerEntity0 == $ownerClaim0 || (!$ownerEntity0.contains("::") && $ownerClaimsList0.contains($ownerEntity0)) )
        #set( $isAuthorized = true )
      #end
    #end
  #end
#end`);
      });
    });

    describe('top level private and field level group auth', () => {
      test('generates field resolver for field with expected group roles', () => {
        const validSchema = `
          type Student
            @model(subscriptions: { level: off })
            @auth(rules: [
              { allow: private }
            ])
          {
            id: ID
            name: String
            ssn: String @auth(rules: [{ allow: groups, groups: ["admin"] }])
          }`;

        const authConfig: AppSyncAuthConfiguration = {
          defaultAuthentication: {
            authenticationType: 'AMAZON_COGNITO_USER_POOLS',
          },
          additionalAuthenticationProviders: [],
        };
        const out = testTransform({
          schema: validSchema,
          authConfig,
          transformers: [new ModelTransformer(), new AuthTransformer()],
        });
        expect(out).toBeDefined();

        expect(out.resolvers['Student.ssn.req.vtl']).toMatchSnapshot();
        expect(out.resolvers['Student.ssn.req.vtl']).toContain(`#if( $util.authType() == "User Pool Authorization" )
  #if( !$isAuthorized )
    #set( $staticGroupRoles = [{"claim":"cognito:groups","entity":"admin"}] )
    #foreach( $groupRole in $staticGroupRoles )
      #set( $groupsInToken = $util.defaultIfNull($ctx.identity.claims.get($groupRole.claim), []) )
      #if( $groupsInToken.contains($groupRole.entity) )
        #set( $isAuthorized = true )
        #break
      #end
    #end
  #end
#end`);
      });
    });
  });
});

describe('with identity claim feature flag disabled', () => {
  test('subscriptions are only generated if the respective mutation operation exists', () => {
    const validSchema = `
        type Salary
          @model
          @auth(rules: [
                  {allow: owner},
                  {allow: groups, groups: ["Moderator"]}
              ]) {
          id: ID!
          wage: Int
          owner: String
          secret: String @auth(rules: [{allow: owner}])
        }`;
    const authConfig: AppSyncAuthConfiguration = {
      defaultAuthentication: {
        authenticationType: 'AMAZON_COGNITO_USER_POOLS',
      },
      additionalAuthenticationProviders: [],
    };
    const out = testTransform({
      schema: validSchema,
      authConfig,
      transformers: [new ModelTransformer(), new AuthTransformer()],
      transformParameters: {
        useSubUsernameForDefaultIdentityClaim: false,
      },
    });
    // expect to generate subscription resolvers for create and update only
    expect(out).toBeDefined();
    const resources = out.rootStack.Resources;
    expect(resources).toBeDefined();
    expect(resources![ResourceConstants.RESOURCES.GraphQLAPILogicalID]?.Properties?.AuthenticationType).toEqual(
      'AMAZON_COGNITO_USER_POOLS',
    );
    expect(out.resolvers['Salary.secret.res.vtl']).toContain('#if( $operation == "Mutation" )');

    expect(out.resolvers['Mutation.createSalary.res.vtl']).toContain('$util.qr($ctx.result.put("__operation", "Mutation"))');
    expect(out.resolvers['Mutation.updateSalary.res.vtl']).toContain('$util.qr($ctx.result.put("__operation", "Mutation"))');
    expect(out.resolvers['Mutation.deleteSalary.res.vtl']).toContain('$util.qr($ctx.result.put("__operation", "Mutation"))');
  });

  test('per-field @auth without @model', () => {
    const validSchema = `
      type Query {
        listContext: String @auth(rules: [{ allow: groups, groups: ["Allowed"] }, { allow: private, provider: iam }])
      }`;
    const authConfig: AppSyncAuthConfiguration = {
      defaultAuthentication: {
        authenticationType: 'AMAZON_COGNITO_USER_POOLS',
      },
      additionalAuthenticationProviders: [{ authenticationType: 'AWS_IAM' }],
    };
    const out = testTransform({
      schema: validSchema,
      authConfig,
      transformers: [new ModelTransformer(), new AuthTransformer()],
      transformParameters: {
        useSubUsernameForDefaultIdentityClaim: false,
      },
    });
    expect(out).toBeDefined();

    const resources = out.rootStack.Resources;
    expect(resources).toBeDefined();
    const authPolicyIdx = Object.keys(resources!).find((r) => r.includes('AuthRolePolicy'));
    expect(authPolicyIdx).toBeDefined();
    expect(resources![authPolicyIdx!]).toMatchSnapshot();
    expect(out.resolvers['Query.listContext.req.vtl']).toContain(
      '#set( $staticGroupRoles = [{"claim":"cognito:groups","entity":"Allowed"}] )',
    );
  });

  test('does not generate field resolvers when private rule takes precedence over provider-related rules', () => {
    const validSchema = `
    type Student @model @auth(rules: [{ allow: private, provider: userPools }, { allow: private, provider: iam }]) {
      id: ID!
      name: String!
      ssn: String @auth(rules: [{ allow: owner }])
    }`;

    const authConfig: AppSyncAuthConfiguration = {
      defaultAuthentication: {
        authenticationType: 'AMAZON_COGNITO_USER_POOLS',
      },
      additionalAuthenticationProviders: [{ authenticationType: 'AWS_IAM' }],
    };
    const out = testTransform({
      schema: validSchema,
      authConfig,
      transformers: [new ModelTransformer(), new AuthTransformer()],
      transformParameters: {
        useSubUsernameForDefaultIdentityClaim: false,
      },
    });
    expect(out).toBeDefined();
    expect(out.resolvers['Student.ssn.req.vtl']).toMatchSnapshot();
    expect(out.resolvers['Student.ssn.res.vtl']).toMatchSnapshot();
    ['id', 'name'].forEach((field) => {
      expect(out.resolvers[`Student.${field}.req.vtl`]).toBeUndefined();
      expect(out.resolvers[`Student.${field}.res.vtl`]).toBeUndefined();
    });
  });

  test('generates field resolver for other provider rules even if private removes all provided-related rules', () => {
    const validSchema = `
    type Student @model @auth(rules: [{ allow: private, provider: userPools }]) {
      id: ID
      name: String
      ssn: String @auth(rules: [{ allow: owner }, { allow: private, provider: iam }])
    }`;

    const authConfig: AppSyncAuthConfiguration = {
      defaultAuthentication: {
        authenticationType: 'AMAZON_COGNITO_USER_POOLS',
      },
      additionalAuthenticationProviders: [{ authenticationType: 'AWS_IAM' }],
    };
    const out = testTransform({
      schema: validSchema,
      authConfig,
      transformers: [new ModelTransformer(), new AuthTransformer()],
      transformParameters: {
        useSubUsernameForDefaultIdentityClaim: false,
      },
    });
    expect(out).toBeDefined();
    expect(out.resolvers['Student.ssn.req.vtl']).toMatchSnapshot();
    expect(out.resolvers['Student.ssn.res.vtl']).toMatchSnapshot();
    ['id', 'name'].forEach((field) => {
      expect(out.resolvers[`Student.${field}.req.vtl`]).toBeDefined();
      expect(out.resolvers[`Student.${field}.res.vtl`]).toBeDefined();
    });
  });

  describe('subscription disabled and userPools configured', () => {
    describe('with non-nullable (required) fields', () => {
      describe('top level private and field level owner auth', () => {
        test('generates field resolver for required field with expected owner claim', () => {
          const validSchema = `
            type Student
              @model(subscriptions: { level: off })
              @auth(rules: [
                { allow: private }
              ])
            {
              id: ID
              name: String
              ssn: String! @auth(rules: [{ allow: owner }])
            }`;

          const authConfig: AppSyncAuthConfiguration = {
            defaultAuthentication: {
              authenticationType: 'AMAZON_COGNITO_USER_POOLS',
            },
            additionalAuthenticationProviders: [],
          };
          const out = testTransform({
            schema: validSchema,
            authConfig,
            transformers: [new ModelTransformer(), new AuthTransformer()],
            transformParameters: {
              useSubUsernameForDefaultIdentityClaim: false,
            },
          });
          expect(out).toBeDefined();

          expect(out.resolvers['Student.ssn.req.vtl']).toMatchSnapshot();
          expect(out.resolvers['Student.ssn.req.vtl']).toContain(`#if( $util.authType() == "User Pool Authorization" )
  #if( !$isAuthorized )
    #set( $ownerEntity0 = $util.defaultIfNull($ctx.source.owner, null) )
    #set( $ownerClaim0 = $util.defaultIfNull($ctx.identity.claims.get("username"), $util.defaultIfNull($ctx.identity.claims.get("cognito:username"), null)) )
    #if( !$util.isNull($ownerClaim0) )

      #set( $ownerClaimsList0 = [] )
      #if( $ownerEntity0 == $ownerClaim0 || (!$ownerEntity0.contains("::") && $ownerClaimsList0.contains($ownerEntity0)) )
        #set( $isAuthorized = true )
      #end
    #end
  #end
#end`);
        });
      });

      describe('top level private and field level group auth', () => {
        test('generates field resolver for required field with expected group role', () => {
          const validSchema = `
            type Student
              @model(subscriptions: { level: off })
              @auth(rules: [
                { allow: private }
              ])
            {
              id: ID
              name: String
              ssn: String! @auth(rules: [{ allow: groups, groups: ["admin"] }])
            }`;

          const authConfig: AppSyncAuthConfiguration = {
            defaultAuthentication: {
              authenticationType: 'AMAZON_COGNITO_USER_POOLS',
            },
            additionalAuthenticationProviders: [],
          };
          const out = testTransform({
            schema: validSchema,
            authConfig,
            transformers: [new ModelTransformer(), new AuthTransformer()],
          });
          expect(out).toBeDefined();

          expect(out.resolvers['Student.ssn.req.vtl']).toMatchSnapshot();
          expect(out.resolvers['Student.ssn.req.vtl']).toContain(`#if( $util.authType() == "User Pool Authorization" )
  #if( !$isAuthorized )
    #set( $staticGroupRoles = [{"claim":"cognito:groups","entity":"admin"}] )
    #foreach( $groupRole in $staticGroupRoles )
      #set( $groupsInToken = $util.defaultIfNull($ctx.identity.claims.get($groupRole.claim), []) )
      #if( $groupsInToken.contains($groupRole.entity) )
        #set( $isAuthorized = true )
        #break
      #end
    #end
  #end
#end`);
        });
      });
    });

    describe('with nullable fields', () => {
      describe('top level private and field level owner auth', () => {
        test('generates field resolver for field with expected owner claim', () => {
          const validSchema = `
            type Student
              @model(subscriptions: { level: off })
              @auth(rules: [
                { allow: private }
              ])
            {
              id: ID
              name: String
              ssn: String @auth(rules: [{ allow: owner }])
            }`;

          const authConfig: AppSyncAuthConfiguration = {
            defaultAuthentication: {
              authenticationType: 'AMAZON_COGNITO_USER_POOLS',
            },
            additionalAuthenticationProviders: [],
          };
          const out = testTransform({
            schema: validSchema,
            authConfig,
            transformers: [new ModelTransformer(), new AuthTransformer()],
            transformParameters: {
              useSubUsernameForDefaultIdentityClaim: false,
            },
          });
          expect(out).toBeDefined();

          expect(out.resolvers['Student.ssn.req.vtl']).toMatchSnapshot();
          expect(out.resolvers['Student.ssn.req.vtl']).toContain(`#if( $util.authType() == "User Pool Authorization" )
  #if( !$isAuthorized )
    #set( $ownerEntity0 = $util.defaultIfNull($ctx.source.owner, null) )
    #set( $ownerClaim0 = $util.defaultIfNull($ctx.identity.claims.get("username"), $util.defaultIfNull($ctx.identity.claims.get("cognito:username"), null)) )
    #if( !$util.isNull($ownerClaim0) )

      #set( $ownerClaimsList0 = [] )
      #if( $ownerEntity0 == $ownerClaim0 || (!$ownerEntity0.contains("::") && $ownerClaimsList0.contains($ownerEntity0)) )
        #set( $isAuthorized = true )
      #end
    #end
  #end
#end`);
        });
      });

      describe('top level private and field level group auth', () => {
        test('generates field resolver for field with expected group roles', () => {
          const validSchema = `
            type Student
              @model(subscriptions: { level: off })
              @auth(rules: [
                { allow: private }
              ])
            {
              id: ID
              name: String
              ssn: String @auth(rules: [{ allow: groups, groups: ["admin"] }])
            }`;

          const authConfig: AppSyncAuthConfiguration = {
            defaultAuthentication: {
              authenticationType: 'AMAZON_COGNITO_USER_POOLS',
            },
            additionalAuthenticationProviders: [],
          };
          const out = testTransform({
            schema: validSchema,
            authConfig,
            transformers: [new ModelTransformer(), new AuthTransformer()],
          });
          expect(out).toBeDefined();

          expect(out.resolvers['Student.ssn.req.vtl']).toMatchSnapshot();
          expect(out.resolvers['Student.ssn.req.vtl']).toContain(`#if( $util.authType() == "User Pool Authorization" )
  #if( !$isAuthorized )
    #set( $staticGroupRoles = [{"claim":"cognito:groups","entity":"admin"}] )
    #foreach( $groupRole in $staticGroupRoles )
      #set( $groupsInToken = $util.defaultIfNull($ctx.identity.claims.get($groupRole.claim), []) )
      #if( $groupsInToken.contains($groupRole.entity) )
        #set( $isAuthorized = true )
        #break
      #end
    #end
  #end
#end`);
        });
      });
    });
  });
});

test('update auth denies a mutation condition on a field the caller cannot read', () => {
  // A field named in a mutation `condition` must be readable by the caller.
  const validSchema = `
    type Note @model @auth(rules: [{ allow: owner }, { allow: groups, groups: ["admin"] }]) {
      id: ID!
      owner: String
      title: String
      adminSecret: String @auth(rules: [{ allow: groups, groups: ["admin"] }])
    }`;
  const authConfig: AppSyncAuthConfiguration = {
    defaultAuthentication: {
      authenticationType: 'AMAZON_COGNITO_USER_POOLS',
    },
    additionalAuthenticationProviders: [],
  };
  const out = testTransform({
    schema: validSchema,
    authConfig,
    transformers: [new ModelTransformer(), new AuthTransformer()],
  });
  expect(out).toBeDefined();
  // The owner/group update authorization runs in the auth response resolver,
  // after the existing item has been fetched (owner auth needs ctx.result).
  const updateAuth = out.resolvers['Mutation.updateNote.auth.1.res.vtl'];
  expect(updateAuth).toBeDefined();
  // Each matched role contributes the fields it may read to $readableFields.
  expect(updateAuth).toContain('#set( $readableFields = [] )');
  expect(updateAuth).toContain('$util.qr($readableFields.addAll($ownerReadableFields0))');
  expect(updateAuth).toContain('$util.qr($readableFields.addAll($groupRole.readableFields))');
  // The condition-field access check is emitted and only lists the read-restricted
  // field (adminSecret); the primary key, unrestricted fields, and timestamps are
  // always conditionable and are left out.
  expect(updateAuth).toContain('#if( !$util.isNull($ctx.args.condition) )');
  expect(updateAuth).toContain('#set( $conditionJson = $util.toJson($ctx.args.condition) )');
  expect(updateAuth).toContain('#set( $conditionFieldNames = ["adminSecret"] )');
  // A field serialized anywhere in the condition (any nesting depth) that the
  // matched role cannot read is denied -- the key is matched as a JSON object key.
  expect(updateAuth).toContain('#set( $conditionFieldKey = "${util.toJson($conditionField)}:" )');
  expect(updateAuth).toContain('#if( !$readableFields.contains($conditionField) && $conditionJson.contains($conditionFieldKey) )');
  expect(updateAuth).toContain('$util.qr($deniedFields.put($conditionField, ""))');
  // The denied set still feeds the existing Unauthorized error.
  expect(updateAuth).toContain('$util.error("Unauthorized on ${deniedFields.keySet()}", "Unauthorized")');
});

test('update and delete auth treat every field as readable in a condition for generic IAM access', () => {
  // The owner may delete adminSecret but not read it, so update and delete both
  // check conditions on adminSecret.
  const validSchema = `
    type Note @model @auth(rules: [{ allow: owner }, { allow: groups, groups: ["admin"] }]) {
      id: ID!
      owner: String
      title: String
      adminSecret: String
        @auth(rules: [{ allow: groups, groups: ["admin"], operations: [create, read, update] }, { allow: owner, operations: [delete] }])
    }`;
  const out = testTransform({
    schema: validSchema,
    authConfig: {
      defaultAuthentication: { authenticationType: 'AMAZON_COGNITO_USER_POOLS' },
      additionalAuthenticationProviders: [{ authenticationType: 'AWS_IAM' }],
    },
    synthParameters: { enableIamAccess: true },
    transformers: [new ModelTransformer(), new AuthTransformer()],
  });
  const genericIamCheck =
    '#if( $util.authType() == "IAM Authorization" && $util.isNull($ctx.identity.cognitoIdentityPoolId) && $util.isNull($ctx.identity.cognitoIdentityId) )';
  const allFieldsReadable = '#set( $readableFields = ["id","owner","title","adminSecret","createdAt","updatedAt"] )';
  for (const resolverName of ['Mutation.updateNote.auth.1.res.vtl', 'Mutation.deleteNote.auth.1.res.vtl']) {
    const resolver = out.resolvers[resolverName];
    expect(resolver).toContain('#set( $conditionFieldNames = ["adminSecret"] )');
    // The grant branch runs from the generic IAM check up to its #else.
    const grantStart = resolver.indexOf(genericIamCheck);
    expect(grantStart).toBeGreaterThan(-1);
    const grantBranch = resolver.slice(grantStart, resolver.indexOf('#else', grantStart));
    expect(grantBranch).toContain('#set( $isAuthorized = true )');
    expect(grantBranch).toContain(allFieldsReadable);
  }
  // The IAM access check is shared, so resolvers outside update/delete are unchanged.
  expect(out.resolvers['Mutation.createNote.auth.1.req.vtl']).toContain(genericIamCheck);
  expect(out.resolvers['Mutation.createNote.auth.1.req.vtl']).not.toContain('$readableFields');
});
