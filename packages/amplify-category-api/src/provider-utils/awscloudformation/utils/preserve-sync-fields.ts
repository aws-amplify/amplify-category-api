import * as path from 'path';
import * as fs from 'fs-extra';
import { printer } from '@aws-amplify/amplify-prompts';
import { parse, print, ArgumentNode, DirectiveNode, Kind, ObjectTypeDefinitionNode, StringValueNode, TypeNode } from 'graphql';
import { gqlSchemaFilename } from '../aws-constants';
import { SCHEMA_DIR_NAME } from '../../../graphql-transformer/constants';

/** URL of the DataStore to AppSync migration guide, surfaced in warning messages. */
export const MIGRATION_GUIDE_URL = 'https://docs.amplify.aws/gen1/react/build-a-backend/more-features/datastore/migrate-from-datastore';

/**
 * Infix of the timestamped backup written next to the schema before it is modified,
 * e.g. `schema.graphql.pre-disable-backup-2026-01-01T00-00-00-000Z` or `schema.pre-disable-backup-<timestamp>/`.
 */
export const SCHEMA_BACKUP_INFIX = '.pre-disable-backup-';

/** CLI flag that turns off sync field preservation for headless `amplify update api`. */
export const SKIP_PRESERVE_SYNC_FIELDS_FLAG = 'skip-preserve-sync-fields';

const SYNC_FIELD_NAMES = ['_version', '_deleted', '_lastChangedAt'] as const;

type SyncFieldName = (typeof SYNC_FIELD_NAMES)[number];

const SYNC_FIELD_TYPES: Record<SyncFieldName, string> = {
  _version: 'Int',
  _deleted: 'Boolean',
  _lastChangedAt: 'AWSTimestamp',
};

/** A `@manyToMany` relation; `relationName` also names the synthesized join type. */
export interface ManyToManyRelation {
  relationName: string;
  sourceModels: string[];
}

/** A `@model` field that uses a sync field name with a type the transformer would not emit. */
export interface SyncFieldTypeMismatch {
  modelName: string;
  fieldName: string;
  expectedType: string;
  actualType: string;
}

/** Result of {@link injectSyncFields}. */
export interface InjectSyncFieldsResult {
  updated: string;
  modifiedModels: string[];
  manyToManyRelations: ManyToManyRelation[];
  typeMismatches: SyncFieldTypeMismatch[];
}

interface TextInsertion {
  offset: number;
  text: string;
}

const MIGRATION_CHECKLIST = [
  'DataStore to AppSync migration checklist',
  'Disabling conflict detection is a breaking change for any client code that uses DataStore.',
  '- delete<Model> mutations become hard deletes: the DynamoDB item is removed instead of being marked _deleted: true.',
  '- Items that DataStore already soft-deleted stay in DynamoDB with _deleted: true. The _ttl based expiry of these',
  '  tombstones is turned off together with conflict detection, so filter them out in your app or delete them once.',
  '- _version is now a regular field. AppSync no longer increments it or uses it to detect conflicts.',
  '- sync<Model> queries are no longer generated, so DataStore cannot sync anymore. Use list<Model> queries and',
  '  onCreate<Model> / onUpdate<Model> / onDelete<Model> subscriptions instead.',
  '- If you enable conflict detection again later, remove _version, _deleted and _lastChangedAt from your schema',
  '  first. The transformer adds these fields itself and fails if they are already declared.',
  `Migration guide: ${MIGRATION_GUIDE_URL}`,
].join('\n');

const isModelType = (node: ObjectTypeDefinitionNode): boolean => (node.directives ?? []).some((d) => d.name.value === 'model');

const getRelationName = (directive: DirectiveNode): string | undefined => {
  const relArg = (directive.arguments ?? []).find((a: ArgumentNode) => a.name.value === 'relationName');
  if (!relArg || relArg.value.kind !== Kind.STRING) return undefined;
  return (relArg.value as StringValueNode).value;
};

const isCompatibleSyncFieldType = (type: TypeNode, expectedName: string): boolean => {
  const inner = type.kind === Kind.NON_NULL_TYPE ? type.type : type;
  return inner.kind === Kind.NAMED_TYPE && inner.name.value === expectedName;
};

const addRelationSources = (relationsByName: Map<string, Set<string>>, relationName: string, sourceModels: string[]): void => {
  const sources = relationsByName.get(relationName) ?? new Set<string>();
  sourceModels.forEach((m) => sources.add(m));
  relationsByName.set(relationName, sources);
};

const toSortedRelations = (relationsByName: Map<string, Set<string>>): ManyToManyRelation[] =>
  Array.from(relationsByName.entries())
    .map(([relationName, sources]) => ({ relationName, sourceModels: Array.from(sources).sort() }))
    .sort((a, b) => a.relationName.localeCompare(b.relationName));

const lineStartOf = (text: string, offset: number): number => text.lastIndexOf('\n', offset - 1) + 1;

const buildInsertion = (schemaText: string, node: ObjectTypeDefinitionNode, missing: SyncFieldName[]): TextInsertion => {
  const eol = schemaText.includes('\r\n') ? '\r\n' : '\n';
  const fieldDefinitions = missing.map((fieldName) => `${fieldName}: ${SYNC_FIELD_TYPES[fieldName]}`);
  const fields = node.fields ?? [];
  if (!node.loc || fields.some((f) => !f.loc)) {
    throw new Error(`missing source location for type ${node.name.value}`);
  }

  if (fields.length === 0) {
    return { offset: node.loc.end, text: ` {${eol}${fieldDefinitions.map((f) => `  ${f}${eol}`).join('')}}` };
  }

  const closingBrace = node.loc.end - 1;
  if (schemaText[closingBrace] !== '}') {
    throw new Error(`could not locate the closing brace of type ${node.name.value}`);
  }

  const lastField = fields[fields.length - 1];
  const lastFieldPrefix = schemaText.slice(lineStartOf(schemaText, lastField.loc.start), lastField.loc.start);
  const indent = /^[ \t]*$/.test(lastFieldPrefix) ? lastFieldPrefix : '  ';

  const braceLineStart = lineStartOf(schemaText, closingBrace);
  const braceOnOwnLine = braceLineStart > lastField.loc.end && /^[ \t]*$/.test(schemaText.slice(braceLineStart, closingBrace));
  if (braceOnOwnLine) {
    return { offset: braceLineStart, text: fieldDefinitions.map((f) => `${indent}${f}${eol}`).join('') };
  }

  const separator = /\s/.test(schemaText[closingBrace - 1]) ? '' : ' ';
  return { offset: closingBrace, text: `${separator}${fieldDefinitions.join(' ')} ` };
};

/**
 * Add `_version: Int`, `_deleted: Boolean` and `_lastChangedAt: AWSTimestamp` to every `@model` type that does not
 * declare them yet. The fields are inserted as text at the end of each type body, so the rest of the schema
 * (comments, formatting, ordering) is left untouched. Idempotent.
 *
 * Fields that already use a sync field name with an incompatible type are left alone and reported in
 * `typeMismatches`. `@manyToMany` relations are reported in `manyToManyRelations`, because their join types are
 * synthesized by the transformer and cannot be changed in the user schema.
 *
 * @throws if `schemaText` is not valid GraphQL SDL.
 */
export const injectSyncFields = (schemaText: string): InjectSyncFieldsResult => {
  const ast = parse(schemaText);
  const modifiedModels: string[] = [];
  const typeMismatches: SyncFieldTypeMismatch[] = [];
  const insertions: TextInsertion[] = [];
  const relationsByName = new Map<string, Set<string>>();

  for (const definition of ast.definitions) {
    if (definition.kind !== Kind.OBJECT_TYPE_DEFINITION || !isModelType(definition)) continue;
    const modelName = definition.name.value;
    const fields = definition.fields ?? [];

    for (const field of fields) {
      for (const directive of field.directives ?? []) {
        if (directive.name.value !== 'manyToMany') continue;
        const relationName = getRelationName(directive);
        if (relationName) addRelationSources(relationsByName, relationName, [modelName]);
      }
    }

    const missing: SyncFieldName[] = [];
    for (const fieldName of SYNC_FIELD_NAMES) {
      const existing = fields.find((f) => f.name.value === fieldName);
      if (!existing) {
        missing.push(fieldName);
      } else if (!isCompatibleSyncFieldType(existing.type, SYNC_FIELD_TYPES[fieldName])) {
        typeMismatches.push({ modelName, fieldName, expectedType: SYNC_FIELD_TYPES[fieldName], actualType: print(existing.type) });
      }
    }

    if (missing.length > 0) {
      insertions.push(buildInsertion(schemaText, definition, missing));
      modifiedModels.push(modelName);
    }
  }

  const updated = insertions
    .sort((a, b) => b.offset - a.offset)
    .reduce((text, { offset, text: inserted }) => text.slice(0, offset) + inserted + text.slice(offset), schemaText);

  return { updated, modifiedModels, manyToManyRelations: toSortedRelations(relationsByName), typeMismatches };
};

interface SchemaSource {
  /** `schema.graphql` or the `schema` directory, relative to the resource directory. */
  rootName: string;
  files: string[];
}

const listSchemaDirectoryFiles = async (directory: string): Promise<string[]> => {
  const files: string[] = [];
  for (const entry of (await fs.readdir(directory)).sort()) {
    if (entry.startsWith('.')) continue;
    const fullPath = path.join(directory, entry);
    const stats = await fs.lstat(fullPath);
    if (stats.isDirectory()) {
      files.push(...(await listSchemaDirectoryFiles(fullPath)));
    } else if (stats.isFile()) {
      files.push(fullPath);
    }
  }
  return files;
};

/** Mirrors the transformer's schema lookup: `schema.graphql` wins, otherwise every file in `schema/` is read. */
const findSchemaSource = async (resourceDir: string): Promise<SchemaSource | undefined> => {
  const schemaFile = path.join(resourceDir, gqlSchemaFilename);
  if (await fs.pathExists(schemaFile)) {
    return { rootName: gqlSchemaFilename, files: [schemaFile] };
  }
  const schemaDir = path.join(resourceDir, SCHEMA_DIR_NAME);
  if (await fs.pathExists(schemaDir)) {
    return { rootName: SCHEMA_DIR_NAME, files: await listSchemaDirectoryFiles(schemaDir) };
  }
  return undefined;
};

const backupSchema = async (resourceDir: string, rootName: string): Promise<string> => {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const base = path.join(resourceDir, `${rootName}${SCHEMA_BACKUP_INFIX}${stamp}`);
  let backupPath = base;
  for (let i = 1; await fs.pathExists(backupPath); i++) {
    backupPath = `${base}-${i}`;
  }
  await fs.copy(path.join(resourceDir, rootName), backupPath);
  return backupPath;
};

const printInjectionSummary = (modifiedModels: string[], backupPath: string | undefined): void => {
  if (modifiedModels.length === 0) {
    printer.info('All @model types already declare _version, _deleted and _lastChangedAt. No schema changes needed.');
    return;
  }
  const plural = modifiedModels.length === 1 ? '' : 's';
  printer.info(
    [
      `Added _version: Int, _deleted: Boolean, _lastChangedAt: AWSTimestamp to ${modifiedModels.length} @model type${plural}:`,
      ...modifiedModels.map((name) => `  - ${name}`),
      `Backup of the previous schema: ${backupPath}`,
    ].join('\n'),
  );
};

const printTypeMismatches = (typeMismatches: SyncFieldTypeMismatch[]): void => {
  if (typeMismatches.length === 0) return;
  printer.warn(
    [
      'These fields use a DataStore sync field name with a type DataStore clients do not expect. They were left unchanged:',
      ...typeMismatches.map((m) => `  - ${m.modelName}.${m.fieldName}: ${m.actualType} (expected ${m.expectedType})`),
    ].join('\n'),
  );
};

const printManyToManyNote = (manyToManyRelations: ManyToManyRelation[]): void => {
  if (manyToManyRelations.length === 0) return;
  printer.warn(
    [
      '@manyToMany join types are generated by the transformer, so their sync fields cannot be kept in your schema:',
      ...manyToManyRelations.map((rel) => `  - ${rel.relationName} (${rel.sourceModels.join(', ')})`),
      'Join items that DataStore soft-deleted (_deleted: true) stay in the join tables and are still returned by the',
      'relation fields, but without a _deleted field clients can no longer tell them apart from live connections.',
      'Delete those items with a one-time cleanup (DynamoDB Scan + DeleteItem where _deleted = true).',
    ].join('\n'),
  );
};

/**
 * Keep `_version`, `_deleted` and `_lastChangedAt` on every `@model` in the API schema (`schema.graphql`, or every
 * file of the `schema/` directory) when conflict detection is disabled, so existing clients that send or read these
 * fields keep working. Writes a timestamped backup of the schema before changing it and prints the migration
 * checklist. Soft-fails (warns and leaves the schema untouched) on I/O or parse errors.
 */
export const preserveSyncFieldsOnDisable = async (resourceDir: string): Promise<void> => {
  const source = await findSchemaSource(resourceDir);
  if (!source) {
    printer.warn(
      `No ${gqlSchemaFilename} or ${SCHEMA_DIR_NAME}/ directory found in ${resourceDir}. ` +
        'Skipping sync field preservation, add _version, _deleted and _lastChangedAt manually if your clients need them.',
    );
    return;
  }

  const results: { file: string; result: InjectSyncFieldsResult }[] = [];
  for (const file of source.files) {
    try {
      const original = (await fs.readFile(file)).toString();
      results.push({ file, result: injectSyncFields(original) });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      printer.warn(
        `Could not process ${file} (${msg}). Skipping sync field preservation, ` +
          'add _version, _deleted and _lastChangedAt manually if your clients need them.',
      );
      return;
    }
  }

  const changed = results.filter(({ result }) => result.modifiedModels.length > 0);
  let backupPath: string | undefined;
  try {
    if (changed.length > 0) {
      backupPath = await backupSchema(resourceDir, source.rootName);
      for (const { file, result } of changed) {
        await fs.writeFile(file, result.updated);
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    printer.warn(`Could not write the updated schema (${msg}). ${backupPath ? `A backup is at ${backupPath}.` : ''}`.trim());
    return;
  }

  const relationsByName = new Map<string, Set<string>>();
  for (const rel of results.flatMap(({ result }) => result.manyToManyRelations)) {
    addRelationSources(relationsByName, rel.relationName, rel.sourceModels);
  }

  printInjectionSummary(
    results.flatMap(({ result }) => result.modifiedModels),
    backupPath,
  );
  printTypeMismatches(results.flatMap(({ result }) => result.typeMismatches));
  printManyToManyNote(toSortedRelations(relationsByName));
  printer.warn(MIGRATION_CHECKLIST);
};
