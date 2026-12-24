import { FieldDefinitionNode } from 'graphql';
import {
  compoundExpression,
  Expression,
  obj,
  printBlock,
  and,
  equals,
  notEquals,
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
} from 'graphql-mapping-template';
import {
  COGNITO_AUTH_TYPE,
  OIDC_AUTH_TYPE,
  LAMBDA_AUTH_TYPE,
  RoleDefinition,
  splitRoles,
  ConfiguredAuthProviders,
  IS_AUTHORIZED_FLAG,
  fieldIsList,
  API_KEY_AUTH_TYPE,
  IAM_AUTH_TYPE,
  READABLE_FIELDS,
} from '../../../utils';
import { setHasAuthExpression } from '../../common';
import {
  getIdentityClaimExp,
  emptyPayload,
  iamCheck,
  iamAdminRoleCheckExpression,
  generateOwnerClaimExpression,
  generateOwnerClaimListExpression,
  generateOwnerMultiClaimExpression,
  generateInvalidClaimsCondition,
  generateIAMAccessCheck,
} from './helpers';
import {
  DynamicRoleEligibility,
  REFERENCED_FIELDS,
  generateDeniedFieldsExpression,
  generateDynamicRoleEligibility,
  generateIamReadableExpression,
  generateReferencedFieldsExpression,
  generateSingleRoleReadableExpression,
  generateStaticReadableExpression,
  guardDynamicRole,
} from './query';

const allowedAggFieldsList = 'allowedAggFields';
const aggFieldsFilterMap = 'aggFieldsFilterMap';
const totalFields = 'totalFields';

const apiKeyExpression = (roles: Array<RoleDefinition>): Expression => {
  const expression = Array<Expression>();
  if (roles.length === 0) {
    expression.push(ref('util.unauthorized()'));
  } else if (roles[0].allowedFields) {
    expression.push(
      set(ref(IS_AUTHORIZED_FLAG), bool(true)),
      qref(methodCall(ref(`${allowedAggFieldsList}.addAll`), raw(JSON.stringify(roles[0].allowedFields)))),
    );
  } else {
    expression.push(set(ref(IS_AUTHORIZED_FLAG), bool(true)), set(ref(allowedAggFieldsList), ref(totalFields)));
  }
  return iff(equals(ref('util.authType()'), str(API_KEY_AUTH_TYPE)), compoundExpression(expression));
};

const lambdaExpression = (roles: Array<RoleDefinition>): Expression => {
  const expression = Array<Expression>();
  if (roles.length === 0) {
    expression.push(ref('util.unauthorized()'));
  } else if (roles[0].allowedFields) {
    expression.push(
      set(ref(IS_AUTHORIZED_FLAG), bool(true)),
      qref(methodCall(ref(`${allowedAggFieldsList}.addAll`), raw(JSON.stringify(roles[0].allowedFields)))),
    );
  } else {
    expression.push(set(ref(IS_AUTHORIZED_FLAG), bool(true)), set(ref(allowedAggFieldsList), ref(totalFields)));
  }
  return iff(equals(ref('util.authType()'), str(LAMBDA_AUTH_TYPE)), compoundExpression(expression));
};

const iamExpression = (
  roles: Array<RoleDefinition>,
  hasAdminRolesEnabled = false,
  hasIdentityPoolId: boolean,
  genericIamAccessEnabled: boolean,
): Expression => {
  const expression = new Array<Expression>();
  // allow if using an admin role
  if (hasAdminRolesEnabled) {
    const adminCheckExpression = compoundExpression([
      set(ref(allowedAggFieldsList), ref(totalFields)),
      qref(methodCall(ref('ctx.stash.put'), str(allowedAggFieldsList), ref(allowedAggFieldsList))),
    ]);
    expression.push(iamAdminRoleCheckExpression(undefined, adminCheckExpression));
  }
  if (roles.length === 0) {
    expression.push(ref('util.unauthorized()'));
  } else {
    roles.forEach((role) => {
      const exp: Expression[] = [set(ref(IS_AUTHORIZED_FLAG), bool(true))];
      if (role.allowedFields) {
        exp.push(qref(methodCall(ref(`${allowedAggFieldsList}.addAll`), raw(JSON.stringify(role.allowedFields)))));
      } else {
        exp.push(set(ref(allowedAggFieldsList), ref(totalFields)));
      }
      expression.push(iff(not(ref(IS_AUTHORIZED_FLAG)), iamCheck(role.claim!, compoundExpression(exp), hasIdentityPoolId)));
    });
  }

  return iff(
    equals(ref('util.authType()'), str(IAM_AUTH_TYPE)),
    generateIAMAccessCheck(genericIamAccessEnabled, compoundExpression(expression)),
  );
};

const generateStaticRoleExpression = (roles: Array<RoleDefinition>): Array<Expression> => {
  const staticRoleExpression: Array<Expression> = [];
  const privateRoleIdx = roles.findIndex((r) => r.strategy === 'private');
  if (privateRoleIdx > -1) {
    if (roles[privateRoleIdx].allowedFields) {
      staticRoleExpression.push(
        qref(methodCall(ref(`${allowedAggFieldsList}.addAll`), raw(JSON.stringify(roles[privateRoleIdx].allowedFields)))),
      );
    } else {
      staticRoleExpression.push(set(ref(allowedAggFieldsList), ref(totalFields)));
    }
    staticRoleExpression.push(set(ref(IS_AUTHORIZED_FLAG), bool(true)));
    roles.splice(privateRoleIdx, 1);
  }
  if (roles.length > 0) {
    staticRoleExpression.push(
      iff(
        not(ref(IS_AUTHORIZED_FLAG)),
        compoundExpression([
          set(
            ref('staticGroupRoles'),
            raw(
              JSON.stringify(
                roles.map((r) => ({ claim: r.claim, entity: r.entity, ...(r.allowedFields ? { allowedFields: r.allowedFields } : {}) })),
              ),
            ),
          ),
          forEach(ref('groupRole'), ref('staticGroupRoles'), [
            set(ref('groupsInToken'), getIdentityClaimExp(ref('groupRole.claim'), list([]))),
            iff(
              methodCall(ref('groupsInToken.contains'), ref('groupRole.entity')),
              compoundExpression([
                set(ref(IS_AUTHORIZED_FLAG), bool(true)),
                ifElse(
                  methodCall(ref('util.isNull'), ref('groupRole.allowedFields')),
                  compoundExpression([set(ref(allowedAggFieldsList), ref(totalFields)), raw('#break')]),
                  qref(methodCall(ref(`${allowedAggFieldsList}.addAll`), ref('groupRole.allowedFields'))),
                ),
              ]),
            ),
          ]),
        ]),
      ),
    );
  }
  return staticRoleExpression;
};

const generateAuthFilter = (
  roles: Array<RoleDefinition>,
  fields: ReadonlyArray<FieldDefinitionNode>,
  allowedAggFields: Array<string>,
  eligibility?: DynamicRoleEligibility,
): Array<Expression> => {
  const filterExpression = new Array<Expression>();
  const aggFieldMap: Record<string, Array<string>> = {};
  if (!(roles.length > 0)) return [];
  /**
   * for opensearch
   * we create a terms_set where the field (role.entity) has to match at least element in the terms
   * if the field is a list it will look for a subset of elements in the list which should exist in the terms list
   *  */
  // dynamically construct the auth filter conditions
  const authFilterConditionsRefName = 'authFilterConditions';
  filterExpression.push(set(ref(authFilterConditionsRefName), list([])));
  roles.forEach((role, idx) => {
    // for the terms search it's best to go by keyword for non list dynamic auth fields
    const entityIsList = fieldIsList(fields, role.entity);
    const roleKey = entityIsList ? role.entity : `${role.entity}.keyword`;
    if (role.strategy === 'owner') {
      filterExpression.push(
        generateOwnerClaimExpression(role.claim!, `ownerClaim${idx}`),
        iff(
          generateInvalidClaimsCondition(role.claim!, `ownerClaim${idx}`),
          compoundExpression([
            generateOwnerMultiClaimExpression(role.claim!, `ownerClaim${idx}`),
            generateOwnerClaimListExpression(role.claim!, `ownerClaimsList${idx}`),
            qref(methodCall(ref(`ownerClaimsList${idx}.add`), ref(`ownerClaim${idx}`))),
            set(
              ref(`owner${idx}`),
              obj({
                terms_set: obj({
                  [roleKey]: obj({
                    terms: ref(`ownerClaimsList${idx}`),
                    minimum_should_match_script: obj({ source: str('1') }),
                  }),
                }),
              }),
            ),
            ...guardDynamicRole(eligibility, role, [qref(methodCall(ref(`${authFilterConditionsRefName}.add`), ref(`owner${idx}`)))]),
          ]),
        ),
      );

      if (role.allowedFields) {
        role.allowedFields.forEach((field) => {
          if (!allowedAggFields.includes(field)) {
            aggFieldMap[field] = [...(aggFieldMap[field] ?? []), `$owner${idx}`];
          }
        });
      }
    } else if (role.strategy === 'groups') {
      filterExpression.push(
        set(ref(`groupClaim${idx}`), getIdentityClaimExp(str(role.claim!), list([]))),
        iff(
          not(raw(`$groupClaim${idx}.isEmpty()`)),
          compoundExpression([
            set(
              ref(`group${idx}`),
              obj({
                terms_set: obj({
                  [roleKey]: obj({
                    terms: ref(`groupClaim${idx}`),
                    minimum_should_match_script: obj({ source: str('1') }),
                  }),
                }),
              }),
            ),
            ...guardDynamicRole(eligibility, role, [qref(methodCall(ref(`${authFilterConditionsRefName}.add`), ref(`group${idx}`)))]),
          ]),
        ),
      );

      if (role.allowedFields) {
        role.allowedFields.forEach((field) => {
          if (!allowedAggFields.includes(field)) {
            aggFieldMap[field] = [...(aggFieldMap[field] ?? []), `$group${idx}`];
          }
        });
      }
    }
  });
  filterExpression.push(
    iff(
      and([not(ref(IS_AUTHORIZED_FLAG)), not(raw(`$${authFilterConditionsRefName}.isEmpty()`))]),
      qref(methodCall(ref('ctx.stash.put'), str('authFilter'), obj({ bool: obj({ should: ref(authFilterConditionsRefName) }) }))),
    ),
  );
  if (Object.keys(aggFieldMap).length > 0) {
    filterExpression.push(
      iff(
        notEquals(ref(`${allowedAggFieldsList}.size()`), ref(`${totalFields}.size()`)),
        // regex is there so we can remove the quotes from the array values in VTL as they contain objects
        // ex. "$owner0" to $owner0
        qref(methodCall(ref('ctx.stash.put'), str(aggFieldsFilterMap), raw(JSON.stringify(aggFieldMap).replace(/"\$(.*?)"/g, '$$$1')))),
      ),
    );
  }
  return filterExpression;
};

/**
 * Adds the restricted fields named in the `sort` argument to `$referencedRestrictedFields`. The search response `nextToken`
 * carries the sort values of the last result, so sorting on a field reveals its value like filtering on it does.
 */
const generateReferencedSortFieldsExpression = (restrictedFields: ReadonlyArray<string>): Array<Expression> => {
  if (restrictedFields.length === 0) {
    return [];
  }
  return [
    iff(
      not(methodCall(ref('util.isNullOrEmpty'), ref('ctx.args.sort'))),
      compoundExpression([
        set(ref('restrictedSortFields'), raw(JSON.stringify(restrictedFields))),
        forEach(ref('sortItem'), ref('ctx.args.sort'), [
          iff(
            and([
              not(methodCall(ref('util.isNullOrEmpty'), ref('sortItem.field'))),
              methodCall(ref('restrictedSortFields.contains'), ref('sortItem.field')),
            ]),
            qref(methodCall(ref(`${REFERENCED_FIELDS}.add`), ref('sortItem.field'))),
          ),
        ]),
      ]),
    ),
  ];
};

/**
 * creates the auth expression for searchable
 * - handles object level search query
 * - creates field auth expression for aggregation query
 * - applies field-level read rules to the fields named in `filter` and `sort` (see `generateAuthExpressionForQueries`)
 */
export const generateAuthExpressionForSearchQueries = (
  providers: ConfiguredAuthProviders,
  roles: Array<RoleDefinition>,
  fields: ReadonlyArray<FieldDefinitionNode>,
  allowedAggFields: Array<string>,
  restrictedFields: ReadonlyArray<string> = [],
): string => {
  const { cognitoStaticRoles, cognitoDynamicRoles, oidcStaticRoles, oidcDynamicRoles, apiKeyRoles, iamRoles, lambdaRoles } =
    splitRoles(roles);
  // search roles carry their read access in `allowedFields` (null when the role reads every field); copies keep the shared
  // role definitions unchanged
  const withReadable = (rolesToMap: Array<RoleDefinition>): Array<RoleDefinition> =>
    rolesToMap.map((role) => ({ ...role, readableFields: role.allowedFields ?? [...restrictedFields] }));
  const totalAuthExpressions: Array<Expression> = [
    setHasAuthExpression,
    set(ref(IS_AUTHORIZED_FLAG), bool(false)),
    set(ref(totalFields), raw(JSON.stringify(fields.map((f) => f.name.value)))),
    set(ref(allowedAggFieldsList), raw(JSON.stringify(allowedAggFields))),
    ...(restrictedFields.length > 0 ? [set(ref(READABLE_FIELDS), list([]))] : []),
    ...generateReferencedFieldsExpression(restrictedFields),
    ...generateReferencedSortFieldsExpression(restrictedFields),
  ];
  const nonUserPoolExpressions: Array<Expression> = [];
  if (providers.hasApiKey) {
    nonUserPoolExpressions.push(
      apiKeyExpression(apiKeyRoles),
      ...generateSingleRoleReadableExpression(API_KEY_AUTH_TYPE, withReadable(apiKeyRoles), restrictedFields),
    );
  }
  if (providers.hasLambda) {
    nonUserPoolExpressions.push(
      lambdaExpression(lambdaRoles),
      ...generateSingleRoleReadableExpression(LAMBDA_AUTH_TYPE, withReadable(lambdaRoles), restrictedFields),
    );
  }
  if (providers.hasIAM) {
    nonUserPoolExpressions.push(
      iamExpression(iamRoles, providers.hasAdminRolesEnabled, providers.hasIdentityPoolId, providers.genericIamAccessEnabled),
      ...generateIamReadableExpression(withReadable(iamRoles), restrictedFields, providers),
    );
  }
  if (nonUserPoolExpressions.length > 0) {
    totalAuthExpressions.push(...nonUserPoolExpressions, ...generateDeniedFieldsExpression(restrictedFields));
  }
  const userPoolExpressions = (staticRoles: Array<RoleDefinition>, dynamicRoles: Array<RoleDefinition>): Array<Expression> => {
    // the readable set visits every matched static role; `generateStaticRoleExpression` stops at the first group that widens
    // `allowedAggFields` to every field, which is right for aggregations but not for the readable union
    const readableStaticRoles = withReadable(staticRoles);
    const readableDynamicRoles = withReadable(dynamicRoles);
    const { expressions: eligibilityExpressions, eligibility } = generateDynamicRoleEligibility(readableDynamicRoles, restrictedFields);
    return [
      ...generateStaticRoleExpression(staticRoles),
      ...generateStaticReadableExpression(readableStaticRoles, restrictedFields),
      ...generateDeniedFieldsExpression(restrictedFields),
      ...eligibilityExpressions,
      ...generateAuthFilter(dynamicRoles, fields, allowedAggFields, (role) =>
        eligibility(readableDynamicRoles[dynamicRoles.indexOf(role)]),
      ),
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
    qref(methodCall(ref('ctx.stash.put'), str(allowedAggFieldsList), ref(allowedAggFieldsList))),
    iff(and([not(ref(IS_AUTHORIZED_FLAG)), methodCall(ref('util.isNull'), ref('ctx.stash.authFilter'))]), ref('util.unauthorized()')),
  );
  return printBlock('Authorization Steps')(compoundExpression([...totalAuthExpressions, emptyPayload]));
};
