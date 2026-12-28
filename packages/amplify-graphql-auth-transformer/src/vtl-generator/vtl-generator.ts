import { TransformerContextProvider } from '@aws-amplify/graphql-transformer-interfaces';
import { FieldDefinitionNode, ObjectTypeDefinitionNode } from 'graphql';
import { aws_dynamodb as dynamodb } from 'aws-cdk-lib';
import { ConfiguredAuthProviders, RelationalPrimaryMapConfig, RoleDefinition } from '../utils';

export interface AuthVTLGenerator {
  generateAuthExpressionForCreate: (
    ctx: TransformerContextProvider,
    providers: ConfiguredAuthProviders,
    roles: Array<RoleDefinition>,
    fields: ReadonlyArray<FieldDefinitionNode>,
  ) => string;

  generateAuthExpressionForUpdate: (
    providers: ConfiguredAuthProviders,
    roles: Array<RoleDefinition>,
    fields: ReadonlyArray<FieldDefinitionNode>,
  ) => string;

  generateAuthRequestExpression: (ctx: TransformerContextProvider, def: ObjectTypeDefinitionNode) => string;

  generateAuthExpressionForDelete: (
    providers: ConfiguredAuthProviders,
    roles: Array<RoleDefinition>,
    fields: ReadonlyArray<FieldDefinitionNode>,
  ) => string;

  generateAuthExpressionForField: (
    providers: ConfiguredAuthProviders,
    roles: Array<RoleDefinition>,
    fields: ReadonlyArray<FieldDefinitionNode>,
    fieldName: string | undefined, // Default 'undefined'
  ) => string;

  generateFieldAuthResponse: (operation: string, fieldName: string, subscriptionsEnabled: boolean) => string;

  generateAuthExpressionForQueries: (
    ctx: TransformerContextProvider,
    providers: ConfiguredAuthProviders,
    roles: Array<RoleDefinition>,
    fields: ReadonlyArray<FieldDefinitionNode>,
    def: ObjectTypeDefinitionNode,
    indexName: string | undefined, // Default 'undefined'
    restrictedFields?: ReadonlyArray<string>,
  ) => string;

  generateAuthExpressionForSearchQueries: (
    providers: ConfiguredAuthProviders,
    roles: Array<RoleDefinition>,
    fields: ReadonlyArray<FieldDefinitionNode>,
    allowedAggFields: Array<string>,
    restrictedFields?: ReadonlyArray<string>,
  ) => string;

  generateAuthExpressionForSubscriptions: (
    providers: ConfiguredAuthProviders,
    roles: Array<RoleDefinition>,
    restrictedFields?: ReadonlyArray<string>,
  ) => string;

  setDeniedFieldFlag: (operation: string, subscriptionsEnabled: boolean) => string;

  generateAuthExpressionForRelationQuery: (
    ctx: TransformerContextProvider,
    def: ObjectTypeDefinitionNode,
    field: FieldDefinitionNode,
    relatedModelObject: ObjectTypeDefinitionNode,
    providers: ConfiguredAuthProviders,
    roles: Array<RoleDefinition>,
    fields: ReadonlyArray<FieldDefinitionNode>,
    restrictedFields?: ReadonlyArray<string>,
  ) => string;

  generateFieldResolverForOwner: (entity: string) => string;

  generatePostAuthExpressionForField: (sandboxEnabled: boolean, genericIamAccessEnabled: boolean) => string;
}
