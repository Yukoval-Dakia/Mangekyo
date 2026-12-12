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

async function rejects(files, file, reason) {
  const { ok, violations } = await check(files);
  expect(violations.some(v => v.includes(file) && v.includes(reason)), violations.join('\n')).toBe(true);
  expect(ok).toBe(false);
}

describe('MAN-218 runtime composition', () => {
  it.each([
    "import save from '@mangekyo/module-content/commands/save-packet-triage';",
    "export { default as run } from '@mangekyo/module-plan/derivers/today';",
    "export type Alias = typeof import('@mangekyo/module-x/commands/x');",
    "import type { Helper } from '@mangekyo/module-content/commands/textbook/undo-journal';",
    "import alias = require('@mangekyo/module-content/derivers');",
    "const alias = require('@mangekyo/module-x/views/../commands/x');",
    "const alias = import('@mangekyo/module-other//derivers/x');",
    "export * from '@mangekyo/module-x/%63ommands/x';",
    "export * from '@local/renamed/commands/x';",
    "export * from '../../../modules/content/views/../commands/save-question.ts';",
  ])('blocks private edges even without an installed package %s', async source => {
    await rejects({ [host]: source, [manifest]: '{"name":"@local/renamed"}' }, host, 'private construct');
  });

  it('covers other runtime packages and does not rely on the host deep-import ratchet', async () => {
    const file = 'runtime/worker/bridge.mts';
    await rejects({ [file]: "type X = import('../../modules/plan/derivers/today.ts').X;" }, file, 'private construct');
  });

  it('covers root bridges alongside package directories', async () => {
    const file = 'runtime/bridge.ts';
    await rejects({ [host]: '', [file]: "export * from '@mangekyo/module-x/commands/y';" }, file, 'private construct');
  });

  it('resolves private imports mapped through a host package alias', async () => {
    await rejects({
      'runtime/host/package.json': JSON.stringify({
        imports: { '#bridge/*': { default: '@mangekyo/module-plan/commands/*' } },
      }),
      [host]: "export { default as save } from '#bridge/save';",
    }, host, 'private construct');
  });

  it('resolves source aliases without an installed module package', async () => {
    await rejects({
      'tsconfig.json': '{"compilerOptions":{"paths":{"@private/*":["./modules/content/derivers/*"]}}}',
      [host]: "export type Alias = typeof import('@private/read');",
    }, host, 'private construct');
  });

  it('distinguishes an actual view named commands from the commands directory', async () => {
    const result = await check({
      [manifest]: pkg({ './views/commands': './views/commands.ts' }),
      'modules/content/views/commands.ts': 'export const names = [];',
      [host]: "export { names } from '@mangekyo/module-content/views/commands';",
    });
    expect(result.violations).toEqual([]);
  });

  it('checks a runtime consumer even when the module export manifest is missing', async () => {
    const view = 'modules/content/views/read.ts';
    await rejects({
      [view]: "import save from '../commands/save.ts';\nexport const run = save;",
      [host]: "import { run } from '@mangekyo/module-content/views/read';",
    }, view, 'private construct');
  });

  it.each([
    "const packetHostModule: LoadedModule = { definition, facts, commands: new Map(), slots, derivers };",
    "export const renamed = { definition: d, facts: f, 'commands': c, slots: s, ['derivers']: v };",
    "export const clone = { ...content, commands: selected };",
    "export const clone = { ...content, commands: selected, tag: 'clone' };",
    "export const clone = Object.assign({}, content, { derivers: new Map() });",
    "export const clone = Object.assign({}, content, { commands: replacement });",
    "import type { LoadedModule as Part } from '@mangekyo/kernel/host-api';\nexport const fake = {} as Part;",
  ])('rejects home-made LoadedModule values %s', async source => {
    await rejects({ [host]: source }, host, 'LoadedModule');
  });

  it('allows the production companion-turn read with optional slot filtering', async () => {
    const result = await check({
      [host]: `readSlotDerivations(tx, {
  slotTypes: [slotType], derivers: teachingMethods, ...(slotKey !== undefined ? { slotKey } : {}), lastOnly: true,
});`,
    });
    expect(result.violations).toEqual([]);
  });

  it('keeps real loaders, injected modules, ordinary command plans, reads and tests legal', async () => {
    const result = await check({
      [host]: `import { loadModuleDirectory as load, type LoadedModule } from '@mangekyo/kernel/host-api';
import { read } from '@mangekyo/module-content/views/commands-list';
export const open = (m: LoadedModule) => read(m.commands, { derivers: ['name'] });
export const plan = { decision, commands: [] };
export const loaded = load(directory);`,
      'runtime/host/server.ts': 'const loadHostModule = async (file: string) => import(pathToFileURL(file).href);',
      'runtime/host/test/fixture.ts': "import x from '@mangekyo/module-x/commands/x';\nconst m = { definition, facts, slots, commands, derivers };",
      'modules/content/views/commands-list.ts': 'export const read = () => [];',
      [manifest]: pkg({ './views/*': './views/*.ts' }),
    });
    expect(result.violations).toEqual([]);
  });
});

describe('MAN-218 module exports', () => {
  it.each([
    { './commands/*': './commands/*.ts' },
    { './derivers/details': './derivers/details.ts' },
    { './views/details': { import: './views/details.ts', types: ['./commands/details.ts'] } },
    { '.': { default: './views/../derivers/details.ts' } },
    { './run': './commands/details.ts' },
    { './*': './*.ts' },
    './commands/details.ts',
  ])('checks both keys and all conditional export targets %j', async exports => {
    await rejects({
      [manifest]: pkg(exports),
      'modules/content/commands/details.ts': 'export const a = 1;',
      'modules/content/derivers/details.ts': 'export const b = 2;',
      'modules/content/views/details.ts': 'export const c = 3;',
    }, manifest, 'private construct');
  });

  it.each([
    "export { default as read } from '../commands/save.ts';",
    "export type { Result as Read } from '../derivers/read.ts';",
    "import save from '../commands/save.ts';\nexport { save as read };",
    "import * as impl from '../derivers/read.ts';\nexport const read = impl.default;",
    "import { run as r } from '../commands/save.ts';\nconst alias = r;\nexport default alias;",
    "import type { Foo as Hidden } from '../derivers/hidden.ts';\nexport type Alias = Hidden;",
    "import impl = require('../commands/save.ts');\nexport const api = impl.default;",
    "import run from '../commands/save.ts';\nexport const api = { run };",
    "import run from '../commands/save.ts';\nexport const alias = () => run;",
  ])('blocks forwarding through a public view %s', async source => {
    const view = 'modules/content/views/read.ts';
    await rejects({ [manifest]: pkg({ './views/*': './views/*.ts' }), [view]: source }, view, 'private construct');
  });

  it('checks published aliases even without a package name', async () => {
    const view = 'modules/content/views/read.ts';
    await rejects({
      [manifest]: '{"exports":{"./views/*":"./views/*.ts"}}',
      [view]: "export * from '../commands/save.ts';",
    }, view, 'private construct');
  });
});

describe('MAN-218 loader boundaries', () => {
  it.each([
    'modules/content/commands/question/extra.ts',
    'modules/content/commands/textbook/undo-journal.ts',
    'modules/content/derivers/question-meta/effects.ts',
    'modules/content/commands/new/writes.ts',
    'modules/plan/commands/question/writes.ts',
    'modules/content/derivers/question-meta/extra.mts',
    'modules/content/facts/more/hidden.ts',
    'modules/content/slots/more/hidden.ts',
    'modules/content/views/private/run.ts',
    'modules/content/other/run.ts',
  ])('keeps the existing private file set shrink-only %s', async file => {
    await rejects({ [file]: write }, file, 'outside');
  });

  it.each([
    "import { defineCommand as make } from '@mangekyo/kernel';\nexport const extra = make({});",
    "import * as k from '@mangekyo/kernel';\nexport const extra = k['defineDeriver']({});",
    "export const extra = defineFact({});",
    "export default defineSlot({});",
    "import * as k from '@mangekyo/kernel';\nexport const extra = k['define' + 'Command']({});",
  ])('a consumed helper cannot declare another construct %s', async extra => {
    await rejects({ [helper]: write + '\n' + extra, [command]: declaration }, helper, 'declaration');
  });

  it.each([
    '',
    "import './question/writes.ts';",
    "import { writeQuestion } from './question/writes.ts';",
    "import { writeQuestion } from './question/writes.ts';\ntype T = typeof writeQuestion;",
    "import { writeQuestion } from './question/writes.ts';\nexport const f = writeQuestion => writeQuestion();",
    "export { writeQuestion as write } from './question/writes.ts';",
    "import { writeQuestion } from './question/writes.ts';\nvoid writeQuestion;",
    "import { writeQuestion } from './question/writes.ts';\nfunction unused() { return writeQuestion(); }",
  ])('requires a live value use %s', async source => {
    await rejects({
      [helper]: write,
      [command]: source + "\nexport default defineCommand({ type: 'content.saveQuestion', write: () => [] });",
      [host]: "export const type = 'content.saveQuestion';",
      'modules/content/test/mock.ts': "import { writeQuestion } from '../commands/question/writes.ts';\nwriteQuestion();",
    }, helper, 'consumer');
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
      [command]: declaration,
      [nested]: 'export const other = () => [];',
      [helper]: "import { other } from '../textbook/writes.ts';\nexport const writeQuestion = () => other();",
    };
    expect((await check(files)).violations).toEqual([]);
    await rejects({ ...files, [helper]: files[helper].replace('writeQuestion', 'unused') + '\n' + write }, nested, 'consumer');
  });

  it('accepts a named default declaration and a namespace member used by that declaration', async () => {
    const result = await check({
      [helper]: write,
      [command]: `import { defineCommand as make } from '@mangekyo/kernel';
import * as impl from './question/writes.ts';
const save = make({ type: 'content.saveQuestion', write: impl.writeQuestion });
export default save;`,
    });
    expect(result.violations).toEqual([]);
  });

  it('allows fixture scaffolding without treating a spec or fixture as a live consumer', async () => {
    const files = {
      'modules/content/tests/data.ts': 'export const data = 1;',
      'modules/content/fixtures/seed.ts': "import { data } from '../tests/data.ts';\nexport const seed = data;",
    };
    expect((await check(files)).violations).toEqual([]);
    await rejects({
      ...files,
      [helper]: write,
      'modules/content/views/use.spec.ts': "import { writeQuestion } from '../commands/question/writes.ts';\nexport const run = () => writeQuestion();",
    }, helper, 'consumer');
  });

  it('keeps command implementations out of read-only projections even without re-export', async () => {
    const view = 'modules/content/views/summary.ts';
    await rejects({
      [view]: "import { run } from '../commands/knowledge-edge/writes.ts';\nexport function summary() { return run() + 1; }",
    }, view, 'private construct');
  });

  it('accepts actual declaration values, local calls and removal', async () => {
    const result = await check({
      [helper]: write,
      [command]: declaration,
      'modules/content/commands/textbook/writes.ts': 'export const prune = () => [];',
      'modules/content/commands/undo.ts': `import { prune } from './textbook/writes.ts';
function undo() { return prune(); }
export default defineCommand({ type: 'content.undo', write: undo });`,
      'modules/content/derivers/meta.ts': `export default defineDeriver({ name: 'content.meta', gather: () => [] });`,
      'modules/content/views/summary.ts': 'export const count = 1;',
      [manifest]: pkg({ './views/*': './views/*.ts' }),
      [host]: "export const names = ['content.saveQuestion', 'content.undo', 'content.meta'];",
    });
    expect(result.violations).toEqual([]);
  });
});
