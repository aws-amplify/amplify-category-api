/* eslint-disable spellcheck/spell-checker, camelcase, jsdoc/require-jsdoc, @typescript-eslint/no-explicit-any */
import path from 'path';
import { config } from 'dotenv';
import yargs from 'yargs';
import _ from 'lodash';
import * as fs from 'fs-extra';
import { deleteS3Bucket, sleep } from 'amplify-category-api-e2e-core';
import { S3Client, ListBucketsCommand, GetBucketLocationCommand, GetBucketTaggingCommand, Bucket } from '@aws-sdk/client-s3';
import {
  IAMClient,
  ListRolesCommand,
  ListAttachedRolePoliciesCommand,
  ListRolePoliciesCommand,
  DeleteRoleCommand,
  DetachRolePolicyCommand,
  DeleteRolePolicyCommand,
  ListPoliciesCommand,
  ListPolicyVersionsCommand,
  DeletePolicyCommand,
  DeletePolicyVersionCommand,
  Role,
  Policy,
  AttachedPolicy,
} from '@aws-sdk/client-iam';
import { RDSClient, DescribeDBInstancesCommand, DeleteDBInstanceCommand, DBInstance } from '@aws-sdk/client-rds';
import {
  CloudFormationClient,
  DescribeStacksCommand,
  ListStackResourcesCommand,
  ListStacksCommand,
  DeleteStackCommand,
  Tag as CFNTag,
  waitUntilStackDeleteComplete,
  Stack,
  StackResourceSummary,
  StackStatus,
  StackSummary,
  ResourceStatus,
} from '@aws-sdk/client-cloudformation';
import {
  AmplifyClient,
  App,
  DeleteAppCommand,
  ListAppsCommand,
  ListAppsCommandOutput,
  ListBackendEnvironmentsCommand,
} from '@aws-sdk/client-amplify';
import { AppSyncClient, ListGraphqlApisCommand, DeleteGraphqlApiCommand, GraphqlApi } from '@aws-sdk/client-appsync';
import { BatchGetBuildsCommand, Build, CodeBuildClient } from '@aws-sdk/client-codebuild';
import { STSClient, GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import { OrganizationsClient, ListAccountsCommand } from '@aws-sdk/client-organizations';
import { fromTemporaryCredentials } from '@aws-sdk/credential-providers';
import { appendAmplifyInput } from './rds-v2-test-utils';
import { ConfiguredRetryStrategy } from '@smithy/util-retry';
import { paginate } from './utils/retries';

type TestRegion = {
  name: string;
  optIn: boolean;
};

const repoRoot = path.join(__dirname, '..', '..', '..');
const supportedRegionsPath = path.join(repoRoot, 'scripts', 'e2e-test-regions.json');
const suportedRegions: TestRegion[] = JSON.parse(fs.readFileSync(supportedRegionsPath, 'utf-8'));

/**
 * Regions the e2e fleet cannot reach, so cleanup must never make ANY call into them: not S3, CloudFormation, Amplify,
 * or RDS. me-south-1 has been unreachable from the fleet for months; every call into it sits through the SDK's full
 * retry budget before failing, and across every account that latency piled up until it blew the cleanup job's
 * wall-clock timeout (ticket P492565382). Two entry points reach a region: the region-list loop below (apps / stacks /
 * RDS / CFN), which we filter here so those getters are never even invoked for an unreachable region; and the S3
 * bucket paths, which resolve a region from each bucket's own LocationConstraint and are guarded separately via
 * isUnreachableRegion. Together they guarantee the region is skipped completely.
 */
const unreachableRegions = new Set(['me-south-1']);
const isUnreachableRegion = (region: string | undefined): boolean => !!region && unreachableRegions.has(region);
export const testRegions = suportedRegions.map((region) => region.name).filter((region) => !isUnreachableRegion(region));

const retryStrategy = new ConfiguredRetryStrategy(
  10, // max attempts.
  (attempt: number) => Math.floor(Math.random() * 2 ** attempt * 100),
);

const reportPathDir = path.normalize(path.join(__dirname, '..', 'amplify-e2e-reports'));

const MULTI_JOB_APP = '<Amplify App reused by multiple apps>';
const ORPHAN = '<orphan>';
const UNKNOWN = '<unknown>';

/**
 * Name of the placeholder Amplify app that must never be deleted. Keeping this app
 * (with a backend environment) present in each account/region satisfies the
 * `isExistingGen1Customer` check, allowing `amplify init` to continue creating Gen1
 * apps and bypassing the Gen1 deprecation gate.
 */
const GEN1_DEPRECATION_BYPASS_APP_NAME = 'DoNotDeleteAppToBypassGen1Deprecation';

type StackInfo = {
  stackId: string;
  stackName: string;
  stackStatus: string;
  resourcesFailedToDelete?: string[];
  tags: Record<string, string>;
  region: string;
  jobId: string;
  cbInfo?: Build;
};

type AmplifyAppInfo = {
  appId: string;
  name: string;
  region: string;
  backends: Record<string, StackInfo>;
};

type S3BucketInfo = {
  name: string;
  jobId?: string;
  region: string;
  cbInfo?: Build;
};

type IamRoleInfo = {
  name: string;
  cbInfo?: Build;
};

type IamPolicyInfo = {
  name: string;
  arn: string;
};

type AppSyncApiInfo = {
  name: string;
  apiId: string;
  /**
   * CloudFormation reports an AppSync API by its ARN, not its id, so the ARN is what identifies a stack-owned API.
   */
  arn: string;
  region: string;
};

type RdsInstanceInfo = {
  identifier: string;
  region: string;
};

type ReportEntry = {
  jobId?: string;
  buildBatchArn?: string;
  buildComplete?: boolean;
  cbJobDetails?: Build;
  buildStatus?: string;
  amplifyApps: Record<string, AmplifyAppInfo>;
  stacks: Record<string, StackInfo>;
  buckets: Record<string, S3BucketInfo>;
  roles: Record<string, IamRoleInfo>;
  policies: Record<string, IamPolicyInfo>;
  appSyncApis: Record<string, AppSyncApiInfo>;
  instances: Record<string, RdsInstanceInfo>;
};

type JobFilterPredicate = (job: ReportEntry) => boolean;

type CBJobInfo = {
  buildBatchArn: string;
  projectName: string;
  buildComplete: boolean;
  cbJobDetails: Build;
  buildStatus: string;
};

type AWSAccountInfo = {
  accountId: string;
  credentials: ReturnType<typeof fromTemporaryCredentials>;
};

const BUCKET_TEST_REGEX = /test/;
const IAM_TEST_REGEX =
  /!RotateE2eAwsToken-e2eTestContextRole|-integtest$|^amplify-|^eu-|^us-|^ap-|^auth-exhaustive-tests|rds-schema-inspector-integtest|^amplify_e2e_tests_lambda|^JsonMockStack-jsonMockApi|^SubscriptionAuth|^cdkamplifytable[0-9]*-|^MutationConditionTest-|^SearchableAuth|^SubscriptionRTFTests-|^NonModelAuthV2FunctionTransformerTests-|^MultiAuthV2Transformer|^FunctionTransformerTests|-integtest-/;
const RDS_TEST_REGEX = /integtest/;
/**
 * Seed apps provisioned to satisfy the Gen1 new-customer restriction.
 * amplify-provider-awscloudformation enforces that an account must have at least one
 * Amplify app with a backend environment before `amplify init` is allowed (Gen1
 * entered maintenance mode and blocks new customers). These seed apps are intentionally
 * long-lived and MUST NOT be deleted by the cleanup workflow, or every canary that
 * calls `amplify init` will fail with ProjectInitError.
 * See: P457496122
 */
const GEN1_SEED_APP_NAME_PREFIX = 'DoNotDelete';
const STALE_DURATION_MS = 6 * 60 * 60 * 1000; // 6 hours in milliseconds

const staleHorizonDate = new Date(Date.now() - STALE_DURATION_MS);

/*
 * Exit on expired token as all future requests will fail.
 */
const handleExpiredTokenException = (): void => {
  console.log('Token expired. Exiting...');
  process.exit();
};

/**
 * We define a resource as viable for deletion if it matches TEST_REGEX in the name, and if it is > STALE_DURATION_MS old.
 */
const testBucketStalenessFilter = (resource: Bucket): boolean => {
  const isTestResource = resource.Name?.match(BUCKET_TEST_REGEX);
  const isStaleResource = resource.CreationDate && before(resource.CreationDate, staleHorizonDate);
  return !!isTestResource && !!isStaleResource;
};

const testStackStalenessFilter = (resource: Stack): boolean => {
  const isStaleResource = before(resource.CreationTime, staleHorizonDate);
  return !!isStaleResource;
};

const testAppStalenessFilter = (resource: App): boolean => {
  // Never delete Gen1 seed apps — they satisfy the Gen1 new-customer restriction so
  // canaries can run `amplify init`. Deleting them causes ProjectInitError on every run.
  const isSeedApp = resource.name?.startsWith(GEN1_SEED_APP_NAME_PREFIX);
  if (isSeedApp) return false;
  const isStaleResource = before(resource.createTime, staleHorizonDate);
  return !!isStaleResource;
};

const testRoleStalenessFilter = (resource: Role): boolean => {
  const isTestResource = resource.RoleName?.match(IAM_TEST_REGEX);
  const isStaleResource = resource.CreateDate && before(resource.CreateDate, staleHorizonDate);
  return !!isTestResource && !!isStaleResource;
};

/**
 * A customer-managed policy is a cleanup candidate when its name looks like a test policy, it is stale, and nothing
 * references it (AttachmentCount === 0 covers roles/users/groups; PermissionsBoundaryUsageCount === 0 covers use as a
 * permissions boundary). Orphaned policies accumulate because a DELETE_FAILED stack can strand the policy after its
 * role is gone, and IAM refuses to delete a policy that is still attached anywhere.
 */
const testPolicyStalenessFilter = (resource: Policy): boolean => {
  const isTestResource = resource.PolicyName?.match(IAM_TEST_REGEX);
  const isStaleResource = resource.CreateDate && before(resource.CreateDate, staleHorizonDate);
  const isOrphan = (resource.AttachmentCount ?? 0) === 0 && (resource.PermissionsBoundaryUsageCount ?? 0) === 0;
  return !!isTestResource && !!isStaleResource && isOrphan;
};

/**
 * An orphaned AppSync GraphQL API is a cleanup candidate when it was created by an e2e run (it carries the
 * `codebuild` tag the test harness stamps on every resource) and it is not owned by a live CloudFormation stack (that
 * exclusion is applied by the caller against the account's live-resource set, exactly like the S3/role/policy paths).
 * ListGraphqlApis returns no creation timestamp, so there is no stale-age gate here; the codebuild tag plus the
 * CFN-managed exclusion is what distinguishes a leaked test API from anything real. These APIs leak the same way
 * stacks/roles/policies do - a rolled-back or DELETE_FAILED stack strands its API - and once ~100 pile up in a region
 * the account hits AppSync's ApiLimitExceededException and every deploy in that region fails (ticket P492565382).
 */
const testAppSyncApiStalenessFilter = (resource: GraphqlApi): boolean => {
  return resource.tags?.codebuild === 'true';
};

const testInstanceStalenessFilter = (resource: DBInstance): boolean => {
  const isTestResource = resource.DBInstanceIdentifier?.match(RDS_TEST_REGEX);
  const isStaleResource =
    resource.DBInstanceStatus === 'available' && resource.InstanceCreateTime && before(resource.InstanceCreateTime, staleHorizonDate);
  return !!isTestResource && !!isStaleResource;
};

/**
 * List the stale test buckets of an account.
 *
 * Cleanup sweeps every e2e account in a single process, so a listing failure must stay scoped to the
 * account it happened in: we log it as a skip and return no buckets rather than rejecting and taking
 * the whole run down with us.
 */
const listStaleTestBuckets = async (account: AWSAccountInfo): Promise<Bucket[]> => {
  try {
    const s3Client = new S3Client({ credentials: account.credentials });
    const listBucketResponse = await s3Client.send(new ListBucketsCommand({}));
    return (listBucketResponse.Buckets ?? []).filter(testBucketStalenessFilter);
  } catch (e) {
    skipOrDefer(`Listing S3 buckets for account ${account.accountId}`, e);
    return [];
  }
};

/**
 * Get all S3 buckets in the account, and filter down to the ones we consider stale.
 */
export const getOrphanS3TestBuckets = async (account: AWSAccountInfo): Promise<S3BucketInfo[]> => {
  const staleBuckets = await listStaleTestBuckets(account);

  const bucketInfos = await Promise.all(
    staleBuckets.map(async (staleBucket): Promise<S3BucketInfo | undefined> => {
      try {
        const region = await getBucketRegion(account, staleBucket.Name);
        if (isUnreachableRegion(region)) {
          // Its region is unreachable, so any later delete would only time out. Drop it from this run's candidates.
          console.log(`Skipping orphan bucket ${staleBucket.Name} for account ${account.accountId}: region ${region} is unreachable.`);
          return undefined;
        }
        return {
          name: staleBucket.Name,
          region,
        };
      } catch (e) {
        // Resolving the region talks to the bucket's own region, so an unreachable region fails only this
        // bucket. Skip it instead of rejecting the Promise.all and aborting cleanup for every account.
        skipOrDefer(`Resolving the region of bucket ${staleBucket.Name} for account ${account.accountId}`, e);
        return undefined;
      }
    }),
  );
  return bucketInfos.filter((bucketInfo): bucketInfo is S3BucketInfo => !!bucketInfo);
};

/**
 * A region-level discovery failure means "this region is unreachable right now", never a reason to abandon the
 * remaining regions and accounts. Two shapes reach us: an opt-in region the account is not opted into (the SDK
 * raises a recognizable *name* like InvalidClientTokenId / UnrecognizedClientException), and a hard-down region
 * whose socket times out (a bare ETIMEDOUT / ECONNRESET / ENOTFOUND that carries the identifier on `code` and
 * leaves `name` as the generic 'Error'). Cleanup sweeps every region of every account in one process, so treating
 * either shape as fatal lets one dead region abort the whole run (ticket P492565382). Classify both as skippable.
 */
const skippableRegionErrorNames = new Set(['InvalidClientTokenId', 'UnrecognizedClientException']);
const connectivityErrorCodes = new Set(['ETIMEDOUT', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED']);
export const isConnectivityError = (e: any): boolean => {
  const code = e?.code ?? e?.$metadata?.code;
  return (
    (typeof code === 'string' && connectivityErrorCodes.has(code)) ||
    e?.name === 'TimeoutError' ||
    // The SDK surfaces some socket timeouts only in the message, with no code/name to key on.
    /ETIMEDOUT|ECONNRESET|ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(String(e?.message ?? ''))
  );
};

export const isUnreachableRegionError = (e: any): boolean =>
  (typeof e?.name === 'string' && skippableRegionErrorNames.has(e.name)) || isConnectivityError(e);

/**
 * Log a skipped region-level discovery failure. `code` is read before `name` on purpose: a socket-level failure
 * like the ETIMEDOUT that motivated this carries the useful identifier on `code` and leaves `name` as the generic
 * 'Error', so reading `name` first would log 'Error' and hide the very detail this log exists to surface. The Error
 * itself is logged too, since JSON.stringify drops an Error's non-enumerable message and stack.
 */
const logRegionSkip = (scope: string, e: any): void => {
  console.log(`(opt-in region failure) ${scope} failed with error with code ${e?.code ?? e?.name}. Skipping.`, e);
};

/**
 * Failures that are not a region being unreachable (a missing permission, throttling, a bug) must not abort the sweep of
 * the remaining accounts, but they must not let the run end green either: a sweep that silently does nothing lets
 * resources pile up again. They are remembered here and reported as one failure once every account has been processed.
 */
const deferredFailures: string[] = [];
export const getDeferredFailures = (): string[] => [...deferredFailures];
export const resetDeferredFailures = (): void => {
  deferredFailures.length = 0;
};

/**
 * Called once every account has been processed: fail the run if any step was skipped for a reason other than an
 * unreachable region, so a sweep that did nothing cannot end green.
 */
export const failIfAnyFailureWasDeferred = (): void => {
  if (deferredFailures.length > 0) {
    throw new Error(
      `Cleanup finished, but ${deferredFailures.length} step(s) were skipped because of failures that are not an unreachable region:\n` +
        deferredFailures.map((failure) => `  - ${failure}`).join('\n'),
    );
  }
};

/**
 * Skip a failure that only means "this region is unreachable"; remember any other failure so the run fails at the end.
 */
const skipOrDefer = (scope: string, e: any): void => {
  if (isUnreachableRegionError(e)) {
    logRegionSkip(scope, e);
    return;
  }
  const detail = `${scope} failed with ${e?.code ?? e?.name}: ${e?.message ?? 'no message'}`;
  console.error(`${detail}. Continuing with the remaining resources; the run will fail once every account has been processed.`, e);
  deferredFailures.push(detail);
};

/**
 * Drop every resource that a CloudFormation stack still owns. When the set of stack-owned resources could not be built
 * completely (a region went unreachable while it was listed), no resource can be proven orphaned, so none is returned.
 */
export const filterUnmanagedResources = <T>(
  resources: T[],
  cfnManaged: Set<string>,
  cfnManagedComplete: boolean,
  resourceType: string,
  getId: (resource: T) => string,
): T[] => {
  if (!cfnManagedComplete) {
    return [];
  }
  return resources.filter((resource) => !cfnManaged.has(resourceId(resourceType, getId(resource))));
};

/**
 * Drop the AppSync APIs a stack owns. CloudFormation identifies an AppSync API by its ARN, not by its id, so the ARN is
 * the only key that can match the stack-owned set.
 */
export const filterUnmanagedAppSyncApis = (
  apis: AppSyncApiInfo[],
  cfnManaged: Set<string>,
  cfnManagedComplete: boolean,
): AppSyncApiInfo[] => filterUnmanagedResources(apis, cfnManaged, cfnManagedComplete, 'AWS::AppSync::GraphQLApi', (api) => api.arn);

/**
 * Get all iam roles in the account, and filter down to the ones we consider stale.
 */
const getOrphanTestIamRoles = async (account: AWSAccountInfo): Promise<IamRoleInfo[]> => {
  const iamClient = new IAMClient({ credentials: account.credentials });
  const listRoleResponse = await iamClient.send(new ListRolesCommand({}));
  const staleRoles = listRoleResponse.Roles.filter(testRoleStalenessFilter);
  return staleRoles.map((it) => ({ name: it.RoleName }));
};

/**
 * Get all customer-managed iam policies in the account, and filter down to the stale ones that are attached to
 * nothing. Policies leak the same way roles do: a DELETE_FAILED stack strands the policy once its owning role is
 * gone, and they accumulate unbounded because nothing reaps them. IAM lists policies 100 at a time and there can be
 * thousands, so paginate fully (with throttle-aware retry) rather than reading only the first page.
 */
export const getOrphanTestIamPolicies = async (account: AWSAccountInfo): Promise<IamPolicyInfo[]> => {
  try {
    const iamClient = new IAMClient({ credentials: account.credentials });
    const policies = await paginate<Policy>(async (token) => {
      // Scope: 'Local' = customer-managed only (never AWS-managed); OnlyAttached: false so we can find the orphans.
      const response = await iamClient.send(new ListPoliciesCommand({ Scope: 'Local', OnlyAttached: false, Marker: token }));
      return { nextPage: response.Marker, items: response.Policies };
    });
    const stalePolicies = policies.filter(testPolicyStalenessFilter);
    return stalePolicies.map((it) => ({ name: it.PolicyName, arn: it.Arn }));
  } catch (e) {
    // This sweep is new, so the cleanup role may not be allowed to list policies yet. That must not abort the sweep
    // of the other resources in every account, but it must be reported when the run ends.
    skipOrDefer(`Listing IAM policies for account ${account.accountId}`, e);
    return [];
  }
};

/**
 * Get all AppSync GraphQL APIs in a region and filter down to the leaked e2e ones (tagged codebuild=true). AppSync
 * caps the number of APIs per account/region, and leaked test APIs from rolled-back stacks accumulate to that cap
 * until every deploy in the region fails with ApiLimitExceededException, so they must be reaped like any other
 * orphan. A region being unreachable is scoped to that region and never a reason to abort the whole run.
 */
export const getOrphanTestAppSyncApis = async (account: AWSAccountInfo, region: string): Promise<AppSyncApiInfo[]> => {
  try {
    const appSyncClient = new AppSyncClient({ credentials: account.credentials, region });
    const apis = await paginate<GraphqlApi>(async (token) => {
      const response = await appSyncClient.send(new ListGraphqlApisCommand({ maxResults: 25, nextToken: token }));
      return { nextPage: response.nextToken, items: response.graphqlApis };
    });
    // An API without an ARN cannot be matched against the stack-owned set, so it is never a deletion candidate.
    const staleApis = apis.filter(testAppSyncApiStalenessFilter).filter((api) => !!api.arn);
    return staleApis.map((api) => ({ name: api.name, apiId: api.apiId, arn: api.arn, region }));
  } catch (e) {
    if (isUnreachableRegionError(e)) {
      // Do not fail the cleanup: an opt-in region the account is not enrolled in, or a region that is unreachable
      // (e.g. ETIMEDOUT). Scoped to this region, never a reason to abort every account's cleanup.
      logRegionSkip(`Listing AppSync APIs for account ${account.accountId}-${region}`, e);
      return [];
    } else {
      // This sweep is new, so a missing permission is likely. Report it when the run ends instead of aborting every
      // account's cleanup now.
      skipOrDefer(`Listing AppSync APIs for account ${account.accountId}-${region}`, e);
      return [];
    }
  }
};

/**
 * Get all RDS instances in the account, and filter down to the ones we consider stale.
 */
export const getOrphanRdsInstances = async (account: AWSAccountInfo, region: string): Promise<RdsInstanceInfo[]> => {
  try {
    const rdsClient = new RDSClient({ credentials: account.credentials, region });
    const listRdsInstanceResponse = await rdsClient.send(new DescribeDBInstancesCommand({}));
    const staleInstances = listRdsInstanceResponse.DBInstances.filter(testInstanceStalenessFilter);
    return staleInstances.map((i) => ({ identifier: i.DBInstanceIdentifier, region }));
  } catch (e) {
    if (isUnreachableRegionError(e)) {
      // Do not fail the cleanup and continue.
      // Either the child/parent account is not available in that region (opt-in), or the region is
      // unreachable (e.g. ETIMEDOUT). Either way it is scoped to this region, not a reason to abort the run.
      logRegionSkip(`Listing RDS instances for account ${account.accountId}-${region}`, e);
      return [];
    } else {
      console.log('Irrecoverable error in getOrphanedRdsInstances', JSON.stringify(e));
      throw e;
    }
  }
};

/**
 * Returns a list of Amplify Apps in the region. The apps includes information about the CodeBuild that created the app
 * This is determined by looking at tags of the backend environments that are associated with the Apps
 * @param account aws account to query for amplify Apps
 * @param region aws region to query for amplify Apps
 * @returns Promise<AmplifyAppInfo[]> a list of Amplify Apps in the region with build info
 */
export const getAmplifyApps = async (account: AWSAccountInfo, region: string): Promise<AmplifyAppInfo[]> => {
  const amplifyClient = new AmplifyClient({
    credentials: account.credentials,
    region,
  });
  const result: AmplifyAppInfo[] = [];
  let amplifyApps: ListAppsCommandOutput | undefined;
  try {
    console.log(`Listing apps for ${account.accountId} in ${region}.`);
    const listAppsCommand = new ListAppsCommand({ maxResults: 50 });
    amplifyApps = await amplifyClient.send(listAppsCommand);
  } catch (e) {
    if (isUnreachableRegionError(e)) {
      // Do not fail the cleanup and continue: an opt-in region the account is not enrolled in, or a region that
      // is unreachable (e.g. ETIMEDOUT). Scoped to this region, never a reason to abort every account's cleanup.
      logRegionSkip(`Listing apps for account ${account.accountId}-${region}`, e);
      return result;
    } else {
      console.log('Irrecoverable error in getAmplifyApps', JSON.stringify(e));
      throw e;
    }
  }

  for (const app of (amplifyApps?.apps ?? []).filter(testAppStalenessFilter)) {
    if (app.name === GEN1_DEPRECATION_BYPASS_APP_NAME) {
      // Never delete the Gen1 deprecation bypass placeholder app. It must persist across
      // runs so the account/region stays eligible to create Gen1 apps.
      continue;
    }
    const backends: Record<string, StackInfo> = {};
    try {
      const listBackendEnvironments = new ListBackendEnvironmentsCommand({ appId: app.appId, maxResults: 50 });
      const backendEnvironments = await amplifyClient.send(listBackendEnvironments);
      for (const backendEnv of backendEnvironments.backendEnvironments) {
        const buildInfo = await getStackDetails(backendEnv.stackName, account, region);
        if (buildInfo) {
          backends[backendEnv.environmentName] = buildInfo;
        }
      }
    } catch (e) {
      console.log(e);
    }
    result.push({
      appId: app.appId,
      name: app.name,
      region,
      backends,
    });
  }

  return result;
};

/**
 * Return the CodeBuild job id looking at `codebuild:build_id` in the tags
 * @param tags Tags associated with the resource
 * @returns build number or undefined
 */
const getJobId = (tags: CFNTag[] = []): string | undefined => {
  const jobId = tags.find((tag) => tag.Key === 'codebuild:build_id')?.Value;
  return jobId;
};

/**
 * Gets detail about a stack including the details about CodeBuild job that created the stack. If a stack
 * has status of `DELETE_FAILED` then it also includes the list of physical id of resources that caused
 * deletion failures
 *
 * @param stackName name of the stack
 * @param account account
 * @param region region
 * @returns stack details
 */
const getStackDetails = async (stackName: string, account: AWSAccountInfo, region: string): Promise<StackInfo | void> => {
  const cfnClient = new CloudFormationClient({ credentials: account.credentials, region, retryStrategy });
  const stack = await cfnClient.send(new DescribeStacksCommand({ StackName: stackName }));
  const tags = stack.Stacks.length && stack.Stacks[0].Tags;
  const stackStatus = stack.Stacks[0].StackStatus;
  let resourcesFailedToDelete: string[] = [];
  if (stackStatus === 'DELETE_FAILED') {
    // TODO: We need to investigate if we should go ahead and remove the resources to prevent account getting cluttered
    const resources = await cfnClient.send(new ListStackResourcesCommand({ StackName: stackName }));
    resourcesFailedToDelete = resources.StackResourceSummaries.filter((r) => r.ResourceStatus === 'DELETE_FAILED').map(
      (r) => r.LogicalResourceId,
    );
  }
  const jobId = getJobId(tags);
  return {
    stackId: stack.Stacks[0].StackId,
    stackName,
    stackStatus,
    resourcesFailedToDelete,
    region,
    tags: tags.reduce((acc, tag) => ({ ...acc, [tag.Key]: tag.Value }), {}),
    jobId,
  };
};

const STABLE_STATUSES: StackStatus[] = [
  'CREATE_COMPLETE',
  'ROLLBACK_FAILED',
  'DELETE_FAILED',
  'UPDATE_COMPLETE',
  'UPDATE_ROLLBACK_FAILED',
  'UPDATE_ROLLBACK_COMPLETE',
  'IMPORT_COMPLETE',
  'IMPORT_ROLLBACK_FAILED',
  'IMPORT_ROLLBACK_COMPLETE',
];

const listStackResources = async (client: CloudFormationClient, stackName: string): Promise<StackResourceSummary[]> => {
  return paginate(async (token) => {
    const response = await client.send(
      new ListStackResourcesCommand({
        StackName: stackName,
        NextToken: token,
      }),
    );
    return { nextPage: response.NextToken, items: response.StackResourceSummaries };
  });
};

const listStacksUnguarded = async (client: CloudFormationClient, stackStatusFilter: StackStatus[] | undefined): Promise<StackSummary[]> =>
  paginate(async (token) => {
    const response = await client.send(
      new ListStacksCommand({
        NextToken: token,
        StackStatusFilter: stackStatusFilter,
      }),
    );
    return { token: response.NextToken, items: response.StackSummaries };
  });

const listStacks = async (client: CloudFormationClient, stackStatusFilter: StackStatus[] | undefined): Promise<StackSummary[]> => {
  try {
    return await listStacksUnguarded(client, stackStatusFilter);
  } catch (e: any) {
    if (isUnreachableRegionError(e)) {
      logRegionSkip('Listing stacks', e);
      return [];
    }
    throw e;
  }
};

const getStacks = async (account: AWSAccountInfo, region: string): Promise<StackInfo[]> => {
  const cfnClient = new CloudFormationClient({ credentials: account.credentials, region, retryStrategy });
  const stacks = await listStacks(cfnClient, STABLE_STATUSES);
  const results: StackInfo[] = [];

  // We are interested in only the root stacks that are deployed by amplify-cli
  const rootStacks = (stacks ?? []).filter((stack) => !stack.RootId).filter(testStackStalenessFilter);
  for (const stack of rootStacks) {
    try {
      const details = await getStackDetails(stack.StackName, account, region);
      if (details) {
        results[details.stackId] = details;
      }
    } catch {
      // don't want to barf and fail e2e tests
    }
  }

  return results;
};

export type CfnManagedResources = {
  /**
   * Every resource owned by a stack in the region, as `type#physicalId` so it is easy to test for membership.
   */
  resources: Set<string>;
  /**
   * False when part of the region could not be read, so a resource missing from `resources` is not proven orphaned.
   */
  complete: boolean;
};

/**
 * Return all resources managed by stacks in the entire account.
 *
 * The set is what stops cleanup from deleting resources that a live stack owns, so a read that fails is never treated
 * as "the stack owns nothing". A region that is not enabled for the account has no stacks and is complete. A region
 * that stops answering leaves the set incomplete, and the caller must not delete orphans on the strength of it.
 */
export const getAllCfnManagedResources = async (account: AWSAccountInfo, region: string): Promise<CfnManagedResources> => {
  const liveResourceStates: ResourceStatus[] = [
    'CREATE_IN_PROGRESS',
    'CREATE_COMPLETE',
    'DELETE_IN_PROGRESS',
    'IMPORT_IN_PROGRESS',
    'IMPORT_COMPLETE',
    'ROLLBACK_IN_PROGRESS',
    'ROLLBACK_FAILED',
    'UPDATE_COMPLETE',
    'UPDATE_FAILED',
    'UPDATE_ROLLBACK_COMPLETE',
    'UPDATE_ROLLBACK_IN_PROGRESS',
    'UPDATE_ROLLBACK_FAILED',
  ];

  const client = new CloudFormationClient({ credentials: account.credentials, region, retryStrategy });
  const ret = new Set<string>();
  let complete = true;
  let stacks: StackSummary[];
  try {
    stacks = await listStacksUnguarded(client, undefined);
  } catch (e: any) {
    if (!isUnreachableRegionError(e)) {
      throw e;
    }
    logRegionSkip(`Listing stacks of account ${account.accountId}-${region}`, e);
    // A region the account is not enrolled in has no stacks. Any other failure means the stacks were not read.
    return { resources: ret, complete: !isConnectivityError(e) };
  }
  for (const stack of stacks) {
    try {
      for (const resource of await listStackResources(client, stack.StackName)) {
        if (resource.PhysicalResourceId && liveResourceStates.includes(resource.ResourceStatus)) {
          ret.add(resourceId(resource.ResourceType, resource.PhysicalResourceId));
        }
      }
    } catch (e: any) {
      if (e.name === 'ValidationError') {
        continue;
      }
      if (isUnreachableRegionError(e)) {
        // A region going unreachable mid-sweep must not reject this account's discovery and abort the whole run. The
        // stack's resources were not read, so the set is incomplete and no orphan may be deleted on its strength.
        logRegionSkip(`Listing resources of stack ${stack.StackName} for account ${account.accountId}-${region}`, e);
        complete = false;
        continue;
      }
      throw e;
    }
  }
  return { resources: ret, complete };
};

function resourceId(resourceType: string, resourceId: string): string {
  return `${resourceType}#${resourceId}`;
}

const getCodeBuildClient = (): CodeBuildClient => {
  return new CodeBuildClient({ region: 'us-east-1' });
};

const getJobCodeBuildDetails = async (jobIds: string[]): Promise<Build[]> => {
  if (jobIds.length === 0) {
    return [];
  }
  const client = getCodeBuildClient();
  try {
    const { builds } = await client.send(new BatchGetBuildsCommand({ ids: jobIds }));
    return builds || [];
  } catch (e) {
    console.log(e);
    return [];
  }
};

const getBucketRegion = async (account: AWSAccountInfo, bucketName: string): Promise<string> => {
  const s3Client = new S3Client({ credentials: account.credentials });
  const location = await s3Client.send(new GetBucketLocationCommand({ Bucket: bucketName }));
  const region = location.LocationConstraint ?? 'us-east-1';
  return region;
};

export const getS3Buckets = async (account: AWSAccountInfo): Promise<S3BucketInfo[]> => {
  const result: S3BucketInfo[] = [];
  for (const bucket of await listStaleTestBuckets(account)) {
    let region: string | undefined;
    try {
      region = await getBucketRegion(account, bucket.Name);
      if (isUnreachableRegion(region)) {
        // The bucket lives in a region the fleet cannot reach, so the regionalized describe below would only sit
        // through the SDK retry budget before timing out. Skip it up front to keep the sweep inside its wall-clock
        // budget; the bucket will be revisited on a run from a host that can reach the region.
        console.log(`Skipping bucket ${bucket.Name} for account ${account.accountId}: region ${region} is unreachable.`);
        continue;
      }
      // Operations on buckets created in opt-in regions appear to require region-specific clients
      const regionalizedClient = new S3Client({
        region,
        credentials: account.credentials,
      });
      const getBucketTaggingCommand = new GetBucketTaggingCommand({ Bucket: bucket.Name });
      const bucketDetails = await regionalizedClient.send(getBucketTaggingCommand);
      const jobId = getJobId(bucketDetails.TagSet);
      if (jobId) {
        result.push({
          name: bucket.Name,
          jobId,
          region,
        });
      }
    } catch (e) {
      // TODO: Why do we process the bucket even with these particular errors?
      if (e.name === 'NoSuchTagSet' || e.name === 'NoSuchBucket') {
        result.push({
          name: bucket.Name,
          region: region ?? 'us-east-1',
        });
      } else if (e.name === 'InvalidToken') {
        // We see some buckets in some accounts that were somehow created in an opt-in region different from the one to which the account is
        // actually opted in. We don't quite know how this happened, but for now, we'll make a note of the inconsistency and continue
        // processing the rest of the buckets.
        console.error(`Skipping processing ${account.accountId}, bucket ${bucket.Name}`, e);
      } else {
        // Every remaining failure is scoped to this one bucket, and a bucket lives in exactly one region, so a
        // region being unreachable (e.g. ETIMEDOUT) can only ever mean "this bucket is unprocessable right now".
        // Rethrowing here used to reject cleanupAccount's Promise.all and abort the run for every account, which
        // let stacks pile up to the CFN quota, so skip the bucket and keep sweeping the remaining regions. Only an
        // unreachable region is a plain skip; any other failure is remembered and fails the run at the end.
        skipOrDefer(`Describing bucket ${bucket.Name} for account ${account.accountId}-${region ?? 'unknown region'}`, e);
      }
    }
  }

  return result;
};

/**
 * extract and moves CodeBuild job details
 */
const extractCCIJobInfo = (record: S3BucketInfo | StackInfo | AmplifyAppInfo, buildInfos: Record<string, Build[]>): CBJobInfo => {
  const buildId = _.get(record, ['0', 'jobId']);
  return {
    buildBatchArn: _.get(buildInfos, [buildId, '0', 'buildBatchArn']),
    projectName: _.get(buildInfos, [buildId, '0', 'projectName']),
    buildComplete: _.get(buildInfos, [buildId, '0', 'buildComplete']),
    cbJobDetails: _.get(buildInfos, [buildId, '0']),
    buildStatus: _.get(buildInfos, [buildId, '0', 'buildStatus']),
  };
};

/**
 * Merges stale resources and returns a list grouped by the CodeBuild jobId. Amplify Apps that don't have
 * any backend environment are grouped as Orphan apps and apps that have Backend created by different CodeBuild jobs are
 * grouped as MULTI_JOB_APP. Any resource that do not have a CodeBuild job is grouped under UNKNOWN
 */
const mergeResourcesByCCIJob = async (
  amplifyApp: AmplifyAppInfo[],
  cfnStacks: StackInfo[],
  s3Buckets: S3BucketInfo[],
  orphanS3Buckets: S3BucketInfo[],
  orphanIamRoles: IamRoleInfo[],
  orphanIamPolicies: IamPolicyInfo[],
  orphanAppSyncApis: AppSyncApiInfo[],
  orphanRdsInstances: RdsInstanceInfo[],
): Promise<Record<string, ReportEntry>> => {
  const result: Record<string, ReportEntry> = {};

  const stacksByJobId = _.groupBy(cfnStacks, (stack: StackInfo) => _.get(stack, ['jobId'], UNKNOWN));

  const bucketByJobId = _.groupBy(s3Buckets, (bucketInfo: S3BucketInfo) => _.get(bucketInfo, ['jobId'], UNKNOWN));

  const amplifyAppByJobId = _.groupBy(amplifyApp, (appInfo: AmplifyAppInfo) => {
    if (Object.keys(appInfo.backends).length === 0) {
      return ORPHAN;
    }

    const buildIds = _.groupBy(appInfo.backends, (backendInfo) => _.get(backendInfo, ['jobId'], UNKNOWN));
    if (Object.keys(buildIds).length === 1) {
      return Object.keys(buildIds)[0];
    }

    return MULTI_JOB_APP;
  });
  const codeBuildJobIds: string[] = _.uniq([
    ...Object.keys(stacksByJobId),
    ...Object.keys(bucketByJobId),
    ...Object.keys(amplifyAppByJobId),
  ]).filter((jobId: string) => jobId !== UNKNOWN && jobId !== ORPHAN && jobId !== MULTI_JOB_APP);
  const buildInfos = await getJobCodeBuildDetails(codeBuildJobIds);
  const buildInfosByJobId = _.groupBy(buildInfos, (build: Build) => _.get(build, ['id']));
  _.mergeWith(
    result,
    _.pickBy(amplifyAppByJobId, (__, key) => key !== MULTI_JOB_APP),
    (val, src, key) => ({
      ...val,
      ...extractCCIJobInfo(src, buildInfosByJobId),
      jobId: key,
      amplifyApps: src,
    }),
  );

  _.mergeWith(
    result,
    stacksByJobId,
    (__: unknown, key: string) => key !== ORPHAN,
    (val, src, key) => ({
      ...val,
      ...extractCCIJobInfo(src, buildInfosByJobId),
      jobId: key,
      stacks: src,
    }),
  );

  _.mergeWith(result, bucketByJobId, (val, src, key) => ({
    ...val,
    ...extractCCIJobInfo(src, buildInfosByJobId),
    jobId: key,
    buckets: src,
  }));

  const orphanBuckets = {
    [ORPHAN]: orphanS3Buckets,
  };

  _.mergeWith(result, orphanBuckets, (val, src, key) => ({
    ...val,
    jobId: key,
    buckets: src,
  }));

  const orphanIamRolesGroup = {
    [ORPHAN]: orphanIamRoles,
  };

  _.mergeWith(result, orphanIamRolesGroup, (val, src, key) => ({
    ...val,
    jobId: key,
    roles: src,
  }));

  const orphanIamPoliciesGroup = {
    [ORPHAN]: orphanIamPolicies,
  };

  _.mergeWith(result, orphanIamPoliciesGroup, (val, src, key) => ({
    ...val,
    jobId: key,
    policies: src,
  }));

  const orphanAppSyncApisGroup = {
    [ORPHAN]: orphanAppSyncApis,
  };

  _.mergeWith(result, orphanAppSyncApisGroup, (val, src, key) => ({
    ...val,
    jobId: key,
    appSyncApis: src,
  }));

  const orphanRdsInstancesGroup = {
    [ORPHAN]: orphanRdsInstances,
  };

  _.mergeWith(result, orphanRdsInstancesGroup, (val, src, key) => ({
    ...val,
    jobId: key,
    instances: src,
  }));

  return result;
};

const deleteAmplifyApps = async (account: AWSAccountInfo, accountIndex: number, apps: AmplifyAppInfo[]): Promise<void> => {
  await Promise.all(apps.map((app) => deleteAmplifyApp(account, accountIndex, app)));
};

const deleteAmplifyApp = async (account: AWSAccountInfo, accountIndex: number, app: AmplifyAppInfo): Promise<void> => {
  const { name, appId, region } = app;
  console.log(`${generateAccountInfo(account, accountIndex)} Deleting App ${name}(${appId})`);
  const amplifyClient = new AmplifyClient({ credentials: account.credentials, region });
  try {
    const deleteAppCommand = new DeleteAppCommand({ appId });
    await amplifyClient.send(deleteAppCommand);
    console.log(`${generateAccountInfo(account, accountIndex)} Deleted App ${name}(${appId}) in ${region}`);
  } catch (e) {
    console.log('Error', JSON.stringify(e));
    console.log(`${generateAccountInfo(account, accountIndex)} Deleting Amplify App ${appId} failed with the following error`, e);
    if (e.name === 'ExpiredTokenException') {
      handleExpiredTokenException();
    }
  }
};

const deleteIamRoles = async (account: AWSAccountInfo, accountIndex: number, roles: IamRoleInfo[]): Promise<void> => {
  // Sending consecutive delete role requests is throwing Rate limit exceeded exception.
  // We introduce a brief delay between batches
  const batchSize = 20;
  for (let i = 0; i < roles.length; i += batchSize) {
    const rolesToDelete = roles.slice(i, i + batchSize);
    await Promise.all(rolesToDelete.map((role) => deleteIamRole(account, accountIndex, role)));
    await sleep(5000);
  }
};

const deleteIamRole = async (account: AWSAccountInfo, accountIndex: number, role: IamRoleInfo): Promise<void> => {
  const { name: roleName } = role;
  try {
    console.log(`${generateAccountInfo(account, accountIndex)} Deleting Iam Role ${roleName}`);
    const iamClient = new IAMClient({ credentials: account.credentials });
    await deleteAttachedRolePolicies(account, accountIndex, roleName);
    await deleteRolePolicies(account, accountIndex, roleName);
    await iamClient.send(new DeleteRoleCommand({ RoleName: roleName }));
    console.log(`${generateAccountInfo(account, accountIndex)} Deleted Iam Role ${roleName}`);
  } catch (e) {
    console.log('Error', JSON.stringify(e));
    console.log(`${generateAccountInfo(account, accountIndex)} Deleting iam role ${roleName} failed with error ${e.message}`);
    if (e.name === 'ExpiredTokenException') {
      handleExpiredTokenException();
    }
  }
};

const deleteAttachedRolePolicies = async (account: AWSAccountInfo, accountIndex: number, roleName: string): Promise<void> => {
  const iamClient = new IAMClient({ credentials: account.credentials });
  const rolePolicies = await iamClient.send(new ListAttachedRolePoliciesCommand({ RoleName: roleName }));
  await Promise.all(rolePolicies.AttachedPolicies.map((policy) => detachIamAttachedRolePolicy(account, accountIndex, roleName, policy)));
};

const detachIamAttachedRolePolicy = async (
  account: AWSAccountInfo,
  accountIndex: number,
  roleName: string,
  policy: AttachedPolicy,
): Promise<void> => {
  try {
    console.log(`${generateAccountInfo(account, accountIndex)} Detach Iam Attached Role Policy ${policy.PolicyName}`);
    const iamClient = new IAMClient({ credentials: account.credentials });
    await iamClient.send(new DetachRolePolicyCommand({ RoleName: roleName, PolicyArn: policy.PolicyArn }));
  } catch (e) {
    console.log(`${generateAccountInfo(account, accountIndex)} Detach iam role policy ${policy.PolicyName} failed with error ${e.message}`);
    if (e.name === 'ExpiredTokenException') {
      handleExpiredTokenException();
    }
  }
};

const deleteRolePolicies = async (account: AWSAccountInfo, accountIndex: number, roleName: string): Promise<void> => {
  const iamClient = new IAMClient({ credentials: account.credentials });
  const rolePolicies = await iamClient.send(new ListRolePoliciesCommand({ RoleName: roleName }));
  await Promise.all(rolePolicies.PolicyNames.map((policy) => deleteIamRolePolicy(account, accountIndex, roleName, policy)));
};

const deleteIamRolePolicy = async (account: AWSAccountInfo, accountIndex: number, roleName: string, policyName: string): Promise<void> => {
  try {
    console.log(`${generateAccountInfo(account, accountIndex)} Deleting Iam Role Policy ${policyName}`);
    const iamClient = new IAMClient({ credentials: account.credentials });
    await iamClient.send(new DeleteRolePolicyCommand({ RoleName: roleName, PolicyName: policyName }));
  } catch (e) {
    console.log('Error', JSON.stringify(e));
    console.log(`${generateAccountInfo(account, accountIndex)} Deleting iam role policy ${policyName} failed with error ${e.message}`);
    if (e.name === 'ExpiredTokenException') {
      handleExpiredTokenException();
    }
  }
};

const deleteIamPolicies = async (account: AWSAccountInfo, accountIndex: number, policies: IamPolicyInfo[]): Promise<void> => {
  // IAM throttles consecutive delete requests, so batch with a brief pause between batches (mirrors deleteIamRoles).
  const batchSize = 20;
  for (let i = 0; i < policies.length; i += batchSize) {
    const policiesToDelete = policies.slice(i, i + batchSize);
    await Promise.all(policiesToDelete.map((policy) => deleteIamPolicy(account, accountIndex, policy)));
    await sleep(5000);
  }
};

export const deleteIamPolicy = async (account: AWSAccountInfo, accountIndex: number, policy: IamPolicyInfo): Promise<void> => {
  const { name, arn } = policy;
  try {
    console.log(`${generateAccountInfo(account, accountIndex)} Deleting Iam Policy ${name}`);
    const iamClient = new IAMClient({ credentials: account.credentials });
    // A managed policy cannot be deleted while it has non-default versions, so remove those first.
    const versions = await iamClient.send(new ListPolicyVersionsCommand({ PolicyArn: arn }));
    await Promise.all(
      (versions.Versions ?? [])
        .filter((v) => !v.IsDefaultVersion)
        .map((v) => iamClient.send(new DeletePolicyVersionCommand({ PolicyArn: arn, VersionId: v.VersionId }))),
    );
    await iamClient.send(new DeletePolicyCommand({ PolicyArn: arn }));
    console.log(`${generateAccountInfo(account, accountIndex)} Deleted Iam Policy ${name}`);
  } catch (e) {
    console.log('Error', JSON.stringify(e));
    console.log(`${generateAccountInfo(account, accountIndex)} Deleting iam policy ${name} failed with error ${e.message}`);
    if (e.name === 'ExpiredTokenException') {
      handleExpiredTokenException();
    }
  }
};

const deleteAppSyncApis = async (account: AWSAccountInfo, accountIndex: number, apis: AppSyncApiInfo[]): Promise<void> => {
  await Promise.all(apis.map((api) => deleteAppSyncApi(account, accountIndex, api)));
};

const deleteAppSyncApi = async (account: AWSAccountInfo, accountIndex: number, api: AppSyncApiInfo): Promise<void> => {
  const { name, apiId, region } = api;
  try {
    console.log(`${generateAccountInfo(account, accountIndex)} Deleting AppSync API ${name}(${apiId})`);
    const appSyncClient = new AppSyncClient({ credentials: account.credentials, region });
    await appSyncClient.send(new DeleteGraphqlApiCommand({ apiId }));
    console.log(`${generateAccountInfo(account, accountIndex)} Deleted AppSync API ${name}(${apiId}) in ${region}`);
  } catch (e) {
    console.log('Error', JSON.stringify(e));
    console.log(`${generateAccountInfo(account, accountIndex)} Deleting AppSync API ${apiId} failed with error ${e.message}`);
    if (e.name === 'ExpiredTokenException') {
      handleExpiredTokenException();
    }
  }
};

const deleteBuckets = async (account: AWSAccountInfo, accountIndex: number, buckets: S3BucketInfo[]): Promise<void> => {
  await Promise.all(buckets.map((bucket) => deleteBucket(account, accountIndex, bucket)));
};

const deleteBucket = async (account: AWSAccountInfo, accountIndex: number, bucket: S3BucketInfo): Promise<void> => {
  const { name } = bucket;
  try {
    console.log(`${generateAccountInfo(account, accountIndex)} Deleting S3 Bucket ${name}`);
    const regionalizedS3Client = new S3Client({
      region: bucket.region,
      credentials: account.credentials,
    });
    await deleteS3Bucket(name, regionalizedS3Client);
    console.log(`${generateAccountInfo(account, accountIndex)} Deleted S3 Bucket ${name} in ${bucket.region}`);
  } catch (e) {
    console.log(`${generateAccountInfo(account, accountIndex)} Deleting bucket ${name} failed with error ${e.message}`);
    if (e.name === 'ExpiredTokenException') {
      handleExpiredTokenException();
    }
  }
};

const deleteRdsInstances = async (account: AWSAccountInfo, accountIndex: number, instances: RdsInstanceInfo[]): Promise<void> => {
  await Promise.all(instances.map((instance) => deleteRdsInstance(account, accountIndex, instance)));
};

const deleteRdsInstance = async (account: AWSAccountInfo, accountIndex: number, instance: RdsInstanceInfo): Promise<void> => {
  const { identifier, region } = instance;
  console.log(`${generateAccountInfo(account, accountIndex)} Deleting RDS instance ${identifier}`);
  try {
    const rdsClient = new RDSClient({ credentials: account.credentials, region });
    await rdsClient.send(new DeleteDBInstanceCommand({ DBInstanceIdentifier: identifier, SkipFinalSnapshot: true }));
    console.log(`${generateAccountInfo(account, accountIndex)} Deleted RDS instance ${identifier} in ${region}`);
  } catch (e) {
    console.log('Error', JSON.stringify(e));
    console.log(`${generateAccountInfo(account, accountIndex)} Deleting instance ${identifier} failed with error ${e.message}`);
    if (e.name === 'ExpiredTokenException') {
      handleExpiredTokenException();
    }
  }
};

const deleteCfnStacks = async (account: AWSAccountInfo, accountIndex: number, stacks: StackInfo[]): Promise<void> => {
  await Promise.all(stacks.map((stack) => deleteCfnStack(account, accountIndex, stack)));
};

const deleteCfnStack = async (account: AWSAccountInfo, accountIndex: number, stack: StackInfo): Promise<void> => {
  const { stackName, region, resourcesFailedToDelete } = stack;
  const resourceToRetain = resourcesFailedToDelete && resourcesFailedToDelete.length ? resourcesFailedToDelete : undefined;
  console.log(`${generateAccountInfo(account, accountIndex)} Deleting CloudFormation stack ${stackName}`);
  try {
    const cfnClient = new CloudFormationClient({ credentials: account.credentials, region, retryStrategy });
    await cfnClient.send(
      new DeleteStackCommand({
        StackName: stackName,
        RetainResources: resourceToRetain,
        DeletionMode: 'FORCE_DELETE_STACK',
      }),
    );
    await waitUntilStackDeleteComplete({ client: cfnClient, maxWaitTime: 600 }, { StackName: stackName });
    console.log(`${generateAccountInfo(account, accountIndex)} Deleted CloudFormation stack ${stackName} in ${region}`);
  } catch (e) {
    console.log('Error', JSON.stringify(e));
    console.log(`Deleting CloudFormation stack ${stackName} failed with error ${e.message}`);
    if (e.name === 'ExpiredTokenException') {
      handleExpiredTokenException();
    }
  }
};

const generateReport = (jobs: _.Dictionary<ReportEntry>, accountIdx: number): void => {
  const reportPath = path.join(reportPathDir, `stale-resources-${accountIdx}.json`);
  fs.ensureFileSync(reportPath);
  fs.writeFileSync(reportPath, JSON.stringify(jobs, null, 4));
};

/**
 * While we basically fan-out deletes elsewhere in this script, leaving the app->cfn->bucket delete process
 * serial within a given account, it's not immediately clear if this is necessary, but seems possibly valuable.
 */
const deleteResources = async (
  account: AWSAccountInfo,
  accountIndex: number,
  staleResources: Record<string, ReportEntry>,
): Promise<void> => {
  // Tally what this account is about to delete so the log carries a per-account summary alongside the per-resource
  // "Deleting X" / "Deleted X" lines. The per-resource "Deleted" lines are the source of truth for what actually
  // succeeded; this summary is the count of what was queued for deletion.
  let appCount = 0;
  let stackCount = 0;
  let bucketCount = 0;
  let roleCount = 0;
  let policyCount = 0;
  let appSyncApiCount = 0;
  let instanceCount = 0;
  for (const jobId of Object.keys(staleResources)) {
    const resources = staleResources[jobId];
    if (resources.amplifyApps) {
      const apps = Object.values(resources.amplifyApps);
      appCount += apps.length;
      await deleteAmplifyApps(account, accountIndex, apps);
    }

    if (resources.stacks) {
      const stacks = Object.values(resources.stacks);
      stackCount += stacks.length;
      await deleteCfnStacks(account, accountIndex, stacks);
    }

    if (resources.buckets) {
      const buckets = Object.values(resources.buckets);
      bucketCount += buckets.length;
      await deleteBuckets(account, accountIndex, buckets);
    }

    if (resources.roles) {
      const roles = Object.values(resources.roles);
      roleCount += roles.length;
      await deleteIamRoles(account, accountIndex, roles);
    }

    if (resources.policies) {
      const policies = Object.values(resources.policies);
      policyCount += policies.length;
      await deleteIamPolicies(account, accountIndex, policies);
    }

    if (resources.appSyncApis) {
      const appSyncApis = Object.values(resources.appSyncApis);
      appSyncApiCount += appSyncApis.length;
      await deleteAppSyncApis(account, accountIndex, appSyncApis);
    }

    if (resources.instances) {
      const instances = Object.values(resources.instances);
      instanceCount += instances.length;
      await deleteRdsInstances(account, accountIndex, instances);
    }
  }
  console.log(
    `${generateAccountInfo(
      account,
      accountIndex,
    )} Queued for deletion: ${appCount} Amplify app(s), ${stackCount} CloudFormation stack(s), ` +
      `${bucketCount} S3 bucket(s), ${roleCount} IAM role(s), ${policyCount} IAM policy(ies), ${appSyncApiCount} AppSync API(s), ${instanceCount} RDS instance(s). ` +
      `See the per-resource "Deleted" lines above for what succeeded.`,
  );
};

/**
 * Grab the right CodeBuild filter based on args passed in.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const getFilterPredicate = (args: any): JobFilterPredicate => {
  const filterByJobId = (jobId: string) => (job: ReportEntry) => job.jobId === jobId;
  const filterByBuildBatchArn = (buildBatchArn: string) => (job: ReportEntry) => job.buildBatchArn === buildBatchArn;
  const filterAllStaleResources = () => (job: ReportEntry) => job.buildComplete || job.jobId === ORPHAN;

  if (args._.length === 0) {
    return filterAllStaleResources();
  }
  if (args._[0] === 'buildBatchArn') {
    return filterByBuildBatchArn(args.buildBatchArn as string);
  }
  if (args._[0] === 'job') {
    return filterByJobId(args.jobId as string);
  }
  throw Error('Invalid args config');
};

/**
 * Retrieve the accounts to process for potential cleanup. By default we will attempt
 * to get all accounts within the root account organization.
 */
const getAccountsToCleanup = async (): Promise<AWSAccountInfo[]> => {
  const cleanupTag = new Date().toISOString().replace(/:/g, '').replace(/\..+$/, '');

  const parentAccountCreds = fromTemporaryCredentials({
    params: {
      RoleArn: process.env.TEST_ACCOUNT_ROLE,
      RoleSessionName: `cleanupSession${cleanupTag}`,
    },
    clientConfig: {
      region: 'us-east-1',
    },
  });

  const stsClientForE2E = new STSClient({ credentials: parentAccountCreds, region: 'us-east-1' });
  const parentAccountIdentity = await stsClientForE2E.send(new GetCallerIdentityCommand({}));
  const orgApi = new OrganizationsClient({
    region: 'us-east-1',
    credentials: parentAccountCreds,
  });

  try {
    const orgAccounts = await orgApi.send(new ListAccountsCommand({}));
    const accountCredentialPromises = orgAccounts.Accounts.map(async (account) => {
      if (account.Id === parentAccountIdentity.Account) {
        return {
          accountId: account.Id,
          credentials: parentAccountCreds,
        };
      }
      return {
        accountId: account.Id,
        credentials: fromTemporaryCredentials({
          params: {
            RoleArn: `arn:aws:iam::${account.Id}:role/OrganizationAccountAccessRole`,
            RoleSessionName: `cleanupSession${cleanupTag}`,
          },
          masterCredentials: parentAccountCreds,
          clientConfig: {
            region: 'us-east-1',
          },
        }),
      };
    });
    return await Promise.all(accountCredentialPromises);
  } catch (e) {
    console.log('Error', JSON.stringify(e));
    console.error(e);
    console.log(
      'Error assuming child account role. This could be because the script is already running from within a child account. Running on current AWS account only.',
    );
    return [
      {
        accountId: parentAccountIdentity.Account,
        credentials: parentAccountCreds,
      },
    ];
  }
};

const cleanupAccount = async (account: AWSAccountInfo, accountIndex: number, filterPredicate: JobFilterPredicate): Promise<void> => {
  const appPromises = testRegions.map((region) => getAmplifyApps(account, region));
  const stackPromises = testRegions.map((region) => getStacks(account, region));
  const bucketPromise = getS3Buckets(account);
  const orphanBucketPromise = getOrphanS3TestBuckets(account);
  const orphanIamRolesPromise = getOrphanTestIamRoles(account);
  const orphanIamPoliciesPromise = getOrphanTestIamPolicies(account);
  const orphanAppSyncApisPromise = testRegions.map((region) => getOrphanTestAppSyncApis(account, region));
  const orphanRdsInstancesPromise = testRegions.map((region) => getOrphanRdsInstances(account, region));
  const cfnResourcesPromise = testRegions.map((region) => getAllCfnManagedResources(account, region));

  const cfnManagedByRegion = await Promise.all(cfnResourcesPromise);
  const cfnManaged = setUnion(...cfnManagedByRegion.map((managed) => managed.resources));
  const cfnManagedComplete = cfnManagedByRegion.every((managed) => managed.complete);
  if (!cfnManagedComplete) {
    console.log(
      `${generateAccountInfo(account, accountIndex)} Could not read every stack in every region, so no resource outside a stack ` +
        '(buckets, roles, policies, AppSync APIs, RDS instances) is deleted in this run. Stacks and apps are still cleaned up.',
    );
  }

  const apps = (await Promise.all(appPromises)).flat();
  const stacks = (await Promise.all(stackPromises)).flat();
  const buckets = filterUnmanagedResources(await bucketPromise, cfnManaged, cfnManagedComplete, 'AWS::S3::Bucket', (x) => x.name);
  const orphanBuckets = filterUnmanagedResources(
    await orphanBucketPromise,
    cfnManaged,
    cfnManagedComplete,
    'AWS::S3::Bucket',
    (x) => x.name,
  );
  const orphanIamRoles = filterUnmanagedResources(
    await orphanIamRolesPromise,
    cfnManaged,
    cfnManagedComplete,
    'AWS::IAM::Role',
    (x) => x.name,
  );
  const orphanIamPolicies = filterUnmanagedResources(
    await orphanIamPoliciesPromise,
    cfnManaged,
    cfnManagedComplete,
    'AWS::IAM::ManagedPolicy',
    (x) => x.arn,
  );
  const orphanAppSyncApis = filterUnmanagedAppSyncApis(
    (await Promise.all(orphanAppSyncApisPromise)).flat(),
    cfnManaged,
    cfnManagedComplete,
  );
  const orphanRdsInstances = filterUnmanagedResources(
    (await Promise.all(orphanRdsInstancesPromise)).flat(),
    cfnManaged,
    cfnManagedComplete,
    'AWS::RDS::DBInstance',
    (b) => b.identifier,
  );

  const allResources = await mergeResourcesByCCIJob(
    apps,
    stacks,
    buckets,
    orphanBuckets,
    orphanIamRoles,
    orphanIamPolicies,
    orphanAppSyncApis,
    orphanRdsInstances,
  );
  const staleResources = _.pickBy(allResources, filterPredicate);

  generateReport(staleResources, accountIndex);
  if (process.env.SKIP_DELETE) {
    console.log('🧸 Skipping delete ($SKIP_DELETE)');
  } else {
    await deleteResources(account, accountIndex, staleResources);
  }
  console.log(`${generateAccountInfo(account, accountIndex)} Cleanup done!`);
};

const generateAccountInfo = (account: AWSAccountInfo, accountIndex: number): string => {
  return `[ACCOUNT ${accountIndex}][${account.accountId}]`;
};

/**
 * Execute the cleanup script.
 * Cleanup will happen in parallel across all accounts within a given organization,
 * based on the requested filter parameters (i.e. for a given workflow, job, or all stale resources).
 * Logs are emitted for given account ids anywhere we've fanned out, but we use an indexing scheme instead
 * of account ids since the logs these are written to will be effectively public.
 */
const cleanup = async (): Promise<void> => {
  const args = yargs
    .command('*', 'clean up all the stale resources')
    .command('buildBatchArn <build-batch-arn>', 'clean all the resources created by batch build', (_yargs) => {
      _yargs.positional('buildBatchArn', {
        describe: 'ARN of batch build',
        type: 'string',
        demandOption: '',
      });
    })
    .command('job <jobId>', 'clean all the resource created by a job', (_yargs) => {
      _yargs.positional('jobId', {
        describe: 'job id of the job',
        type: 'string',
      });
    })
    .help().argv;
  config();

  const filterPredicate = getFilterPredicate(args);
  const accounts = await getAccountsToCleanup();

  // Do a limited amount of accounts in parallel. Otherwise there are too many and the machine might
  // have trouble resolving DNS, and generally doing the network things it needs to do.
  for (const batch of chunk(2, accounts)) {
    await Promise.all(
      batch.map(async (account, i) => {
        console.log(`${generateAccountInfo(account, i)} is under cleanup`);
        return cleanupAccount(account, i, filterPredicate);
      }),
    );
  }

  console.log('Done cleaning all accounts!');
  failIfAnyFailureWasDeferred();
};

// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
function before(a: Date, b: Date) {
  return a.getTime() < b.getTime();
}

function setUnion<A>(...xss: Set<A>[]): Set<A> {
  const ret = new Set<A>();
  for (const xs of xss) {
    for (const x of Array.from(xs)) {
      ret.add(x);
    }
  }
  return ret;
}

function chunk<A>(n: number, xs: A[]): A[][] {
  const ret: A[][] = [];
  for (let i = 0; i < xs.length; i += n) {
    ret.push(xs.slice(i, i + n));
  }
  return ret;
}

// Only sweep when invoked as a script (`yarn clean-e2e-resources`); importing this module from a unit test must not
// start deleting real resources.
if (require.main === module) {
  cleanup().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
}
