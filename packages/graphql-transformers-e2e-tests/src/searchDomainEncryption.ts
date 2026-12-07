import { DeploymentResources } from 'graphql-transformer-core';

/**
 * Instance type for search domains in e2e tests. The transformer default (t2.small.elasticsearch) does not support
 * encryption at rest.
 */
export const SEARCH_DOMAIN_E2E_INSTANCE_TYPE = 'm5.large.elasticsearch';

/**
 * Turn on node-to-node encryption and encryption at rest for every search domain in the deployment, and use an
 * instance type that supports encryption at rest. Covers both the v1 and v2 transformers, whatever transform
 * parameters a test passes, so no transformer e2e test creates an unencrypted domain.
 * @param deploymentResources the transformer output to deploy
 */
export const encryptSearchDomains = (deploymentResources: DeploymentResources): void => {
  const templates = [deploymentResources.rootStack, ...Object.values(deploymentResources.stacks ?? {})];
  for (const template of templates) {
    for (const resource of Object.values<any>(template?.Resources ?? {})) {
      if (resource?.Type !== 'AWS::Elasticsearch::Domain') {
        continue;
      }
      resource.Properties = resource.Properties ?? {};
      resource.Properties.NodeToNodeEncryptionOptions = { Enabled: true };
      resource.Properties.EncryptionAtRestOptions = { ...(resource.Properties.EncryptionAtRestOptions ?? {}), Enabled: true };
      resource.Properties.ElasticsearchClusterConfig = {
        ...(resource.Properties.ElasticsearchClusterConfig ?? {}),
        InstanceType: SEARCH_DOMAIN_E2E_INSTANCE_TYPE,
      };
    }
  }
};
