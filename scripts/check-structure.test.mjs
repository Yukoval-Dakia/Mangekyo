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
const ddl = 'kagamiSingleSchemaOwnership';
const cache = 'noAdHocDataCaches';
const scan = 'noBypassKagamiFullScan';

describe('Kagami platform ownership', () => {
  it.each([
    ['kagamiSingleSchemaOwnership', view, "db.exec('CREATE TABLE side_data(id text)');"],
    ['kagamiSingleSchemaOwnership', 'kernel/src/another.ts', 'sql`create temporary table tmp(i int)`;'],
    ['kagamiSingleSchemaOwnership', 'kernel/src/work/work-queries.ts', "tx.query('CREATE UNLOGGED TABLE x(i int)');"],
    ['kagamiSingleSchemaOwnership', 'ops/new.sql', 'CREATE MATERIALIZED\nVIEW copy AS SELECT 1;'],
    ['kagamiSingleSchemaOwnership', 'scripts/other.mjs', "db.exec('CREATE ' + 'TEMP TABLE x(i int)');"],
    [ddl, 'kernel/src/projections/p3.ts', "tx.query('CREATE TABLE x(i int)');"],
    [ddl, view, "db.exec('CREATE ' + 'TEMP ' + 'TABLE x(i int)');"],
    [ddl, host, "let sql = 'CRE';\nsql += 'ATE ';\nsql += 'TABLE t(id int)';\ntx.query(sql);"],
    [ddl, host, "let sql;\nsql = 'CREATE ';\nsql += 'TEMP TABLE x(i int)';"],
    [ddl, host, "let sql = 'CREATE ';\nsql += 'TABLE ';\nsql += 't(i int)';\ndb.exec(sql);"],
    [ddl, host, "db.exec('CR'.concat('E', 'ATE ').concat('TABLE x(i int)'));"],
    [ddl, host, "tx.query(['CRE', 'ATE TABLE t(i int)'].join(''));"],
    [ddl, host, "const parts = ['CREATE', 'TEMP', 'TABLE t(i int)'] as const;\ndb.exec(parts.join(' '));"],
    ...["[a, b] = ['CREATE', 'TABLE']", "{ a, b } = { a: 'CREATE', b: 'TABLE' }",
      "{ v: [a, b] } = { v: ['CREATE', 'TABLE'] } as const"]
      .map(binding => [ddl, host, `const ${binding};\ndb.exec(a + ' ' + b + ' x');`]),
    ...["[...['CREATE'], 'TABLE', 'x']", "['CREATE', 'TABLE', 'x'].concat([])", "Array.of('CREATE', 'TABLE', 'x')",
      "['CREATE'].concat(['TABLE'], 'x')"].map(parts => [ddl, host, `db.exec(${parts}.join(' '));`]),
    [ddl, host, "const i = 0;\nconst parts = ['CREATE '];\ndb.exec(parts[i] + 'TABLE t(i int)');"],
    [ddl, host, "const parts = ['CREATE ', ...rest];\ndb.exec(parts[0] + 'TABLE t(i int)');"],
    [ddl, host, "const parts = { start: 'CRE', end: ['ATE', ' TABLE t(i int)'] };\n" +
      "db.exec(parts.start + parts.end[0] + parts['end'][1]);"],
    [ddl, host, "tx.query('SELECT * INTO TEMP TABLE tmp FROM src');"],
    [ddl, 'ops/new.sql', 'select a, b\ninto /*local*/ temporary t from src;'],
    [ddl, 'ops/new.sql', 'select 1 into table t;'],
    [ddl, 'ops/new.sql', 'SELECT 1 INTO t;'],
    [ddl, 'ops/new.sql', 'SELECT (SELECT count(*) FROM src) INTO TEMP TABLE "data";'],
    [ddl, 'scripts/other.mjs', "const p = 'ATE TABLE x(i int)';\ndb.exec(`CRE${p}`);"],
    [ddl, host, "const p = 'CR' + ('E' + 'ATE');\nconst q = `${p} GLOBAL TEMP`;\ndb.exec(q + ' TABLE t(i int)');"],
    [ddl, 'ops/new.sql', "SELECT '--'; CREATE LOCAL TEMPORARY TABLE t(i int);"],
    [ddl, 'ops/new.sql', 'SELECT "/*"; CREATE /* a */ FOREIGN TABLE t(i int) SERVER s; /* b */'],
    [ddl, 'ops/new.sql', 'SELECT $q$--$q$; CREATE UNLOGGED TABLE t(i int);'],
    [ddl, 'ops/new.sql', 'SELECT $$--$$; CREATE MATERIALIZED VIEW v AS SELECT 1;'],
    [ddl, 'ops/new.sql', String.raw`SELECT E'\'--'; CREATE /* a /* b */ c */ TABLE t(i int);`],
    ['noAdHocDataCaches', 'executors/demo/index.ts', 'const cache = new Map<string, number>();'],
    ['noAdHocDataCaches', host, 'const state = (() => new Set())();'],
    ['noAdHocDataCaches', host, 'class Store { static index = new Map(); }'],
    ['noAdHocDataCaches', host, 'const index = new Set([1]);\nconst alias = index;\nalias.clear();'],
    ['noAdHocDataCaches', host, 'const index = new Set([1]);\nindex.add(2);'],
    ['noAdHocDataCaches', host, "import { writeFileSync as save } from 'node:fs';\nsave('a', s);"],
    ['noAdHocDataCaches', host, "import * as io from 'node:fs';\nio.promises.open(p, 'w');"],
    ['noAdHocDataCaches', host, "const { appendFile } = require('fs/promises');\nappendFile(p, s);"],
    ['noAdHocDataCaches', 'runtime/host/core/tts-cache.ts', 'const another = new Set();'],
    ['noAdHocDataCaches', host, "const io = await import('node:fs/promises');\nio.writeFile('f', data);"],
    [cache, host, 'function create() { return new Map(); }\nconst data = create();\ndata.set(k, v);'],
    [cache, host, 'const create = () => new Set();\nconst data = create();\ndata.add(k);'],
    [cache, host, 'const data = create();\nfunction create() { return new WeakSet(); }\ndata.add(k);'],
    [cache, host, 'const create = () => new WeakMap();\nconst data = create();\ndata.set(k, v);'],
    [cache, 'runtime/host/core/stream-kit.ts', 'const another = new WeakMap();\nanother.set(k, v);'],
    [cache, 'executors/demo/index.ts', 'const data = new WeakSet();\ndata.add(k);'],
    [cache, host, 'const data = {};\nfunction put(k, v) { data[k] = v; }'],
    [cache, host, 'const data = Object.create(null);\ndata[k] ??= value;'],
    [cache, host, 'const data = [];\nconst alias = data;\nalias.push(value);'],
    [cache, host, 'const data = (() => [])();\ndata.push(value);'],
    [cache, host, 'const c: any = {};\nexport function f(v) { c.last = v; }'],
    [cache, host, 'const c: any = { items: [] };\nc.items.push(v);'],
    [cache, host, 'const c: any = {};\nc.byId[k] = v;'],
    [cache, host, 'const c = { items: [] };\nconst alias = c.items;\nalias.push(v);'],
    [cache, host, 'const c = {};\nObject.assign(c, v);'],
    [cache, host, 'const c = {};\nObject.defineProperty(c, k, { value: v });'],
    [cache, host, 'const c = {};\ndelete c[k];'],
    [cache, host, 'const c = { n: 0 };\nc.n++;'],
    [cache, host, 'const c = { n: 0 };\nc.n--;'],
    [cache, host, 'const c = { n: 0 };\n++c.n;'],
    [cache, host, 'let c = {};\nc = { ...c, [k]: v };'],
    [cache, host, 'const c = { data: {} };\nlet obj = c;\nobj = { data: obj.data };\nread(obj.data);'],
    [cache, host, 'let c = null as Map<any, any> | null;\nc = new Map();'],
    [cache, host, 'let c: Map<string, number> | undefined;\nexport function get() { c ??= new Map(); }'],
    [cache, host, 'const make = () => new Set();\nlet c;\nfunction get() { c ||= make(); }'],
    ...['if (!c) c = new Map()', 'c = c ?? new Map()', 'c = c || (new WeakMap() as any)', 'c = Array.of(1)',
      'c ||= {}', 'c = ok ? [] : c', 'c ??= (() => new WeakSet())()']
      .map(stmt => [cache, host, `let c;\nexport function get() { ${stmt}; }`]),
    ...['[o.a] = x', '({ a: o.a } = x)', 'for (o.k of x);', 'for (o.k in x);', 'Reflect.set(o, x, 1)',
      'Reflect.defineProperty(o, x, {})', 'Reflect.deleteProperty(o, x)', 'Object.setPrototypeOf(o, x)',
      'Array.prototype.push.call(o, x)', 'Array.prototype.splice.apply(o, x)']
      .map(stmt => [cache, host, `const o = {};\n${stmt}`]),
    [cache, host, 'export const registry = {};'],
    [cache, host, 'export const registry = { items: [], byId: {} };'],
    [cache, 'executors/demo/index.ts', 'export const items: string[] = [];'],
    [cache, host, 'const registry = {};\nexport { registry as shared };'],
    [cache, host, 'export const codes = [1, 2];\ncodes.push(n);'],
    [cache, 'runtime/host/core/settings.ts', 'let activeSigner = {};\nactiveSigner = { key };'],
    [cache, 'runtime/host/core/settings.ts', 'function createCitationSigner() { return {}; }\n' +
      'let activeSigner = createCitationSigner();\nactiveSigner.data = value;'],
    [cache, host, "import fs from 'node:fs';\nfs[key](p, s);"],
    [cache, host, "import * as io from 'node:fs/promises';\nio[key](p, s);"],
    [cache, host, "import { writeFileSync } from 'fs';\nconst [save] = [writeFileSync];\nsave(p, s);"],
    [cache, host, "import fs from 'fs';\nlet save;\nsave = fs.writeFileSync;\nsave(p, s);"],
    [cache, host, "import fs from 'fs';\nlet save;\n[save] = [fs.writeFileSync];\nsave(p, s);"],
    ['noBypassKagamiFullScan', host, 'loadRecordFlowSnapshot(tx);'],
    ['noBypassKagamiFullScan', host, 'listLiveFactRows(tx, { [limit]: n });'],
    ['noBypassKagamiFullScan', host, 'hc.loadAuthorizedRecordFlowSnapshot(tx, opts);'],
    ['noBypassKagamiFullScan', host, 'k.listLiveFactRows(tx, { types, ...(maybe && { ids }) });'],
    ['noBypassKagamiFullScan', host, "import { listLiveFactRows as scan } from 'k';\nscan(tx, { limit: undefined });"],
    [scan, host, 'listLiveFactRows.call(null, tx, {});'],
    [scan, host, 'k.listLiveFactRows.apply(null, [tx, {}]);'],
    [scan, host, 'const read = listLiveFactRows.bind(k);\nread(tx, {});'],
    [scan, host, 'const obj = { scan: listLiveFactRows };\nobj.scan(tx, {});'],
    [scan, host, 'const loadAuthorizedRecordFlowSnapshot = tx => read(tx);\nloadAuthorizedRecordFlowSnapshot(tx);'],
    [scan, host, 'listLiveFactRows(tx, { ids, ...opts });'],
    [scan, host, 'listLiveFactRows(tx, { limit: 1, ...opts });'],
    [scan, host, 'listLiveFactRows(tx, { ids, ids: undefined });'],
    [scan, host, 'const ids = undefined;\nlistLiveFactRows(tx, { ids });'],
    [scan, host, 'const none = void 0;\nconst limit = none;\nlistLiveFactRows(tx, { limit });'],
    [scan, host, '[1].map(listLiveFactRows);'],
    [scan, host, '(0, listLiveFactRows)(tx);'],
    [scan, host, 'Reflect.apply(listLiveFactRows, null, [tx, {}]);'],
    [scan, host, "export { listLiveFactRows as read } from 'kernel';"],
    [scan, host, "import { listLiveFactRows as read } from 'kernel';\nexport { read };"],
    [scan, host, "export { loadAuthorizedRecordFlowSnapshot } from './record-flow';"],
    [scan, host, 'function pass() { return api.loadRecordFlowSnapshot; }'],
    [scan, host, 'const read = listLiveFactRows;'],
    [scan, host, 'const read = listLiveFactRows;\n[1].map(read);'],
    [scan, host, "const read = listLiveFactRows;\nexport { read as query };"],
    [scan, host, "import { listLiveFactRows as read } from 'k';\nrun(read);"],
    [scan, host, 'const limit = Infinity;\nlistLiveFactRows(tx, { limit });'],
    ...['Infinity', '-Infinity', 'NaN', 'Number.POSITIVE_INFINITY', '0', '-1', '1 / 0', '1e999', '"12"']
      .map(value => [scan, host, 'listLiveFactRows(tx, { limit: ' + value + ' });']),
  ])('blocks %s at %s for %s', async (key, file, source) => {
    const report = await check({ [file]: source });
    expect(report.stats.semanticRatchets[key]).toBe(1);
    expect(report.violations.some(v => v.includes('[' + key + ']') && v.includes(file))).toBe(true);
    expect(report.ok).toBe(false);
  });

  it('distinguishes schema owners, metadata, per-instance state and bounded reads from bypasses', async () => {
    const report = await check({
      'kernel/src/projections/schema.ts': "const ddl = 'CREATE TABLE object_head(id text)';",
      'kernel/src/db/notifications.ts': 'const buses = new WeakMap();\nbuses.set(db, bus);',
      'ops/comments.sql': '-- CREATE FOREIGN TABLE x\nSELECT 1 /* CREATE TABLE t */;',
      'ops/metadata.sql': 'WITH x AS (SELECT 1), y AS (INSERT INTO logs SELECT * FROM x) SELECT 1;',
      'runtime/host/core/stream-kit.ts': 'const subscriptions = new WeakMap();\nsubscriptions.set(db, s);',
      'runtime/host/core/test/setup.ts': "writeFileSync(x, 'CREATE TABLE test(i int)');",
      'runtime/host/core/session-effects.ts': 'const activeTurnControllers = new Map();',
      [host]: [
        "import { readFile } from 'node:fs/promises';",
        "import * as io from 'node:fs';",
        "const reader = 'read' + 'FileSync';",
        'io[reader](path);',
        'const kinds = new Set(["ok"]);',
        'const codes = new Map([["ok", 1]] as const);',
        'export const labels = { ok: "OK" };',
        'export const states = ["ok", "error"];',
        'export const defaults = {} as const;',
        'export const table = { rows: [] as const };',
        'export const empty = ([] as const) satisfies readonly unknown[];',
        'export const frozen = Object.freeze({});',
        'export const state = { value: 0 } as const;',
        'function put(state) { state.value++; Object.assign(state, { n: 1 }); }',
        'let prefix = "CREATE ";',
        'prefix = "DROP ";',
        'prefix += "TABLE obsolete";',
        'const phrase = ["SELECT 1;", "INSERT INTO t VALUES (1)"].join(" ");',
        'const text = "SELECT 1; INSERT INTO t VALUES (1)";',
        'const select = "SELECT 1 FROM t";',
        'let c; function localCache(c) { c ??= new Map(); Reflect.set(c, k, v); }',
        'const parts = [...parts]; parts.join(" ");',
        'function list(Array) { return Array.of("CREATE", "TABLE").join(" "); }',
        'const words = "SELECT \'INTO TEMP TABLE\' FROM t";',
        'const loop = { text: loop.text + "suffix" };',
        'const increment = +state.value;',
        'export type { listLiveFactRows } from "k";',
        'type Read = typeof loadRecordFlowSnapshot;',
        'const limit = 32;',
        'listLiveFactRows(tx, { limit });',
        'const bounded = listLiveFactRows;\nbounded(tx, { limit: 2 });',
        'listLiveFactRows(tx, { ids, limit: Infinity });',
        'class Session { data = new Map(); }',
        'const local = () => new Set();',
        'function loadRecordFlowSnapshot() {}',
        '// CREATE TABLE t(i int)',
        'readFile(p);',
        'function localOnly(fs) { fs.open(); }',
        'const data = [];',
        'function record(data) { data.push(1); }',
        'function run() { const data = local(); data.add(1); }',
        'const suffix = "ATE TABLE t(i int)";',
        'function quoted() { const suffix = "DIT"; return `CRE${suffix}`; }',
        'listLiveFactRows(tx, { ids });',
        'k.listLiveFactRows(tx, { limit: 1 });',
        'listLiveFactRows.call(null, tx, { ...opts, limit: 2 });',
        'listLiveFactRows.apply(null, [tx, { ids, ...(type && { types: [type] }) }]);',
      ].join('\n'),
    });
    expect(report.violations).toEqual([]);
  });

  it('enforces the full-scan ceiling at exactly one call above the baseline', async () => {
    const config = { [baseline]: JSON.stringify({ semanticRatchets: { noBypassKagamiFullScan: 1 } }) };
    const source = 'listLiveFactRows(tx, { types });';
    expect((await check({ ...config, [host]: source })).ok).toBe(true);
    const report = await check({ ...config, [host]: source + '\nloadWorkspaceRecordFlowSnapshot(tx);' });
    expect(report.stats.semanticRatchets.noBypassKagamiFullScan).toBe(2);
    expect(report.ok).toBe(false);
  });

  it('rejects a local baseline above the initial full-scan ceiling even without a git base', async () => {
    const report = await check({ [baseline]: JSON.stringify({ semanticRatchets: { [scan]: 88 } }) });
    expect(report.ok).toBe(false);
    expect(report.violations.some(v => v.includes(scan))).toBe(true);
  });
});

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
