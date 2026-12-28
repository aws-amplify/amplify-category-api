import {
  AmplifyAppSyncSimulator,
  AmplifyAppSyncSimulatorAuthenticationType,
  AppSyncGraphQLExecutionContext,
  VelocityTemplate,
} from '@aws-amplify/amplify-appsync-simulator';
import { ModelTransformer } from '@aws-amplify/graphql-model-transformer';
import { constructDataSourceStrategies } from '@aws-amplify/graphql-transformer-core';
import { mockSqlDataSourceStrategy, testTransform } from '@aws-amplify/graphql-transformer-test-utils';
import { PrimaryKeyTransformer } from '@aws-amplify/graphql-index-transformer';
import { print } from 'graphql-mapping-template';
import { AuthTransformer } from '../graphql-auth-transformer';
import { iamAdminRoleCheckExpression } from '../vtl-generator/ddb/resolvers/helpers';

/**
 * Renders the generated admin role checks (DynamoDB and SQL resolvers) in the AppSync simulator's velocity engine and checks
 * which callers are treated as admin. The simulator has no `$util.authRules`, so the SQL template's call is replaced with a
 * stub that authorizes, and the roles handed to the admin rule are read back from the stash.
 */
const ACCOUNT = '123456789012';
const AUTH_ROLE = `arn:aws:sts::${ACCOUNT}:assumed-role/authRole/CognitoIdentityCredentials`;
const UNAUTH_ROLE = `arn:aws:sts::${ACCOUNT}:assumed-role/unauthRole/CognitoIdentityCredentials`;
const ADMIN_ROLES = ['AdminRole', 'StudioAdmin/CognitoIdentityCredentials'];
const sts = (resource: string, partition = 'aws'): string => `arn:${partition}:sts::${ACCOUNT}:${resource}`;

let simulator: AmplifyAppSyncSimulator | undefined;
const getSimulator = (): AmplifyAppSyncSimulator => {
  if (!simulator) {
    simulator = new AmplifyAppSyncSimulator();
    simulator.init({
      schema: { content: 'type Query { noop: String }' },
      appSync: {
        name: 'adminRoleHarness',
        defaultAuthenticationType: {
          authenticationType: AmplifyAppSyncSimulatorAuthenticationType.AMAZON_COGNITO_USER_POOLS,
          cognitoUserPoolConfig: {},
        },
        additionalAuthenticationProviders: [],
      },
    });
  }
  return simulator;
};

type Result = { returnedEarly: boolean; adminRoles: string[] | undefined; hadException: boolean };

const render = (template: string, userArn: string, adminRoles: string[] = ADMIN_ROLES, iam = true): Result => {
  const content = template
    .split('$util.authType()')
    .join('$ctx.stash.harnessAuthType')
    .split('$util.authRules.queryAuth($authRules)')
    .join('{"authorized": true}');
  const vtl = new VelocityTemplate({ content }, getSimulator());
  const context: AppSyncGraphQLExecutionContext = iam
    ? ({
        headers: {},
        sourceIp: '127.0.0.1',
        requestAuthorizationMode: AmplifyAppSyncSimulatorAuthenticationType.AWS_IAM,
        iamToken: { accountId: ACCOUNT, username: 'caller', userArn },
      } as any)
    : ({
        headers: {},
        sourceIp: '127.0.0.1',
        requestAuthorizationMode: AmplifyAppSyncSimulatorAuthenticationType.AMAZON_COGNITO_USER_POOLS,
        jwt: { iss: 'https://cognito-idp.us-fake-1.amazonaws.com/us-fake-1_pool', sub: 'sub', 'cognito:username': 'user' },
      } as any);
  const stash = {
    harnessAuthType: iam ? 'IAM Authorization' : 'User Pool Authorization',
    authRole: AUTH_ROLE,
    unauthRole: UNAUTH_ROLE,
    adminRoles,
  };
  const result = vtl.render({ arguments: {}, source: {}, stash }, context, { fieldNodes: [], fragments: {}, path: { key: '' } } as any);
  const rules = result.stash?.authRules as any[] | undefined;
  const adminRule = rules?.find((rule) => rule.type === 'admin');
  return { returnedEarly: result.isReturn, adminRoles: adminRule?.roles && Array.from(adminRule.roles), hadException: result.hadException };
};

const schema = 'type Post @model @auth(rules: [{ allow: owner }]) { id: ID! @primaryKey title: String! owner: String }';
const sqlGetTemplate = testTransform({
  schema,
  transformers: [new ModelTransformer(), new AuthTransformer(), new PrimaryKeyTransformer()],
  dataSourceStrategies: constructDataSourceStrategies(schema, mockSqlDataSourceStrategy()),
  authConfig: {
    defaultAuthentication: { authenticationType: 'AMAZON_COGNITO_USER_POOLS' },
    additionalAuthenticationProviders: [{ authenticationType: 'AWS_IAM' }],
  },
  synthParameters: { adminRoles: ADMIN_ROLES },
}).resolvers['Query.getPost.auth.1.req.vtl'];
// the simulator parses the output as JSON, so a caller that is not admin falls through to an empty object
const ddbTemplate = `${print(iamAdminRoleCheckExpression())}\n{}`;

// each case: caller arn, and the admin entries that the caller must match
const cases: Array<[string, string, string[]]> = [
  ['a configured role', sts('assumed-role/AdminRole/any-session'), ['AdminRole']],
  [
    'a role/session entry with its session',
    sts('assumed-role/StudioAdmin/CognitoIdentityCredentials'),
    ['StudioAdmin/CognitoIdentityCredentials'],
  ],
  ['a role/session entry with another session', sts('assumed-role/StudioAdmin/other-session'), []],
  ['a different role', sts('assumed-role/OtherRole/any-session'), []],
  ['a session name equal to an admin role', sts('assumed-role/Attacker/AdminRole'), []],
  ['a role name that has the admin role as prefix', sts('assumed-role/AdminRole2/s'), []],
  ['a role name that has the admin role as suffix', sts('assumed-role/MyAdminRole/s'), []],
  ['an IAM user with a crafted path', `arn:aws:iam::${ACCOUNT}:user/x:assumed-role/AdminRole/y`, []],
  ['an IAM user with a path of slashes', `arn:aws:iam::${ACCOUNT}:user/a/assumed-role/AdminRole/y`, []],
  ['an IAM role arn', `arn:aws:iam::${ACCOUNT}:role/AdminRole`, []],
  ['a federated user', sts('federated-user/AdminRole'), []],
  ['an arn that embeds an assumed-role arn', `arn:aws:sts::${ACCOUNT}:assumed-role/X/${sts('assumed-role/AdminRole/y')}`, []],
  ['an assumed role in the China partition', sts('assumed-role/AdminRole/s', 'aws-cn'), ['AdminRole']],
  ['an assumed role in the GovCloud partition', sts('assumed-role/AdminRole/s', 'aws-us-gov'), ['AdminRole']],
  ['an empty arn', '', []],
];

describe.each([
  ['SQL resolver', (arn: string, roles?: string[], iam?: boolean) => render(sqlGetTemplate, arn, roles, iam)],
  ['DynamoDB resolver', (arn: string, roles?: string[], iam?: boolean) => render(ddbTemplate, arn, roles, iam)],
])('admin role check in the %s', (name, run) => {
  const isSql = name === 'SQL resolver';
  const outcome = (arn: string, roles?: string[], iam?: boolean): string[] => {
    const result = run(arn, roles, iam);
    expect(result.hadException).toBe(false);
    if (isSql) {
      return result.adminRoles ?? [];
    }
    return result.returnedEarly ? ['admin'] : [];
  };

  it.each(cases)('treats %s correctly', (_, arn, expected) => {
    expect(outcome(arn).length > 0).toBe(expected.length > 0);
  });

  it('never treats the identity pool auth and unauth roles as admin', () => {
    expect(outcome(AUTH_ROLE, ['authRole'])).toEqual([]);
    expect(outcome(UNAUTH_ROLE, ['unauthRole'])).toEqual([]);
  });

  it('does not treat a caller without an IAM identity as admin', () => {
    expect(outcome('', ADMIN_ROLES, false)).toEqual([]);
  });
});

describe('admin role check in the SQL resolver passes one admin rule', () => {
  it.each(cases)('hands exactly the matching entries to the admin rule for %s', (_, arn, expected) => {
    expect(render(sqlGetTemplate, arn).adminRoles ?? []).toEqual(expected);
  });

  it('lists every matching entry in a single admin rule', () => {
    const result = render(sqlGetTemplate, sts('assumed-role/StudioAdmin/CognitoIdentityCredentials'), [
      'StudioAdmin',
      'StudioAdmin/CognitoIdentityCredentials',
      'Other',
    ]);
    expect(result.adminRoles).toEqual(['StudioAdmin', 'StudioAdmin/CognitoIdentityCredentials']);
  });
});
