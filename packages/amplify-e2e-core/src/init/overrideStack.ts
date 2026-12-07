import * as path from 'path';
import * as fs from 'fs-extra';
import { nspawn as spawn, getCLIPath } from '..';

export function amplifyOverrideApi(cwd: string, settings: any) {
  const args = ['override', 'api'];
  const chain = spawn(getCLIPath(), args, { cwd, stripColors: true });
  chain.wait('Do you want to edit override.ts file now?').sendNo().sendEof();
  return chain.runAsync();
}

export function buildOverrides(cwd: string, settings: any) {
  const args = ['build'];
  const chain = spawn(getCLIPath(), args, { cwd, stripColors: true });
  return chain.runAsync();
}

/**
 * Instance type used for @searchable domains in e2e tests. The CLI default (t2.small.elasticsearch) does not support
 * encryption at rest. This is the same type the transformer e2e tests use.
 */
export const SEARCHABLE_E2E_INSTANCE_TYPE = 'm5.large.elasticsearch';

const searchableEncryptionOverride = /* TypeScript */ `
export function override(resources: any): void {
  const domain = resources.opensearch && resources.opensearch.OpenSearchDomain;
  if (!domain) {
    return;
  }
  domain.encryptionAtRestOptions = { enabled: true };
  domain.addPropertyOverride('ElasticsearchClusterConfig.InstanceType', '${SEARCHABLE_E2E_INSTANCE_TYPE}');
}
`;

/**
 * Add an api override that turns on encryption at rest for the @searchable domain and moves it to an instance type
 * that supports it. The Gen 1 CLI has no setting for encryption at rest, so an override is the only way to set it.
 * Node-to-node encryption is set through transform.conf.json (see enableSearchNodeToNodeEncryptionByDefault) and is
 * not touched here. Only the v2 transformer supports overrides.
 * Call this after the api is added and before the push that creates the domain.
 * @param projRoot root directory for the project
 * @param apiName the name of the api resource
 */
export const addSearchableEncryptionOverride = async (projRoot: string, apiName: string): Promise<void> => {
  await amplifyOverrideApi(projRoot, {});
  const overrideFilePath = path.join(projRoot, 'amplify', 'backend', 'api', apiName, 'override.ts');
  fs.writeFileSync(overrideFilePath, searchableEncryptionOverride);
};
