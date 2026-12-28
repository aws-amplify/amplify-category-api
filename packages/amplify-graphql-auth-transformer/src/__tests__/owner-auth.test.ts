import { parse } from 'graphql';
import { ModelTransformer } from '@aws-amplify/graphql-model-transformer';
import { PrimaryKeyTransformer, IndexTransformer } from '@aws-amplify/graphql-index-transformer';
import { validateModelSchema, constructDataSourceStrategies, MYSQL_DB_TYPE } from '@aws-amplify/graphql-transformer-core';
import { ResourceConstants } from 'graphql-transformer-common';
import { AppSyncAuthConfiguration } from '@aws-amplify/graphql-transformer-interfaces';
import { BelongsToTransformer, HasManyTransformer, HasOneTransformer } from '@aws-amplify/graphql-relational-transformer';
import { testTransform, mockSqlDataSourceStrategy } from '@aws-amplify/graphql-transformer-test-utils';
import { AuthTransformer } from '../graphql-auth-transformer';
import { getField, getObjectType } from './test-helpers';

describe('owner based @auth', () => {
  test('auth transformer validation happy case', () => {
    const authConfig: AppSyncAuthConfiguration = {
      defaultAuthentication: {
        authenticationType: 'AMAZON_COGNITO_USER_POOLS',
      },
      additionalAuthenticationProviders: [],
    };
    const validSchema = `
      type Post @model @auth(rules: [{allow: owner}]) {
        id: ID!
        title: String!
        createdAt: String
        updatedAt: String
      }`;
    const out = testTransform({
      schema: validSchema,
      authConfig,
      transformers: [new ModelTransformer(), new AuthTransformer()],
    });
    expect(out).toBeDefined();
    const resources = out.rootStack.Resources;
    expect(resources).toBeDefined();
    expect(resources![ResourceConstants.RESOURCES.GraphQLAPILogicalID].Properties.AuthenticationType).toEqual('AMAZON_COGNITO_USER_POOLS');
  });

  test('owner field where the field is a list', () => {
    const authConfig: AppSyncAuthConfiguration = {
      defaultAuthentication: {
        authenticationType: 'AMAZON_COGNITO_USER_POOLS',
      },
      additionalAuthenticationProviders: [],
    };
    const validSchema = `
      type Post @model @auth(rules: [{allow: owner, ownerField: "editors" }]) {
        id: ID!
        title: String!
        editors: [String]
        createdAt: String
        updatedAt: String
      }`;
    const out = testTransform({
      schema: validSchema,
      authConfig,
      transformers: [new ModelTransformer(), new AuthTransformer()],
    });
    expect(out).toBeDefined();
    const resources = out.rootStack.Resources;
    expect(resources).toBeDefined();
    expect(resources![ResourceConstants.RESOURCES.GraphQLAPILogicalID].Properties.AuthenticationType).toEqual('AMAZON_COGNITO_USER_POOLS');
    expect(out.resolvers['Mutation.createPost.auth.1.req.vtl']).toMatchSnapshot();
    expect(out.resolvers['Mutation.updatePost.auth.1.req.vtl']).toMatchSnapshot();
    expect(out.resolvers['Mutation.deletePost.auth.1.req.vtl']).toMatchSnapshot();
    expect(out.resolvers['Query.getPost.auth.1.req.vtl']).toMatchSnapshot();
    expect(out.resolvers['Query.listPosts.auth.1.req.vtl']).toMatchSnapshot();
  });

  test('owner where field is "::" delimited string', () => {
    const authConfig: AppSyncAuthConfiguration = {
      defaultAuthentication: {
        authenticationType: 'AMAZON_COGNITO_USER_POOLS',
      },
      additionalAuthenticationProviders: [],
    };
    const validSchema = `
    type Post @model @auth(rules: [{allow: owner, identityClaim: "sub::username" }]) {
      id: ID!
      title: String!
      createdAt: String
      updatedAt: String
    }`;
    const out = testTransform({
      schema: validSchema,
      authConfig,
      transformers: [new ModelTransformer(), new AuthTransformer()],
    });
    expect(out).toBeDefined();
    const resources = out.rootStack.Resources;
    expect(resources).toBeDefined();
    expect(resources![ResourceConstants.RESOURCES.GraphQLAPILogicalID].Properties.AuthenticationType).toEqual('AMAZON_COGNITO_USER_POOLS');
    expect(out.resolvers['Mutation.createPost.auth.1.req.vtl']).toMatchSnapshot();
    expect(out.resolvers['Mutation.updatePost.auth.1.req.vtl']).toMatchSnapshot();
    expect(out.resolvers['Mutation.deletePost.auth.1.req.vtl']).toMatchSnapshot();
    expect(out.resolvers['Query.getPost.auth.1.req.vtl']).toMatchSnapshot();
    expect(out.resolvers['Query.listPosts.auth.1.req.vtl']).toMatchSnapshot();
  });

  test('owner where field is "::" delimited with only mutation', () => {
    const authConfig: AppSyncAuthConfiguration = {
      defaultAuthentication: {
        authenticationType: 'AMAZON_COGNITO_USER_POOLS',
      },
      additionalAuthenticationProviders: [],
    };
    const validSchema = `
    type Post @model @auth(rules: [{allow: owner, operations: [create, delete] }]) {
      id: ID!
      title: String!
    }`;
    const out = testTransform({
      schema: validSchema,
      authConfig,
      transformers: [new ModelTransformer(), new AuthTransformer()],
    });
    expect(out.resolvers['Post.owner.req.vtl']).toMatchSnapshot();
    expect(out.resolvers['Post.owner.res.vtl']).toMatchSnapshot();
  });

  test('owner field with subscriptions', () => {
    const authConfig: AppSyncAuthConfiguration = {
      defaultAuthentication: {
        authenticationType: 'AMAZON_COGNITO_USER_POOLS',
      },
      additionalAuthenticationProviders: [],
    };
    const validSchema = `
    type Post @model @auth(rules: [
        {allow: owner, ownerField: "postOwner"}
    ]){
      id: ID!
      title: String
      postOwner: String
    }`;
    const out = testTransform({
      schema: validSchema,
      authConfig,
      transformers: [new ModelTransformer(), new AuthTransformer()],
    });

    expect(out).toBeDefined();

    // expect 'postOwner' as an argument for subscription operations
    expect(out.schema).toContain('onCreatePost(filter: ModelSubscriptionPostFilterInput, postOwner: String)');
    expect(out.schema).toContain('onUpdatePost(filter: ModelSubscriptionPostFilterInput, postOwner: String)');
    expect(out.schema).toContain('onDeletePost(filter: ModelSubscriptionPostFilterInput, postOwner: String)');

    // expect logic in the resolvers to check for postOwner args as an allowed owner
    expect(out.resolvers['Subscription.onCreatePost.auth.1.req.vtl']).toContain(
      '#set( $ownerEntity0 = $util.defaultIfNull($ctx.args.postOwner, null) )',
    );
    expect(out.resolvers['Subscription.onUpdatePost.auth.1.req.vtl']).toContain(
      '#set( $ownerEntity0 = $util.defaultIfNull($ctx.args.postOwner, null) )',
    );
    expect(out.resolvers['Subscription.onDeletePost.auth.1.req.vtl']).toContain(
      '#set( $ownerEntity0 = $util.defaultIfNull($ctx.args.postOwner, null) )',
    );
  });

  test('multiple owner rules with subscriptions', () => {
    const validSchema = `
          type Post @model
              @auth(rules: [
                { allow: owner },
                { allow: owner, ownerField: "editor", operations: [read, update] }
              ])
          {
              id: ID!
              title: String
              owner: String
              editor: String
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

    // expect 'owner' and 'editors' as arguments for subscription operations
    expect(out.schema).toContain('onCreatePost(filter: ModelSubscriptionPostFilterInput, owner: String, editor: String)');
    expect(out.schema).toContain('onUpdatePost(filter: ModelSubscriptionPostFilterInput, owner: String, editor: String)');
    expect(out.schema).toContain('onDeletePost(filter: ModelSubscriptionPostFilterInput, owner: String, editor: String)');

    // expect logic in the resolvers to check for owner args as an allowedOwner
    expect(out.resolvers['Subscription.onCreatePost.auth.1.req.vtl']).toContain(
      '#set( $ownerEntity0 = $util.defaultIfNull($ctx.args.owner, null) )',
    );
    expect(out.resolvers['Subscription.onUpdatePost.auth.1.req.vtl']).toContain(
      '#set( $ownerEntity0 = $util.defaultIfNull($ctx.args.owner, null) )',
    );
    expect(out.resolvers['Subscription.onDeletePost.auth.1.req.vtl']).toContain(
      '#set( $ownerEntity0 = $util.defaultIfNull($ctx.args.owner, null) )',
    );

    // expect logic in the resolvers to check for editor args as an allowedOwner
    expect(out.resolvers['Subscription.onCreatePost.auth.1.req.vtl']).toContain(
      '#set( $ownerEntity1 = $util.defaultIfNull($ctx.args.editor, null) )',
    );
    expect(out.resolvers['Subscription.onUpdatePost.auth.1.req.vtl']).toContain(
      '#set( $ownerEntity1 = $util.defaultIfNull($ctx.args.editor, null) )',
    );
    expect(out.resolvers['Subscription.onDeletePost.auth.1.req.vtl']).toContain(
      '#set( $ownerEntity1 = $util.defaultIfNull($ctx.args.editor, null) )',
    );
  });

  test('implicit owner fields get added to the type', () => {
    const authConfig: AppSyncAuthConfiguration = {
      defaultAuthentication: {
        authenticationType: 'AMAZON_COGNITO_USER_POOLS',
      },
      additionalAuthenticationProviders: [],
    };
    const validSchema = `
    type Post @model
              @auth(rules: [
                  {allow: owner, ownerField: "postOwner"}
                  { allow: owner, ownerField: "customOwner", identityClaim: "sub"}
              ])
          {
              id: ID!
              title: String
          }
    `;
    const out = testTransform({
      schema: validSchema,
      authConfig,
      transformers: [new ModelTransformer(), new AuthTransformer()],
    });
    expect(out).toBeDefined();

    const schema = parse(out.schema);
    const postType = getObjectType(schema, 'Post');
    expect(postType).toBeDefined();

    const postOwnerField = getField(postType!, 'postOwner');
    expect(postOwnerField).toBeDefined();

    const customOwner = getField(postType!, 'customOwner');
    expect(customOwner).toBeDefined();

    /* eslint-disable @typescript-eslint/no-explicit-any */
    expect((postOwnerField as any).type.name.value).toEqual('String');
    expect((customOwner as any).type.name.value).toEqual('String');
    /* eslint-enable */
  });

  test('implicit owner fields from field level auth get added to the type', () => {
    const validSchema = `
          type Post @model
          {
              id: ID
              title: String
              protectedField: String @auth(rules: [
                  {allow: owner, ownerField: "postOwner"}
                  { allow: owner, ownerField: "customOwner", identityClaim: "sub"}
              ])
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
    const schema = parse(out.schema);
    const postType = getObjectType(schema, 'Post');
    expect(postType).toBeDefined();

    const postOwnerField = getField(postType!, 'postOwner');
    expect(postOwnerField).toBeDefined();

    const customOwner = getField(postType!, 'customOwner');
    expect(customOwner).toBeDefined();

    /* eslint-disable @typescript-eslint/no-explicit-any */
    expect((postOwnerField as any).type.name.value).toEqual('String');
    expect((customOwner as any).type.name.value).toEqual('String');
    /* eslint-enable */
  });

  test('owner fields on primaryKey create auth filter for scan operation', () => {
    const validSchema = `
    type FamilyMember @model @auth(rules: [
      {allow: owner, ownerField: "parent", identityClaim: "sub", operations: [read] },
      {allow: owner, ownerField: "child", identityClaim: "sub", operations: [read] }
    ]){
      parent: ID! @primaryKey(sortKeyFields: ["child"]) @index(name: "byParent", queryField: "byParent")
      child: ID! @index(name: "byChild", queryField: "byChild")
      createdAt: AWSDateTime
      updatedAt: AWSDateTime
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
      transformers: [new ModelTransformer(), new PrimaryKeyTransformer(), new IndexTransformer(), new AuthTransformer()],
    });
    expect(out).toBeDefined();
    const schema = parse(out.schema);
    const familyMemberType = getObjectType(schema, 'FamilyMember');
    expect(familyMemberType).toBeDefined();

    // use double type as it's non-null
    const parentOwnerField = getField(familyMemberType!, 'parent');
    expect(parentOwnerField).toBeDefined();

    const childOwnerField = getField(familyMemberType!, 'child');
    expect(childOwnerField).toBeDefined();

    /* eslint-disable @typescript-eslint/no-explicit-any */
    expect((parentOwnerField as any).type.type.name.value).toEqual('ID');
    expect((childOwnerField as any).type.type.name.value).toEqual('ID');
    /* eslint-enable */

    expect(out.resolvers['Query.listFamilyMembers.auth.1.req.vtl']).toMatchSnapshot();
  });

  test('@auth on relational schema with LSI and GSI', () => {
    const inputSchema = `
      type User @model
        @auth(rules: [
          {allow: owner, ownerField: "sub", identityClaim: "sub"}
        ]) {
          sub: String! @primaryKey
          following: [Follow]! @hasMany(indexName: "byFollower", fields: ["sub"])
          followers: [Follow]! @hasMany(indexName: "byFollowed", fields: ["sub"])
      }

      type Follow
        @model
        @auth(rules: [
          {allow: owner, ownerField: "ownerSub", identityClaim: "sub"}
        ]) {
        ownerSub: String!
          @primaryKey(sortKeyFields: ["followed_sub"])
          @index(name: "byFollower", sortKeyFields: ["createdAt"])

        followed_sub: String! @index(name: "byFollowed", sortKeyFields: ["createdAt"])
        createdAt: AWSDateTime!
      }
    `;

    const authConfig: AppSyncAuthConfiguration = {
      defaultAuthentication: {
        authenticationType: 'AMAZON_COGNITO_USER_POOLS',
      },
      additionalAuthenticationProviders: [],
    };

    const out = testTransform({
      schema: inputSchema,
      authConfig,
      transformParameters: {
        secondaryKeyAsGSI: false,
      },
      transformers: [
        new ModelTransformer(),
        new HasManyTransformer(),
        new IndexTransformer(),
        new PrimaryKeyTransformer(),
        new AuthTransformer(),
      ],
    });

    expect(out).toBeDefined();
    const schema = parse(out.schema);
    validateModelSchema(schema);
  });

  test('@auth on schema with LSI and GSI', () => {
    const inputSchema = `
      type Model @model @auth(rules: [{allow: public, provider: apiKey}]) {
        user: String! @primaryKey(sortKeyFields: ["channel", "token", "secret"]) @index(name: "byUser", queryField: "listModelsByUser", sortKeyFields: ["channel"])
        channel: String! @index(name: "byChannel", queryField: "listModelsByChannel", sortKeyFields: ["user"])
        token: String!
        secret: String!
      }
    `;

    const authConfig: AppSyncAuthConfiguration = {
      defaultAuthentication: {
        authenticationType: 'API_KEY',
      },
      additionalAuthenticationProviders: [],
    };

    const out = testTransform({
      schema: inputSchema,
      authConfig,
      transformParameters: {
        secondaryKeyAsGSI: false,
      },
      transformers: [
        new ModelTransformer(),
        new HasManyTransformer(),
        new IndexTransformer(),
        new PrimaryKeyTransformer(),
        new AuthTransformer(),
      ],
    });

    expect(out).toBeDefined();
    const schema = parse(out.schema);
    validateModelSchema(schema);
  });

  test('owner field with custom cognito field', () => {
    const authConfig: AppSyncAuthConfiguration = {
      defaultAuthentication: {
        authenticationType: 'AMAZON_COGNITO_USER_POOLS',
      },
      additionalAuthenticationProviders: [],
    };
    const validSchema = `
    type Post @model @auth(rules: [{allow: owner, identityClaim: "custom:my_field" }]) {
      id: ID!
      title: String!
      createdAt: String
      updatedAt: String
    }`;

    const out = testTransform({
      schema: validSchema,
      authConfig,
      transformers: [new ModelTransformer(), new AuthTransformer()],
    });

    expect(out).toBeDefined();
    const resources = out.rootStack.Resources;
    expect(resources).toBeDefined();
    expect(resources![ResourceConstants.RESOURCES.GraphQLAPILogicalID].Properties.AuthenticationType).toEqual('AMAZON_COGNITO_USER_POOLS');
    expect(out.resolvers['Mutation.createPost.auth.1.req.vtl']).toMatchSnapshot();
    expect(out.resolvers['Mutation.updatePost.auth.1.req.vtl']).toMatchSnapshot();
    expect(out.resolvers['Mutation.deletePost.auth.1.req.vtl']).toMatchSnapshot();
    expect(out.resolvers['Query.getPost.auth.1.req.vtl']).toMatchSnapshot();
    expect(out.resolvers['Query.listPosts.auth.1.req.vtl']).toMatchSnapshot();
  });

  it('should successfully transform simple valid schema with implicit fields', async () => {
    const authConfig: AppSyncAuthConfiguration = {
      defaultAuthentication: {
        authenticationType: 'AMAZON_COGNITO_USER_POOLS',
      },
      additionalAuthenticationProviders: [],
    };
    const validSchema = `
      type Todo @model @auth(rules: [{ allow: owner }]) {
        content: String
      }
    `;

    const out = testTransform({
      schema: validSchema,
      authConfig,
      transformers: [new ModelTransformer(), new AuthTransformer()],
    });
    expect(out).toBeDefined();

    validateModelSchema(parse(out.schema));
    parse(out.schema);
    expect(out.schema).toMatchSnapshot();
  });

  it('should not add duplicate implicit field when already included', async () => {
    const authConfig: AppSyncAuthConfiguration = {
      defaultAuthentication: {
        authenticationType: 'AMAZON_COGNITO_USER_POOLS',
      },
      additionalAuthenticationProviders: [],
    };
    const validSchema = `
      type Todo @model @auth(rules: [{ allow: owner }]) {
        owner: String
        content: String
      }
    `;

    const out = testTransform({
      schema: validSchema,
      authConfig,
      transformers: [new ModelTransformer(), new AuthTransformer()],
    });
    expect(out).toBeDefined();

    validateModelSchema(parse(out.schema));
    parse(out.schema);
    expect(out.schema).toMatchSnapshot();
  });

  it('should successfully transform simple valid schema with implicit fields', async () => {
    const authConfig: AppSyncAuthConfiguration = {
      defaultAuthentication: {
        authenticationType: 'AMAZON_COGNITO_USER_POOLS',
      },
      additionalAuthenticationProviders: [],
    };
    const validSchema = `
      type Todo @model @auth(rules: [{ allow: owner }]) {
        id: ID! @primaryKey
        content: String
      }
    `;

    const out = testTransform({
      schema: validSchema,
      authConfig,
      transformers: [new ModelTransformer(), new AuthTransformer(), new PrimaryKeyTransformer()],
      dataSourceStrategies: constructDataSourceStrategies(validSchema, mockSqlDataSourceStrategy()),
    });
    expect(out).toBeDefined();

    validateModelSchema(parse(out.schema));
    parse(out.schema);
    expect(out.schema).toMatchSnapshot();
  });

  it('should not add subscription filter with implicit owner field when subscription is disabled', async () => {
    const authConfig: AppSyncAuthConfiguration = {
      defaultAuthentication: {
        authenticationType: 'AMAZON_COGNITO_USER_POOLS',
      },
      additionalAuthenticationProviders: [],
    };
    const validSchema = `
      type Todo @model(subscriptions: null) @auth(rules: [{ allow: owner }]) {
        owner: String
        content: String
      }
    `;

    const out = testTransform({
      schema: validSchema,
      authConfig,
      transformers: [new ModelTransformer(), new AuthTransformer()],
    });
    expect(out).toBeDefined();

    validateModelSchema(parse(out.schema));
    parse(out.schema);
    expect(out.schema).toMatchSnapshot();
  });

  test('@auth in bidirectional relational schema using references', () => {
    const inputSchema = `
      type Primary @model @auth(rules: [{ allow: owner }]) {
        id: String! @primaryKey
        owner: String
        relatedMany: [RelatedMany] @hasMany(references: ["primaryId"])
        relatedOne: RelatedOne @hasOne(references: ["primaryId"])
      }

      type RelatedMany @model @auth(rules: [{ allow: owner }]) {
        id: String! @primaryKey
        owner: String
        primaryId: String
        primary: Primary @belongsTo(references: ["primaryId"])
      }

      type RelatedOne @model @auth(rules: [{ allow: owner }]) {
        id: String! @primaryKey
        owner: String
        primaryId: String
        primary: Primary @belongsTo(references: ["primaryId"])
      }
    `;

    const authConfig: AppSyncAuthConfiguration = {
      defaultAuthentication: {
        authenticationType: 'AMAZON_COGNITO_USER_POOLS',
      },
      additionalAuthenticationProviders: [],
    };

    const out = testTransform({
      schema: inputSchema,
      authConfig,
      transformParameters: {
        secondaryKeyAsGSI: false,
      },
      transformers: [
        new ModelTransformer(),
        new HasManyTransformer(),
        new HasOneTransformer(),
        new BelongsToTransformer(),
        new PrimaryKeyTransformer(),
        new AuthTransformer(),
      ],
    });

    expect(out).toBeDefined();
    const schema = parse(out.schema);
    validateModelSchema(schema);
  });

  describe('with identity claim feature flag disabled', () => {
    test('auth transformer validation happy case', () => {
      const authConfig: AppSyncAuthConfiguration = {
        defaultAuthentication: {
          authenticationType: 'AMAZON_COGNITO_USER_POOLS',
        },
        additionalAuthenticationProviders: [],
      };
      const validSchema = `
        type Post @model @auth(rules: [{allow: owner}]) {
          id: ID!
          title: String!
          createdAt: String
          updatedAt: String
        }`;
      const out = testTransform({
        schema: validSchema,
        authConfig,
        transformers: [new ModelTransformer(), new AuthTransformer()],
      });
      expect(out).toBeDefined();
      const resources = out.rootStack.Resources;
      expect(resources).toBeDefined();
      expect(resources![ResourceConstants.RESOURCES.GraphQLAPILogicalID].Properties.AuthenticationType).toEqual(
        'AMAZON_COGNITO_USER_POOLS',
      );
    });

    test('owner field where the field is a list', () => {
      const authConfig: AppSyncAuthConfiguration = {
        defaultAuthentication: {
          authenticationType: 'AMAZON_COGNITO_USER_POOLS',
        },
        additionalAuthenticationProviders: [],
      };
      const validSchema = `
        type Post @model @auth(rules: [{allow: owner, ownerField: "editors" }]) {
          id: ID!
          title: String!
          editors: [String]
          createdAt: String
          updatedAt: String
        }`;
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
      expect(resources![ResourceConstants.RESOURCES.GraphQLAPILogicalID].Properties.AuthenticationType).toEqual(
        'AMAZON_COGNITO_USER_POOLS',
      );
      expect(out.resolvers['Mutation.createPost.auth.1.req.vtl']).toMatchSnapshot();
      expect(out.resolvers['Mutation.updatePost.auth.1.req.vtl']).toMatchSnapshot();
      expect(out.resolvers['Mutation.deletePost.auth.1.req.vtl']).toMatchSnapshot();
      expect(out.resolvers['Query.getPost.auth.1.req.vtl']).toMatchSnapshot();
      expect(out.resolvers['Query.listPosts.auth.1.req.vtl']).toMatchSnapshot();
    });

    test('owner where field is "::" delimited string', () => {
      const authConfig: AppSyncAuthConfiguration = {
        defaultAuthentication: {
          authenticationType: 'AMAZON_COGNITO_USER_POOLS',
        },
        additionalAuthenticationProviders: [],
      };
      const validSchema = `
        type Post @model @auth(rules: [{allow: owner, identityClaim: "sub::username" }]) {
          id: ID!
          title: String!
          createdAt: String
          updatedAt: String
        }`;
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
      expect(resources![ResourceConstants.RESOURCES.GraphQLAPILogicalID].Properties.AuthenticationType).toEqual(
        'AMAZON_COGNITO_USER_POOLS',
      );
      expect(out.resolvers['Mutation.createPost.auth.1.req.vtl']).toMatchSnapshot();
      expect(out.resolvers['Mutation.updatePost.auth.1.req.vtl']).toMatchSnapshot();
      expect(out.resolvers['Mutation.deletePost.auth.1.req.vtl']).toMatchSnapshot();
      expect(out.resolvers['Query.getPost.auth.1.req.vtl']).toMatchSnapshot();
      expect(out.resolvers['Query.listPosts.auth.1.req.vtl']).toMatchSnapshot();
    });

    test('owner field with subscriptions', () => {
      const authConfig: AppSyncAuthConfiguration = {
        defaultAuthentication: {
          authenticationType: 'AMAZON_COGNITO_USER_POOLS',
        },
        additionalAuthenticationProviders: [],
      };
      const validSchema = `
        type Post @model @auth(rules: [
            {allow: owner, ownerField: "postOwner"}
        ]){
          id: ID!
          title: String
          postOwner: String
        }`;
      const out = testTransform({
        schema: validSchema,
        authConfig,
        transformers: [new ModelTransformer(), new AuthTransformer()],
      });
      expect(out).toBeDefined();

      // expect 'postOwner' as an argument for subscription operations
      expect(out.schema).toContain('onCreatePost(filter: ModelSubscriptionPostFilterInput, postOwner: String)');
      expect(out.schema).toContain('onUpdatePost(filter: ModelSubscriptionPostFilterInput, postOwner: String)');
      expect(out.schema).toContain('onDeletePost(filter: ModelSubscriptionPostFilterInput, postOwner: String)');

      // expect logic in the resolvers to check for postOwner args as an allowed owner
      expect(out.resolvers['Subscription.onCreatePost.auth.1.req.vtl']).toContain(
        '#set( $ownerEntity0 = $util.defaultIfNull($ctx.args.postOwner, null) )',
      );
      expect(out.resolvers['Subscription.onUpdatePost.auth.1.req.vtl']).toContain(
        '#set( $ownerEntity0 = $util.defaultIfNull($ctx.args.postOwner, null) )',
      );
      expect(out.resolvers['Subscription.onDeletePost.auth.1.req.vtl']).toContain(
        '#set( $ownerEntity0 = $util.defaultIfNull($ctx.args.postOwner, null) )',
      );
    });

    test('multiple owner rules with subscriptions', () => {
      const validSchema = `
            type Post @model
                @auth(rules: [
                  { allow: owner },
                  { allow: owner, ownerField: "editor", operations: [read, update] }
                ])
            {
                id: ID!
                title: String
                owner: String
                editor: String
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

      // expect 'owner' and 'editors' as arguments for subscription operations
      expect(out.schema).toContain('onCreatePost(filter: ModelSubscriptionPostFilterInput, owner: String, editor: String)');
      expect(out.schema).toContain('onUpdatePost(filter: ModelSubscriptionPostFilterInput, owner: String, editor: String)');
      expect(out.schema).toContain('onDeletePost(filter: ModelSubscriptionPostFilterInput, owner: String, editor: String)');

      // expect logic in the resolvers to check for owner args as an allowedOwner
      expect(out.resolvers['Subscription.onCreatePost.auth.1.req.vtl']).toContain(
        '#set( $ownerEntity0 = $util.defaultIfNull($ctx.args.owner, null) )',
      );
      expect(out.resolvers['Subscription.onUpdatePost.auth.1.req.vtl']).toContain(
        '#set( $ownerEntity0 = $util.defaultIfNull($ctx.args.owner, null) )',
      );
      expect(out.resolvers['Subscription.onDeletePost.auth.1.req.vtl']).toContain(
        '#set( $ownerEntity0 = $util.defaultIfNull($ctx.args.owner, null) )',
      );

      // expect logic in the resolvers to check for editor args as an allowedOwner
      expect(out.resolvers['Subscription.onCreatePost.auth.1.req.vtl']).toContain(
        '#set( $ownerEntity1 = $util.defaultIfNull($ctx.args.editor, null) )',
      );
      expect(out.resolvers['Subscription.onUpdatePost.auth.1.req.vtl']).toContain(
        '#set( $ownerEntity1 = $util.defaultIfNull($ctx.args.editor, null) )',
      );
      expect(out.resolvers['Subscription.onDeletePost.auth.1.req.vtl']).toContain(
        '#set( $ownerEntity1 = $util.defaultIfNull($ctx.args.editor, null) )',
      );
    });

    test('implicit owner fields get added to the type', () => {
      const authConfig: AppSyncAuthConfiguration = {
        defaultAuthentication: {
          authenticationType: 'AMAZON_COGNITO_USER_POOLS',
        },
        additionalAuthenticationProviders: [],
      };
      const validSchema = `
      type Post @model
                @auth(rules: [
                    {allow: owner, ownerField: "postOwner"}
                    { allow: owner, ownerField: "customOwner", identityClaim: "sub"}
                ])
            {
                id: ID!
                title: String
            }
      `;
      const out = testTransform({
        schema: validSchema,
        authConfig,
        transformers: [new ModelTransformer(), new AuthTransformer()],
      });
      expect(out).toBeDefined();

      const schema = parse(out.schema);
      const postType = getObjectType(schema, 'Post');
      expect(postType).toBeDefined();

      const postOwnerField = getField(postType!, 'postOwner');
      expect(postOwnerField).toBeDefined();

      const customOwner = getField(postType!, 'customOwner');
      expect(customOwner).toBeDefined();

      /* eslint-disable @typescript-eslint/no-explicit-any */
      expect((postOwnerField as any).type.name.value).toEqual('String');
      expect((customOwner as any).type.name.value).toEqual('String');
      /* eslint-enable */
    });

    test('implicit owner fields from field level auth get added to the type', () => {
      const validSchema = `
            type Post @model
            {
                id: ID
                title: String
                protectedField: String @auth(rules: [
                    {allow: owner, ownerField: "postOwner"}
                    { allow: owner, ownerField: "customOwner", identityClaim: "sub"}
                ])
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
      const schema = parse(out.schema);
      const postType = getObjectType(schema, 'Post');
      expect(postType).toBeDefined();

      const postOwnerField = getField(postType!, 'postOwner');
      expect(postOwnerField).toBeDefined();

      const customOwner = getField(postType!, 'customOwner');
      expect(customOwner).toBeDefined();

      /* eslint-disable @typescript-eslint/no-explicit-any */
      expect((postOwnerField as any).type.name.value).toEqual('String');
      expect((customOwner as any).type.name.value).toEqual('String');
      /* eslint-enable */
    });

    test('owner fields on primaryKey create auth filter for scan operation', () => {
      const validSchema = `
      type FamilyMember @model @auth(rules: [
        {allow: owner, ownerField: "parent", identityClaim: "sub", operations: [read] },
        {allow: owner, ownerField: "child", identityClaim: "sub", operations: [read] }
      ]){
        parent: ID! @primaryKey(sortKeyFields: ["child"]) @index(name: "byParent", queryField: "byParent")
        child: ID! @index(name: "byChild", queryField: "byChild")
        createdAt: AWSDateTime
        updatedAt: AWSDateTime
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
        transformParameters: {
          useSubUsernameForDefaultIdentityClaim: false,
        },
        transformers: [new ModelTransformer(), new PrimaryKeyTransformer(), new IndexTransformer(), new AuthTransformer()],
      });
      expect(out).toBeDefined();
      const schema = parse(out.schema);
      const familyMemberType = getObjectType(schema, 'FamilyMember');
      expect(familyMemberType).toBeDefined();

      // use double type as it's non-null
      const parentOwnerField = getField(familyMemberType!, 'parent');
      expect(parentOwnerField).toBeDefined();

      const childOwnerField = getField(familyMemberType!, 'child');
      expect(childOwnerField).toBeDefined();

      /* eslint-disable @typescript-eslint/no-explicit-any */
      expect((parentOwnerField as any).type.type.name.value).toEqual('ID');
      expect((childOwnerField as any).type.type.name.value).toEqual('ID');
      /* eslint-enable */

      expect(out.resolvers['Query.listFamilyMembers.auth.1.req.vtl']).toMatchSnapshot();
    });

    test('@auth on relational schema with LSI and GSI', () => {
      const inputSchema = `
        type User @model
          @auth(rules: [
            {allow: owner, ownerField: "sub", identityClaim: "sub"}
          ]) {
            sub: String! @primaryKey
            following: [Follow]! @hasMany(indexName: "byFollower", fields: ["sub"])
            followers: [Follow]! @hasMany(indexName: "byFollowed", fields: ["sub"])
        }

        type Follow
          @model
          @auth(rules: [
            {allow: owner, ownerField: "ownerSub", identityClaim: "sub"}
          ]) {
          ownerSub: String!
            @primaryKey(sortKeyFields: ["followed_sub"])
            @index(name: "byFollower", sortKeyFields: ["createdAt"])

          followed_sub: String! @index(name: "byFollowed", sortKeyFields: ["createdAt"])
          createdAt: AWSDateTime!
        }
      `;

      const authConfig: AppSyncAuthConfiguration = {
        defaultAuthentication: {
          authenticationType: 'AMAZON_COGNITO_USER_POOLS',
        },
        additionalAuthenticationProviders: [],
      };

      const out = testTransform({
        schema: inputSchema,
        authConfig,
        transformParameters: {
          secondaryKeyAsGSI: false,
          useSubUsernameForDefaultIdentityClaim: false,
        },
        transformers: [
          new ModelTransformer(),
          new HasManyTransformer(),
          new IndexTransformer(),
          new PrimaryKeyTransformer(),
          new AuthTransformer(),
        ],
      });

      expect(out).toBeDefined();
      const schema = parse(out.schema);
      validateModelSchema(schema);
    });

    test('@auth on schema with LSI and GSI', () => {
      const inputSchema = `
        type Model @model @auth(rules: [{allow: public, provider: apiKey}]) {
          user: String! @primaryKey(sortKeyFields: ["channel", "token", "secret"]) @index(name: "byUser", queryField: "listModelsByUser", sortKeyFields: ["channel"])
          channel: String! @index(name: "byChannel", queryField: "listModelsByChannel", sortKeyFields: ["user"])
          token: String!
          secret: String!
        }
      `;

      const authConfig: AppSyncAuthConfiguration = {
        defaultAuthentication: {
          authenticationType: 'API_KEY',
        },
        additionalAuthenticationProviders: [],
      };

      const out = testTransform({
        schema: inputSchema,
        authConfig,
        transformParameters: {
          secondaryKeyAsGSI: false,
          useSubUsernameForDefaultIdentityClaim: false,
        },
        transformers: [
          new ModelTransformer(),
          new HasManyTransformer(),
          new IndexTransformer(),
          new PrimaryKeyTransformer(),
          new AuthTransformer(),
        ],
      });

      expect(out).toBeDefined();
      const schema = parse(out.schema);
      validateModelSchema(schema);
    });
  });

  describe('sort key fields on @auth owner field', () => {
    let authConfig: AppSyncAuthConfiguration;

    beforeAll(() => {
      authConfig = {
        defaultAuthentication: {
          authenticationType: 'AMAZON_COGNITO_USER_POOLS',
        },
        additionalAuthenticationProviders: [],
      };
    });

    test('handles sortKeyFields with implicit multi claim and use sub::username default', () => {
      const schema = `
        type Test @model @auth(rules: [{ allow: owner }]) {
          id: ID! @primaryKey(sortKeyFields: "owner")
          owner: String!
        }`;

      expect(() =>
        testTransform({
          schema,
          authConfig,
          transformers: [new ModelTransformer(), new PrimaryKeyTransformer(), new AuthTransformer()],
        }),
      ).toThrow(
        "The primary key's sort key type 'owner' cannot be used as an owner @auth field too. Please use another field for the sort key.",
      );
    });

    test('handles sortKeyFields with explicit multi claim and explicit identity claim', () => {
      const schema = `
        type Test @model @auth(rules: [{ allow: owner, identityClaim: "sub::username" }]) {
          id: ID! @primaryKey(sortKeyFields: "owner")
          owner: String!
        }`;

      const out = testTransform({
        schema,
        authConfig,
        transformers: [new ModelTransformer(), new PrimaryKeyTransformer(), new AuthTransformer()],
        transformParameters: {
          useSubUsernameForDefaultIdentityClaim: false,
        },
      });
      expect(out).toBeDefined();
    });

    test('handles sortKeyFields with explicit single claim and explicit identity claim', () => {
      const schema = `
        type Test @model @auth(rules: [{ allow: owner, identityClaim: "username" }]) {
          id: ID! @primaryKey(sortKeyFields: "owner")
          owner: String!
        }`;

      const out = testTransform({
        schema,
        authConfig,
        transformers: [new ModelTransformer(), new PrimaryKeyTransformer(), new AuthTransformer()],
      });
      expect(out).toBeDefined();
    });

    test('handles sortKeyFields with implicit single claim and use username for default', () => {
      const schema = `
        type Test @model @auth(rules: [{ allow: owner }]) {
          id: ID! @primaryKey(sortKeyFields: "owner")
          owner: String!
        }`;

      const out = testTransform({
        schema,
        authConfig,
        transformers: [new ModelTransformer(), new PrimaryKeyTransformer(), new AuthTransformer()],
        transformParameters: {
          useSubUsernameForDefaultIdentityClaim: false,
        },
      });
      expect(out).toBeDefined();
    });

    test('handles sortKeyFields with implicit single claim, custom owner field, and use sub::username for default', () => {
      const schema = `
        type Test @model @auth(rules: [{ allow: owner, ownerField: "myOwnerField" }]) {
          id: ID! @primaryKey(sortKeyFields: "myOwnerField")
          myOwnerField: String!
        }`;

      expect(() =>
        testTransform({
          schema,
          authConfig,
          transformers: [new ModelTransformer(), new PrimaryKeyTransformer(), new AuthTransformer()],
        }),
      ).toThrow(
        "The primary key's sort key type 'myOwnerField' cannot be used as an owner @auth field too. Please use another field for the sort key.",
      );
    });

    describe('owner field as part of global secondary index', () => {
      test('handles ownerfield as part of sortKeyFields of GSI with default identity claim', () => {
        const schema = `
          type Note @model @auth(rules: [{ allow: owner }]) 
          {  
            noteId: String! @primaryKey
            noteType: String! @index(name: "byNoteType", queryField: "notesByNoteTypeAndOwner", sortKeyFields:["owner"])  
            content: String
            owner: String
          }
        `;

        const out = testTransform({
          schema,
          authConfig,
          transformers: [new ModelTransformer(), new PrimaryKeyTransformer(), new AuthTransformer(), new IndexTransformer()],
        });

        expect(out.resolvers['Query.notesByNoteTypeAndOwner.auth.1.req.vtl']).toMatchSnapshot();
      });
      test('handles ownerfield as part of sortKeyFields of GSI with username identity claim', () => {
        const schema = `
          type Note @model @auth(rules: [{ allow: owner, identityClaim: "username" }]) 
          {  
            noteId: String! @primaryKey
            noteType: String! @index(name: "byNoteType", queryField: "notesByNoteTypeAndOwner", sortKeyFields:["owner"])  
            content: String
            owner: String
          }
        `;

        const out = testTransform({
          schema,
          authConfig,
          transformers: [new ModelTransformer(), new PrimaryKeyTransformer(), new AuthTransformer(), new IndexTransformer()],
        });
        expect(out.resolvers['Query.notesByNoteTypeAndOwner.auth.1.req.vtl']).toMatchSnapshot();
      });
      test('handles ownerfield as GSI field with default identity claim', () => {
        const schema = `
          type Note @model @auth(rules: [{ allow: owner }]) 
          {  
            noteId: String! @primaryKey
            noteType: String!
            content: String
            owner: String! @index(name: "byOwner", queryField: "notesByOwner") 
          }
        `;

        const out = testTransform({
          schema,
          authConfig,
          transformers: [new ModelTransformer(), new PrimaryKeyTransformer(), new AuthTransformer(), new IndexTransformer()],
        });
        expect(out.resolvers['Query.notesByOwner.auth.1.req.vtl']).toMatchSnapshot();
      });
      test('handles ownerfield as GSI field with username identity claim', () => {
        const schema = `
          type Note @model @auth(rules: [{ allow: owner, identityClaim: "username" }]) 
          {  
            noteId: String! @primaryKey
            noteType: String!
            content: String
            owner: String! @index(name: "byOwner", queryField: "notesByOwner") 
          }
        `;

        const out = testTransform({
          schema,
          authConfig,
          transformers: [new ModelTransformer(), new PrimaryKeyTransformer(), new AuthTransformer(), new IndexTransformer()],
        });
        expect(out.resolvers['Query.notesByOwner.auth.1.req.vtl']).toMatchSnapshot();
      });
    });
  });

  describe('with populateOwnerFieldForStaticGroupAuth feature flag disabled', () => {
    test('auth transformer validation happy case', () => {
      const authConfig: AppSyncAuthConfiguration = {
        defaultAuthentication: {
          authenticationType: 'AMAZON_COGNITO_USER_POOLS',
        },
        additionalAuthenticationProviders: [],
      };
      const validSchema = `
        type Post @model @auth(rules: [{allow: owner}]) {
          id: ID!
          title: String!
          createdAt: String
          updatedAt: String
        }`;
      const out = testTransform({
        schema: validSchema,
        authConfig,
        transformers: [new ModelTransformer(), new AuthTransformer()],
        transformParameters: {
          populateOwnerFieldForStaticGroupAuth: false,
        },
      });
      expect(out).toBeDefined();
      const resources = out.rootStack.Resources;
      expect(resources).toBeDefined();
      expect(resources![ResourceConstants.RESOURCES.GraphQLAPILogicalID].Properties.AuthenticationType).toEqual(
        'AMAZON_COGNITO_USER_POOLS',
      );
    });

    test('owner field is not set where the field is a list', () => {
      const authConfig: AppSyncAuthConfiguration = {
        defaultAuthentication: {
          authenticationType: 'AMAZON_COGNITO_USER_POOLS',
        },
        additionalAuthenticationProviders: [],
      };
      const validSchema = `
        type Post @model @auth(rules: [{allow: owner, ownerField: "editors" }]) {
          id: ID!
          title: String!
          editors: [String]
          createdAt: String
          updatedAt: String
        }`;
      const out = testTransform({
        schema: validSchema,
        authConfig,
        transformers: [new ModelTransformer(), new AuthTransformer()],
        transformParameters: {
          populateOwnerFieldForStaticGroupAuth: false,
        },
      });
      expect(out).toBeDefined();
      const resources = out.rootStack.Resources;
      expect(resources).toBeDefined();
      expect(resources![ResourceConstants.RESOURCES.GraphQLAPILogicalID].Properties.AuthenticationType).toEqual(
        'AMAZON_COGNITO_USER_POOLS',
      );
      expect(out.resolvers['Mutation.createPost.auth.1.req.vtl']).toMatchSnapshot();
    });

    test('owner field is not set where field is "::" delimited string', () => {
      const authConfig: AppSyncAuthConfiguration = {
        defaultAuthentication: {
          authenticationType: 'AMAZON_COGNITO_USER_POOLS',
        },
        additionalAuthenticationProviders: [],
      };
      const validSchema = `
        type Post @model @auth(rules: [{allow: owner, identityClaim: "sub::username" }]) {
          id: ID!
          title: String!
          createdAt: String
          updatedAt: String
        }`;
      const out = testTransform({
        schema: validSchema,
        authConfig,
        transformers: [new ModelTransformer(), new AuthTransformer()],
        transformParameters: {
          populateOwnerFieldForStaticGroupAuth: false,
        },
      });
      expect(out).toBeDefined();
      const resources = out.rootStack.Resources;
      expect(resources).toBeDefined();
      expect(resources![ResourceConstants.RESOURCES.GraphQLAPILogicalID].Properties.AuthenticationType).toEqual(
        'AMAZON_COGNITO_USER_POOLS',
      );
      expect(out.resolvers['Mutation.createPost.auth.1.req.vtl']).toMatchSnapshot();
    });

    test('owner field is not set after static auth checks', () => {
      const authConfig: AppSyncAuthConfiguration = {
        defaultAuthentication: {
          authenticationType: 'AMAZON_COGNITO_USER_POOLS',
        },
        additionalAuthenticationProviders: [],
      };
      const validSchema = `
        type Post @model @auth(rules: [{allow: owner}, { allow: groups, groups: ["Admin"] }]) {
          id: ID!
          title: String!
          createdAt: String
          updatedAt: String
        }`;
      const out = testTransform({
        schema: validSchema,
        authConfig,
        transformers: [new ModelTransformer(), new AuthTransformer()],
        transformParameters: {
          populateOwnerFieldForStaticGroupAuth: false,
        },
      });
      expect(out).toBeDefined();
      const resources = out.rootStack.Resources;
      expect(resources).toBeDefined();
      expect(resources![ResourceConstants.RESOURCES.GraphQLAPILogicalID].Properties.AuthenticationType).toEqual(
        'AMAZON_COGNITO_USER_POOLS',
      );
      expect(out.resolvers['Mutation.createPost.auth.1.req.vtl']).toMatchSnapshot();
    });
  });

  // Regression test for the owner-authorization bypass via a colliding Cognito
  // username (attacker registers username "<victimSub>::<victimUsername>" so that
  // the raw-username claim equals the victim's entire composite owner value).
  // The raw-claim legacy fallback must only match non-composite stored owner
  // values; a composite-shaped value must match the caller's own composite only.
  describe('owner composite-collision bypass is guarded', () => {
    const authConfig: AppSyncAuthConfiguration = {
      defaultAuthentication: { authenticationType: 'AMAZON_COGNITO_USER_POOLS' },
      additionalAuthenticationProviders: [],
    };
    const schema = `
      type Post @model @auth(rules: [{ allow: owner }]) {
        id: ID!
        secret: String!
      }`;
    const transform = () =>
      testTransform({
        schema,
        authConfig,
        transformers: [new ModelTransformer(), new AuthTransformer()],
      });

    // Generated owner-auth resolvers that compare the stored owner value against
    // the caller's raw claims.
    test.each(['Mutation.updatePost.auth.1.res.vtl', 'Mutation.deletePost.auth.1.res.vtl'])(
      '%s guards the raw-claim fallback against composite values',
      (key) => {
        const out = transform();
        const vtl = out.resolvers[key];
        expect(vtl).toBeDefined();
        // The delimiter guard gates the list fallback (a composite stored value never matches a raw claim).
        expect(vtl).toContain('!$ownerEntity0.contains("::") && $ownerClaimsList0.contains($ownerEntity0)');
        // The unguarded fallback must no longer exist.
        expect(vtl).not.toContain('|| $ownerClaimsList0.contains($ownerEntity0)');
      },
    );

    // Create authorizes on the owner value supplied in the input. A composite-shaped
    // input owner must equal the caller's own composite claim; the raw-claim
    // fallback applies to non-composite values only.
    test('Mutation.createPost.auth.1.req.vtl guards the raw-claim fallback against composite input owners', () => {
      const out = transform();
      const vtl = out.resolvers['Mutation.createPost.auth.1.req.vtl'];
      expect(vtl).toBeDefined();
      expect(vtl).toContain(
        '#if( $ownerEntity0 == $ownerClaim0 || (!$ownerEntity0.contains("::") && $ownerClaimsList0.contains($ownerEntity0)) )',
      );
      expect(vtl).not.toContain('|| $ownerClaimsList0.contains($ownerEntity0)');
    });

    test('Mutation.createPost.auth.1.req.vtl guards each entry of a list owner field', () => {
      const out = testTransform({
        schema: `
          type Post @model @auth(rules: [{ allow: owner, ownerField: "editors" }]) {
            id: ID!
            editors: [String]
          }`,
        authConfig,
        transformers: [new ModelTransformer(), new AuthTransformer()],
      });
      const vtl = out.resolvers['Mutation.createPost.auth.1.req.vtl'];
      expect(vtl).toBeDefined();
      expect(vtl).toContain(
        '#if( $allowedOwner == $ownerClaim0 || (!$allowedOwner.contains("::") && $ownerClaimsList0.contains($allowedOwner)) )',
      );
      expect(vtl).not.toContain('|| $ownerClaimsList0.contains($allowedOwner)');
    });

    test('Query.getPost.auth.1.req.vtl authFilter does not add a composite-shaped raw claim', () => {
      const out = transform();
      const vtl = out.resolvers['Query.getPost.auth.1.req.vtl'];
      expect(vtl).toBeDefined();
      expect(vtl).toContain('!$role0_1.contains("::")');
    });

    test('listPosts authFilter does not add composite-shaped raw claims', () => {
      const out = transform();
      const vtl = out.resolvers['Query.listPosts.auth.1.req.vtl'];
      expect(vtl).toBeDefined();
      expect(vtl).toContain('!$role0_0.contains("::")');
      expect(vtl).toContain('!$role0_1.contains("::")');
    });

    // Owner values in composite form are matched only against the caller's composite claim.
    test('composite-form owner values use only the composite match', () => {
      const out = transform();
      ['Mutation.updatePost.auth.1.res.vtl', 'Mutation.deletePost.auth.1.res.vtl'].forEach((key) => {
        const vtl = out.resolvers[key];
        // The only path left for a "::"-containing stored value is equality with the caller's composite claim.
        expect(vtl).toContain(
          '#if( $ownerEntity0 == $ownerClaim0 || (!$ownerEntity0.contains("::") && $ownerClaimsList0.contains($ownerEntity0)) )',
        );
      });
      ['Query.getPost.auth.1.req.vtl', 'Query.listPosts.auth.1.req.vtl'].forEach((key) => {
        const vtl = out.resolvers[key];
        // A raw username claim containing "::" is never added to the owner filter.
        expect(vtl).toContain('#if( !$util.isNull($role0_1) && !$role0_1.contains("::") )');
        expect(vtl).toContain('$util.qr($authFilter.add({"owner": { "eq": $ownerClaim0 }}))');
      });
    });
  });

  // Extends the composite-collision guard assertions to list/index queries and
  // relational (@hasMany / @belongsTo) field resolvers, which also build an
  // owner authFilter from the raw identity claims.
  describe('owner composite-collision guard covers list/index/relational paths', () => {
    const authConfig: AppSyncAuthConfiguration = {
      defaultAuthentication: { authenticationType: 'AMAZON_COGNITO_USER_POOLS' },
      additionalAuthenticationProviders: [],
    };
    const schema = `
      type Post @model @auth(rules: [{ allow: owner }]) {
        id: ID!
        status: String! @index(name: "byStatus", queryField: "postsByStatus")
        secret: String!
      }
      type Blog @model @auth(rules: [{ allow: owner }]) {
        id: ID!
        title: String!
        comments: [Comment] @hasMany
      }
      type Comment @model @auth(rules: [{ allow: owner }]) {
        id: ID!
        body: String!
        blog: Blog @belongsTo
      }
      type Person @model @auth(rules: [{ allow: owner }]) {
        id: ID!
        name: String!
        passport: Passport @hasOne
      }
      type Passport @model @auth(rules: [{ allow: owner }]) {
        id: ID!
        secret: String!
        person: Person @belongsTo
      }`;
    const transformRelational = () =>
      testTransform({
        schema,
        authConfig,
        transformers: [
          new ModelTransformer(),
          new PrimaryKeyTransformer(),
          new IndexTransformer(),
          new HasManyTransformer(),
          new HasOneTransformer(),
          new BelongsToTransformer(),
          new AuthTransformer(),
        ],
      });

    // authFilter-building resolvers: each must guard the raw-claim entries and
    // never add an unguarded composite-shaped raw claim to the owner filter.
    const filterKeys = [
      'Query.listPosts.auth.1.req.vtl',
      'Query.postsByStatus.auth.1.req.vtl',
      'Blog.comments.auth.1.req.vtl',
      'Comment.blog.auth.1.req.vtl',
      'Person.passport.auth.1.req.vtl',
    ];
    test.each(filterKeys)('%s guards raw-claim authFilter entries', (key) => {
      const out = transformRelational();
      const vtl = out.resolvers[key];
      expect(vtl).toBeDefined();
      expect(vtl).toContain('!$role0_0.contains("::")');
      expect(vtl).toContain('!$role0_1.contains("::")');
      // The unguarded raw-claim add must be gone.
      expect(vtl).not.toMatch(/#if\( !\$util\.isNull\(\$role0_1\) \)\n\s*\$util\.qr\(\$authFilter\.add/);
    });

    // response-phase auth on a related model.
    const responseKeys = ['Mutation.updateComment.auth.1.res.vtl', 'Mutation.deleteComment.auth.1.res.vtl'];
    test.each(responseKeys)('%s guards the raw-claim fallback', (key) => {
      const out = transformRelational();
      const vtl = out.resolvers[key];
      expect(vtl).toBeDefined();
      expect(vtl).toContain('!$ownerEntity0.contains("::") && $ownerClaimsList0.contains($ownerEntity0)');
      expect(vtl).not.toContain('|| $ownerClaimsList0.contains($ownerEntity0)');
    });
  });

  // Index queries whose key includes the owner field authorize on the owner
  // argument itself. A composite owner argument must match the caller's own
  // composite claim (normalized into the `$ownerClaim` list), never a raw claim.
  describe('owner composite-collision guard covers index queries keyed on owner', () => {
    const authConfig: AppSyncAuthConfiguration = {
      defaultAuthentication: { authenticationType: 'AMAZON_COGNITO_USER_POOLS' },
      additionalAuthenticationProviders: [],
    };
    const schema = `
      type Post @model @auth(rules: [{ allow: owner }]) {
        id: ID!
        status: String! @index(name: "byStatusOwner", sortKeyFields: ["owner"], queryField: "postsByStatusOwner")
        owner: String @index(name: "byOwner", queryField: "postsByOwner")
      }`;
    const transformIndex = () =>
      testTransform({
        schema,
        authConfig,
        transformers: [new ModelTransformer(), new PrimaryKeyTransformer(), new IndexTransformer(), new AuthTransformer()],
      });

    test.each(['Query.postsByOwner.auth.1.req.vtl', 'Query.postsByStatusOwner.auth.1.req.vtl'])(
      '%s guards every raw-claim comparison of the owner argument',
      (key) => {
        const vtl = transformIndex().resolvers[key];
        expect(vtl).toBeDefined();
        // String owner argument (index partition key).
        expect(vtl).toContain(
          '#set( $ownerCondition = (($ownerClaim == $ctx.args.owner) || $ownerClaim.contains($ctx.args.owner) || (!$ctx.args.owner.contains("::") && $ownerClaimsList0.contains($ctx.args.owner))) )',
        );
        // Key-condition owner argument (index sort key), `eq` value.
        expect(vtl).toContain(
          '|| $ownerClaim.contains($util.defaultIfNull($ctx.args.owner.get("eq"), null)) || (!$ctx.args.owner.get("eq").contains("::") && $ownerClaimsList0.contains($util.defaultIfNull($ctx.args.owner.get("eq"), null)))) )',
        );
        // Key-condition owner argument, list of `eq` values.
        expect(vtl).toContain(
          '#if( $ownerClaim.contains($argEntity) || (!$argEntity.contains("::") && $ownerClaimsList0.contains($argEntity)) )',
        );
        // No unguarded raw-claim comparison of the owner argument is left.
        expect(vtl).not.toMatch(/\|\| \$ownerClaimsList0\.contains\(\$(ctx\.args\.owner|util\.defaultIfNull|argEntity)/);
        expect(vtl).not.toContain('#if( $ownerClaimsList0.contains($argEntity) )');
      },
    );
  });
});
