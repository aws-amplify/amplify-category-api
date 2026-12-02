import { AddApiRequest, UpdateApiRequest } from 'amplify-headless-interface';

export interface ApiArtifactHandlerOptions {
  skipCompile?: boolean;
  /**
   * Whether to keep `_version`, `_deleted` and `_lastChangedAt` on every `@model` when the update disables conflict
   * detection. Defaults to `true`, unless the `--skip-preserve-sync-fields` CLI flag is set.
   */
  preserveSyncFields?: boolean;
}

export interface ApiArtifactHandler {
  createArtifacts(request: AddApiRequest): Promise<string>;
  updateArtifacts(request: UpdateApiRequest, opts?: ApiArtifactHandlerOptions): Promise<void>;
}
