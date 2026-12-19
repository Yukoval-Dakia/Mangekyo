import { promises as fs } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { tempRepoFixture } from './fixtures/temp-repo.mjs';
import { checkStructure, updateRatchetBaselines } from './check-structure.mjs';

const withTempRepo = tempRepoFixture('mangekyo-structure-');

const check = files => withTempRepo(files, root => checkStructure(root));

const baseline = 'scripts/ratchet-baselines.json';
const web = 'surfaces/web/src/widget.tsx';
const host = 'runtime/host/core/adapter.ts';
const view = 'modules/demo/views/read.ts';

describe('production boundaries and semantic ratchets', () => {
  it.each([
    ['kernel/a.ts', 'a(), b(), c();'],
    [web, 'export function show() { a(); b(); c(); }'],
    [view, 'if (x) { a(); b(); c(); }'],
    [view, '{ a(); b(); } { c(); }'],
    [view, 'export class Demo { static { { a(); b(); } } } c();'],
    [view, 'namespace N { a(); b(); c(); }'],
    [view, 'a(); const b = 1, c = 2;'],
  ])('counts packed executable statements in %s (%s)', async (file, code) => {
    const report = await check({ [file]: code });
    expect(report.ok).toBe(false);
    expect(report.violations.join(' ')).toContain('3 executable statements share one line');
  });

  it.each([
    'for (let i = 0; i < 3; i++) {}\na(); b();',
    'const a = 1, b = 2;',
    'a(), b();',
    "const prompt = '" + '文'.repeat(300) + "';\n//" + 'x'.repeat(400),
  ])('allows ordinary statements and long literal text (%s)', async source => {
    expect((await check({ [web]: source })).violations).toEqual([]);
  });

  it.each([
    ['nonKernelRawSqlCalls', view, "export const load = db => db['query']('SELECT 1');"],
    ['nonKernelCoreDmlWrites', host, "export const change = db => db.query('UPDATE facts SET current_rev = 2');"],
    ['smuggledHostFiles', 'modules/demo/retention-host-support.ts', 'export const x = 1;'],
    ['smuggledHostFiles', 'kernel/src/studio-reads.ts', 'export const x = 1;'],
    ['modulePortsBags', view, 'export type DemoPorts = { one(): void };'],
    ['modulePortsBags', view, 'type Services = { load(): Promise<Row>; denied(error: unknown): boolean };'],
    ['modulePortsBags', view, 'export function run(deps: Record<string, any>) { return deps.save(deps.load()); }'],
    ['studioServiceLocatorCalls', host, "export const boot = () => requireService(undefined, 'a');"],
    ['overlongCodeLines', web, '/* pad */ export const x = ' + 'value + '.repeat(48) + '0;'],
    ['webRawFetchCalls', web, "export const ping = () => fetch('/api/ping');"],
    ['webAltTransportCalls', web, "export const socket = new WebSocket('/socket');"],
    ['webAltTransportCalls', web, 'export const { fetch: alias } = window;'],
    ['webAltTransportCalls', web, "export const report = () => window.navigator.sendBeacon('/report');"],
    ['dangerousHtml', web, 'export const Raw = html => <div dangerouslySetInnerHTML={{ __html: html }} />;'],
    ['dangerousHtml', web, 'export const props = { dangerouslySetInnerHTML: { __html: html } };'],
    ['htmlSinkWrites', host, 'export function render(el, html) { el.innerHTML = html; }'],
    ['runtimeHostLayerViolations', host, "export { k } from '../knowledge/k.ts';"],
    ['runtimeHostLayerViolations', host, "export { k } from '@mangekyo/runtime-host/companion/k';"],
  ])('blocks %s in %s (%s)', async (key, file, source) => {
    const report = await check({ [file]: source });
    expect(report.stats.semanticRatchets[key]).toBe(1);
    expect(report.violations.join(' ')).toContain('ratchet [' + key + ']');
    expect(report.ok).toBe(false);
  });

  it('detects a mutable global provider even behind renamed accessors', async () => {
    const report = await check({
      [host]: [
        'let installed: Provider | undefined;',
        'export function bindAdapter(next: Provider) { installed = next; }',
        'export function activeAdapter() { if (!installed) throw new Error(); return installed; }',
      ].join('\n'),
      'runtime/host/core/consumer.ts': [
        "import { bindAdapter as bind, activeAdapter } from './adapter.ts';",
        'bind(next);',
        'activeAdapter();',
      ].join('\n'),
    });
    expect(report.stats.semanticRatchets.studioServiceLocatorCalls).toBe(2);
    expect(report.violations.join(' ')).toContain('installed');
  });

  it('accepts scoped bus reads, public kernel imports and forward host dependencies', async () => {
    const report = await check({
      [host]: "import { loadModuleDirectory } from '@mangekyo/kernel/host-api';\nexport const load = loadModuleDirectory;",
      'runtime/host/knowledge/k.ts': "export { load } from '../core/adapter.ts';",
      'runtime/host/companion/c.ts': "export { load } from '@mangekyo/runtime-host/knowledge/k';",
      'runtime/host/research/query.ts': "export const read = (tx, actor) => createBusScope(tx, actor).query({ types: ['note'] });",
      [web]: "import type { BankAnswerRowWire } from '@mangekyo/kernel';",
    });
    expect(report.violations).toEqual([]);
  });

  it.each([
    [web, "import { factId } from '../../../kernel/src/index.ts';", 'web must not depend directly on'],
    ['surfaces/shared/a.ts', "import { a } from '@mangekyo/kernel/host-api';", 'shared may only import kernel package root'],
    ['executors/demo/a.ts', "import { a } from '@mangekyo/kernel/host-api';", 'executor may only import kernel package root'],
    [host, "import { db } from '@mangekyo/kernel/db';", 'runtime/host may only import kernel package root'],
    [host, 'export const load = path => import(path);', 'dynamic import/require'],
    [host, 'export const load = path => require(path);', 'dynamic import/require'],
    [view, "export const secret = globalThis['process'].env.SECRET;", 'process.env'],
    ['modules/demo/fixtures/hidden.ts', 'export const secret = (process as any).env.SECRET;', 'process.env'],
    ['modules/demo/views/hidden.spec.ts', 'export const secret = process.env.SECRET;', 'process.env'],
  ])('rejects illegal runtime access from %s (%s)', async (file, source, reason) => {
    const report = await check({ [file]: source });
    expect(report.violations.join(' ')).toContain(reason);
    expect(report.ok).toBe(false);
  });

  it('counts fake exports and unapproved module root files and subpaths separately', async () => {
    const report = await check({
      'modules/demo/package.json': JSON.stringify({
        name: '@mangekyo/module-demo',
        exports: { '.': './module.ts', './facts/a': './missing.ts', './helper': './helper.ts' },
      }),
      'modules/demo/module.ts': 'export default {};',
      'modules/demo/helper.ts': 'export const h = 1;',
      'modules/demo/helper.test.ts': 'export const testOnly = 1;',
    });
    expect(report.stats.semanticRatchets).toMatchObject({
      fakeModuleExports: 1,
      moduleRootFiles: { demo: 1 },
      moduleRootSubpathExports: 1,
    });
    expect(report.ok).toBe(false);
  });

  it('keeps type-only imports inside each host deep-import budget', async () => {
    const report = await check({
      [host]: [
        "export type Goal = import('../../../modules/plan/goal.ts').Goal;",
        "export type Host = typeof import('../../../kernel/src/host-api.ts');",
        "export { teach } from '../../../executors/teaching/teach.ts';",
      ].join('\n'),
    });
    expect(report.stats.semanticRatchets.hostDeepInternalImports).toEqual({ modules: 1, executors: 1, kernel: 1 });
    expect(report.ok).toBe(false);
  });

  it('keeps new workspace packages subject to explicit approval', async () => {
    const report = await check({
      [baseline]: JSON.stringify({ version: 2, approvedPackages: { runtime: ['host'] } }),
      'runtime/rogue/loader.ts': 'export const launch = 1;',
    });
    expect(report.violations.join(' ')).toContain('unauthorized workspace package "runtime/rogue"');
  });
});

describe('no-orphan wiring', () => {
  const command = "export default defineCommand({ type: 'demo.save', write: () => [] });";
  const route = [
    'export function createDemoRoutePack() {',
    "  const base = '/api/demo';",
    "  return (kit: any) => { kit.get(base + '/live-endpoint', () => ({})); };",
    '}',
  ].join('\n');

  it.each([
    ['modules/demo/commands/save.ts', command, 'demo.save'],
    ['modules/demo/derivers/ghost.ts', "export default defineDeriver({ name: 'demo.derive', slot: 'demo.slot' });", 'demo.derive'],
    ['executors/teaching/learning-tools.ts', "export const onDemandTools = ['ghost_unwired_tool'] as const;", 'ghost_unwired_tool'],
    ['runtime/demo/extra-routes.ts', route, '/api/demo/live-endpoint'],
  ])('requires a live consumer for %s', async (file, source, symbol) => {
    const report = await check({ [file]: source });
    expect(report.violations.some(v => v.includes('no-orphan-wiring') && v.includes(symbol))).toBe(true);
    expect(report.ok).toBe(false);
  });

  it('accepts a live command and a route referenced by a client path', async () => {
    const report = await check({
      'modules/demo/commands/save.ts': command,
      'runtime/demo/extra-routes.ts': route,
      'runtime/demo/server.ts': [
        "import { createDemoRoutePack } from './extra-routes.ts';",
        "export const cmd = 'demo.save';",
        'export const mounted = [createDemoRoutePack];',
      ].join('\n'),
      [web]: "export const path = '/demo/live-endpoint';",
    });
    expect(report.violations).toEqual([]);
    expect(report.stats.auditedRoutes).toBe(1);
  });

  it('follows live block aliases and ignores unused imports, shadowing and test consumers', async () => {
    const block = { 'modules/demo/blocks/card.ts': 'export const card = 1;' };
    const binding = "import { card } from './blocks/card.ts';";
    const orphan = await check({
      ...block,
      'modules/demo/module.ts': binding + '\nexport function show(card) { return card; }',
      'modules/demo/card.test.ts': binding + '\nexpect(card).toBe(1);',
    });
    expect(orphan.violations.join(' ')).toContain('no-orphan-wiring [block]');
    const wired = await check({
      ...block,
      [view]: "import { card as value } from '../blocks/card.ts';\nexport const render = () => value;",
      'modules/demo/module.ts': "import { render } from './views/read.ts';\nexport const module = { render };",
    });
    expect(wired.violations).toEqual([]);
  });
});

describe('test boundaries', () => {
  it.each([
    ['kernel/src/load.test.ts', '../../modules/capture/extraction.ts', 'kernel -> modules'],
    ['kernel/src/read.test.ts', '../../runtime/host/core/studio-reads.ts', 'kernel -> runtime'],
    ['modules/plan/read.test.ts', '../../runtime/host/core/studio-reads.ts', 'modules -> runtime'],
    ['surfaces/shared/read.test.mjs', '../../modules/content/views/question-controls.ts', 'shared -> modules'],
  ])('blocks layer inversion in %s', async (file, target, edge) => {
    const report = await check({ [file]: "import { read } from '" + target + "';\nexport const x = read;" });
    expect(report.stats.testLayerInversions).toBe(1);
    expect(report.violations.join(' ')).toContain('test-layer inversion ' + edge);
    expect(report.ok).toBe(false);
  });

  it('audits dynamic imports, directory loads and unapproved fixture names', async () => {
    const report = await check({
      'kernel/src/load.test.ts': "const dir = new URL('../../modules/learner', import.meta.url); await loadModuleDirectory(dir);",
      'modules/demo/views/runtime.test.mjs': 'await import(pathToModule);',
      'surfaces/shared/example.test.ts': "import '../../modules/demo/fixtures/not-approved.ts';",
      'modules/demo/exports.test.ts': "export * from '../../runtime/host/core/test/relay.ts';",
    });
    expect(report.stats.testLayerInversions).toBe(4);
    expect(report.violations.join(' ')).toContain('non-literal');
  });

  it('requires two distinct static test callers per helper fixture', async () => {
    const use = "import { seed } from './fixtures/seed.ts';\nit('uses seed', () => seed());";
    const files = {
      'test/fixtures/seed.ts': 'export const seed = () => 1;',
      'test/fixtures/wrap.ts': "import { it } from 'vitest';\nexport const h = () => it('fake', () => {});",
      'test/fixtures/real.test.ts': "it('real', () => {});",
      'test/helper.ts': "import './fixtures/seed.ts';",
      'test/one.ts': `import './fixtures/seed.ts';\nimport './fixtures/wrap.ts';\n${use}`,
      'test/two.ts': "import type { S } from './fixtures/seed.ts';\nit('lazy', () => import('./fixtures/seed.ts'));",
      'test/fixtures/data.py': 'seed = 1',
      'test/one.py': 'from .fixtures.data import seed\ndef test_one(): assert seed',
    };
    const failed = await check(files);
    expect(failed.ok).toBe(false);
    expect(failed.stats.underusedFixtures).toBe(3);
    expect(failed.stats.fixtureCallers).toEqual({
      'test/fixtures/seed.ts': 1, 'test/fixtures/wrap.ts': 1, 'test/fixtures/data.py': 1,
    });
    const shared = await check({
      ...files,
      'test/two.ts': `import './fixtures/wrap.ts';\n${use.replace('seed.ts', 'seed')}`,
      'test/two.py': files['test/one.py'],
    });
    expect(shared.violations).toEqual([]);
  });

  it('allows downward dependencies and approved fixture targets', async () => {
    const report = await check({
      'kernel/src/load.test.ts': "import { load } from '../../runtime/host/companion/test/modules.ts';",
      'modules/plan/forecast.test.ts': "import { kernel } from '../../kernel/src/index.ts';",
    });
    expect(report.stats.testFilesAudited).toBe(2);
    expect(report.violations).toEqual([]);
  });

  it.each(['../tests/helper.ts', './hidden.test.ts'])('blocks production imports of %s', async target => {
    const report = await check({
      'modules/demo/tests/helper.ts': 'export const helper = 1;',
      'modules/demo/views/hidden.test.ts': 'export const helper = 1;',
      [view]: "import { helper } from '" + target + "';\nexport const value = helper;",
    });
    expect(report.stats.testSupportImports).toBe(1);
    expect(report.violations.join(' ')).toContain('production import of test support');
  });
});

describe('ratchet updates', () => {
  const lineBudgets = {
    kernel: 2, runtimeTotal: 100, packagesContracts: 100, packagesPresentationRuntime: 100,
    surfacesShared: 100, surfacesWeb: 100, singleFileMax: 5,
  };
  const config = { version: 2, lineBudgetsMode: 'advisory', lineBudgets };
  it('reports package overruns but blocks single-file overruns', async () => {
    const checkLines = n => check({
      [baseline]: JSON.stringify(config),
      'kernel/a.ts': Array(n).fill('export const a = 1;').join('\n'),
    });
    const overrun = await checkLines(4);
    expect(overrun.ok).toBe(true);
    expect(overrun.advisories.join(' ')).toContain('kernel/ total 4 lines exceeds');
    expect((await checkLines(6)).violations.join(' ')).toContain('exceeds 5 line limit');
  });

  it.each([false, true])('tightens semantic counts without changing advisory budgets (release %s)', async release => {
    const semanticRatchets = { hostDeepInternalImports: { modules: 3, executors: 2, kernel: 2 } };
    await withTempRepo({
      [baseline]: JSON.stringify({ ...config, semanticRatchets }),
      [host]: "export { today } from '../../../modules/plan/today.ts';",
    }, async root => {
      const update = () => updateRatchetBaselines(root, { release });
      expect(await update()).toMatchObject({ ok: true, changed: true });
      const read = async () => JSON.parse(await fs.readFile(path.join(root, baseline), 'utf8'));
      const saved = await read();
      expect(saved.lineBudgets).toEqual(lineBudgets);
      expect(saved.semanticRatchets.hostDeepInternalImports).toEqual({ modules: 1, executors: 0, kernel: 0 });
      expect(await update()).toMatchObject({ ok: true, changed: false });
      await fs.writeFile(path.join(root, host), "export { x } from '../../../kernel/src/host-api.ts';");
      expect((await update()).ok).toBe(false);
      expect(await read()).toEqual(saved);
    });
  });
});

const brandDeclaration = {
  'kernel/src/host-api.ts': "export type { AuthorizedReadContext } from './declarations/types.ts';",
  'kernel/src/declarations/types.ts': `
    export declare const authorizedReadBrand: unique symbol;
    export interface AuthorizedReadContext<P = 'teaching'> {
      readonly [authorizedReadBrand]: P;
      fact(id: string): unknown;
    }`,
};
const brandImport = "import type { AuthorizedReadContext } from '@mangekyo/kernel/host-api';";

it('rejects raw model reads and direct grants through aliases, accepts branded reads and commands', async () => {
  const report = await check({
    ...brandDeclaration,
    'runtime/host/knowledge/authoring.ts': `
      import type { AuthorizedReadContext } from '@mangekyo/kernel/host-api';
      import { listLiveFactRows as rows } from '@mangekyo/kernel/host-api';
      export function assemble(read: AuthorizedReadContext, raw: any, tx: any, kernel: any) {
        const scan = rows;
        scan(tx);
        kernel['read' + 'SlotDerivations'](tx);
        raw.fact('id');
        (raw as AuthorizedReadContext).fact('id');
        const loose: ReadContext = raw;
        return read.fact('id');
      }`,
    'runtime/host/research/research-shared.ts': `
      const candidateIds = tx => listFactIds(tx);
      export function recheckFactBasis(tx) {
        return candidateIds(tx).map(id => teachingRead(tx).slot(id));
      }`,
    [host]: `
      import { applyFactWrites as save } from '@mangekyo/kernel';
      const { insert: put } = tx;
      put('fact_revs', {});
      tx['query'](statement);
      save(tx, [{ kind: 'set_purpose', expectedRev: 3 }]);
      send('activity.setWorkspaceTeaching', { enabled: false });
      const bus = tx;
      bus.query({ types: ['note'] });
      const busScope = createBusScope(tx, actor);
      busScope.query({ types: ['note'] });
    `,
  });
  const blocked = report.violations.filter(line => line.includes('unsafeAuthReadAndGrantWrites'));
  expect(blocked.map(line => line.split(':').slice(0, 2).join(':')).sort()).toEqual([
    ...[5, 7, 8, 9, 10].map(n => 'runtime/host/knowledge/authoring.ts:' + n),
    ...[4, 4].map(n => 'runtime/host/research/research-shared.ts:' + n),
    ...[3, 4, 5, 6, 6, 9].map(n => host + ':' + n),
  ].sort());
});

it('follows same-file helpers and rejects raw references before they can be called indirectly', async () => {
  const report = await check({
    'runtime/host/research/research-shared.ts': `
      import { createCommandReadContext as raw } from '@mangekyo/kernel/host-api';
      function rawFact(tx) { return raw(tx); }
      const nested = tx => rawFact(tx);
      const unused = tx => raw(tx);
      let outside;
      outside = raw;
      export function recheckFactBasis(tx) {
        let scan = () => null;
        scan = createCommandReadContext;
        const bag = { f: createCommandReadContext };
        const writers = { save: applyFactWrites };
        const bound = raw.bind(null);
        const shorthand = { raw };
        const member = { f: tx.fact };
        return [nested(tx), scan(tx), bag.f(tx), outside(tx), writers.save(tx)];
      }`,
    'runtime/host/companion/learning-sdk.ts': 'function readAttemptRefs(tx) { return listLiveFactRows(tx); }',
  });
  const blocked = report.violations.filter(line => line.includes('unsafeAuthReadAndGrantWrites'));
  expect(blocked.map(line => line.split(':').slice(0, 2).join(':')).sort()).toEqual([
    'runtime/host/companion/learning-sdk.ts:1',
    ...[3, 7, 10, 11, 12, 13, 14, 15].map(n => 'runtime/host/research/research-shared.ts:' + n),
  ].sort());
});

it('rejects forged reader assignments, helper returns and unbranded destructuring', async () => {
  const report = await check({
    ...brandDeclaration,
    'runtime/host/knowledge/authoring.ts': `${brandImport}
      export function assemble(raw: any) {
        const forged: AuthorizedReadContext<'teaching'> = raw as any;
        const forge = (x: any): AuthorizedReadContext<'teaching'> => x;
        let other: AuthorizedReadContext;
        other = raw;
        const { fact: stolen } = raw;
        function forgeBlock(x: unknown): AuthorizedReadContext { return x as any; }
        const invalid: AuthorizedReadContext = raw as unknown;
        return [forged.fact('a'), forge(raw).fact('b'), other.fact('c'), stolen('d')];
      }`,
  });
  const blocked = report.violations.filter(line => line.includes('unsafeAuthReadAndGrantWrites'));
  expect(blocked.map(line => Number(line.split(':')[1]))).toEqual([3, 4, 6, 7, 8, 9]);
});

it('accepts methods destructured from a branded reader and bus queries under arbitrary aliases', async () => {
  const report = await check({
    ...brandDeclaration,
    'runtime/host/knowledge/authoring.ts': `${brandImport}
      import type { PipelineBus } from '@mangekyo/kernel/host-api';
      export async function assemble(read: AuthorizedReadContext, tx: any, actor: any, typed: PipelineBus) {
        const { fact } = read;
        const { fact: lookup } = read;
        const bundle = { read } as const;
        const { read: { fact: nested } } = bundle;
        nested('c');
        const scope = createBusScope(tx, actor);
        const arbitrary = scope;
        await scope.query({ types: ['note'] });
        await arbitrary.query({ types: ['note'] });
        await typed.query({ types: ['note'] });
        return [fact('a'), lookup('b')];
      }`,
    'packages/contracts/pipeline.ts': 'export type PipelineBus = { query(filter: unknown): unknown };',
    'kernel/src/host-api.ts': brandDeclaration['kernel/src/host-api.ts'] +
      "\nexport type { PipelineBus } from '../../packages/contracts/pipeline.ts';",
  });
  expect(report.violations).toEqual([]);
});

it('blocks nested reader forgeries and indirect storage access at each extraction site', async () => {
  const cases = [
    'async function forge(): Promise<AuthorizedReadContext> { return raw; }',
    'const union: AuthorizedReadContext | false = raw;',
    'const wrapped = raw as { read: AuthorizedReadContext };',
    'const tuple = <[AuthorizedReadContext]>raw;',
    'const indexed = raw as { [k: string]: AuthorizedReadContext };',
    'const cast = raw as Promise<AuthorizedReadContext>;',
    'const both = raw as AuthorizedReadContext & { other: string };',
    'const anyBox: { read: AuthorizedReadContext } = raw;',
    'const chain = raw as Recursive;',
    'const generic = factory<AuthorizedReadContext>(raw);',
    'const instance = new Box<{ read: AuthorizedReadContext }>(raw);',
    'const [{ fact } = legit] = [raw];',
    '({ fact: f } = raw);',
    '({ insert: put } = tx);',
    '({ query: sql } = tx);',
    'const bound = scope.query.bind(tx);',
    'mutable.query({ types: [] });',
  ];
  const report = await check({
    ...brandDeclaration,
    'packages/contracts/pipeline.ts': 'export type PipelineBus = { query(filter: unknown): unknown };',
    'runtime/host/knowledge/authoring.ts': `${brandImport}
      declare function createBusScope(tx: any): import('../../../packages/contracts/pipeline.ts').PipelineBus;
      type Recursive = { next: Recursive, reader: AuthorizedReadContext };
      function assemble(tx: any, raw: any, legit: AuthorizedReadContext) {
        const scope = createBusScope(tx);
        let mutable = scope;
        mutable = tx;
        ${cases.join('\n')}
      }`,
  });
  const lines = report.violations.filter(s => s.includes('unsafeAuthReadAndGrantWrites')).map(s => +s.split(':')[1]);
  expect([...new Set(lines)]).toEqual(cases.map((_, i) => i + 8));
});

it('follows renamed exports through static fields and destructuring assignments', async () => {
  const report = await check({
    'runtime/host/research/research-shared.ts': `
      class Helper { static run = createCommandReadContext; }
      let outside;
      [outside] = [createCommandReadContext];
      function impl(tx) { return [Helper.run(tx), outside(tx)]; }
      export { impl as recheckFactBasis };`,
  });
  const hits = report.violations.filter(s => s.includes('unsafeAuthReadAndGrantWrites'));
  expect(hits.map(s => +s.split(':')[1])).toEqual([2, 4]);
});
