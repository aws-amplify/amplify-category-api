import { FieldDefinitionNode, ObjectTypeDefinitionNode } from 'graphql';
import {
  compoundExpression,
  Expression,
  obj,
  printBlock,
  and,
  equals,
  iff,
  methodCall,
  not,
  ref,
  str,
  bool,
  forEach,
  list,
  qref,
  raw,
  set,
  ifElse,
  nul,
  parens,
  or,
} from 'graphql-mapping-template';
import { aws_dynamodb as dynamodb } from 'aws-cdk-lib';
import { ModelResourceIDs, toCamelCase } from 'graphql-transformer-common';
import {
  API_KEY_AUTH_TYPE,
  LAMBDA_AUTH_TYPE,
  IAM_AUTH_TYPE,
  COGNITO_AUTH_TYPE,
  OIDC_AUTH_TYPE,
  RoleDefinition,
  splitRoles,
  ConfiguredAuthProviders,
  IS_AUTHORIZED_FLAG,
  fieldIsList,
  RelationalPrimaryMapConfig,
  IDENTITY_CLAIM_DELIMITER,
  getPartitionKey,
  getRelationalPrimaryMap,
  READABLE_FIELDS,
} from '../../../utils';
import { setHasAuthExpression } from '../../common';
import {
  getIdentityClaimExp,
  getOwnerClaim,
  apiKeyExpression,
  iamExpression,
  lambdaExpression,
  emptyPayload,
  generateOwnerClaimExpression,
  generateOwnerClaimListExpression,
  generateOwnerMatchCondition,
  generateOwnerMultiClaimExpression,
  generateInvalidClaimsCondition,
  filterFieldAccessCheck,
  iamCheck,
  generateIAMAccessCheck,
} from './helpers';
import { InvalidDirectiveError, getKeySchema, getTable } from '@aws-amplify/graphql-transformer-core';
import { TransformerContextProvider } from '@aws-amplify/graphql-transformer-interfaces';

/**
 * Fields in `restrictedFields` that `role` may read.
 */
const readableRestricted = (role: RoleDefinition, restrictedFields: ReadonlyArray<string>): string[] =>
  restrictedFields.filter((field) => (role.readableFields ?? []).includes(field));

const addReadable = (fields: ReadonlyArray<string>): Expression =>
  qref(methodCall(ref(`${READABLE_FIELDS}.addAll`), raw(JSON.stringify(fields))));

/**
 * Static roles. When `restrictedFields` is not empty, the restricted fields readable by each matched role are added to
 * `$readableFields` (the union over every matched role, so the loop does not stop at the first match).
 */
export const generateStaticRoleExpression = (
  roles: Array<RoleDefinition>,
  restrictedFields: ReadonlyArray<string> = [],
): Array<Expression> => {
  const staticRoleExpression: Array<Expression> = [];
  const track = restrictedFields.length > 0;
  const privateRoleIdx = roles.findIndex((r) => r.strategy === 'private');
  if (privateRoleIdx > -1) {
    staticRoleExpression.push(set(ref(IS_AUTHORIZED_FLAG), bool(true)));
    if (track) {
      staticRoleExpression.push(addReadable(readableRestricted(roles[privateRoleIdx], restrictedFields)));
    }
    roles.splice(privateRoleIdx, 1);
  }
  if (roles.length > 0) {
    staticRoleExpression.push(
      iff(
        // when tracking readable fields every matching role must be visited, not only until one authorizes
        track ? raw('true') : not(ref(IS_AUTHORIZED_FLAG)),
        compoundExpression([
          set(
            ref('staticGroupRoles'),
            raw(
              JSON.stringify(
                roles.map((r) => ({
                  claim: r.claim,
                  entity: r.entity,
                  ...(track ? { readable: readableRestricted(r, restrictedFields) } : {}),
                })),
              ),
            ),
          ),
          forEach(ref('groupRole'), ref('staticGroupRoles'), [
            set(ref('groupsInToken'), getIdentityClaimExp(ref('groupRole.claim'), list([]))),
            iff(
              methodCall(ref('groupsInToken.contains'), ref('groupRole.entity')),
              compoundExpression(
                track
                  ? [
                      set(ref(IS_AUTHORIZED_FLAG), bool(true)),
                      qref(methodCall(ref(`${READABLE_FIELDS}.addAll`), ref('groupRole.readable'))),
                    ]
                  : [set(ref(IS_AUTHORIZED_FLAG), bool(true)), raw('#break')],
              ),
            ),
          ]),
        ]),
      ),
    );
  }
  return staticRoleExpression;
};

export const REFERENCED_FIELDS = 'referencedRestrictedFields';
export const DENIED_FILTER_FIELDS = 'deniedFilterFields';

/**
 * Role -> name of the VTL flag that says whether the role may scope the rows of this request.
 * A role with no flag may always scope them.
 */
export type DynamicRoleEligibility = (role: RoleDefinition) => string | undefined;

/**
 * Wraps the expressions that let a dynamic role scope the rows (`authFilter`, key condition, runtime filter) so they only run
 * when the role can read every restricted field the request references that the static roles cannot read.
 */
export const guardDynamicRole = (
  eligibility: DynamicRoleEligibility | undefined,
  role: RoleDefinition,
  expressions: Array<Expression>,
): Array<Expression> => {
  const flag = eligibility?.(role);
  return flag && expressions.length > 0 ? [iff(ref(flag), compoundExpression(expressions))] : expressions;
};

/**
 * Collects into `$referencedRestrictedFields` the restricted fields the request names: in the `argRef` filter (any `and` /
 * `or` / `not` depth) and in the key condition arguments. A restricted partition key, or a restricted field that is part of
 * the sort key, lets a caller probe the values through the key arguments. This does not depend on the caller, so it runs once.
 */
export const generateReferencedFieldsExpression = (
  restrictedFields: ReadonlyArray<string>,
  keyAttributes: ReadonlyArray<string> = [],
  argRef = 'ctx.args.filter',
): Array<Expression> => {
  if (restrictedFields.length === 0) {
    return [];
  }
  const addReferenced = (fieldExp: Expression): Expression => qref(methodCall(ref(`${REFERENCED_FIELDS}.add`), fieldExp));
  const keyChecks: Array<Expression> = [];
  keyAttributes.forEach((attribute) => {
    const parts = attribute.split(ModelResourceIDs.ModelCompositeKeySeparator());
    parts
      .filter((part) => restrictedFields.includes(part))
      .forEach((part) => {
        // a list / index query takes a composite sort key as one argument named after all of its fields; `get` takes each field
        const argNames = parts.length > 1 ? [toCamelCase(parts), part] : [part];
        argNames.forEach((argName) => {
          keyChecks.push(iff(not(methodCall(ref('util.isNull'), ref(`ctx.args.${argName}`))), addReferenced(str(part))));
        });
      });
  });
  return [
    set(ref(REFERENCED_FIELDS), list([])),
    ...filterFieldAccessCheck(restrictedFields, undefined, argRef, (fieldRef) => addReferenced(ref(fieldRef))),
    ...keyChecks,
  ];
};

/**
 * Sets `$deniedFilterFields` to the referenced restricted fields that the matched static roles (`$readableFields`) cannot read.
 * When there are any, a static role does not authorize the request on its own, because it would return every row: the request
 * falls through to the dynamic roles, which scope the rows, or is rejected.
 */
export const generateDeniedFieldsExpression = (restrictedFields: ReadonlyArray<string>): Array<Expression> => {
  if (restrictedFields.length === 0) {
    return [];
  }
  return [
    set(ref(DENIED_FILTER_FIELDS), list([])),
    forEach(ref('referencedField'), ref(REFERENCED_FIELDS), [
      iff(
        not(methodCall(ref(`${READABLE_FIELDS}.contains`), ref('referencedField'))),
        qref(methodCall(ref(`${DENIED_FILTER_FIELDS}.add`), ref('referencedField'))),
      ),
    ]),
    iff(not(methodCall(ref(`${DENIED_FILTER_FIELDS}.isEmpty`))), set(ref(IS_AUTHORIZED_FLAG), bool(false))),
  ];
};

/**
 * Dynamic (owner / groupsField) roles scope the rows with `authFilter`, the OR of the roles, so a row can be reached through
 * any of them. When the request references restricted fields the static roles cannot read (`$deniedFilterFields`), only the
 * dynamic roles that can read all of them may scope the rows. The others are left out, which narrows the rows instead of
 * rejecting the request; when no role is left the request is rejected. This sets a `$dynamicRoleEligible<n>` flag for each
 * dynamic role that cannot read every restricted field.
 */
export const generateDynamicRoleEligibility = (
  roles: Array<RoleDefinition>,
  restrictedFields: ReadonlyArray<string>,
): { expressions: Array<Expression>; eligibility: DynamicRoleEligibility } => {
  const flags = new Map<RoleDefinition, string>();
  const expressions: Array<Expression> = [];
  if (restrictedFields.length > 0) {
    roles.forEach((role, idx) => {
      const readable = readableRestricted(role, restrictedFields);
      if (readable.length === restrictedFields.length) {
        return;
      }
      const flag = `dynamicRoleEligible${idx}`;
      flags.set(role, flag);
      if (readable.length === 0) {
        expressions.push(set(ref(flag), methodCall(ref(`${DENIED_FILTER_FIELDS}.isEmpty`))));
      } else {
        expressions.push(
          set(ref(flag), bool(true)),
          set(ref(`dynamicRoleReadable${idx}`), raw(JSON.stringify(readable))),
          forEach(ref('deniedField'), ref(DENIED_FILTER_FIELDS), [
            iff(not(methodCall(ref(`dynamicRoleReadable${idx}.contains`), ref('deniedField'))), set(ref(flag), bool(false))),
          ]),
        );
      }
    });
  }
  return { expressions, eligibility: (role) => flags.get(role) };
};

/**
 * Restricted fields readable by the matched api key / lambda role (there is at most one of each).
 */
/**
 * Adds to `$readableFields` the restricted fields readable by every matched static (private / groups) role, without changing
 * `$isAuthorized`. For resolvers whose own static role expression stops at the first match (search).
 */
export const generateStaticReadableExpression = (
  roles: ReadonlyArray<RoleDefinition>,
  restrictedFields: ReadonlyArray<string>,
): Array<Expression> => {
  if (restrictedFields.length === 0 || roles.length === 0) {
    return [];
  }
  const expressions: Array<Expression> = [];
  const privateRole = roles.find((r) => r.strategy === 'private');
  if (privateRole) {
    expressions.push(addReadable(readableRestricted(privateRole, restrictedFields)));
  }
  const groupRoles = roles.filter((r) => r.strategy !== 'private');
  if (groupRoles.length > 0) {
    expressions.push(
      set(
        ref('staticReadableGroupRoles'),
        raw(
          JSON.stringify(groupRoles.map((r) => ({ claim: r.claim, entity: r.entity, readable: readableRestricted(r, restrictedFields) }))),
        ),
      ),
      forEach(ref('groupRole'), ref('staticReadableGroupRoles'), [
        set(ref('groupsInToken'), getIdentityClaimExp(ref('groupRole.claim'), list([]))),
        iff(
          methodCall(ref('groupsInToken.contains'), ref('groupRole.entity')),
          qref(methodCall(ref(`${READABLE_FIELDS}.addAll`), ref('groupRole.readable'))),
        ),
      ]),
    );
  }
  return expressions;
};

export const generateSingleRoleReadableExpression = (
  authType: string,
  roles: Array<RoleDefinition>,
  restrictedFields: ReadonlyArray<string>,
): Array<Expression> =>
  restrictedFields.length > 0 && roles.length > 0
    ? [iff(equals(ref('util.authType()'), str(authType)), addReadable(readableRestricted(roles[0], restrictedFields)))]
    : [];

export const generateIamReadableExpression = (
  roles: Array<RoleDefinition>,
  restrictedFields: ReadonlyArray<string>,
  providers: ConfiguredAuthProviders,
): Array<Expression> => {
  if (restrictedFields.length === 0) {
    return [];
  }
  // admin roles return before this point; generic IAM access is authorized on every field
  const roleChecks = roles.map((role) =>
    iamCheck(role.claim!, addReadable(readableRestricted(role, restrictedFields)), providers.hasIdentityPoolId),
  );
  return [
    iff(
      equals(ref('util.authType()'), str(IAM_AUTH_TYPE)),
      generateIAMAccessCheck(providers.genericIamAccessEnabled, compoundExpression(roleChecks), [addReadable(restrictedFields)]),
    ),
  ];
};

const generateAuthOnRelationalModelQueryExpression = (
  roles: Array<RoleDefinition>,
  primaryFieldMap: RelationalPrimaryMapConfig,
  eligibility?: DynamicRoleEligibility,
): Array<Expression> => {
  const modelQueryExpression = new Array<Expression>();
  const primaryRoles = roles.filter((r) => primaryFieldMap.has(r.entity));
  if (primaryRoles.length > 0) {
    primaryRoles.forEach((role, idx) => {
      const { claim, field } = primaryFieldMap.get(role.entity);
      modelQueryExpression.push(
        ...guardDynamicRole(eligibility, role, [
          generateOwnerClaimExpression(role.claim!, `primaryRole${idx}`),
          iff(
            generateInvalidClaimsCondition(role.claim!, `primaryRole${idx}`),
            compoundExpression([
              generateOwnerMultiClaimExpression(role.claim!, `primaryRole${idx}`),
              generateOwnerClaimListExpression(role.claim!, `ownerClaimsList${idx}`),
              ifElse(
                and([
                  parens(not(ref(`util.isNull($ctx.${claim}.${field})`))),
                  parens(generateOwnerMatchCondition(`ctx.${claim}.${field}`, `primaryRole${idx}`, `ownerClaimsList${idx}`)),
                ]),
                compoundExpression([
                  set(ref(IS_AUTHORIZED_FLAG), bool(true)),
                  qref(methodCall(ref('ctx.stash.put'), str('authFilter'), nul())),
                ]),
                iff(
                  and([not(ref(IS_AUTHORIZED_FLAG)), methodCall(ref('util.isNull'), ref('ctx.stash.authFilter'))]),
                  compoundExpression([
                    qref(
                      methodCall(
                        claim === 'source' ? ref(`ctx.stash.connectionAttributes.put`) : ref(`ctx.${claim}.put`),
                        str(field),
                        ref(`primaryRole${idx}`),
                      ),
                    ),
                    set(ref(IS_AUTHORIZED_FLAG), bool(true)),
                  ]),
                ),
              ),
            ]),
          ),
        ]),
      );
    });
    return [iff(not(ref(IS_AUTHORIZED_FLAG)), compoundExpression(modelQueryExpression))];
  }
  return modelQueryExpression;
};

/**
 * In the event that an owner/group field is the same as a primary field we can validate against the args if provided
 * if the field is not in the args we include it in the KeyConditionExpression which is formed as a part of the query
 * when it is formed as a part of the query we can consider the request authorized
 */
const generateAuthOnModelQueryExpression = (
  roles: Array<RoleDefinition>,
  primaryFields: Array<string>,
  isIndexQuery = false,
  primaryKey: string | undefined = undefined,
  sortKeyFields: Array<string>,
  eligibility?: DynamicRoleEligibility,
): Array<Expression> => {
  const modelQueryExpression: Expression[] = new Array<Expression>();
  const primaryRoles = roles.filter((r) => primaryFields.includes(r.entity));
  if (primaryRoles.length > 0) {
    if (isIndexQuery) {
      primaryRoles.forEach((role, idx) => {
        const claims = role.claim!.split(IDENTITY_CLAIM_DELIMITER);
        const hasMultiClaims = claims.length > 1;
        modelQueryExpression.push(
          ...guardDynamicRole(eligibility, role, [
            generateOwnerClaimExpression(role.claim!, `${role.entity}Claim`),
            iff(
              generateInvalidClaimsCondition(role.claim!, `${role.entity}Claim`),
              compoundExpression([
                generateOwnerMultiClaimExpression(role.claim!, `${role.entity}Claim`),
                generateOwnerClaimListExpression(role.claim!, `ownerClaimsList${idx}`),
                iff(
                  methodCall(ref('util.isString'), ref(`${role.entity}Claim`)),
                  ifElse(
                    methodCall(ref('util.isList'), methodCall(ref('util.parseJson'), ref(`${role.entity}Claim`))),
                    set(ref(`${role.entity}Claim`), methodCall(ref('util.parseJson'), ref(`${role.entity}Claim`))),
                    set(ref(`${role.entity}Claim`), list([ref(`${role.entity}Claim`)])),
                  ),
                ),
                qref(methodCall(ref(`ownerClaimsList${idx}.addAll`), ref(`${role.entity}Claim`))),
                ifElse(
                  not(ref(`util.isNull($ctx.args.${role.entity})`)),
                  compoundExpression([
                    ifElse(
                      ref(`util.isString($ctx.args.${role.entity})`),
                      set(
                        ref(`${role.entity}Condition`),
                        parens(
                          or([
                            parens(equals(ref(`${role.entity}Claim`), ref(`ctx.args.${role.entity}`))),
                            // The caller's own composite claim was normalized into this list above.
                            methodCall(ref(`${role.entity}Claim.contains`), ref(`ctx.args.${role.entity}`)),
                            parens(
                              and([
                                not(methodCall(ref(`ctx.args.${role.entity}.contains`), str(IDENTITY_CLAIM_DELIMITER))),
                                methodCall(ref(`ownerClaimsList${idx}.contains`), ref(`ctx.args.${role.entity}`)),
                              ]),
                            ),
                          ]),
                        ),
                      ),
                      compoundExpression([
                        set(
                          ref(`${role.entity}Condition`),
                          parens(
                            or([
                              equals(
                                ref(`${role.entity}Claim`),
                                methodCall(ref('util.defaultIfNull'), raw(`$ctx.args.${role.entity}.get("eq")`), nul()),
                              ),
                              methodCall(
                                ref(`${role.entity}Claim.contains`),
                                methodCall(ref('util.defaultIfNull'), raw(`$ctx.args.${role.entity}.get("eq")`), nul()),
                              ),
                              parens(
                                and([
                                  not(methodCall(ref(`ctx.args.${role.entity}.get("eq").contains`), str(IDENTITY_CLAIM_DELIMITER))),
                                  methodCall(
                                    ref(`ownerClaimsList${idx}.contains`),
                                    methodCall(ref('util.defaultIfNull'), raw(`$ctx.args.${role.entity}.get("eq")`), nul()),
                                  ),
                                ]),
                              ),
                            ]),
                          ),
                        ),
                        iff(
                          not(ref(`${role.entity}Condition`)),
                          compoundExpression([
                            set(ref('entityValues'), raw('0')),
                            forEach(ref(`argEntity`), ref(`ctx.args.${role.entity}.get("eq")`), [
                              iff(
                                or([
                                  methodCall(ref(`${role.entity}Claim.contains`), ref('argEntity')),
                                  parens(
                                    and([
                                      not(methodCall(ref('argEntity.contains'), str(IDENTITY_CLAIM_DELIMITER))),
                                      methodCall(ref(`ownerClaimsList${idx}.contains`), ref('argEntity')),
                                    ]),
                                  ),
                                ]),
                                set(ref('entityValues'), raw('$entityValues + 1')),
                              ),
                            ]),
                            iff(
                              equals(ref('entityValues'), ref(`ctx.args.${role.entity}.get("eq").size()`)),
                              set(ref(`${role.entity}Condition`), bool(true)),
                            ),
                          ]),
                        ),
                      ]),
                    ),
                    iff(
                      ref(`${role.entity}Condition`),
                      compoundExpression([
                        set(ref(IS_AUTHORIZED_FLAG), bool(true)),
                        qref(methodCall(ref('ctx.stash.put'), str('authFilter'), nul())),
                      ]),
                    ),
                  ]),
                  hasMultiClaims
                    ? qref(methodCall(ref('primaryFieldMap.put'), str(role.entity), ref(`ownerClaimsList${idx}`)))
                    : qref(methodCall(ref('primaryFieldMap.put'), str(role.entity), ref(`${role.entity}Claim`))),
                ),
              ]),
            ),
          ]),
        );
      });
      modelQueryExpression.push(
        iff(
          and([
            not(ref(IS_AUTHORIZED_FLAG)),
            methodCall(ref('util.isNull'), ref('ctx.stash.authFilter')),
            not(ref('primaryFieldMap.isEmpty()')),
          ]),
          /**
           * The following code block is to handle the cases of dynamic claim field(owner/group)
           * being part of the index sort key field and is missing from the query input arguments.
           * If detected, the last item of the claim list will be added by default to the query condition with "eq".
           * This restricts the records of other users returned from the query in such scenario
           */
          compoundExpression([
            set(ref('sortKeyFields'), list(sortKeyFields.map((sk) => str(sk)))),
            forEach(ref('entry'), ref('primaryFieldMap.entrySet()'), [
              ifElse(
                methodCall(ref('sortKeyFields.contains'), ref('entry.key')),
                compoundExpression([
                  set(ref('entryVal'), ref('entry.value')),
                  set(ref('lastIdx'), ref('entryVal.size() - 1')),
                  set(ref('lastItem'), ref('entryVal.get($lastIdx)')),
                  qref(methodCall(ref('ctx.args.put'), ref('entry.key'), obj({ eq: ref('lastItem') }))),
                ]),
                qref(methodCall(ref('ctx.args.put'), ref('entry.key'), ref('entry.value'))),
              ),
              set(ref(IS_AUTHORIZED_FLAG), bool(true)),
            ]),
          ]),
        ),
      );
    } else {
      primaryRoles.forEach((role, idx) => {
        const claims = role.claim!.split(IDENTITY_CLAIM_DELIMITER);
        const hasMultiClaims = claims.length > 1;
        modelQueryExpression.push(
          ...guardDynamicRole(eligibility, role, [
            generateOwnerClaimExpression(role.claim!, `${role.entity}Claim`),
            iff(
              generateInvalidClaimsCondition(role.claim!, `${role.entity}Claim`),
              compoundExpression([
                generateOwnerMultiClaimExpression(role.claim!, `${role.entity}Claim`),
                generateOwnerClaimListExpression(role.claim!, `ownerClaimsList${idx}`),
                iff(
                  methodCall(ref('util.isString'), ref(`${role.entity}Claim`)),
                  ifElse(
                    methodCall(ref('util.isList'), methodCall(ref('util.parseJson'), ref(`${role.entity}Claim`))),
                    set(ref(`${role.entity}Claim`), methodCall(ref('util.parseJson'), ref(`${role.entity}Claim`))),
                    set(ref(`${role.entity}Claim`), list([ref(`${role.entity}Claim`)])),
                  ),
                ),
                qref(methodCall(ref(`ownerClaimsList${idx}.addAll`), ref(`${role.entity}Claim`))),
                ifElse(
                  not(ref(`util.isNull($ctx.args.${role.entity})`)),
                  compoundExpression([
                    ifElse(
                      ref(`util.isString($ctx.args.${role.entity})`),
                      set(
                        ref(`${role.entity}Condition`),
                        parens(
                          or([
                            parens(equals(ref(`${role.entity}Claim`), ref(`ctx.args.${role.entity}`))),
                            // The caller's own composite claim was normalized into this list above.
                            methodCall(ref(`${role.entity}Claim.contains`), ref(`ctx.args.${role.entity}`)),
                            parens(
                              and([
                                not(methodCall(ref(`ctx.args.${role.entity}.contains`), str(IDENTITY_CLAIM_DELIMITER))),
                                methodCall(ref(`ownerClaimsList${idx}.contains`), ref(`ctx.args.${role.entity}`)),
                              ]),
                            ),
                          ]),
                        ),
                      ),
                      // this type is mainly applied on list queries with primaryKeys therefore we can use the get "eq" key
                      // to check if the dynamic role condition is met
                      compoundExpression([
                        set(
                          ref(`${role.entity}Condition`),
                          parens(
                            or([
                              equals(
                                ref(`${role.entity}Claim`),
                                methodCall(ref('util.defaultIfNull'), raw(`$ctx.args.${role.entity}.get("eq")`), nul()),
                              ),
                              methodCall(
                                ref(`${role.entity}Claim.contains`),
                                methodCall(ref('util.defaultIfNull'), raw(`$ctx.args.${role.entity}.get("eq")`), nul()),
                              ),
                              parens(
                                and([
                                  not(methodCall(ref(`ctx.args.${role.entity}.get("eq").contains`), str(IDENTITY_CLAIM_DELIMITER))),
                                  methodCall(
                                    ref(`ownerClaimsList${idx}.contains`),
                                    methodCall(ref('util.defaultIfNull'), raw(`$ctx.args.${role.entity}.get("eq")`), nul()),
                                  ),
                                ]),
                              ),
                            ]),
                          ),
                        ),
                        iff(
                          not(ref(`${role.entity}Condition`)),
                          compoundExpression([
                            set(ref('entityValues'), raw('0')),
                            forEach(ref(`argEntity`), ref(`ctx.args.${role.entity}.get("eq")`), [
                              iff(
                                or([
                                  methodCall(ref(`${role.entity}Claim.contains`), ref('argEntity')),
                                  parens(
                                    and([
                                      not(methodCall(ref('argEntity.contains'), str(IDENTITY_CLAIM_DELIMITER))),
                                      methodCall(ref(`ownerClaimsList${idx}.contains`), ref('argEntity')),
                                    ]),
                                  ),
                                ]),
                                set(ref('entityValues'), raw('$entityValues + 1')),
                              ),
                            ]),
                            iff(
                              equals(ref('entityValues'), ref(`ctx.args.${role.entity}.get("eq").size()`)),
                              set(ref(`${role.entity}Condition`), bool(true)),
                            ),
                          ]),
                        ),
                      ]),
                    ),
                    iff(
                      ref(`${role.entity}Condition`),
                      compoundExpression([
                        set(ref(IS_AUTHORIZED_FLAG), bool(true)),
                        qref(methodCall(ref('ctx.stash.put'), str('authFilter'), nul())),
                      ]),
                    ),
                  ]),
                  hasMultiClaims
                    ? qref(methodCall(ref('primaryFieldMap.put'), str(role.entity), ref(`ownerClaimsList${idx}`)))
                    : qref(methodCall(ref('primaryFieldMap.put'), str(role.entity), ref(`${role.entity}Claim`))),
                ),
              ]),
            ),
          ]),
        );
      });
      modelQueryExpression.push(
        // if no args where provided to the listX operation
        // @model will create a scan operation we add these primary fields in the auth filter
        iff(
          and([not(ref(IS_AUTHORIZED_FLAG)), not(ref('primaryFieldMap.isEmpty()'))]),
          ifElse(
            methodCall(ref('util.isNull'), ref(`ctx.args.${primaryKey}`)),
            compoundExpression([
              set(ref('authFilter'), methodCall(ref('util.defaultIfNull'), ref('ctx.stash.get("authFilter").get("or")'), list([]))),
              forEach(ref('entry'), ref('primaryFieldMap.entrySet()'), [
                // we are using the filter map so we can test this assignment in mock
                set(ref('filterMap'), obj({})),
                ifElse(
                  methodCall(ref('util.isList'), ref('entry.value')),
                  qref(methodCall(ref('filterMap.put'), ref('entry.key'), raw('{ "in": $entry.value }'))),
                  qref(methodCall(ref('filterMap.put'), ref('entry.key'), raw('{ "eq": $entry.value }'))),
                ),
                qref(methodCall(ref('authFilter.add'), ref('filterMap'))),
              ]),
              qref(methodCall(ref('ctx.stash.put'), str('authFilter'), raw('{ "or": $authFilter }'))),
            ]),
            // if auth filter is null, the partition key is provided in the args, and there is still values in the field map then we are
            // dealing with sort keys we need to append the sort keys to the model query expression
            iff(
              methodCall(ref('util.isNull'), ref('ctx.stash.authFilter')),
              compoundExpression([
                set(ref('modelQueryExpression'), ref('ctx.stash.modelQueryExpression')),
                forEach(ref('entry'), ref('primaryFieldMap.entrySet()'), [
                  set(ref('modelQueryExpression.expression'), str('${modelQueryExpression.expression} AND #${entry.key} = :${entry.key}')),
                  qref(ref('modelQueryExpression.expressionNames.put("#${entry.key}", $entry.key)')),
                  ifElse(
                    methodCall(ref('util.isList'), ref('entry.value')),
                    compoundExpression([
                      set(ref('lastClaim'), raw('$entry.value.size() - 1')),
                      qref(
                        ref(
                          'modelQueryExpression.expressionValues.put(":${entry.key}", $util.dynamodb.toDynamoDB($entry.value[$lastClaim]))',
                        ),
                      ),
                    ]),
                    qref(ref('modelQueryExpression.expressionValues.put(":${entry.key}", $util.dynamodb.toDynamoDB($entry.value))')),
                  ),
                ]),
                qref(methodCall(ref('ctx.stash.put'), str('modelQueryExpression'), ref('modelQueryExpression'))),
                set(ref(IS_AUTHORIZED_FLAG), bool(true)),
              ]),
            ),
          ),
        ),
      );
    }
    return modelQueryExpression;
  }
  return [];
};

const generateAuthFilter = (
  roles: Array<RoleDefinition>,
  fields: ReadonlyArray<FieldDefinitionNode>,
  eligibility?: DynamicRoleEligibility,
): Array<Expression> => {
  const authCollectionExp = new Array<Expression>();
  const groupMap = new Map<string, Array<RoleDefinition>>();
  const groupContainsExpression = new Array<Expression>();
  if (!(roles.length > 0)) return [];
  /**
   * if ownerField is a concatenated string (ie. "sub::username")
   * ownerField: { eq: "sub::username"}
   * if ownerField is string
   * ownerField: { eq: "cognito:owner" }
   * if ownerField is a List
   * ownerField: { contains: "cognito:owner"}
   *
   * if groupsField is a string
   * groupsField: { in: "cognito:groups" }
   * if groupsField is a list
   * we create contains expression for each cognito group
   *  */
  roles.forEach((role, idx) => {
    const entityIsList = fieldIsList(fields, role.entity);
    // the expressions this role adds, so they can be guarded by the role's eligibility flag below
    const roleStart = authCollectionExp.length;
    if (role.strategy === 'owner') {
      const claims = role.claim!.split(IDENTITY_CLAIM_DELIMITER);
      const hasMultiClaims = claims.length > 1;
      const ownerCondition = entityIsList ? 'contains' : 'eq';

      if (hasMultiClaims) {
        authCollectionExp.push(
          ...[
            generateOwnerClaimExpression(role.claim!, `ownerClaim${idx}`),
            iff(
              generateInvalidClaimsCondition(role.claim!, `ownerClaim${idx}`),
              compoundExpression([
                generateOwnerMultiClaimExpression(role.claim!, `ownerClaim${idx}`),
                iff(
                  not(methodCall(ref('util.isNull'), ref(`ownerClaim${idx}`))),
                  qref(methodCall(ref('authFilter.add'), raw(`{"${role.entity}": { "${ownerCondition}": $ownerClaim${idx} }}`))),
                ),
              ]),
            ),
          ],
        );

        claims.forEach((claim, secIdx) => {
          authCollectionExp.push(
            ...[
              set(ref(`role${idx}_${secIdx}`), getOwnerClaim(claim)),
              iff(
                and([
                  not(methodCall(ref('util.isNull'), ref(`role${idx}_${secIdx}`))),
                  not(methodCall(ref(`role${idx}_${secIdx}.contains`), str(IDENTITY_CLAIM_DELIMITER))),
                ]),
                qref(methodCall(ref('authFilter.add'), raw(`{"${role.entity}": { "${ownerCondition}": $role${idx}_${secIdx} }}`))),
              ),
            ],
          );
        });
      } else {
        authCollectionExp.push(
          ...[
            set(ref(`role${idx}`), getOwnerClaim(role.claim!)),
            iff(
              not(methodCall(ref('util.isNull'), ref(`role${idx}`))),
              qref(methodCall(ref('authFilter.add'), raw(`{"${role.entity}": { "${ownerCondition}": $role${idx} }}`))),
            ),
          ],
        );
      }
    } else if (role.strategy === 'groups') {
      // for fields where the group is a list and the token is a list we must add every group in the claim
      if (entityIsList) {
        if (groupMap.has(role.claim!)) {
          groupMap.get(role.claim).push(role);
        } else {
          groupMap.set(role.claim!, [role]);
        }
      } else {
        authCollectionExp.push(
          ...[
            set(ref(`role${idx}`), getIdentityClaimExp(str(role.claim!), list([]))),
            iff(
              methodCall(ref('util.isString'), ref(`role${idx}`)),
              ifElse(
                methodCall(ref('util.isList'), methodCall(ref('util.parseJson'), ref(`role${idx}`))),
                set(ref(`role${idx}`), methodCall(ref('util.parseJson'), ref(`role${idx}`))),
                set(ref(`role${idx}`), list([ref(`role${idx}`)])),
              ),
            ),
            iff(
              not(methodCall(ref(`role${idx}.isEmpty`))),
              qref(methodCall(ref('authFilter.add'), raw(`{ "${role.entity}": { "in": $role${idx} } }`))),
            ),
          ],
        );
      }
    }
    authCollectionExp.push(...guardDynamicRole(eligibility, role, authCollectionExp.splice(roleStart)));
  });
  groupMap.forEach((roleList, groupClaim) => {
    groupContainsExpression.push(
      forEach(
        ref('group'),
        ref(`util.defaultIfNull($ctx.identity.claims.get("${groupClaim}"), [])`),
        roleList.flatMap((role) =>
          guardDynamicRole(eligibility, role, [
            iff(
              not(methodCall(ref('group.isEmpty'))),
              qref(methodCall(ref('authFilter.add'), raw(`{"${role.entity}": { "contains": $group }}`))),
            ),
          ]),
        ),
      ),
    );
  });
  return [
    iff(
      not(ref(IS_AUTHORIZED_FLAG)),
      compoundExpression([
        set(ref('authFilter'), list([])),
        ...authCollectionExp,
        ...groupContainsExpression,
        iff(
          not(methodCall(ref('authFilter.isEmpty'))),
          qref(methodCall(ref('ctx.stash.put'), str('authFilter'), raw('{ "or": $authFilter }'))),
        ),
      ]),
    ),
  ];
};

/**
 * Generates the auth filter for the queries
 */
export const generateAuthExpressionForQueries = (
  ctx: TransformerContextProvider,
  providers: ConfiguredAuthProviders,
  roles: Array<RoleDefinition>,
  fields: ReadonlyArray<FieldDefinitionNode>,
  def: ObjectTypeDefinitionNode,
  indexName: string | undefined = undefined,
  restrictedFields: ReadonlyArray<string> = [],
): string => {
  const { cognitoStaticRoles, cognitoDynamicRoles, oidcStaticRoles, oidcDynamicRoles, apiKeyRoles, iamRoles, lambdaRoles } =
    splitRoles(roles);
  const isIndexQuery = !!indexName;
  const { keySchema, primaryKey } = getKeySchemaAndPartitionKey(ctx, def, indexName);
  const primaryFields = keySchema.map((att) => att.attributeName);
  const sortKeyFields = keySchema.filter((att) => att.keyType === 'RANGE').map((att) => att.attributeName);
  const getNonPrimaryFieldRoles = (rolesToFilter: RoleDefinition[]): RoleDefinition[] =>
    rolesToFilter.filter((role) => !primaryFields.includes(role.entity));
  // field-level read rules also apply to the fields a caller references in `filter` and in the key condition arguments
  const totalAuthExpressions: Array<Expression> = [
    setHasAuthExpression,
    set(ref(IS_AUTHORIZED_FLAG), bool(false)),
    set(ref('primaryFieldMap'), obj({})),
    ...(restrictedFields.length > 0 ? [set(ref(READABLE_FIELDS), list([]))] : []),
    ...generateReferencedFieldsExpression(restrictedFields, primaryFields),
  ];
  totalAuthExpressions.push(...generateNonUserPoolExpressions(providers, apiKeyRoles, lambdaRoles, iamRoles, restrictedFields));
  const userPoolExpressions = (staticRoles: Array<RoleDefinition>, dynamicRoles: Array<RoleDefinition>): Array<Expression> => {
    const { expressions: eligibilityExpressions, eligibility } = generateDynamicRoleEligibility(dynamicRoles, restrictedFields);
    return [
      ...generateStaticRoleExpression(staticRoles, restrictedFields),
      ...generateDeniedFieldsExpression(restrictedFields),
      ...eligibilityExpressions,
      ...generateAuthFilter(getNonPrimaryFieldRoles(dynamicRoles), fields, eligibility),
      ...generateAuthOnModelQueryExpression(dynamicRoles, primaryFields, isIndexQuery, primaryKey, sortKeyFields, eligibility),
    ];
  };
  if (providers.hasUserPools) {
    totalAuthExpressions.push(
      iff(
        equals(ref('util.authType()'), str(COGNITO_AUTH_TYPE)),
        compoundExpression(userPoolExpressions(cognitoStaticRoles, cognitoDynamicRoles)),
      ),
    );
  }
  if (providers.hasOIDC) {
    totalAuthExpressions.push(
      iff(equals(ref('util.authType()'), str(OIDC_AUTH_TYPE)), compoundExpression(userPoolExpressions(oidcStaticRoles, oidcDynamicRoles))),
    );
  }
  totalAuthExpressions.push(
    iff(and([not(ref(IS_AUTHORIZED_FLAG)), methodCall(ref('util.isNull'), ref('ctx.stash.authFilter'))]), ref('util.unauthorized()')),
  );
  return printBlock('Authorization Steps')(compoundExpression([...totalAuthExpressions, emptyPayload]));
};

/**
 * Api key, lambda and IAM authorization, with the restricted fields each matched role can read. These auth types have no
 * dynamic roles, so a request that references a restricted field the role cannot read is rejected.
 */
export const generateNonUserPoolExpressions = (
  providers: ConfiguredAuthProviders,
  apiKeyRoles: Array<RoleDefinition>,
  lambdaRoles: Array<RoleDefinition>,
  iamRoles: Array<RoleDefinition>,
  restrictedFields: ReadonlyArray<string>,
): Array<Expression> => {
  const expressions: Array<Expression> = [];
  if (providers.hasApiKey) {
    expressions.push(
      apiKeyExpression(apiKeyRoles),
      ...generateSingleRoleReadableExpression(API_KEY_AUTH_TYPE, apiKeyRoles, restrictedFields),
    );
  }
  if (providers.hasLambda) {
    expressions.push(
      lambdaExpression(lambdaRoles),
      ...generateSingleRoleReadableExpression(LAMBDA_AUTH_TYPE, lambdaRoles, restrictedFields),
    );
  }
  if (providers.hasIAM) {
    expressions.push(
      iamExpression({
        roles: iamRoles,
        adminRolesEnabled: providers.hasAdminRolesEnabled,
        hasIdentityPoolId: providers.hasIdentityPoolId,
        genericIamAccessEnabled: providers.genericIamAccessEnabled,
      }),
      ...generateIamReadableExpression(iamRoles, restrictedFields, providers),
    );
  }
  if (expressions.length > 0) {
    // for a user pool / OIDC caller nothing is readable and nothing authorized yet here; its own block recomputes this
    expressions.push(...generateDeniedFieldsExpression(restrictedFields));
  }
  return expressions;
};

const getKeySchemaAndPartitionKey = (
  ctx: TransformerContextProvider,
  def: ObjectTypeDefinitionNode,
  indexName: string | undefined = undefined,
): {
  keySchema: any;
  primaryKey: any;
} => {
  let keySchema: any;
  let partitionKey: string;
  const table = getTable(ctx, def);
  try {
    if (indexName) {
      /* eslint-disable @typescript-eslint/no-explicit-any */
      keySchema = getKeySchema(table, indexName);
      /* eslint-enable */
    } else {
      /* eslint-disable @typescript-eslint/no-explicit-any */
      keySchema = table.keySchema;
      partitionKey = getPartitionKey(table.keySchema);
      /* eslint-enable */
    }
  } catch (err) {
    throw new InvalidDirectiveError(`Could not fetch keySchema for ${def.name.value}.`);
  }
  return {
    keySchema,
    primaryKey: partitionKey,
  };
};

/**
 * The key attributes of a connection field. An index based @hasMany gives the index key schema, where a composite sort key
 * is one attribute. A fields based @hasMany gives each primary key field, so a sort key of more than one field is added
 * as the composite attribute the connection's key condition argument is named after.
 */
const relationalKeyAttributes = (keys: Array<string>): Array<string> => {
  const separator = ModelResourceIDs.ModelCompositeKeySeparator();
  return keys.length > 2 && !keys.some((key) => key.includes(separator)) ? [...keys, keys.slice(1).join(separator)] : keys;
};

/**
 * Generates auth filters for relational queries
 */
export const generateAuthExpressionForRelationQuery = (
  ctx: TransformerContextProvider,
  def: ObjectTypeDefinitionNode,
  field: FieldDefinitionNode,
  relatedModelObject: ObjectTypeDefinitionNode,
  providers: ConfiguredAuthProviders,
  roles: Array<RoleDefinition>,
  fields: ReadonlyArray<FieldDefinitionNode>,
  restrictedFields: ReadonlyArray<string> = [],
): string => {
  const { cognitoStaticRoles, cognitoDynamicRoles, oidcStaticRoles, oidcDynamicRoles, apiKeyRoles, iamRoles, lambdaRoles } =
    splitRoles(roles);
  const primaryFieldMap = getRelationalPrimaryMap(ctx, def, field, relatedModelObject);
  const getNonPrimaryFieldRoles = (rolesToFilter: RoleDefinition[]): RoleDefinition[] =>
    rolesToFilter.filter((role) => !primaryFieldMap.has(role.entity));
  const totalAuthExpressions: Array<Expression> = [
    setHasAuthExpression,
    set(ref(IS_AUTHORIZED_FLAG), bool(false)),
    ...(restrictedFields.length > 0 ? [set(ref(READABLE_FIELDS), list([]))] : []),
    // field-level read rules also apply to the fields a caller references in the connection's `filter` and key condition
    // arguments. With an index / fields based @hasMany the primary field map keys are the key attributes of the related
    // table, whose sort key is exposed as a key condition argument of the connection field.
    ...generateReferencedFieldsExpression(restrictedFields, relationalKeyAttributes([...primaryFieldMap.keys()])),
  ];
  totalAuthExpressions.push(...generateNonUserPoolExpressions(providers, apiKeyRoles, lambdaRoles, iamRoles, restrictedFields));
  const userPoolExpressions = (staticRoles: Array<RoleDefinition>, dynamicRoles: Array<RoleDefinition>): Array<Expression> => {
    const { expressions: eligibilityExpressions, eligibility } = generateDynamicRoleEligibility(dynamicRoles, restrictedFields);
    return [
      ...generateStaticRoleExpression(staticRoles, restrictedFields),
      ...generateDeniedFieldsExpression(restrictedFields),
      ...eligibilityExpressions,
      ...generateAuthFilter(getNonPrimaryFieldRoles(dynamicRoles), fields, eligibility),
      ...generateAuthOnRelationalModelQueryExpression(dynamicRoles, primaryFieldMap, eligibility),
    ];
  };
  if (providers.hasUserPools) {
    totalAuthExpressions.push(
      iff(
        equals(ref('util.authType()'), str(COGNITO_AUTH_TYPE)),
        compoundExpression(userPoolExpressions(cognitoStaticRoles, cognitoDynamicRoles)),
      ),
    );
  }
  if (providers.hasOIDC) {
    totalAuthExpressions.push(
      iff(equals(ref('util.authType()'), str(OIDC_AUTH_TYPE)), compoundExpression(userPoolExpressions(oidcStaticRoles, oidcDynamicRoles))),
    );
  }
  totalAuthExpressions.push(
    iff(and([not(ref(IS_AUTHORIZED_FLAG)), methodCall(ref('util.isNull'), ref('ctx.stash.authFilter'))]), ref('util.unauthorized()')),
  );
  return printBlock('Authorization Steps')(compoundExpression([...totalAuthExpressions, emptyPayload]));
};
