import * as path from 'path';
import * as fs from 'fs-extra';
import { TRANSFORM_CONFIG_FILE_NAME } from 'graphql-transformer-core';
import { addFeatureFlag } from './feature-flags';

export function updateSchema(projectDir: string, projectName: string, schemaText: string, schemaFileName: string = 'schema.graphql') {
  const schemaPath = path.join(projectDir, 'amplify', 'backend', 'api', projectName, schemaFileName);
  fs.writeFileSync(schemaPath, schemaText);
  enableSearchNodeToNodeEncryptionByDefault(projectDir, projectName, schemaText);
}

/**
 * Turn on NodeToNodeEncryption in transform.conf.json when the schema uses @searchable, so test search domains
 * are created encrypted. The CLI leaves it off for new domains unless the config says otherwise.
 * A value the test already set (true or false) is kept. Only the v2 transformer reads this setting.
 * @param projectDir root directory for the project
 * @param apiName the name of the api resource
 * @param schemaText the schema being written
 */
export function enableSearchNodeToNodeEncryptionByDefault(projectDir: string, apiName: string, schemaText: string): void {
  if (!schemaText.includes('@searchable')) {
    return;
  }
  const configPath = path.join(projectDir, 'amplify', 'backend', 'api', apiName, TRANSFORM_CONFIG_FILE_NAME);
  if (!fs.existsSync(configPath)) {
    return;
  }
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  if (config.NodeToNodeEncryption !== undefined) {
    return;
  }
  config.NodeToNodeEncryption = true;
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
}

export function updateConfig(projectDir: string, projectName: string, config: any = {}) {
  const configPath = path.join(projectDir, 'amplify', 'backend', 'api', projectName, TRANSFORM_CONFIG_FILE_NAME);
  fs.writeFileSync(configPath, JSON.stringify(config, null, 4));
}

export function setCustomRolesConfig(projectDir: string, apiName: string, config: any = {}) {
  const configPath = path.join(projectDir, 'amplify', 'backend', 'api', apiName, 'custom-roles.json');
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
}

export function addCustomResolver(projectDir: string, apiName: string, resolverName: string, resolver: string) {
  const resolverPath = path.join(projectDir, 'amplify', 'backend', 'api', apiName, 'resolvers', resolverName);
  fs.writeFileSync(resolverPath, resolver);
}

export function writeToCustomResourcesJson(projectDir: string, apiName: string, json?: Object) {
  const jsonPath = path.join(projectDir, 'amplify', 'backend', 'api', apiName, 'stacks', 'CustomResources.json');
  const customResourceJson = JSON.parse(fs.readFileSync(jsonPath).toString());
  const mergedJson = { ...customResourceJson, ...json };
  fs.writeFileSync(jsonPath, JSON.stringify(mergedJson));
}

export function setTransformerVersionFlag(cwd: string, transformerVersion: number) {
  if (transformerVersion === 1) {
    addFeatureFlag(cwd, 'graphqltransformer', 'transformerVersion', 1);
    addFeatureFlag(cwd, 'graphqltransformer', 'useExperimentalPipelinedTransformer', false);
  }
}
