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
      [manifest]: pkg({ './views/commands-list': './views/commands-list.ts' }),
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
    'modules/content/commands/question/more/extra.ts',
    'modules/content/commands/textBook/undo-journal.ts',
    'modules/content/derivers/question-meta/effects_v2.ts',
    'modules/content/commands/new-/writes.ts',
    'modules/plan/commands/question/writes.test-helper.ts',
    'modules/content/derivers/question-meta/extra.mts',
    'modules/content/facts/more/hidden.js',
    'modules/content/slots/more/hidden/extra.ts',
    'modules/content/views/private/run.ts',
    'modules/content/blocks/private/run.ts',
    'modules/content/other/run.ts',
  ])('rejects files outside the private implementation layout %s', async file => {
    await rejects({ [file]: write }, file, 'outside');
  });

  it.each([
    "import { defineCommand as make } from '@mangekyo/kernel';\nexport const extra = make({});",
    "import * as k from '@mangekyo/kernel';\nexport const extra = k['defineDeriver']({});",
    "export const extra = defineFact({});",
    "export default defineSlot({});",
    "import * as k from '@mangekyo/kernel';\nexport const extra = k['define' + 'Command']({});",
  ])('a consumed helper cannot declare another construct %s', async extra => {
    await rejects({ [helper]: write + '\n' + extra, ...shared }, helper, 'declaration');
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
      ...shared,
      [command]: source + "\nexport default defineCommand({ type: 'content.saveQuestion', write: () => [] });",
      'modules/content/test/mock.ts': "import { writeQuestion } from '../commands/question/writes.ts';\nwriteQuestion();",
    }, helper, 'consumer');
  });

  it('counts independent loaded command files, not references in the same command', async () => {
    await rejects({
      [helper]: write,
      [command]: declaration.replace('write: run', 'write: () => [run(), run()]'),
    }, helper, '"writeQuestion" has 1');
  });

  it.each([
    'export function unused() { return []; }',
    'export const unused = () => [];',
    'const dead = function () { return []; };\nexport { dead as unused };',
  ])('rejects an unused export beside a shared sibling %s', async extra => {
    await rejects({ ...shared, [helper]: write + '\n' + extra }, helper, '"unused" has 0');
  });

  it('does not hide an empty shared write behind a live sibling', async () => {
    await rejects({ ...shared, [helper]: write + '\nexport function unused() {}' }, helper, 'implementation');
  });

  it('only credits commands that reach each function through live local references', async () => {
    await rejects({
      ...shared,
      [helper]: write + '\nexport async function once() { return []; }',
      [command]: `import { writeQuestion, once } from './question/writes.ts';
export default defineCommand({ type: 'content.saveQuestion', write: () => [writeQuestion(), once()] });`,
      [correct]: `import { writeQuestion, once } from './question/writes.ts';
function correct() {
  function unused() { return once(); }
  const unusedFn = () => once();
  const unusedAlias = once;
  type Output = ReturnType<typeof once>;
  return writeQuestion();
}
export default defineCommand({ type: 'content.correctQuestion', write: correct });`,
    }, helper, '"once" has 1');
  });

  it.each([
    "export * from '../../views/question-writes.ts';",
    "export { parse } from '../../views/question-writes.ts';",
    "import { parse } from '../../views/question-writes.ts';\nexport { parse as other };",
    "import { parse } from '../../views/question-writes.ts';\nexport const other = parse;",
    "import * as view from '../../views/question-writes.ts';\nexport const other = view.parse;",
  ])('rejects value re-exports beside a live implementation %s', async extra => {
    await rejects({ ...shared, [helper]: write + '\n' + extra }, helper, 're-export');
  });

  it('follows internal calls from both defaults and ignores type exports', async () => {
    const result = await check({
      ...shared,
      [helper]: `export interface Options { id: string }
export type { Input } from '../../views/question-writes.ts';
export const create = () => [];
function prepare() {
  const run = create;
  return run();
}
export function writeQuestion() { return prepare(); }`,
    });
    expect(result.violations).toEqual([]);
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

  it('accepts a local export alias used by named and namespace imports in loaded defaults', async () => {
    const result = await check({
      [helper]: `const run = function () { return []; };
export { run as writeQuestion };`,
      ...shared,
    });
    expect(result.violations).toEqual([]);
  });

  it('resolves live namespace aliases and destructured members without crediting unrelated exports', async () => {
    const files = {
      ...shared, [helper]: write,
      [command]: `import * as impl from './question/writes.ts';
const { writeQuestion: save } = impl;
export default defineCommand({ type: 'content.saveQuestion', write: save });`,
      [correct]: `import * as impl from './question/writes.ts';
const local = impl;
export default defineCommand({ type: 'content.correctQuestion', write: local.writeQuestion });`,
    };
    expect((await check(files)).violations).toEqual([]);
    await rejects({ ...files, [helper]: write + '\nexport function unused() { return []; }' }, helper, '"unused" has 0');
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
      ...shared,
      'modules/content/commands/textbook/writes.ts': 'export const prune = () => [];',
      'modules/content/commands/prune.ts': `import { prune } from './textbook/writes.ts';
export default defineCommand({ type: 'content.prune', write: prune });`,
      'modules/content/commands/undo.ts': `import { prune } from './textbook/writes.ts';
function undo() { return prune(); }
export default defineCommand({ type: 'content.undo', write: undo });`,
      'modules/content/derivers/meta.ts': `export default defineDeriver({ name: 'content.meta', gather: () => [] });`,
      'modules/content/views/summary.ts': 'export const count = 1;',
      [manifest]: pkg({ './views/summary': './views/summary.ts' }),
      [host]: "export const names = ['content.saveQuestion', 'content.correctQuestion', 'content.undo', 'content.prune', 'content.meta'];",
    });
    expect(result.violations).toEqual([]);
  });
});

describe('MAN-91 / MAN-212 private construct implementations', () => {
  const view = 'modules/content/views/summary.ts';
  const parse = 'modules/content/facts/question-v2/parse-input.ts';
  const logic = 'export function parseInput(value: string) { return value.trim(); }';
  const use = "import { parseInput as parse } from '../facts/question-v2/parse-input.ts';\n";
  const summary = use + 'export function summary(value: string) { return parse(value); }';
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

  it('follows a view through same-domain slot and fact implementations', async () => {
    const result = await check({
      [parse]: logic,
      'modules/content/slots/question/summary.ts': use.replace('../facts/', '../../facts/')
        + 'export const key = value => parse(value).length;',
      [view]: "import * as keys from '../slots/question/summary.ts';\nexport const read = value => keys.key(value);",
      'modules/content/views/read.spec.ts': use + "parse('spec');",
    });
    expect(result.violations).toEqual([]);
  });

  it.each([
    '',
    'type Value = typeof parse;',
    'void parse;',
    'function unused(value) { return parse(value); }',
    'export const summary = parse => parse("test");',
    'export function summary() { const unused = () => parse("x"); return 0; }',
    'export function summary() { return 0; parse("x"); }',
    'export function summary() { if (false) return parse("x"); return 0; }',
    'export const summary = () => false && parse("x");',
    'export const summary = () => true ? 0 : parse("x");',
  ])('does not count a dead binding, test or fixture %s', async extra => {
    await rejects({
      [parse]: logic, [view]: use + extra,
      'modules/content/fixtures/seed.ts': summary,
      'modules/content/read.test.ts': summary.replace('../facts/', './facts/'),
    }, parse, 'consumer');
  });

  it.each([
    'export type Input = string;',
    'export const parseInput = 1;',
    'export function parseInput() {}',
    'export const parseInput = () => undefined;',
    "export { read as parseInput } from '../../views/read.ts';",
  ])('requires executable logic inside the private file %s', async source => {
    await rejects({ [parse]: source, [view]: summary }, parse, 'implementation');
  });

  it.each([
    'export default parseInput;',
    'export { parseInput as default };',
    "export { read as default } from '../../views/read.ts';",
    "import { defineFact as register } from '@mangekyo/kernel';\nconst extra = register({});",
    "import * as k from '@mangekyo/kernel';\nfunction make() { return k['define' + 'Slot']({}); }",
    "import * as k from '@mangekyo/kernel';\nconst key = 'define' + 'Slot';\nconst extra = k[key]({});",
  ])('rejects defaults and registrations alongside a live private function %s', async extra => {
    await rejects({ [parse]: logic + '\n' + extra, [view]: summary }, parse, 'declaration');
  });

  it.each([
    "export * from '../facts/question-v2/parse-input.ts';",
    "export type { Input } from '../facts/question-v2/parse-input.ts';",
    'export { parse as use };',
    'const alias = parse;\nexport const use = alias;',
    'export const api = { parse };',
    'export const read = parse.bind(null);',
    'export function expose() { return parse; }',
    'export const read = () => parse;',
    "export const read = () => import('../facts/question-v2/parse-input.ts');",
    "export const read = require('../facts/question-v2/parse-input.ts');",
    "const load = require;\nexport const read = load('../facts/question-v2/parse-input.ts');",
    "import hidden = require('../facts/question-v2/parse-input.ts');",
    "import * as helpers from '../facts/question-v2/parse-input.ts';\nexport const read = helpers.parseInput;",
    "import * as helpers from '../facts/question-v2/parse-input.ts';\nexport const read = { ...helpers };",
    "export type Read = typeof import('../facts/question-v2/parse-input.ts');",
    "import type * as helpers from '../facts/question-v2/parse-input.ts';\nexport type Read = helpers.Input;",
  ])('rejects forwarding and dynamic access beside a valid consumer %s', async extra => {
    await rejects({ [parse]: logic, [view]: summary + '\n' + extra }, view, 'private construct');
  });

  it.each([
    [host, "import '@mangekyo/module-content/facts/question-v2/parse-input';"],
    ['modules/plan/tests/input.ts', summary.replace('../facts/', '../../content/facts/')],
    ['runtime/host/test/read.ts', "import '@mangekyo/module-content/slots/q/key';"],
    ['modules/plan/views/read.ts', "import type { Key } from '@mangekyo/module-content/slots/q/key';"],
    [view, "import '@mangekyo/module-content/facts/question-v2/parse-input';"],
    [view, "import '../node_modules/@mangekyo/module-content/facts/question-v2/parse-input';"],
    [view, "import '#private/parse-input';"],
    [view, "import '@private/parse-input';"],
    [view, "import '../../content/commands/question/extra.ts';"],
    [view, "import '../commands/textbook/undo-journal.ts';"],
    [view, "import '../derivers/question-meta.ts';"],
  ])('checks ownership even without a resolved source %s %s', async (file, source) => {
    await rejects({
      [file]: source,
      [manifest]: JSON.stringify({
        name: '@mangekyo/module-content', imports: { '#private/*': './facts/question-v2/*.ts' },
      }),
      'tsconfig.json': '{"compilerOptions":{"paths":{"@private/*":["./modules/content/slots/question/*.ts"]}}}',
    }, file, 'private construct');
  });

  it.each([
    { './facts/input': { types: './facts/question-v2/parse-input.ts' } },
    { './slots/q/key': './slots/key.ts' },
    { './views/key': './views/../slots/q/key.ts' },
  ])('keeps private facts and slots out of conditional package exports %j', async exports => {
    await rejects({ [manifest]: pkg(exports) }, manifest, 'private construct');
  });

  it('allows a context-free algorithm shared with a view', async () => {
    const result = await check({
      [algorithm]: score,
      [deriver]: readScore + "export default defineDeriver({ name: 'content/score', derive: input => score(input) });",
      [view]: project, [host]: "export const name = 'content/score';",
    });
    expect(result.violations).toEqual([]);
  });

  it('allows scheduling calculations independently of local function names and unrelated exports', async () => {
    const result = await check({
      [algorithm]: `import type { GatherContext } from '@mangekyo/kernel';
function deriveRuleContext(value) { return value + 1; }
function deriveBudgetPlan(value) { return deriveRuleContext(value) + 1; }
function deriveSchoolwork(value) { return deriveBudgetPlan(value) + 1; }
function deriveConstraintContext(value) { return deriveSchoolwork(value) + 1; }
export const score = value => deriveConstraintContext(value);
export const gather = (ctx: GatherContext) => ctx.read();`,
      [deriver]: "import { gather } from './question-meta/score.ts';\n"
        + "export default defineDeriver({ name: 'content/score', gather });",
      [view]: project, [host]: "export const name = 'content/score';",
    });
    expect(result.violations).toEqual([]);
  });

  it('allows extracting a scalar or enriching private data in a projection', async () => {
    const result = await check({
      [parse]: logic + '\nexport const limits = { text: 20 };',
      [view]: summary + `
import { limits } from '../facts/question-v2/parse-input.ts';
export const textLimit = limits.text;
export const withLabel = label => ({ ...limits, label });`,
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

  it('resolves a shorthand callback bound via a local alias', async () => {
    await rejects({
      [algorithm]: score, [view]: project,
      [deriver]: readScore + "const derive = score;\nexport default defineDeriver({ name: 'content/score', derive });",
    }, view, 'private construct');
  });

  it.each([
    "export const extra = make({});",
    "export function nested() { return make({}); }",
    "export default make({});",
    "export { run as default };",
    "import * as k from '@mangekyo/kernel';\nexport const extra = k['define' + 'Command']({});",
  ])('rejects duplicate or nested declaration factories in a loader %s', async extra => {
    await rejects({ [helper]: write, ...shared, [command]: declaration + '\n' + extra }, command, 'declaration');
  });

  it('requires a single actual loader declaration in a module', async () => {
    const file = 'modules/content/facts/question.ts';
    const entry = 'modules/content/module.ts';
    await rejects({ [entry]: "export default defineModule({ name: 'content' });", [file]: logic }, file, 'declaration');
    await rejects({
      [file]: 'function defineFact(value) { return value; }\nexport default defineFact({});',
    }, file, 'declaration');
  });
});
