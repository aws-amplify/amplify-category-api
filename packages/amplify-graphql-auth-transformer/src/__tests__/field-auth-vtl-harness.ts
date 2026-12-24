import type { AmplifyAppSyncSimulator, AppSyncGraphQLExecutionContext } from '@aws-amplify/amplify-appsync-simulator';
// Deep imports load only the velocity engine. The package index also loads the simulator's server and data loaders (express,
// the whole aws-sdk), which these tests do not use and which add to the heap of the in-band unit test run.
import { AmplifyAppSyncSimulatorAuthenticationType } from '@aws-amplify/amplify-appsync-simulator/lib/type-definition';
import { VelocityTemplate } from '@aws-amplify/amplify-appsync-simulator/lib/velocity';

/**
 * Renders generated auth functions in the AppSync simulator's velocity engine, for allow / deny tests of the field-level read
 * checks on query arguments.
 *
 * The simulator's `$util.authType()` has no lambda mode, so the harness replaces `$util.authType()` in the template with a
 * stash value it sets from the caller. Every other expression runs as generated.
 */

export const ACCOUNT = '123456789012';
export const AUTH_ROLE = `arn:aws:sts::${ACCOUNT}:assumed-role/authRole/CognitoIdentityCredentials`;
export const UNAUTH_ROLE = `arn:aws:sts::${ACCOUNT}:assumed-role/unauthRole/CognitoIdentityCredentials`;
export const IDENTITY_POOL_ID = 'us-fake-1:identity-pool';
export const ADMIN_ROLE = 'AdminRole';

export type Caller =
  | { kind: 'apiKey' }
  | { kind: 'lambda' }
  | { kind: 'userPools'; username: string; groups?: ReadonlyArray<string> }
  | { kind: 'oidc'; sub: string }
  | { kind: 'iam'; role: 'auth' | 'unauth' | 'generic' | 'admin' };

export type Rendered = {
  authorized: boolean;
  returnedEarly: boolean;
  authFilter: any;
  args: any;
  errors: any[];
};

const AUTH_TYPE: Record<Caller['kind'], string> = {
  apiKey: 'API Key Authorization',
  lambda: 'Lambda Authorization',
  userPools: 'User Pool Authorization',
  oidc: 'Open ID Connect Authorization',
  iam: 'IAM Authorization',
};

// The velocity engine reads only `appSyncConfig.defaultAuthenticationType` from the simulator, so a stub stands in for a full one.
const simulatorContext = {
  appSyncConfig: {
    defaultAuthenticationType: { authenticationType: AmplifyAppSyncSimulatorAuthenticationType.AMAZON_COGNITO_USER_POOLS },
  },
} as unknown as AmplifyAppSyncSimulator;

export const subOf = (username: string): string => `sub-${username}`;

const requestContext = (caller: Caller): AppSyncGraphQLExecutionContext => {
  const base = { headers: {}, sourceIp: '127.0.0.1' };
  switch (caller.kind) {
    case 'userPools':
      return {
        ...base,
        requestAuthorizationMode: AmplifyAppSyncSimulatorAuthenticationType.AMAZON_COGNITO_USER_POOLS,
        jwt: {
          iss: 'https://cognito-idp.us-fake-1.amazonaws.com/us-fake-1_pool',
          sub: subOf(caller.username),
          'cognito:username': caller.username,
          'cognito:groups': caller.groups ?? [],
        } as any,
      };
    case 'oidc':
      return {
        ...base,
        requestAuthorizationMode: AmplifyAppSyncSimulatorAuthenticationType.OPENID_CONNECT,
        jwt: { iss: 'https://oidc.example.com', sub: caller.sub } as any,
      };
    case 'iam': {
      const iamToken = {
        auth: {
          userArn: AUTH_ROLE,
          cognitoIdentityPoolId: IDENTITY_POOL_ID,
          cognitoIdentityId: 'identity-1',
          cognitoIdentityAuthType: 'authenticated',
        },
        unauth: {
          userArn: UNAUTH_ROLE,
          cognitoIdentityPoolId: IDENTITY_POOL_ID,
          cognitoIdentityId: 'identity-2',
          cognitoIdentityAuthType: 'unauthenticated',
        },
        generic: { userArn: `arn:aws:sts::${ACCOUNT}:assumed-role/SomeServiceRole/session` },
        // admin roles (Amplify Studio) are identity pool roles, so the caller is not a generic IAM principal
        admin: {
          userArn: `arn:aws:sts::${ACCOUNT}:assumed-role/${ADMIN_ROLE}/CognitoIdentityCredentials`,
          cognitoIdentityPoolId: IDENTITY_POOL_ID,
          cognitoIdentityId: 'identity-3',
          cognitoIdentityAuthType: 'unauthenticated',
        },
      }[caller.role];
      return {
        ...base,
        requestAuthorizationMode: AmplifyAppSyncSimulatorAuthenticationType.AWS_IAM,
        iamToken: { accountId: ACCOUNT, username: 'iam-user', ...iamToken } as any,
      };
    }
    default:
      return { ...base, requestAuthorizationMode: AmplifyAppSyncSimulatorAuthenticationType.API_KEY };
  }
};

/**
 * Renders `template` for `caller` with the given field arguments.
 */
export const renderAuth = (template: string, caller: Caller, args: Record<string, unknown> = {}): Rendered => {
  if (!template) {
    throw new Error('template not found');
  }
  const content = template.split('$util.authType()').join('$ctx.stash.harnessAuthType');
  const vtl = new VelocityTemplate({ content }, simulatorContext);
  const stash = {
    harnessAuthType: AUTH_TYPE[caller.kind],
    authRole: AUTH_ROLE,
    unauthRole: UNAUTH_ROLE,
    identityPoolId: IDENTITY_POOL_ID,
    adminRoles: [ADMIN_ROLE],
  };
  const result = vtl.render({ arguments: args, source: {}, stash }, requestContext(caller), {
    fieldNodes: [],
    fragments: {},
    path: { key: '' },
  } as any);
  const errors = result.errors ?? [];
  return {
    authorized: !result.hadException && !errors.some((e: any) => `${e?.message}`.includes('Unauthorized')),
    returnedEarly: result.isReturn,
    authFilter: result.stash?.authFilter ?? null,
    args: result.args,
    errors,
  };
};

/**
 * The owner values in an auth filter (`{ or: [{ owner: { eq: v } }, ...] }`), for asserting which roles scope the rows.
 */
export const authFilterFields = (authFilter: any): string[] =>
  authFilter?.or ? [...new Set<string>(authFilter.or.flatMap((entry: Record<string, unknown>) => Object.keys(entry)))] : [];
