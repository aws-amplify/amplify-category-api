import { $TSContext, ApiCategoryFacade, pathManager } from '@aws-amplify/amplify-cli-core';
import { printer, prompter } from '@aws-amplify/amplify-prompts';
import { readProjectConfiguration } from 'graphql-transformer-core';
import inquirer from 'inquirer';
import { updateWalkthrough } from '../../../../provider-utils/awscloudformation/service-walkthroughs/appSync-walkthrough';
import { MIGRATION_GUIDE_URL } from '../../../../provider-utils/awscloudformation/utils/preserve-sync-fields';

jest.mock('@aws-amplify/amplify-prompts');
jest.mock('inquirer');
jest.mock('graphql-transformer-core', () => ({
  ...(jest.requireActual('graphql-transformer-core') as Record<string, unknown>),
  readProjectConfiguration: jest.fn(),
}));
jest.mock('../../../../provider-utils/awscloudformation/utils/check-appsync-api-migration', () => ({
  checkAppsyncApiResourceMigration: jest.fn(),
}));

const resourceDir = 'mocked/resource/path';
jest.spyOn(pathManager, 'getResourceDirectoryPath').mockReturnValue(resourceDir);
jest.spyOn(ApiCategoryFacade, 'getTransformerVersion').mockResolvedValue(2);

const readProjectConfigurationMock = readProjectConfiguration as jest.MockedFunction<typeof readProjectConfiguration>;
const inquirerPromptMock = inquirer.prompt as unknown as jest.Mock;
const yesOrNoMock = prompter.yesOrNo as jest.MockedFunction<typeof prompter.yesOrNo>;
const printerMock = printer as jest.Mocked<typeof printer>;

const contextStub = {
  prompt: { confirm: jest.fn(async () => false) },
  amplify: {
    getResourceStatus: jest.fn(async () => ({
      allResources: [
        {
          service: 'AppSync',
          providerPlugin: 'awscloudformation',
          resourceName: 'testApi',
          output: { authConfig: { defaultAuthentication: { authenticationType: 'AWS_IAM' }, additionalAuthenticationProviders: [] } },
        },
      ],
    })),
  },
} as unknown as $TSContext;

describe('AppSync update walkthrough: disable conflict detection', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    readProjectConfigurationMock.mockResolvedValue({
      schema: 'type Todo @model { id: ID! }',
      config: { Version: 5, ResolverConfig: { project: { ConflictDetection: 'VERSION', ConflictHandler: 'AUTOMERGE' } } },
    } as any);
    inquirerPromptMock.mockResolvedValue({ updateOption: 'DISABLE_CONFLICT' });
  });

  it('asks whether to keep the sync fields and passes the answer on without touching the schema yet', async () => {
    yesOrNoMock.mockResolvedValue(true);

    const result = await updateWalkthrough(contextStub);

    expect(yesOrNoMock).toHaveBeenCalledTimes(1);
    expect(yesOrNoMock.mock.calls[0][0]).toContain('Keep the _version, _deleted and _lastChangedAt fields on each @model?');
    expect(yesOrNoMock.mock.calls[0][1]).toBe(true);
    expect(result.artifactHandlerOptions).toEqual({ preserveSyncFields: true });
    expect(result.request.serviceModification.conflictResolution).toEqual({});
  });

  it('passes on a "no" answer and points to the migration guide', async () => {
    yesOrNoMock.mockResolvedValue(false);

    const result = await updateWalkthrough(contextStub);

    expect(result.artifactHandlerOptions).toEqual({ preserveSyncFields: false });
    expect(printerMock.info).toHaveBeenCalledWith(`Migration guide: ${MIGRATION_GUIDE_URL}`);
  });

  it('does not ask about sync fields for other update options', async () => {
    inquirerPromptMock.mockResolvedValueOnce({ updateOption: 'CONFLICT_STRATEGY' }).mockResolvedValueOnce({ conflictHandler: 'AUTOMERGE' });
    inquirerPromptMock.mockResolvedValue({});

    const result = await updateWalkthrough(contextStub);

    expect(yesOrNoMock).not.toHaveBeenCalled();
    expect(result.artifactHandlerOptions).toEqual({ preserveSyncFields: undefined });
  });
});
