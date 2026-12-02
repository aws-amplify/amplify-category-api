/* eslint-disable no-underscore-dangle */
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs-extra';
import { printer } from '@aws-amplify/amplify-prompts';
import { constructTransformerChain } from '@aws-amplify/graphql-transformer';
import { ConflictHandlerType } from '@aws-amplify/graphql-transformer-core';
import { testTransform } from '@aws-amplify/graphql-transformer-test-utils';
import { Kind, ObjectTypeDefinitionNode, parse, print } from 'graphql';
import {
  injectSyncFields,
  MIGRATION_GUIDE_URL,
  preserveSyncFieldsOnDisable,
  SCHEMA_BACKUP_INFIX,
} from '../../../../provider-utils/awscloudformation/utils/preserve-sync-fields';

jest.mock('@aws-amplify/amplify-prompts');

const mockedPrinter = printer as jest.Mocked<typeof printer>;

beforeEach(() => {
  jest.clearAllMocks();
});

/** Map of field name to printed type (e.g. `Int!`) for one object type of `schema`. */
const fieldTypesOf = (schema: string, typeName: string): Record<string, string> => {
  const definition = parse(schema).definitions.find(
    (d): d is ObjectTypeDefinitionNode => d.kind === Kind.OBJECT_TYPE_DEFINITION && d.name.value === typeName,
  );
  return Object.fromEntries((definition?.fields ?? []).map((f) => [f.name.value, print(f.type)]));
};

/** True if `typeName` declares all three sync fields with the scalar the transformer would emit (nullable or not). */
const hasAllSyncFields = (schema: string, typeName: string): boolean => {
  const types = fieldTypesOf(schema, typeName);
  return (
    /^Int!?$/.test(types._version ?? '') && /^Boolean!?$/.test(types._deleted ?? '') && /^AWSTimestamp!?$/.test(types._lastChangedAt ?? '')
  );
};

const printedMessages = (mock: { mock: { calls: unknown[][] } }): string => mock.mock.calls.map((args) => String(args[0])).join('\n');

describe('injectSyncFields', () => {
  it('adds the three sync fields to a @model type that lacks them', () => {
    const schema = `
      type Todo @model {
        id: ID!
        title: String!
      }
    `;
    const result = injectSyncFields(schema);
    expect(result.modifiedModels).toEqual(['Todo']);
    expect(result.manyToManyRelations).toEqual([]);
    expect(result.typeMismatches).toEqual([]);
    expect(hasAllSyncFields(result.updated, 'Todo')).toBe(true);
  });

  it('only inserts text, keeping comments, descriptions and formatting of the rest of the schema', () => {
    const schema = [
      '# Global comment',
      'input AMPLIFY { globalAuthRule: AuthRule = { allow: public } }',
      '',
      '"""',
      'A todo item',
      '"""',
      'type Todo @model   @auth(rules: [{allow: public}]) {',
      '    id: ID!',
      '    # what needs to be done',
      '    title: String! # inline comment',
      '    # trailing comment',
      '}',
      '',
      'type   NotAModel { id: ID }',
      '',
    ].join('\n');

    const result = injectSyncFields(schema);

    expect(result.updated).toBe(
      [
        '# Global comment',
        'input AMPLIFY { globalAuthRule: AuthRule = { allow: public } }',
        '',
        '"""',
        'A todo item',
        '"""',
        'type Todo @model   @auth(rules: [{allow: public}]) {',
        '    id: ID!',
        '    # what needs to be done',
        '    title: String! # inline comment',
        '    # trailing comment',
        '    _version: Int',
        '    _deleted: Boolean',
        '    _lastChangedAt: AWSTimestamp',
        '}',
        '',
        'type   NotAModel { id: ID }',
        '',
      ].join('\n'),
    );
  });

  it('keeps CRLF line endings', () => {
    const schema = 'type Todo @model {\r\n  id: ID!\r\n}\r\n';
    expect(injectSyncFields(schema).updated).toBe(
      'type Todo @model {\r\n  id: ID!\r\n  _version: Int\r\n  _deleted: Boolean\r\n  _lastChangedAt: AWSTimestamp\r\n}\r\n',
    );
  });

  it('appends inline when the closing brace shares a line with the fields', () => {
    expect(injectSyncFields('type Todo @model { id: ID! }').updated).toBe(
      'type Todo @model { id: ID! _version: Int _deleted: Boolean _lastChangedAt: AWSTimestamp }',
    );
    expect(injectSyncFields('type Todo @model {id: ID!}').updated).toBe(
      'type Todo @model {id: ID! _version: Int _deleted: Boolean _lastChangedAt: AWSTimestamp }',
    );
  });

  it('adds a field block to a @model type declared without fields', () => {
    const result = injectSyncFields('type Todo @model\n');
    expect(result.updated).toBe('type Todo @model {\n  _version: Int\n  _deleted: Boolean\n  _lastChangedAt: AWSTimestamp\n}\n');
    expect(hasAllSyncFields(result.updated, 'Todo')).toBe(true);
  });

  it('is idempotent: running twice yields the same output as once', () => {
    const schema = `
      type Todo @model {
        id: ID!
        title: String!
      }
    `;
    const once = injectSyncFields(schema);
    const twice = injectSyncFields(once.updated);
    expect(twice.updated).toBe(once.updated);
    expect(twice.modifiedModels).toEqual([]);
  });

  it('does not modify a @model that already declares all three fields', () => {
    const schema = `
      type Todo @model {
        id: ID!
        title: String!
        _version: Int
        _deleted: Boolean
        _lastChangedAt: AWSTimestamp
      }
    `;
    const result = injectSyncFields(schema);
    expect(result.modifiedModels).toEqual([]);
    expect(result.updated).toBe(schema);
  });

  it('accepts existing sync fields declared as non-null (e.g. Int!)', () => {
    const schema = `
      type Todo @model {
        id: ID!
        _version: Int!
        _deleted: Boolean!
        _lastChangedAt: AWSTimestamp!
      }
    `;
    const result = injectSyncFields(schema);
    expect(result.modifiedModels).toEqual([]);
    expect(result.typeMismatches).toEqual([]);
  });

  it('reports existing sync fields with an incompatible type and leaves them unchanged', () => {
    const schema = `
      type Todo @model {
        id: ID!
        _version: String
        _deleted: [Boolean]
      }
    `;
    const result = injectSyncFields(schema);
    expect(result.typeMismatches).toEqual([
      { modelName: 'Todo', fieldName: '_version', expectedType: 'Int', actualType: 'String' },
      { modelName: 'Todo', fieldName: '_deleted', expectedType: 'Boolean', actualType: '[Boolean]' },
    ]);
    expect(result.modifiedModels).toEqual(['Todo']);
    expect(fieldTypesOf(result.updated, 'Todo')).toEqual({
      id: 'ID!',
      _version: 'String',
      _deleted: '[Boolean]',
      _lastChangedAt: 'AWSTimestamp',
    });
  });

  it.each([
    ['_version only', 'type T @model { id: ID! _version: Int }'],
    ['_deleted only', 'type T @model { id: ID! _deleted: Boolean }'],
    ['_lastChangedAt only', 'type T @model { id: ID! _lastChangedAt: AWSTimestamp }'],
    ['_version + _deleted', 'type T @model { id: ID! _version: Int _deleted: Boolean }'],
    ['_version + _lastChangedAt', 'type T @model { id: ID! _version: Int _lastChangedAt: AWSTimestamp }'],
    ['_deleted + _lastChangedAt', 'type T @model { id: ID! _deleted: Boolean _lastChangedAt: AWSTimestamp }'],
  ])('fills in missing fields when some are already declared: %s', (_, schema) => {
    const result = injectSyncFields(schema);
    expect(result.modifiedModels).toEqual(['T']);
    expect(hasAllSyncFields(result.updated, 'T')).toBe(true);
    for (const field of ['_version', '_deleted', '_lastChangedAt']) {
      const count = (result.updated.match(new RegExp(`${field}:`, 'g')) ?? []).length;
      expect(count).toBe(1);
    }
  });

  it('ignores object types that are not annotated with @model, enums and scalars', () => {
    const schema = `
      enum Status { ACTIVE INACTIVE }
      scalar MyScalar
      type Todo @model {
        id: ID!
      }
      type NotAModel {
        id: ID!
      }
    `;
    const result = injectSyncFields(schema);
    expect(result.modifiedModels).toEqual(['Todo']);
    expect(fieldTypesOf(result.updated, 'NotAModel')).toEqual({ id: 'ID!' });
  });

  it('tracks @manyToMany relations by relationName and enumerates source models', () => {
    const schema = `
      type User @model { id: ID! }
      type Post @model {
        id: ID!
        tags: [Tag] @manyToMany(relationName: "PostTag")
        collaborators: [User] @manyToMany(relationName: "PostCollaborator")
      }
      type Tag @model {
        id: ID!
        posts: [Post] @manyToMany(relationName: "PostTag")
      }
    `;
    const result = injectSyncFields(schema);
    expect(result.manyToManyRelations).toEqual([
      { relationName: 'PostCollaborator', sourceModels: ['Post'] },
      { relationName: 'PostTag', sourceModels: ['Post', 'Tag'] },
    ]);
    expect(result.modifiedModels).toEqual(['User', 'Post', 'Tag']);
    expect(result.updated).not.toMatch(/type\s+PostTag\b/);
  });

  it('preserves directives on the type and on other fields', () => {
    const schema = `
      type Board @model
        @auth(rules: [{ allow: owner, ownerField: "owner", identityClaim: "email" }]) {
        id: ID!
        owner: String
        columns: [Column] @hasMany(indexName: "byBoard", fields: ["id"])
      }
      type Column @model {
        id: ID!
        boardID: ID! @index(name: "byBoard")
        board: Board @belongsTo(fields: ["boardID"])
      }
    `;
    const result = injectSyncFields(schema);
    expect(result.modifiedModels).toEqual(['Board', 'Column']);
    expect(result.updated.replace(/\s+_version: Int\s+_deleted: Boolean\s+_lastChangedAt: AWSTimestamp/g, '')).toBe(schema);
  });

  it('throws on syntactically invalid SDL (caller expected to catch)', () => {
    expect(() => injectSyncFields('type Broken @model { id: ID!')).toThrow();
  });
});

describe('transformer output for a schema with preserved sync fields', () => {
  const injected = injectSyncFields(`
    type Todo @model {
      id: ID!
      title: String!
    }
  `).updated;

  it('compiles with conflict detection disabled and exposes the fields in inputs and filters', () => {
    const out = testTransform({ schema: injected, transformers: constructTransformerChain() });
    const outputSchema = out.schema;

    for (const typeName of ['Todo', 'CreateTodoInput', 'UpdateTodoInput']) {
      const fields = parse(outputSchema).definitions.find((d) => 'name' in d && d.name?.value === typeName) as ObjectTypeDefinitionNode;
      const types = Object.fromEntries((fields.fields ?? []).map((f) => [f.name.value, print(f.type)]));
      expect(types).toMatchObject({ _version: 'Int', _deleted: 'Boolean', _lastChangedAt: 'AWSTimestamp' });
    }
    expect(outputSchema).toMatch(/input ModelTodoFilterInput \{[^}]*_version: ModelIntInput[^}]*\}/s);
    expect(outputSchema).toMatch(/input ModelTodoFilterInput \{[^}]*_deleted: ModelBooleanInput[^}]*\}/s);
    expect(outputSchema).not.toMatch(/syncTodos/);
  });

  it('fails when conflict detection is enabled again without removing the fields first', () => {
    expect(() =>
      testTransform({
        schema: injected,
        transformers: constructTransformerChain(),
        resolverConfig: { project: { ConflictDetection: 'VERSION', ConflictHandler: ConflictHandlerType.AUTOMERGE } },
      }),
    ).toThrow(/has already a field with name _(version|deleted|lastChangedAt)/);
  });
});

describe('preserveSyncFieldsOnDisable', () => {
  let tmpDir: string;

  const backupsIn = async (dir: string, rootName: string): Promise<string[]> =>
    (await fs.readdir(dir)).filter((name) => name.startsWith(`${rootName}${SCHEMA_BACKUP_INFIX}`)).sort();

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'preserve-sync-fields-test-'));
  });

  afterEach(async () => {
    await fs.remove(tmpDir);
  });

  it('rewrites schema.graphql and writes a timestamped backup of the previous version', async () => {
    const schemaPath = path.join(tmpDir, 'schema.graphql');
    const original = 'type Todo @model {\n  id: ID!\n  title: String!\n}\n';
    await fs.writeFile(schemaPath, original);

    await preserveSyncFieldsOnDisable(tmpDir);

    const backups = await backupsIn(tmpDir, 'schema.graphql');
    expect(backups).toHaveLength(1);
    expect(backups[0]).toMatch(/^schema\.graphql\.pre-disable-backup-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/);
    expect(await fs.readFile(path.join(tmpDir, backups[0]), 'utf8')).toBe(original);
    expect(hasAllSyncFields(await fs.readFile(schemaPath, 'utf8'), 'Todo')).toBe(true);
  });

  it('writes a new backup on every disable instead of keeping a stale one', async () => {
    const schemaPath = path.join(tmpDir, 'schema.graphql');
    const first = 'type Todo @model {\n  id: ID!\n}\n';
    const second = 'type Todo @model {\n  id: ID!\n  done: Boolean\n}\n';

    await fs.writeFile(schemaPath, first);
    await preserveSyncFieldsOnDisable(tmpDir);
    await fs.writeFile(schemaPath, second);
    await preserveSyncFieldsOnDisable(tmpDir);

    const backups = await backupsIn(tmpDir, 'schema.graphql');
    expect(backups).toHaveLength(2);
    const contents = await Promise.all(backups.map((name) => fs.readFile(path.join(tmpDir, name), 'utf8')));
    expect(contents.sort()).toEqual([first, second].sort());
  });

  it('updates every file of a schema/ directory and backs up the whole directory', async () => {
    const schemaDir = path.join(tmpDir, 'schema');
    await fs.outputFile(path.join(schemaDir, 'todo.graphql'), 'type Todo @model {\n  id: ID!\n}\n');
    await fs.outputFile(
      path.join(schemaDir, 'nested', 'tag.graphql'),
      'type Tag @model {\n  id: ID!\n  todos: [Todo] @manyToMany(relationName: "TodoTag")\n}\n',
    );
    await fs.outputFile(
      path.join(schemaDir, 'nested', 'post.graphql'),
      'type Post @model {\n  id: ID!\n  tags: [Tag] @manyToMany(relationName: "TodoTag")\n}\n',
    );
    await fs.outputFile(path.join(schemaDir, 'types.graphql'), 'type NotAModel {\n  id: ID!\n}\n');
    await fs.outputFile(path.join(schemaDir, '.hidden'), 'not a schema');

    await preserveSyncFieldsOnDisable(tmpDir);

    expect(hasAllSyncFields(await fs.readFile(path.join(schemaDir, 'todo.graphql'), 'utf8'), 'Todo')).toBe(true);
    expect(hasAllSyncFields(await fs.readFile(path.join(schemaDir, 'nested', 'tag.graphql'), 'utf8'), 'Tag')).toBe(true);
    expect(await fs.readFile(path.join(schemaDir, 'types.graphql'), 'utf8')).toBe('type NotAModel {\n  id: ID!\n}\n');
    expect(await fs.readFile(path.join(schemaDir, '.hidden'), 'utf8')).toBe('not a schema');

    const backups = await backupsIn(tmpDir, 'schema');
    expect(backups).toHaveLength(1);
    expect(await fs.readFile(path.join(tmpDir, backups[0], 'todo.graphql'), 'utf8')).toBe('type Todo @model {\n  id: ID!\n}\n');
    expect(printedMessages(mockedPrinter.warn)).toContain('  - TodoTag (Post, Tag)');
  });

  it('prefers schema.graphql over the schema/ directory, like the transformer', async () => {
    await fs.writeFile(path.join(tmpDir, 'schema.graphql'), 'type Todo @model {\n  id: ID!\n}\n');
    await fs.outputFile(path.join(tmpDir, 'schema', 'ignored.graphql'), 'type Ignored @model {\n  id: ID!\n}\n');

    await preserveSyncFieldsOnDisable(tmpDir);

    expect(await fs.readFile(path.join(tmpDir, 'schema', 'ignored.graphql'), 'utf8')).toBe('type Ignored @model {\n  id: ID!\n}\n');
  });

  it('changes nothing when one schema file fails to parse', async () => {
    const schemaDir = path.join(tmpDir, 'schema');
    await fs.outputFile(path.join(schemaDir, 'a.graphql'), 'type Todo @model {\n  id: ID!\n}\n');
    await fs.outputFile(path.join(schemaDir, 'b.graphql'), 'type Broken @model {');

    await expect(preserveSyncFieldsOnDisable(tmpDir)).resolves.toBeUndefined();

    expect(await fs.readFile(path.join(schemaDir, 'a.graphql'), 'utf8')).toBe('type Todo @model {\n  id: ID!\n}\n');
    expect(await backupsIn(tmpDir, 'schema')).toEqual([]);
    expect(printedMessages(mockedPrinter.warn)).toContain('b.graphql');
  });

  it('soft-fails when there is no schema (no throw)', async () => {
    await expect(preserveSyncFieldsOnDisable(tmpDir)).resolves.toBeUndefined();
    expect(await fs.readdir(tmpDir)).toEqual([]);
    expect(printedMessages(mockedPrinter.warn)).toContain('Skipping sync field preservation');
  });

  it('prints the migration checklist with a single printer.warn call and an injection summary', async () => {
    await fs.writeFile(path.join(tmpDir, 'schema.graphql'), 'type Todo @model {\n  id: ID!\n}\n');

    await preserveSyncFieldsOnDisable(tmpDir);

    expect(mockedPrinter.warn).toHaveBeenCalledTimes(1);
    const warnMessages = printedMessages(mockedPrinter.warn);
    const infoMessages = printedMessages(mockedPrinter.info);
    expect(warnMessages).toContain('DataStore to AppSync migration checklist');
    expect(warnMessages).toContain('delete<Model> mutations become hard deletes');
    expect(warnMessages).toContain('sync<Model> queries are no longer generated');
    expect(warnMessages).toContain('If you enable conflict detection again later');
    expect(warnMessages).toContain(MIGRATION_GUIDE_URL);
    expect(infoMessages).toContain('Added _version: Int, _deleted: Boolean, _lastChangedAt: AWSTimestamp to 1 @model type:');
    expect(infoMessages).toContain('  - Todo');
    expect(infoMessages).toContain(SCHEMA_BACKUP_INFIX);
    // eslint-disable-next-line no-control-regex
    expect(`${warnMessages}${infoMessages}`).toMatch(/^[\x00-\x7F]*$/);
  });

  it('warns about sync fields with an incompatible type', async () => {
    await fs.writeFile(path.join(tmpDir, 'schema.graphql'), 'type Todo @model {\n  id: ID!\n  _version: String\n}\n');

    await preserveSyncFieldsOnDisable(tmpDir);

    expect(printedMessages(mockedPrinter.warn)).toContain('  - Todo._version: String (expected Int)');
  });

  it('prints the "no changes needed" info and writes no backup when every @model already has the fields', async () => {
    await fs.writeFile(
      path.join(tmpDir, 'schema.graphql'),
      'type Todo @model {\n  id: ID!\n  _version: Int\n  _deleted: Boolean\n  _lastChangedAt: AWSTimestamp\n}\n',
    );

    await preserveSyncFieldsOnDisable(tmpDir);

    expect(printedMessages(mockedPrinter.info)).toContain('already declare _version');
    expect(await backupsIn(tmpDir, 'schema.graphql')).toEqual([]);
  });
});
