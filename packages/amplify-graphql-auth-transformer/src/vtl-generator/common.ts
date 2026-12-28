import { and, bool, equals, Expression, methodCall, notEquals, or, parens, qref, raw, ref, str } from 'graphql-mapping-template';
import { IAM_AUTH_TYPE } from '../utils';

// note in the resolver that operation is protected by auth
export const setHasAuthExpression: Expression = qref(methodCall(ref('ctx.stash.put'), str('hasAuth'), bool(true)));

// a logical condition which returns true if request is made with non-Cognito IAM principal
export const isNonCognitoIAMPrincipal = and([
  equals(ref('util.authType()'), str(IAM_AUTH_TYPE)),
  methodCall(ref('util.isNull'), ref('ctx.identity.cognitoIdentityPoolId')),
  methodCall(ref('util.isNull'), ref('ctx.identity.cognitoIdentityId')),
]);

/**
 * Parses the caller identity into `$callerRole` (`<RoleName>`) and `$callerRoleWithSession` (`<RoleName>/<SessionName>`).
 *
 * Both are empty unless the caller arn is an STS assumed-role arn, `arn:<partition>:sts::<account>:assumed-role/<RoleName>/<SessionName>`.
 * The arn is split on `:` and the resource on `/`, and the service and resource type are compared exactly, so an arn of any other
 * service (for example an IAM user whose path contains `:assumed-role/`) never yields a role. A role or session name cannot contain
 * `:` or `/`, so a well-formed assumed-role arn splits into exactly 6 and 3 segments.
 */
export const parseCallerAssumedRoleExpression: Expression = raw(
  [
    // the `${...}` sequence is a Velocity interpolation evaluated by AppSync, not a JavaScript placeholder
    // eslint-disable-next-line no-template-curly-in-string
    '#set( $callerArn = "${ctx.identity.userArn}" )',
    '#set( $callerRole = "" )',
    '#set( $callerRoleWithSession = "" )',
    '#set( $callerArnParts = $callerArn.split(":") )',
    '#if( $callerArnParts.size() == 6 && $callerArnParts.get(0) == "arn" && $callerArnParts.get(2) == "sts" )',
    '  #set( $callerResourceParts = $callerArnParts.get(5).split("/") )',
    '  #if( $callerResourceParts.size() == 3 && $callerResourceParts.get(0) == "assumed-role" )',
    '    #set( $callerRole = $callerResourceParts.get(1) )',
    // eslint-disable-next-line no-template-curly-in-string
    '    #set( $callerRoleWithSession = "${callerResourceParts.get(1)}/${callerResourceParts.get(2)}" )',
    '  #end',
    '#end',
  ].join('\n'),
);

/**
 * A condition, evaluated inside a loop over `$ctx.stash.adminRoles` with `$adminRole` as the loop variable after
 * `parseCallerAssumedRoleExpression`, that is true when the caller is an assumed role named by the admin role entry.
 * An entry matches when it equals the role name, or the `<RoleName>/<SessionName>` pair, exactly. The Cognito identity pool auth
 * and unauth roles never match.
 */
export const callerMatchesAdminRoleCondition: Expression = and([
  notEquals(ref('callerRole'), str('')),
  // parenthesised so that the exclusions below apply under both left to right and `&&` before `||` evaluation
  parens(or([equals(ref('adminRole'), ref('callerRole')), equals(ref('adminRole'), ref('callerRoleWithSession'))])),
  notEquals(ref('ctx.identity.userArn'), ref('ctx.stash.authRole')),
  notEquals(ref('ctx.identity.userArn'), ref('ctx.stash.unauthRole')),
]);
