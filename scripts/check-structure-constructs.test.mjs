import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkStructure } from './check-structure.mjs';

async function check(files) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mangekyo-constructs-'));
  try {
    for (const [name, source] of Object.entries(files)) {
      const file = path.join(root, name);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, source);
    }
    return await checkStructure(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

const host = 'runtime/host/knowledge/packet-triage.ts';
const manifest = 'modules/content/package.json';
const pkg = exports => JSON.stringify({ name: '@mangekyo/module-content', exports });
const helper = 'modules/content/commands/question/writes.ts';
const write = 'export function writeQuestion() { return []; }';
const command = 'modules/content/commands/save-question.ts';
const declaration = `import { defineCommand as make } from '@mangekyo/kernel';
import { writeQuestion as run } from './question/writes.ts';
export default make({ type: 'content.saveQuestion', write: run });`;
const correct = 'modules/content/commands/correct-question.ts';
const shared = {
  [command]: declaration,
  [correct]: `import * as impl from './question/writes.ts';
const correct = defineCommand({ type: 'content.correctQuestion', write: impl.writeQuestion });
export default correct;`,
  [host]: "export const names = ['content.saveQuestion', 'content.correctQuestion'];",
};

async function rejects(files, file, reason) {
  const { ok, violations } = await check(files);
  expect(violations.some(v => v.includes(file) && v.includes(reason)), violations.join('\n')).toBe(true);
  expect(ok).toBe(false);
}

describe('MAN-218 runtime composition', () => {
  it.each([
    "import save from '@mangekyo/module-content/commands/save-packet-triage';",
    "export type Alias = typeof import('@mangekyo/module-x/commands/x');",
    "import alias = require('@mangekyo/module-content/derivers');",
    "const alias = require('@mangekyo/module-x/views/../commands/x');",
    "export * from '@mangekyo/module-x/%63ommands/x';",
    "export * from '../../../modules/content/views/../commands/save-question.ts';",
  ])('blocks private edges even without an installed package %s', async source => {
    await rejects({ [host]: source }, host, 'private construct');
  });

  it.each([
    "const packetHostModule: LoadedModule = { definition, facts, commands: new Map(), slots, derivers };",
    "export const renamed = { definition: d, facts: f, 'commands': c, slots: s, ['derivers']: v };",
    "export const clone = { ...content, commands: selected };",
    "export const clone = Object.assign({}, content, { derivers: new Map() });",
    "import type { LoadedModule as Part } from '@mangekyo/kernel/host-api';\nexport const fake = {} as Part;",
  ])('rejects home-made LoadedModule values %s', async source => {
    await rejects({ [host]: source }, host, 'LoadedModule');
  });

  it('allows actual loaders and reads on injected modules', async () => {
    const result = await check({
      [host]: `import { loadModuleDirectory as load, type LoadedModule } from '@mangekyo/kernel/host-api';
import { read } from '@mangekyo/module-content/views/commands-list';
export const open = (m: LoadedModule) => read(m.commands, { derivers: ['name'] });
export const plan = { decision, commands: [] };
export const loaded = load(directory);`,
      'runtime/host/server.ts': 'const loadHostModule = async (file: string) => import(pathToFileURL(file).href);',
      'modules/content/views/commands-list.ts': 'export const read = () => [];',
      [manifest]: pkg({ './views/commands-list': './views/commands-list.ts' }),
    });
    expect(result.violations).toEqual([]);
  });
});

describe('MAN-218 module exports', () => {
  it.each([
    { './commands/*': './commands/*.ts' },
    { './views/details': { import: './views/details.ts', types: ['./commands/details.ts'] } },
    { '.': { default: './views/../derivers/details.ts' } },
    { './*': './*.ts' },
  ])('checks both keys and all conditional export targets %j', async exports => {
    await rejects({
      [manifest]: pkg(exports),
      'modules/content/commands/details.ts': 'export const a = 1;',
      'modules/content/derivers/details.ts': 'export const b = 2;',
      'modules/content/views/details.ts': 'export const c = 3;',
    }, manifest, 'private construct');
  });
});

describe('MAN-218 loader boundaries', () => {
  it.each([
    'modules/content/commands/question/more/extra.ts',
    'modules/content/derivers/question-meta/effects_v2.ts',
    'modules/content/slots/more/hidden/extra.ts',
    'modules/content/views/private/run.ts',
    'modules/content/blocks/private/run.ts',
  ])('rejects files outside the private implementation layout %s', async file => {
    await rejects({ [file]: write }, file, 'outside');
  });

  it.each([
    "import { defineCommand as make } from '@mangekyo/kernel';\nexport const extra = make({});",
    "export const extra = defineFact({});",
    "export default defineSlot({});",
    "import * as k from '@mangekyo/kernel';\nexport const extra = k['define' + 'Command']({});",
  ])('a consumed helper cannot declare another construct %s', async extra => {
    await rejects({ [helper]: write + '\n' + extra, ...shared }, helper, 'declaration');
  });

  it('counts independent loaded command files, not references in the same command', async () => {
    await rejects({
      [helper]: write,
      [command]: declaration.replace('write: run', 'write: () => [run(), run()]'),
    }, helper, '"writeQuestion" has 1');
  });

  it('rejects private helper cycles without an entry', async () => {
    await rejects({
      [helper]: "import { other } from '../textbook/writes.ts';\nexport const run = () => other();",
      'modules/content/commands/textbook/writes.ts': "import { run } from '../question/writes.ts';\nexport const other = () => run();",
    }, helper, 'consumer');
  });

  it('accepts a chain only along a referenced export of another live helper', async () => {
    const nested = 'modules/content/commands/textbook/writes.ts';
    const files = {
      ...shared,
      [nested]: 'export const other = () => [];',
      [helper]: "import { other } from '../textbook/writes.ts';\nexport const writeQuestion = () => other();",
    };
    expect((await check(files)).violations).toEqual([]);
    await rejects({ ...files, [helper]: files[helper].replace('writeQuestion', 'unused') + '\n' + write }, nested, 'consumer');
  });

  it('keeps command implementations out of read-only projections even without re-export', async () => {
    const view = 'modules/content/views/summary.ts';
    await rejects({
      [view]: "import { run } from '../commands/knowledge-edge/writes.ts';\nexport function summary() { return run() + 1; }",
    }, view, 'private construct');
  });
});

describe('MAN-91 / MAN-212 private construct implementations', () => {
  const view = 'modules/content/views/summary.ts';
  const parse = 'modules/content/facts/question-v2/parse-input.ts';
  const logic = 'export function parseInput(value: string) { return value.trim(); }';
  const use = "import { parseInput as parse } from '../facts/question-v2/parse-input.ts';\n";
  const algorithm = 'modules/content/derivers/question-meta/score.ts';
  const deriver = 'modules/content/derivers/question-meta.ts';
  const score = 'export const score = (value: number) => value * 2;';
  const readScore = "import { score } from '../derivers/question-meta/score.ts';\n";
  const project = readScore + 'export const rank = (value: number) => score(value) + 1;';

  it.each([
    ['commands', 'defineCommand', "type: 'content.save', write: parse"],
    ['facts', 'defineFact', "type: 'content.input', schema: { parse }"],
    ['slots', 'defineSlot', "type: 'content.ready', key: parse"],
    ['derivers', 'defineDeriver', "name: 'content/ready', derive: parse"],
  ])('accepts one live declaration in %s and a same-module test', async (section, factory, fields) => {
    const file = parse.replace('/facts/', '/' + section + '/');
    const result = await check({
      [file]: logic,
      [`modules/content/${section}/ready.ts`]: use.replace('/facts/', '/' + section + '/')
        + `export default ${factory}({ ${fields} });`,
      'modules/content/tests/read.ts': use.replace('/facts/', '/' + section + '/') + "parse('x');",
      [host]: "export const names = ['content.save', 'content/ready'];",
    });
    expect(result.violations).toEqual([]);
  });

  it.each([
    'export const score = (ctx: GatherContext) => ctx.read();',
    "import type { GatherContext as Env } from '@mangekyo/kernel';\nexport const score = (ctx: Env) => ctx.read();",
    "import type { GatherContext as G } from '@mangekyo/kernel';\ntype Env = Pick<G, 'read'>;\n"
      + 'function read(input: Env) { return input.read(); }\nexport const score = value => read(value);',
    'export function gather(ctx) { return ctx.read(); }\nexport const score = ctx => gather(ctx);',
  ])('keeps contextual deriver logic out of views %s', async source => {
    await rejects({ [algorithm]: source, [view]: project }, view, 'private construct');
  });

  it('keeps actual deriver callbacks private through aliases', async () => {
    await rejects({
      [algorithm]: score, [view]: project,
      [deriver]: readScore + "const run = score;\nexport default defineDeriver({ name: 'content/score', derive: run });",
    }, view, 'private construct');
  });
});
