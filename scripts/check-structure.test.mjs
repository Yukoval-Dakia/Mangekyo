import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { checkStructure, updateRatchetBaselines } from './check-structure.mjs';

async function withTempRepo(files, fn) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mangekyo-structure-'));
  try {
    for (const [name, text] of Object.entries(files)) {
      const file = path.join(root, name);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, text);
    }
    return await fn(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

const check = files => withTempRepo(files, root => checkStructure(root));

describe('check-structure Gate v2', () => {
  it('enforces executable packing, web boundaries, file size, shared boundaries, and merged runtime total', async () => {
    expect((await check({ 'kernel/a.ts': 'a(); b(); c();' })).ok).toBe(false);
    expect((await check({ 'kernel/a.ts': 'for (let i = 0; i < 3; i++) {}\na(); b();' })).ok).toBe(true);
    expect((await check({ 'kernel/a.ts': 'a(), b();' })).ok).toBe(true);
    expect((await check({ 'kernel/a.ts': 'a(), b(), c();' })).ok).toBe(false);
    expect((await check({ 'kernel/a.ts': 'const a = 1, b = 2;' })).ok).toBe(true);
    // Declarators expand only on an already-packed line; a lone multi-declarator is one statement.
    expect((await check({ 'kernel/a.ts': 'a(); const b = 1, c = 2;' })).ok).toBe(false);
    expect((await check({ 'kernel/a.ts': 'if (x) { a(); b(); c(); }' })).ok).toBe(false);
    // Statements split across sibling containers on one line share the same line bucket.
    expect((await check({ 'kernel/a.ts': '{ a(); b(); } { c(); }' })).ok).toBe(false);
    expect((await check({
      'surfaces/web/src/a.ts': "import { factId } from '@mangekyo/kernel';\nimport { x } from '../../../modules/x';",
    })).ok).toBe(false);
    expect((await check({
      'surfaces/web/src/a.ts': "import type { BankAnswerRowWire } from '@mangekyo/kernel';\nimport { type BankAnswerRowWire as Row } from '@mangekyo/kernel';",
    })).ok).toBe(true);
    expect((await check({ 'surfaces/web/src/a.ts': Array(1651).fill('x').join('\n') })).ok).toBe(false);

    const buildCheck = await check({
      'runtime/studio/build.ts': "import { x } from '../../surfaces/web/src/a.ts';\nexport { x };",
      'runtime/studio/dist/a.ts': 'a(); b(); c();',
    });
    expect(buildCheck.ok).toBe(false);
    expect(buildCheck.stats.runtimeFiles).toBe(1);

    expect((await check({ 'surfaces/shared/a.ts': "import { x } from '../../runtime/studio/x.ts';" })).ok).toBe(false);
    expect((await check({ 'surfaces/shared/a.ts': "import { x } from '../web/src/a.ts';" })).ok).toBe(false);
    expect((await check({ 'surfaces/shared/a.ts': "import { x } from '../../modules/plan/a.ts';" })).ok).toBe(false);
    expect((await check({ 'surfaces/shared/a.ts': Array(2001).fill('x').join('\n') })).ok).toBe(false);
    expect((await check({
      'surfaces/shared/a.ts': "import { b } from './b.ts';\nexport { b };",
      'surfaces/shared/b.ts': 'export const b = 1;',
    })).stats).toMatchObject({ sharedFiles: 2, sharedLines: 3 });

    expect((await check({
      'modules/plan/package.json': '{"name":"@mangekyo/module-plan","exports":{"./views/today-summary":"./views/today-summary.ts"}}',
      'modules/plan/views/today-summary.ts': 'export const ok = 1;',
      'modules/companion/package.json': '{"name":"@mangekyo/module-companion"}',
      'modules/companion/views/a.ts': "import { ok } from '@mangekyo/module-plan/views/today-summary';\nexport { ok };",
    })).ok).toBe(true);

    expect((await check({ 'modules/x/foo-host.ts': 'export const x = 1;' })).ok).toBe(false);
    expect((await check({ 'kernel/src/foo-studio-host.ts': 'export const x = 1;' })).ok).toBe(false);

    // Splitting lines across multiple runtime subpackages no longer bypasses the merged runtime ceiling.
    const splitRuntime = await check({
      'runtime/alpha/a.ts': Array(5000).fill('export const a = 1;').join('\n'),
      'runtime/beta/b.ts': Array(5000).fill('export const b = 1;').join('\n'),
    });
    expect(splitRuntime.ok).toBe(false);
    expect(splitRuntime.stats.runtimeLines).toBe(10000);
    expect(splitRuntime.violations.some(v => v.includes('runtime/ merged total'))).toBe(true);
  });

  it('rejects relative deep imports of kernel from web and shared surfaces', async () => {
    const webDeepImport = await check({
      'surfaces/web/src/a.ts': "import { answerControlView } from '../../../kernel/src/answer-control-view.ts';\nexport { answerControlView };",
    });
    expect(webDeepImport.ok).toBe(false);
    expect(webDeepImport.violations.some(v => v.includes('web must not depend directly on'))).toBe(true);

    const sharedDeepImport = await check({
      'surfaces/shared/a.ts': "import { factId } from '../../kernel/src/index.ts';\nexport { factId };",
    });
    expect(sharedDeepImport.ok).toBe(false);
    expect(sharedDeepImport.violations.some(v => v.includes('shared must import kernel via package specifier'))).toBe(true);

    // ADR-0018: the approved legacy type-only module exceptions must stay green.
    const approvedTypeOnly = await check({
      'surfaces/web/src/bank-question.tsx': "import type { X } from '../../../modules/activity/views/assessment-values';\nexport type A = X;",
    });
    expect(approvedTypeOnly.ok).toBe(true);
  });

  it('reports host layers and domain views using the production line budget filter', async () => {
    const { stats } = await check({
      'runtime/host/knowledge/reader.ts': 'export const a = 1;\nexport const b = 2;\n',
      'runtime/host/core/identity.ts': 'export const learner = 1;',
      'runtime/host/server.ts': 'export const app = 1;',
      'runtime/host/core/test/identity.ts': 'export const testOnly = 1;',
      'modules/content/views/reader.ts': 'export const c = 1;\nexport const d = 2;',
      'modules/content/views/reader.test.ts': 'export const testOnly = 2;',
      'modules/content/facts/page.ts': 'export const page = 1;\n',
      'modules/plan/views/today.ts': 'export const today = 1;\n',
      'modules/plan/views/fixtures/input.ts': 'export const fixture = 1;',
    });
    expect(stats.runtimeLines).toBe(4);
    expect(stats.hostLayerLines).toEqual({ knowledge: 2, core: 1, entry: 1 });
    expect(stats.viewFiles).toBe(2);
    expect(stats.viewLines).toEqual({ content: 2, plan: 1 });
    expect(stats.moduleLines).toEqual({ content: 3, plan: 1 });
  });

  it('does not swallow exam-spec.ts as a test file and counts CSS in surfaces/web totals', async () => {
    const contentRootBaseline = JSON.stringify({
      version: 2,
      semanticRatchets: { moduleRootFiles: { content: 1 } },
    });
    const specCheck = await check({
      'scripts/ratchet-baselines.json': contentRootBaseline,
      'modules/content/exam-spec.ts': 'export const examSpec = 1;\nexport const two = 2;\n',
      'modules/content/exam-spec.test.ts': 'import { expect } from "vitest";\nexpect(1).toBe(1);\n',
      'modules/content/tests/helper.ts': 'export const h = 1;\n',
      'surfaces/web/src/app.tsx': 'export const App = () => null;\n',
      'surfaces/web/src/styles.css': '.root { color: red; }\n.card { padding: 8px; }\n.badge { margin: 4px; }\n',
    });
    expect(specCheck.ok).toBe(true);
    expect(specCheck.stats.moduleFiles).toBe(1);
    expect(specCheck.stats.moduleLines.content).toBe(2);
    expect(specCheck.stats.webFiles).toBe(2);
    expect(specCheck.stats.webCodeLines).toBe(1);
    expect(specCheck.stats.webCssLines).toBe(3);
    expect(specCheck.stats.webLines).toBe(4);

    // Verify exam-spec.ts is actively audited for module boundary violations.
    const badExamSpec = await check({
      'scripts/ratchet-baselines.json': contentRootBaseline,
      'modules/content/exam-spec.ts': 'export const x = process.env.SECRET;\n',
    });
    expect(badExamSpec.ok).toBe(false);
    expect(badExamSpec.violations.some(v => v.includes('modules/content/exam-spec.ts'))).toBe(true);
  });

  it('MAN-232 blocks remain optional but require a real production consumer when present', async () => {
    const block = { 'modules/demo/blocks/card.ts': 'export const card = 1;' };
    const orphan = await check({
      ...block,
      'modules/demo/blocks/other.ts': "import { card } from './card.ts'; export const other = card;",
      'modules/demo/module.ts': "export * from './blocks/card.ts';",
      'modules/demo/views/unused.ts': "import { card } from '../blocks/card.ts'; export const ghost = card;",
      'modules/demo/card.test.ts': "import { card } from './blocks/card.ts'; expect(card).toBe(1);",
    });
    expect(orphan.violations.join(' ')).toContain('[block]: modules/demo/blocks/card.ts');
    for (const binding of ["import type { card } from './blocks/card.ts';", "import { card } from './blocks/card.ts';"]) {
      const bad = await check({ ...block, 'modules/demo/module.ts': binding });
      expect(bad.violations.join(' ')).toContain('no-orphan-wiring [block]');
    }
    const shadowed = await check({
      ...block,
      'modules/demo/module.ts': "import { card } from './blocks/card.ts'; export function show(card: string) { return card; }",
    });
    expect(shadowed.violations.join(' ')).toContain('no-orphan-wiring [block]');
    const good = await check({
      ...block,
      'modules/demo/views/ui.ts': "import { card as value } from '../blocks/card.ts'; export const render = () => value;",
      'modules/demo/module.ts': "import { render } from './views/ui.ts'; export const module = { render };",
    });
    expect(good.ok).toBe(true);
  });

  it('MAN-232 flags missing concrete and empty wildcard export targets', async () => {
    const broken = await check({
      'modules/demo/package.json': JSON.stringify({ exports: { './slots/*': './slots/*.ts', './views/x': './views/x.ts' } }),
      'modules/demo/slots/ghost.test.ts': 'export const ghost = 1;',
    });
    expect(broken.stats.semanticRatchets.fakeModuleExports).toBe(2);
  });

  it('blocks fake five-construct module exports', async () => {
    const fakeFacts = await check({
      'modules/demo/package.json': JSON.stringify({
        name: '@mangekyo/module-demo',
        exports: { './facts/thing': './thing.ts' },
      }),
      'modules/demo/thing.ts': 'export const thing = 1;',
    });
    expect(fakeFacts.ok).toBe(false);
    expect(fakeFacts.stats.semanticRatchets.fakeModuleExports).toBe(1);
    expect(fakeFacts.violations.some(v => v.includes('ratchet [fakeModuleExports]'))).toBe(true);

    const traversal = await check({
      'modules/demo/package.json': JSON.stringify({
        name: '@mangekyo/module-demo',
        exports: { './facts/escape': './facts/../escape.ts' },
      }),
      'modules/demo/escape.ts': 'export const escape = 1;',
    });
    expect(traversal.ok).toBe(false);
    expect(traversal.stats.semanticRatchets.fakeModuleExports).toBe(1);

    const mismatchedPrefix = await check({
      'modules/demo/package.json': JSON.stringify({
        name: '@mangekyo/module-demo',
        exports: { './views/summary': './slots/summary.ts' },
      }),
      'modules/demo/slots/summary.ts': 'export const summary = 1;',
    });
    expect(mismatchedPrefix.ok).toBe(false);
    expect(mismatchedPrefix.stats.semanticRatchets.fakeModuleExports).toBe(1);

    const valid = await check({
      'modules/demo/package.json': JSON.stringify({
        name: '@mangekyo/module-demo',
        exports: {
          '.': './module.ts',
          './facts/a': './facts/a.ts',
          './slots/b': './slots/b.ts',
          './views/c': './views/c.ts',
          './blocks/f': './blocks/f.ts',
        },
      }),
      'modules/demo/facts/a.ts': 'export const a = 1;',
      'modules/demo/slots/b.ts': 'export const b = 2;',
      'modules/demo/views/c.ts': 'export const c = 3;',
      'modules/demo/commands/d.ts': 'export const d = 4;',
      'modules/demo/derivers/e.ts': 'export const e = 5;',
      'modules/demo/blocks/f.ts': 'export const f = 6;',
      'modules/demo/module.ts': "import { f } from './blocks/f.ts'; export const blocks = [f];",
    });
    expect(valid.ok).toBe(true);
    expect(valid.stats.semanticRatchets.fakeModuleExports).toBe(0);

    // Every five-construct namespace is validated, not only facts/slots/views.
    const fakeCommand = await check({
      'modules/demo/package.json': JSON.stringify({
        name: '@mangekyo/module-demo',
        exports: { './commands/x': './views/x.ts' },
      }),
      'modules/demo/views/x.ts': 'export const x = 1;',
    });
    expect(fakeCommand.ok).toBe(false);
    expect(fakeCommand.stats.semanticRatchets.fakeModuleExports).toBe(1);
    expect(fakeCommand.violations.some(v => v.includes('ratchet [fakeModuleExports]'))).toBe(true);

    const fakeDeriverTraversal = await check({
      'modules/demo/package.json': JSON.stringify({
        name: '@mangekyo/module-demo',
        exports: { './derivers/x': './derivers/../views/x.ts' },
      }),
      'modules/demo/views/x.ts': 'export const x = 1;',
    });
    expect(fakeDeriverTraversal.ok).toBe(false);
    expect(fakeDeriverTraversal.stats.semanticRatchets.fakeModuleExports).toBe(1);

    // A key cannot climb out of its construct through .. and still count as canonical.
    const fakeKeyTraversal = await check({
      'modules/demo/package.json': JSON.stringify({
        name: '@mangekyo/module-demo',
        exports: { './commands/../root': './commands/x.ts' },
      }),
      'modules/demo/commands/x.ts': 'export const x = 1;',
    });
    expect(fakeKeyTraversal.ok).toBe(false);
    expect(fakeKeyTraversal.stats.semanticRatchets.fakeModuleExports).toBe(1);
    expect(fakeKeyTraversal.stats.semanticRatchets.moduleRootSubpathExports).toBe(1);

    // Neither the root entry nor a five-construct target may point at test support (MAN-206).
    const testEntry = await check({
      'modules/demo/package.json': JSON.stringify({
        name: '@mangekyo/module-demo',
        exports: { '.': './tests/entry.ts' },
      }),
      'modules/demo/tests/entry.ts': 'export const entry = 1;',
    });
    expect(testEntry.ok).toBe(false);
    expect(testEntry.stats.semanticRatchets.fakeModuleExports).toBe(1);
    expect(testEntry.violations.some(v => v.includes('export "."'))).toBe(true);

    const testConstructTarget = await check({
      'modules/demo/package.json': JSON.stringify({
        name: '@mangekyo/module-demo',
        exports: { './views/v': './views/tests/v.ts' },
      }),
      'modules/demo/views/tests/v.ts': 'export const v = 1;',
    });
    expect(testConstructTarget.ok).toBe(false);
    expect(testConstructTarget.stats.semanticRatchets.fakeModuleExports).toBe(1);

    // Declaration-only entry points are legitimate types, not test support.
    const declarationEntry = await check({
      'modules/demo/package.json': JSON.stringify({
        name: '@mangekyo/module-demo',
        exports: { '.': './types.d.ts' },
      }),
      'modules/demo/types.d.ts': 'export type Entry = number;',
    });
    expect(declarationEntry.ok).toBe(true);
  });

  it('requires an explicit root for packages with a module declaration', async () => {
    for (const exports of [undefined, {}, { '.': './types.d.ts' }]) {
      const result = await check({
        'modules/demo/package.json': JSON.stringify({ name: '@mangekyo/module-demo', exports }),
        'modules/demo/module.ts': 'export default {};\n',
      });
      expect(result.violations.join('\n')).toContain('module package must export "." as "./module.ts"');
    }
  });

  it('blocks renamed smuggled host files (-host-support.ts, -host-prepare.ts, -host-extras.ts, studio-*.ts)', async () => {
    for (const file of [
      'modules/activity/retention-host-support.ts',
      'modules/learner/memorize-host-prepare.ts',
      'modules/plan/today-host-extras.ts',
      'modules/content/studio-critique.ts',
      'kernel/src/commands/studio-reads.ts',
    ]) {
      const res = await check({ [file]: 'export const x = 1;' });
      expect(res.ok, file).toBe(false);
      expect(res.stats.semanticRatchets.smuggledHostFiles, file).toBe(1);
      expect(res.violations.some(v => v.includes('ratchet [smuggledHostFiles]')), file).toBe(true);
    }
  });

  it('blocks unapproved workspace subpackages via ratchet-baselines.json whitelist', async () => {
    const baselines = JSON.stringify({
      version: 2,
      approvedPackages: {
        modules: ['demo'],
        executors: [],
        runtime: ['companion'],
        surfaces: ['shared', 'web'],
        packages: ['contracts'],
      },
      lineBudgets: {
        kernel: 1000,
        runtimeTotal: 1000,
        surfacesShared: 1000,
        surfacesWeb: 1000,
        modules: { demo: 1000 },
        executors: {},
      },
      semanticRatchets: {
        fakeModuleExports: 0,
        nonKernelRawSqlCalls: 0,
        nonKernelCoreDmlWrites: 0,
        smuggledHostFiles: 0,
        modulePortsBags: 0,
        studioServiceLocatorCalls: 0,
      },
    });

    const rogueRuntime = await check({
      'scripts/ratchet-baselines.json': baselines,
      'runtime/companion/ok.ts': 'export const ok = 1;',
      'runtime/sixth-bucket/sneak.ts': 'export const sneak = 1;',
    });
    expect(rogueRuntime.ok).toBe(false);
    expect(rogueRuntime.violations.some(v => v.includes('unauthorized workspace package "runtime/sixth-bucket"'))).toBe(true);

    const roguePackage = await check({
      'scripts/ratchet-baselines.json': baselines,
      'packages/rogue/index.ts': 'export const bad = 1;',
    });
    expect(roguePackage.ok).toBe(false);
    expect(roguePackage.violations.some(v => v.includes('unauthorized workspace package "packages/rogue"'))).toBe(true);
  });

  it('enforces raw SQL, core DML, modulePortsBags, and studioServiceLocatorCalls ratchets', async () => {
    const rawSql = await check({
      'modules/demo/read.ts': "export async function load(tx: any) { return tx.query('SELECT 1'); }",
    });
    expect(rawSql.ok).toBe(false);
    expect(rawSql.stats.semanticRatchets.nonKernelRawSqlCalls).toBe(1);
    expect(rawSql.violations.some(v => v.includes('ratchet [nonKernelRawSqlCalls]'))).toBe(true);

    const bracketSql = await check({
      'runtime/companion/read.ts': "export async function load(tx: any) { return tx['query']('SELECT 1'); }",
    });
    expect(bracketSql.ok).toBe(false);
    expect(bracketSql.stats.semanticRatchets.nonKernelRawSqlCalls).toBe(1);

    const coreDml = await check({
      'runtime/companion/mutate.ts': "export async function bad(db: any) { return db.query('UPDATE facts SET current_rev = 2'); }",
    });
    expect(coreDml.ok).toBe(false);
    expect(coreDml.stats.semanticRatchets.nonKernelRawSqlCalls).toBe(1);
    expect(coreDml.stats.semanticRatchets.nonKernelCoreDmlWrites).toBe(1);
    expect(coreDml.violations.some(v => v.includes('ratchet [nonKernelCoreDmlWrites]'))).toBe(true);

    // Legitimate kernel Unified Bus queries are NOT counted as raw SQL.
    const busQuery = await check({
      'runtime/companion/bus-read.ts': "export async function search(createBusScope: any, tx: any, actor: any) { return createBusScope(tx, actor).query({ types: ['note'], limit: 10 }); }",
    });
    expect(busQuery.ok).toBe(true);
    expect(busQuery.stats.semanticRatchets.nonKernelRawSqlCalls).toBe(0);

    const portsBag = await check({
      'modules/demo/bag.ts': [
        'export type DemoPorts = { one(): void };',
        'export type CallbackBag = { a(): void; b(): void; c(): void };',
        'export function run(deps: { x(): void; y(): void; z(): void }) { return deps; }',
      ].join('\n'),
    });
    expect(portsBag.ok).toBe(false);
    expect(portsBag.stats.semanticRatchets.modulePortsBags).toBe(3);
    expect(portsBag.violations.some(v => v.includes('ratchet [modulePortsBags]'))).toBe(true);

    const locator = await check({
      'runtime/companion/loc.ts': "export function boot(registerStudioService: any, requireService: any) { registerStudioService('a', () => 1); return requireService(undefined, 'a'); }",
    });
    expect(locator.ok).toBe(false);
    expect(locator.stats.semanticRatchets.studioServiceLocatorCalls).toBe(2);
    expect(locator.violations.some(v => v.includes('ratchet [studioServiceLocatorCalls]'))).toBe(true);
  });

  it('supports zero-dependency packages/contracts imported across all layers', async () => {
    const valid = await check({
      'packages/contracts/package.json': '{"name":"@mangekyo/contracts"}',
      'packages/contracts/primitives.ts': 'export type Id = string;',
      'packages/contracts/wire.ts': "import type { Id } from './primitives.ts';\nexport type Wire = { id: Id };",
      'kernel/src/a.ts': "import type { Wire } from '@mangekyo/contracts/wire';\nexport type K = Wire;",
      'modules/demo/views/a.ts': "import type { Wire } from '@mangekyo/contracts/wire';\nexport type M = Wire;",
      'executors/demo/a.ts': "import type { Wire } from '@mangekyo/contracts/wire';\nexport type E = Wire;",
      'runtime/companion/a.ts': "import type { Wire } from '@mangekyo/contracts/wire';\nexport type R = Wire;",
      'surfaces/shared/a.ts': "import type { Wire } from '@mangekyo/contracts/wire';\nexport type S = Wire;",
      'surfaces/web/src/a.ts': "import type { Wire } from '@mangekyo/contracts/wire';\nexport type W = Wire;",
    });
    expect(valid.ok).toBe(true);
    expect(valid.stats.contractsFiles).toBe(2);

    const impureContracts = await check({
      'packages/contracts/package.json': '{"name":"@mangekyo/contracts"}',
      'packages/contracts/bad.ts': "import { factId } from '@mangekyo/kernel';\nexport { factId };",
    });
    expect(impureContracts.ok).toBe(false);
    expect(impureContracts.violations.some(v => v.includes('packages/contracts must be zero-dependency'))).toBe(true);

    const validRuntime = await check({
      'packages/contracts/package.json': '{"name":"@mangekyo/contracts"}',
      'packages/contracts/presentation.ts': 'export type Artifact = { id: string };',
      'packages/presentation-runtime/package.json': '{"name":"@mangekyo/presentation-runtime"}',
      'packages/presentation-runtime/index.ts': "import type { Artifact } from '@mangekyo/contracts/presentation';\nexport const check = (a: Artifact) => a.id;",
      'modules/demo/views/a.ts': "import { check } from '@mangekyo/presentation-runtime';\nexport const m = check;",
      'executors/demo/a.ts': "import { check } from '@mangekyo/presentation-runtime';\nexport const e = check;",
      'runtime/host/core/a.ts': "import { check } from '@mangekyo/presentation-runtime';\nexport const r = check;",
      'surfaces/shared/a.ts': "import { check } from '../../packages/presentation-runtime/index.ts';\nexport const s = check;",
      'surfaces/web/src/a.ts': "import { check } from '@mangekyo/presentation-runtime';\nexport const w = check;",
    });
    expect(validRuntime.ok).toBe(true);
    expect(validRuntime.stats.presentationRuntimeFiles).toBe(1);

    const impureRuntime = await check({
      'packages/presentation-runtime/package.json': '{"name":"@mangekyo/presentation-runtime"}',
      'packages/presentation-runtime/bad.ts': "import { factId } from '@mangekyo/kernel';\nexport { factId };",
    });
    expect(impureRuntime.ok).toBe(false);
    expect(impureRuntime.violations.some(v => v.includes('packages/presentation-runtime may only depend on'))).toBe(true);

    const kernelDependsRuntime = await check({
      'packages/presentation-runtime/package.json': '{"name":"@mangekyo/presentation-runtime"}',
      'packages/presentation-runtime/index.ts': 'export const x = 1;',
      'kernel/src/bad.ts': "import { x } from '@mangekyo/presentation-runtime';\nexport { x };",
    });
    expect(kernelDependsRuntime.ok).toBe(false);
    expect(kernelDependsRuntime.violations.some(v => v.includes('kernel must not depend on'))).toBe(true);
  });

  it('limits kernel subpath imports to the runtime host API (MAN-192)', async () => {
    const valid = await check({
      'runtime/host/core/a.ts': "import { factId } from '@mangekyo/kernel';\nimport { appendDirectFactRevision } from '@mangekyo/kernel/host-api';\nexport const k = [factId, appendDirectFactRevision];",
      'executors/demo/a.ts': "import { factId } from '@mangekyo/kernel';\nexport const e = factId;",
      'surfaces/shared/a.ts': "import { factId } from '@mangekyo/kernel';\nexport const s = factId;",
    });
    expect(valid.ok).toBe(true);

    const runtimeSubpath = await check({
      'runtime/host/core/a.ts': "import { createPgDb } from '@mangekyo/kernel/db';\nexport const db = createPgDb;",
    });
    expect(runtimeSubpath.ok).toBe(false);
    expect(runtimeSubpath.violations.some(v => v.includes('runtime/host may only import kernel package root or'))).toBe(true);

    const executorSubpath = await check({
      'executors/demo/a.ts': "import { appendDirectFactRevision } from '@mangekyo/kernel/host-api';\nexport const e = appendDirectFactRevision;",
    });
    expect(executorSubpath.ok).toBe(false);
    expect(executorSubpath.violations.some(v => v.includes('executor may only import kernel package root'))).toBe(true);

    const sharedSubpath = await check({
      'surfaces/shared/a.ts': "import { appendDirectFactRevision } from '@mangekyo/kernel/host-api';\nexport const s = appendDirectFactRevision;",
    });
    expect(sharedSubpath.ok).toBe(false);
    expect(sharedSubpath.violations.some(v => v.includes('shared may only import kernel package root'))).toBe(true);
  });

  it('enforces MAN-22 No-Orphan Wiring across commands, derivers, tools, and all runtime/**/*.ts routes', async () => {
    const orphanCmd = await check({
      'modules/demo/commands/ghost.ts': "import { defineCommand } from '@mangekyo/kernel';\nexport default defineCommand({ type: 'demo.ghostCommand', write: () => [] });",
    });
    expect(orphanCmd.ok).toBe(false);
    expect(orphanCmd.violations.some(v => v.includes('demo.ghostCommand'))).toBe(true);

    const wiredCmd = await check({
      'modules/demo/commands/live.ts': "import { defineCommand } from '@mangekyo/kernel';\nexport default defineCommand({ type: 'demo.liveCommand', write: () => [] });",
      'runtime/demo/host.ts': "export const cmd = 'demo.liveCommand';",
    });
    expect(wiredCmd.ok).toBe(true);

    const orphanDeriver = await check({
      'modules/demo/derivers/ghost.ts': "import { defineDeriver } from '@mangekyo/kernel';\nexport default defineDeriver({ name: 'demo.ghostDeriver', slot: 'demo.ghostSlot' });",
    });
    expect(orphanDeriver.ok).toBe(false);
    expect(orphanDeriver.violations.some(v => v.includes('demo.ghostDeriver'))).toBe(true);

    const wiredDeriverImport = await check({
      'modules/demo/derivers/imported.ts': "import { defineDeriver } from '@mangekyo/kernel';\nexport default defineDeriver({ name: 'demo.importedDeriver', slot: 'demo.importedSlot' });",
      'modules/demo/views/reader.ts': "import deriver from '../derivers/imported.ts';\nexport const mounted = deriver;",
    });
    expect(wiredDeriverImport.ok).toBe(false);
    expect(wiredDeriverImport.violations).toEqual([expect.stringContaining('private construct')]);

    const wiredDeriverPackageImport = await check({
      'modules/demo/package.json': '{"name":"@mangekyo/module-demo","exports":{"./derivers/imported":"./derivers/imported.ts"}}',
      'modules/demo/derivers/imported.ts': "import { defineDeriver } from '@mangekyo/kernel';\nexport default defineDeriver({ name: 'demo.importedDeriver', slot: 'demo.importedSlot' });",
      'runtime/demo/session.ts': "import deriver from '@mangekyo/module-demo/derivers/imported';\nexport const mounted = deriver;",
    });
    // The reference is live for orphan detection, but both sides of this private import must fail.
    expect(wiredDeriverPackageImport.ok).toBe(false);
    expect(wiredDeriverPackageImport.violations).toEqual(expect.arrayContaining([
      expect.stringContaining('private construct export'),
      expect.stringContaining('runtime may not import a private construct'),
    ]));
    expect(wiredDeriverPackageImport.violations.some(v => v.includes('no-orphan-wiring'))).toBe(false);

    const orphanTool = await check({
      'executors/teaching/learning-tools.ts': "export const onDemandTools = ['ghost_unwired_tool'] as const;",
    });
    expect(orphanTool.ok).toBe(false);
    expect(orphanTool.violations.some(v => v.includes('ghost_unwired_tool'))).toBe(true);

    const orphanRoute = await check({
      'runtime/demo/extra-routes.ts': "export function createDemoRoutePack() { return (kit: any) => { kit.get('/api/demo/uncalled-endpoint', () => ({})); }; }",
      'runtime/companion/server.ts': "import { createDemoRoutePack } from '../demo/extra-routes.ts';\nexport const mounted = [createDemoRoutePack];",
    });
    expect(orphanRoute.ok).toBe(false);
    expect(orphanRoute.violations.some(v => v.includes('/api/demo/uncalled-endpoint'))).toBe(true);

    const wiredConcatRoute = await check({
      'runtime/demo/extra-routes.ts': [
        'export function createDemoRoutePack() {',
        "  const base = '/api/demo';",
        "  return (kit: any) => { kit.get(base + '/live-endpoint', () => ({})); };",
        '}',
      ].join('\n'),
      'runtime/companion/server.ts': "import { createDemoRoutePack } from '../demo/extra-routes.ts';\nexport const mounted = [createDemoRoutePack];",
      'surfaces/web/src/demo.ts': "export const path = '/demo/live-endpoint';",
    });
    expect(wiredConcatRoute.ok).toBe(true);
    expect(wiredConcatRoute.stats.auditedRoutes).toBe(1);
  });

  it('default --update-ratchet shrinks semanticRatchets only and never touches lineBudgets', async () => {
    const initialBaselines = {
      version: 2,
      approvedPackages: {
        modules: ['demo'],
        executors: [],
        runtime: ['companion', 'obsolete'],
        surfaces: ['shared', 'web'],
        packages: ['contracts'],
      },
      lineBudgets: {
        kernel: 500,
        runtimeTotal: 500,
        surfacesShared: 500,
        surfacesWeb: 500,
        modules: { demo: 500 },
        executors: {},
      },
      semanticRatchets: {
        fakeModuleExports: 2,
        nonKernelRawSqlCalls: 3,
        nonKernelCoreDmlWrites: 1,
        smuggledHostFiles: 1,
        modulePortsBags: 2,
        studioServiceLocatorCalls: 1,
        moduleRootFiles: { demo: 2 },
      },
    };

    // Case 1: default mode tightens semanticRatchets only; budgets and whitelist stay identical.
    await withTempRepo(
      {
        'scripts/ratchet-baselines.json': JSON.stringify(initialBaselines, null, 2),
        'kernel/a.ts': 'export const k = 1;\n',
        'modules/demo/a.ts': 'export const m = 1;\n',
        'runtime/companion/a.ts': "export async function load(tx: any) { return tx.query('SELECT 1'); }\n",
        'surfaces/shared/a.ts': 'export const s = 1;\n',
        'surfaces/web/src/a.ts': 'export const w = 1;\n',
      },
      async root => {
        const before = JSON.parse(await fs.readFile(path.join(root, 'scripts/ratchet-baselines.json'), 'utf8'));
        const res = await updateRatchetBaselines(root);
        expect(res.ok).toBe(true);
        expect(res.changed).toBe(true);
        const persisted = JSON.parse(await fs.readFile(path.join(root, 'scripts/ratchet-baselines.json'), 'utf8'));
        expect(persisted.lineBudgets).toEqual(before.lineBudgets);
        expect(persisted.approvedPackages).toEqual(before.approvedPackages);
        expect(persisted.semanticRatchets.nonKernelRawSqlCalls).toBe(1);
        expect(persisted.semanticRatchets.fakeModuleExports).toBe(0);
        expect(persisted.semanticRatchets.moduleRootFiles.demo).toBe(1);
      },
    );

    // Case 2: an actual exceeds baseline -> refuses to update and never raises any ceiling.
    await withTempRepo(
      {
        'scripts/ratchet-baselines.json': JSON.stringify({
          ...initialBaselines,
          semanticRatchets: { ...initialBaselines.semanticRatchets, nonKernelRawSqlCalls: 0 },
        }, null, 2),
        'runtime/companion/a.ts': "export async function load(tx: any) { return tx.query('SELECT 1'); }\n",
      },
      async root => {
        const res = await updateRatchetBaselines(root);
        expect(res.ok).toBe(false);
        expect(res.changed).toBe(false);
        const persisted = JSON.parse(await fs.readFile(path.join(root, 'scripts/ratchet-baselines.json'), 'utf8'));
        expect(persisted.semanticRatchets.nonKernelRawSqlCalls).toBe(0);
      },
    );
  });

  it('requires an explicit ratchet mode and isolates semantic-only writes', async () => {
    const baselinePath = 'scripts/ratchet-baselines.json';
    const baseline = {
      version: 2,
      lineBudgets: {
        kernel: 500,
        packagesContracts: 500,
        packagesPresentationRuntime: 500,
        runtimeTotal: 500,
        surfacesShared: 500,
        surfacesWeb: 500,
      },
      semanticRatchets: { fakeModuleExports: 1 },
    };
    const original = JSON.stringify(baseline, null, 2);
    await withTempRepo({ [baselinePath]: original, 'release-meta.json': '{"version":"1.0.0"}' }, async root => {
      const script = fileURLToPath(new URL('./check-structure.mjs', import.meta.url));
      const persisted = () => fs.readFile(path.join(root, baselinePath), 'utf8');
      const run = (...flags) => spawnSync(process.execPath, [script, root, '--update-ratchet', ...flags], {
        encoding: 'utf8',
        env: { ...process.env, MANGEKYO_RATCHET_RELEASE: '1' },
      });

      for (const flags of [[], ['--semantic-only', '--release']]) {
        const result = run(...flags);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain('--update-ratchet (--release | --semantic-only)');
        expect(await persisted()).toBe(original);
      }

      const semantic = run('--semantic-only');
      expect(semantic.status).toBe(0);
      expect(JSON.parse(await persisted())).toEqual({
        ...baseline,
        semanticRatchets: { fakeModuleExports: 0 },
      });

      const release = run('--release');
      expect(release.status).toBe(0);
      expect(JSON.parse(await persisted()).lineBudgets.surfacesWeb).toBe(50);
    });
  });

  it('MAN-224 counts consecutive release intervals once and requires a ticket to reopen settled lines', async () => {
    const baseline = {
      version: 2,
      lineBudgets: {
        kernel: 5000, packagesContracts: 5000, packagesPresentationRuntime: 5000,
        runtimeTotal: 5000, surfacesShared: 5000, surfacesWeb: 5000, modules: { demo: 5000 },
      },
    };
    await withTempRepo({ 'scripts/ratchet-baselines.json': JSON.stringify(baseline) }, async root => {
      const file = path.join(root, 'scripts/ratchet-release-history.json');
      const release = async (version, count, reopen = []) => {
        await fs.writeFile(path.join(root, 'release-meta.json'), JSON.stringify({ version }));
        await fs.mkdir(path.join(root, 'modules/demo/views'), { recursive: true });
        await fs.writeFile(path.join(root, 'modules/demo/views/a.ts'), 'export {};\n'.repeat(count));
        return updateRatchetBaselines(root, { release: true, reopen });
      };
      const history = async () => JSON.parse(await fs.readFile(file, 'utf8'));
      await updateRatchetBaselines(root);
      await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
      await release('1.0.0', 200);
      const first = await release('1.0.1', 195);
      expect(first.baselines.lineBudgets.modules.demo).toBe(245);
      await release('1.0.1', 195);
      expect((await history()).releases).toHaveLength(2);
      const second = await release('1.0.2', 185);
      expect(second.settled).toContain('modules.demo');
      expect(second.baselines.lineBudgets.modules.demo).toBe(245);
      expect((await release('1.0.3', 80)).baselines.lineBudgets.modules.demo).toBe(245);
      const before = await fs.readFile(file, 'utf8');
      expect((await release('1.0.4', 70, ['modules.demo:bad'])).ok).toBe(false);
      expect(await fs.readFile(file, 'utf8')).toBe(before);
      const opened = await release('1.0.4', 70, ['modules.demo:MAN-224']);
      expect(opened.baselines.lineBudgets.modules.demo).toBe(120);
      expect(opened.settled).not.toContain('modules.demo');
      expect((await history()).releases.at(-1).reopened).toEqual({ 'modules.demo': 'MAN-224' });
      expect((await release('1.0.4', 70)).settled).not.toContain('modules.demo');
      expect((await release('1.0.5', 50)).settled).not.toContain('modules.demo');
      expect((await release('1.0.3', 50)).ok).toBe(false);
      const broken = await history();
      broken.releases.at(-1).actual.kernel = -1;
      await fs.writeFile(file, JSON.stringify(broken));
      expect((await release('1.0.5', 50)).ok).toBe(false);
      expect(await history()).toEqual(broken);
    });
  });

  it('--release tightens lineBudgets with max(50, 5%) headroom, never raises, and is idempotent', async () => {
    const lines = count => `${Array.from({ length: count }, (_, i) => `export const v${i} = ${i};`).join('\n')}\n`;
    const initialBaselines = {
      version: 2,
      approvedPackages: {
        modules: ['demo'],
        executors: [],
        runtime: ['companion', 'obsolete'],
        surfaces: ['shared', 'web'],
        packages: ['contracts'],
      },
      lineBudgets: {
        kernel: 5000,
        packagesContracts: 5000,
        packagesPresentationRuntime: 5000,
        runtimeTotal: 120,
        surfacesShared: 100,
        surfacesWeb: 5000,
        modules: { demo: 5000 },
        executors: {},
      },
      semanticRatchets: { moduleRootFiles: { demo: 2 } },
    };

    await withTempRepo(
      {
        'scripts/ratchet-baselines.json': JSON.stringify(initialBaselines, null, 2),
        'release-meta.json': '{"version":"1.0.0"}',
        'kernel/a.ts': lines(2000),
        'modules/demo/a.ts': lines(100),
        'runtime/companion/a.ts': lines(100),
        'surfaces/shared/a.ts': lines(100),
        'surfaces/web/src/a.ts': lines(100),
      },
      async root => {
        const res = await updateRatchetBaselines(root, { release: true });
        expect(res.ok).toBe(true);
        expect(res.changed).toBe(true);
        let persisted = JSON.parse(await fs.readFile(path.join(root, 'scripts/ratchet-baselines.json'), 'utf8'));
        // actual + max(50, ceil(actual * 5%)): 2000 -> 2100, 100 -> 150.
        expect(persisted.lineBudgets.kernel).toBe(2100);
        expect(persisted.lineBudgets.modules.demo).toBe(150);
        expect(persisted.lineBudgets.surfacesWeb).toBe(150);
        expect(persisted.lineBudgets.packagesContracts).toBe(50);
        expect(persisted.lineBudgets.packagesPresentationRuntime).toBe(50);
        // Ceilings below actual + headroom are kept as-is: release never raises.
        expect(persisted.lineBudgets.runtimeTotal).toBe(120);
        expect(persisted.lineBudgets.surfacesShared).toBe(100);
        expect(persisted.approvedPackages.runtime).toEqual(['companion']);
        expect(persisted.semanticRatchets.moduleRootFiles.demo).toBe(1);

        const again = await updateRatchetBaselines(root, { release: true });
        expect(again.ok).toBe(true);
        expect(again.changed).toBe(false);
        persisted = JSON.parse(await fs.readFile(path.join(root, 'scripts/ratchet-baselines.json'), 'utf8'));
        expect(persisted.lineBudgets.kernel).toBe(2100);
      },
    );
  });

  it('--release fails instead of silently skipping a missing scalar line budget', async () => {
    const complete = {
      kernel: 100,
      packagesContracts: 100,
      packagesPresentationRuntime: 100,
      runtimeTotal: 100,
      surfacesShared: 100,
      surfacesWeb: 100,
    };
    for (const field of ['packagesContracts', 'packagesPresentationRuntime']) {
      const lineBudgets = { ...complete };
      delete lineBudgets[field];
      await withTempRepo(
        {
          'scripts/ratchet-baselines.json': JSON.stringify({ version: 2, lineBudgets }, null, 2),
          'kernel/a.ts': 'export const k = 1;\n',
        },
        async root => {
          const pathToBaseline = path.join(root, 'scripts/ratchet-baselines.json');
          const before = await fs.readFile(pathToBaseline, 'utf8');
          const res = await updateRatchetBaselines(root, { release: true });
          expect(res.ok).toBe(false);
          expect(res.changed).toBe(false);
          expect(res.violations.some(v => v.includes(`lineBudgets.${field}`))).toBe(true);
          expect(await fs.readFile(pathToBaseline, 'utf8')).toBe(before);
        },
      );
    }
  });

  it('does not require lineTargets/semanticTargets and never recreates the removed dead keys', async () => {
    await withTempRepo(
      {
        'scripts/ratchet-baselines.json': JSON.stringify({
          version: 2,
          lineBudgets: {
            kernel: 100,
            packagesContracts: 50,
            packagesPresentationRuntime: 50,
            runtimeTotal: 50,
            surfacesShared: 50,
            surfacesWeb: 50,
          },
          semanticRatchets: { fakeModuleExports: 1, moduleRootFiles: { demo: 1 } },
        }, null, 2),
        'kernel/a.ts': 'export const k = 1;\n',
        'modules/demo/package.json': JSON.stringify({ name: '@mangekyo/module-demo' }),
        'modules/demo/root.ts': 'export const m = 1;\n',
      },
      async root => {
        const semantic = await updateRatchetBaselines(root);
        expect(semantic.ok).toBe(true);
        let persisted = JSON.parse(await fs.readFile(path.join(root, 'scripts/ratchet-baselines.json'), 'utf8'));
        expect(persisted.semanticRatchets.fakeModuleExports).toBe(0);
        expect(persisted.semanticRatchets.moduleRootFiles.demo).toBe(1);
        expect(persisted.lineBudgets.kernel).toBe(100);
        expect('lineTargets' in persisted).toBe(false);
        expect('semanticTargets' in persisted).toBe(false);

        await fs.writeFile(path.join(root, 'release-meta.json'), '{"version":"1.0.0"}');
        const release = await updateRatchetBaselines(root, { release: true });
        expect(release.ok).toBe(true);
        persisted = JSON.parse(await fs.readFile(path.join(root, 'scripts/ratchet-baselines.json'), 'utf8'));
        expect(persisted.lineBudgets.kernel).toBe(51);
        expect('lineTargets' in persisted).toBe(false);
        expect('semanticTargets' in persisted).toBe(false);
      },
    );

    // A legacy baseline that still carries the dead keys is ignored, not interpreted.
    const legacy = await check({
      'scripts/ratchet-baselines.json': JSON.stringify({
        version: 2,
        lineTargets: { kernel: '<= 99999' },
        semanticTargets: { fakeModuleExports: 99999 },
        semanticRatchets: { fakeModuleExports: 0 },
      }),
      'kernel/a.ts': 'export const k = 1;\n',
    });
    expect(legacy.ok).toBe(true);
  });

  it('enforces anti-packing in surfaces/web and overlongCodeLines ratchet across all layers', async () => {
    const packedWeb = await check({
      'surfaces/web/src/packed.tsx': 'export function f() { const a = 1; const b = 2; return a + b; }\n',
    });
    expect(packedWeb.ok).toBe(false);
    expect(packedWeb.violations.some(v => v.includes('3 executable statements share one line'))).toBe(true);

    const longCode = `export const x = { ${Array.from({ length: 36 }, (_, i) => `k${i}: ${i}`).join(', ')} };\n`;
    const compressed = await check({
      'runtime/host/squished.ts': longCode,
    });
    expect(compressed.ok).toBe(false);
    expect(compressed.stats.semanticRatchets.overlongCodeLines).toBe(1);
    expect(compressed.violations.some(v => v.includes('ratchet [overlongCodeLines]'))).toBe(true);

    // Pure comments and single long prompt string literals are not flagged as compressed code.
    const longPrompt = `export const prompt = '${'这是一段教学提示词'.repeat(35)}';\n// ${'注释'.repeat(130)}\n`;
    const cleanPrompt = await check({
      'executors/teaching/prompt.ts': longPrompt,
    });
    expect(cleanPrompt.ok).toBe(true);
    expect(cleanPrompt.stats.semanticRatchets.overlongCodeLines).toBe(0);

    // A leading block comment must not hide an overlong code line behind it.
    const commentPrefix = `/* ${'pad '.repeat(60)}*/ export const packed = ${
      Array.from({ length: 45 }, (_, i) => `value${i}`).join(' + ')
    };\n`;
    const commentEscape = await check({
      'executors/teaching/comment-escape.ts': commentPrefix,
    });
    expect(commentEscape.ok).toBe(false);
    expect(commentEscape.stats.semanticRatchets.overlongCodeLines).toBe(1);

    // A line dominated by a long string literal still counts the code that shares it.
    const stringDominated = `export const label = '${'s'.repeat(400)}'; export const total = ${
      Array.from({ length: 50 }, (_, i) => `n${i}`).join(' + ')
    };\n`;
    const stringEscape = await check({
      'executors/teaching/string-escape.ts': stringDominated,
    });
    expect(stringEscape.ok).toBe(false);
    expect(stringEscape.stats.semanticRatchets.overlongCodeLines).toBe(1);
  });

  it('inspects ModuleBlock and ClassStaticBlock bodies for packed executable statements', async () => {
    const moduleBlock = await check({
      'modules/demo/views/namespace.ts': "declare module 'demo.namespace' { a(); b(); c(); }\n",
    });
    expect(moduleBlock.ok).toBe(false);
    expect(moduleBlock.violations.some(v => v.includes('3 executable statements share one line'))).toBe(true);

    const classStaticBlock = await check({
      'modules/demo/views/static-block.ts': 'export class Demo { static { a(); b(); c(); } }\n',
    });
    expect(classStaticBlock.ok).toBe(false);
    expect(classStaticBlock.violations.some(v => v.includes('3 executable statements share one line'))).toBe(true);

    // A nested Block inside the static block plus a trailing statement is one line bucket.
    const nestedStaticBlock = await check({
      'modules/demo/views/static-block-nested.ts': 'export class Demo { static { { a(); b(); } c(); } }\n',
    });
    expect(nestedStaticBlock.ok).toBe(false);
    expect(nestedStaticBlock.violations.some(v => v.includes('3 executable statements share one line'))).toBe(true);

    // A statement after the static block on the same line shares the file context.
    const trailingStatement = await check({
      'modules/demo/views/static-block-trailing.ts': 'export class Demo { static { { a(); b(); } } } c();\n',
    });
    expect(trailingStatement.ok).toBe(false);
    expect(trailingStatement.violations.some(v => v.includes('3 executable statements share one line'))).toBe(true);
  });

  it('audits production logic hidden behind *.spec.ts and fixtures/ names', async () => {
    const specEscape = await check({
      'modules/demo/views/hidden.spec.ts': 'export const leaked = process.env.SECRET;\n',
    });
    expect(specEscape.ok).toBe(false);
    expect(specEscape.violations.some(v => v.includes('modules/demo/views/hidden.spec.ts'))).toBe(true);

    const fixtureEscape = await check({
      'modules/demo/fixtures/hidden.ts': 'export const leaked = process.env.SECRET;\n',
    });
    expect(fixtureEscape.ok).toBe(false);
    expect(fixtureEscape.violations.some(v => v.includes('modules/demo/fixtures/hidden.ts'))).toBe(true);

    // Actual test entrypoints stay outside production budgets, but production code must not
    // take a runtime edge into them (MAN-206). Generated output remains excluded.
    const realTests = await check({
      'modules/demo/views/hidden.test.ts': 'export const ok = process.env.SECRET;\n',
      'modules/demo/views/imports-test.ts': "import { ok } from './hidden.test.ts';\nexport const value = ok;\n",
      'modules/demo/views/dist/generated.ts': 'export const ok = process.env.SECRET;\n',
    });
    expect(realTests.ok).toBe(false);
    expect(realTests.stats.testSupportImports).toBe(1);
    expect(realTests.violations.some(v => v.includes('production import of test support "./hidden.test.ts"'))).toBe(true);

    const generated = await check({
      'modules/demo/views/dist/generated.ts': 'export const ok = process.env.SECRET;\n',
    });
    expect(generated.ok).toBe(true);
  });

  it('blocks production imports/exports of test support while allowing type-only and .d.ts edges', async () => {
    const relativeTestsDir = await check({
      'modules/demo/package.json': '{"name":"@mangekyo/module-demo"}',
      'modules/demo/tests/helper.ts': 'export const helper = 1;\n',
      'modules/demo/views/a.ts': "import { helper } from '../tests/helper.ts';\nexport const a = helper;\n",
    });
    expect(relativeTestsDir.ok).toBe(false);
    expect(relativeTestsDir.stats.testSupportImports).toBe(1);
    expect(relativeTestsDir.violations.some(v => v.includes('production import of test support "../tests/helper.ts"'))).toBe(true);

    const testFile = await check({
      'modules/demo/views/hidden.test.ts': 'export const hidden = 1;\n',
      'modules/demo/views/b.ts': "import { hidden } from './hidden.test.ts';\nexport const b = hidden;\n",
    });
    expect(testFile.ok).toBe(false);
    expect(testFile.stats.testSupportImports).toBe(1);

    const runtimeHostTest = await check({
      'runtime/host/core/a.ts': "import { helper } from '@mangekyo/runtime-host/core/test/helper';\nexport const a = helper;\n",
    });
    expect(runtimeHostTest.ok).toBe(false);
    expect(runtimeHostTest.stats.testSupportImports).toBe(1);
    expect(runtimeHostTest.violations.some(v => v.includes('production import of test support'))).toBe(true);

    const moduleSubpath = await check({
      'modules/demo/package.json': JSON.stringify({ name: '@mangekyo/module-demo' }),
      'modules/demo/tests/helper.ts': 'export const helper = 1;\n',
      'runtime/host/core/b.ts': "import { helper } from '@mangekyo/module-demo/tests/helper';\nexport const b = helper;\n",
    });
    expect(moduleSubpath.ok).toBe(false);
    expect(moduleSubpath.stats.testSupportImports).toBe(1);

    const dynamicImport = await check({
      'modules/demo/tests/helper.ts': 'export const helper = 1;\n',
      'modules/demo/views/f.ts': "export const load = () => import('../tests/helper.ts');\n",
    });
    expect(dynamicImport.ok).toBe(false);
    expect(dynamicImport.stats.testSupportImports).toBe(1);

    // Re-exporting test support is a runtime edge too.
    const productionExport = await check({
      'modules/demo/tests/helper.ts': 'export const helper = 1;\n',
      'modules/demo/views/c.ts': "export { helper } from '../tests/helper.ts';\n",
    });
    expect(productionExport.ok).toBe(false);
    expect(productionExport.stats.testSupportImports).toBe(1);

    // Declaration files are not test scaffolding; type-only edges carry no runtime dependency.
    const declarations = await check({
      'modules/demo/views/types.d.ts': 'export type Declared = number;\n',
      'modules/demo/views/d.ts': "import type { Declared } from './types.d.ts';\nexport const d: Declared = 1;\n",
    });
    expect(declarations.ok).toBe(true);
    expect(declarations.stats.testSupportImports).toBe(0);

    const typeOnly = await check({
      'modules/demo/tests/types.ts': 'export type Helper = number;\n',
      'modules/demo/views/e.ts': "import type { Helper } from '../tests/types.ts';\nexport type E = Helper;\n",
    });
    expect(typeOnly.ok).toBe(true);

    // `import type X = require(...)` is erased too; it must not be reported as a runtime edge.
    const typeOnlyEquals = await check({
      'modules/demo/tests/types.ts': 'export type Helper = number;\n',
      'modules/demo/views/f.ts': "import type Helper = require('../tests/types.ts');\nexport type F = Helper;\n",
    });
    expect(typeOnlyEquals.ok).toBe(true);
    expect(typeOnlyEquals.stats.testSupportImports).toBe(0);

    // Audited scaffolding is not production; spec/fixture scenarios may use test helpers.
    const scaffolding = await check({
      'modules/demo/tests/helper.ts': 'export const helper = 1;\n',
      'modules/demo/views/scenario.spec.ts': "import { helper } from '../tests/helper.ts';\nexport const s = helper;\n",
      'modules/demo/fixtures/scenario.ts': "import { helper } from '../tests/helper.ts';\nexport const f = helper;\n",
    });
    expect(scaffolding.ok).toBe(true);
    expect(scaffolding.stats.testSupportImports).toBe(0);
  });

  it('detects process.env through assertions and element-access aliases', async () => {
    const aliases = await check({
      'modules/demo/views/env.ts': [
        'export const a = (process as any).env.SECRET;',
        "export const b = globalThis['process'].env.OTHER;",
        "export const c = (globalThis as any)['process']['argv'];",
        "export const d = (process as unknown as { env: Record<string, string> })['env'].THIRD;",
      ].join('\n'),
    });
    expect(aliases.ok).toBe(false);
    expect(aliases.violations.filter(v => v.includes('forbidden runtime access "process.env"'))).toHaveLength(3);
    expect(aliases.violations.some(v => v.includes('forbidden runtime access "process.argv"'))).toBe(true);
  });

  it('MAN-205 detects a mutable host provider behind renamed public setters and getters', async () => {
    const report = await check({
      'runtime/host/core/context.ts': [
        'let installed: Provider | undefined;',
        'export function bindAdapter(next: Provider) { installed = next; }',
        'export function activeAdapter() { if (!installed) throw new Error(); return installed; }',
      ].join('\n'),
      'runtime/host/core/consumer.ts': [
        "import { bindAdapter as bind, activeAdapter } from './context.ts';",
        "bind(next); activeAdapter();",
      ].join('\n'),
      'runtime/host/core/normal.ts': [
        'export function createLocal() {',
        '  let current: Provider | undefined;',
        '  return { set(next: Provider) { current = next; }, get() { return current; } };',
        '}',
      ].join('\n'),
    });
    expect(report.stats.semanticRatchets.studioServiceLocatorCalls).toBe(2);
    expect(report.violations.join(' ')).toContain('installed');
  });

  it('catches camelCase *Host files and service-locator import aliases', async () => {
    const camelHost = await check({
      'modules/demo/views/fooHost.ts': 'export const leaked = 1;\n',
    });
    expect(camelHost.ok).toBe(false);
    expect(camelHost.stats.semanticRatchets.smuggledHostFiles).toBe(1);
    expect(camelHost.violations.some(v => v.includes('fooHost.ts'))).toBe(true);

    const locatorAlias = await check({
      'runtime/companion/locator-alias.ts': [
        "import { registerStudioService as boot, requireService as get } from './locator.ts';",
        "export const run = () => { boot('a', () => 1); return get(undefined, 'a'); };",
      ].join('\n'),
      'runtime/companion/locator.ts': 'export const registerStudioService = 1;\nexport const requireService = 2;\n',
    });
    expect(locatorAlias.ok).toBe(false);
    expect(locatorAlias.stats.semanticRatchets.studioServiceLocatorCalls).toBe(2);
    expect(locatorAlias.violations.some(v => v.includes('ratchet [studioServiceLocatorCalls]'))).toBe(true);
  });

  it('enforces runtimeHostLayerViolations and moduleRootSubpathExports ratchets', async () => {
    const validLayers = await check({
      'runtime/host/core/id.ts': 'export const id = 1;\n',
      'runtime/host/knowledge/kb.ts': "import { id } from '../core/id.ts';\nexport const kb = id;\n",
      'runtime/host/research/rs.ts': "import { kb } from '../knowledge/kb.ts';\nexport const rs = kb;\n",
      'runtime/host/classroom-workbook/cw.ts': "import { kb } from '../knowledge/kb.ts';\nexport const cw = kb;\n",
      'runtime/host/companion/cp.ts': "import { rs } from '../research/rs.ts';\nimport { cw } from '../classroom-workbook/cw.ts';\nexport const cp = rs + cw;\n",
    });
    expect(validLayers.ok).toBe(true);
    expect(validLayers.stats.semanticRatchets.runtimeHostLayerViolations).toBe(0);

    const badLayers = await check({
      'runtime/host/core/a.ts': "import { k } from '../knowledge/k.ts';\nexport { k };\n",
      'runtime/host/knowledge/k.ts': "import { r } from '../research/r.ts';\nexport const k = r;\n",
      'runtime/host/research/r.ts': "import { c } from '../classroom-workbook/c.ts';\nexport const r = c;\n",
      'runtime/host/classroom-workbook/c.ts': 'export const c = 1;\n',
    });
    expect(badLayers.ok).toBe(false);
    expect(badLayers.stats.semanticRatchets.runtimeHostLayerViolations).toBe(3);
    expect(badLayers.violations.some(v => v.includes('ratchet [runtimeHostLayerViolations]'))).toBe(true);

    const rootExports = await check({
      'modules/demo/package.json': JSON.stringify({
        name: '@mangekyo/module-demo',
        exports: {
          '.': './index.ts',
          './facts/a': './facts/a.ts',
          './views/v': './views/v.ts',
          './internal-helper': './internal-helper.ts',
        },
      }),
      'modules/demo/index.ts': 'export const ok = 1;\n',
      'modules/demo/facts/a.ts': 'export const a = 1;\n',
      'modules/demo/views/v.ts': 'export const v = 1;\n',
      'modules/demo/internal-helper.ts': 'export const h = 1;\n',
    });
    expect(rootExports.ok).toBe(false);
    expect(rootExports.stats.semanticRatchets.moduleRootSubpathExports).toBe(1);
    expect(rootExports.violations.some(v => v.includes('ratchet [moduleRootSubpathExports]'))).toBe(true);

    const allowedWebApi = await check({
      'surfaces/web/src/api.ts': [
        'export async function apiFetch(input, init) {',
        '  const response = await fetch(input, init);',
        '  return response;',
        '}',
        'export function sessionEvents(id, known, q) {',
        '  return new EventSource(mountQuery(`/api${sessionPath(id)}/events${q}`, known));',
        '}',
        'export function apiUpload() {',
        '  const xhr = new XMLHttpRequest();',
        '  return xhr;',
        '}',
      ].join('\n'),
    });
    expect(allowedWebApi.ok).toBe(true);
    expect(allowedWebApi.stats.semanticRatchets.webRawFetchCalls).toBe(0);
    expect(allowedWebApi.stats.semanticRatchets.webAltTransportCalls).toBe(0);

    const rawWebFetch = await check({
      'surfaces/web/src/widget.tsx': "export const go = () => fetch('/api/ping');\nexport const g2 = () => window.fetch('/api/pong');\n",
    });
    expect(rawWebFetch.ok).toBe(false);
    expect(rawWebFetch.stats.semanticRatchets.webRawFetchCalls).toBe(2);
    expect(rawWebFetch.violations.some(v => v.includes('ratchet [webRawFetchCalls]'))).toBe(true);
  });

  it('counts alternate Web transports and fetch aliases and limits each approved line to one use (MAN-174)', async () => {
    const result = await check({
      'surfaces/web/src/api.ts': [
        "export const ping = () => fetch('/api/ping');",
        "export const socket = () => new WebSocket('/socket');",
        'export function upload() {',
        '  const xhr = new XMLHttpRequest();',
        '  return xhr;',
        '}',
        'export function otherUpload() {',
        '  const xhr = new XMLHttpRequest();',
        '  return xhr;',
        '}',
      ].join('\n'),
      'surfaces/web/src/widget.ts': [
        "export const source = new globalThis['EventSource']('/api/events');",
        "export const report = () => window.navigator.sendBeacon('/api/report');",
        'export const f = fetch;',
        "export const g = self['fetch'];",
        'export const { fetch: h } = window;',
        'export const connected = (stream: EventSource) => stream.readyState === EventSource.OPEN;',
      ].join('\n'),
    });

    expect(result.ok).toBe(false);
    expect(result.stats.semanticRatchets.webRawFetchCalls).toBe(1);
    expect(result.stats.semanticRatchets.webAltTransportCalls).toBe(7);
    expect(result.violations).toEqual(expect.arrayContaining([
      expect.stringContaining('surfaces/web/src/api.ts:1: direct fetch()'),
      expect.stringContaining('ratchet [webAltTransportCalls]'),
    ]));
    for (const use of ['api.ts:2: direct WebSocket()', 'api.ts:8: direct XMLHttpRequest()', 'widget.ts:3: alias for fetch']) {
      expect(result.violations.join('\n')).toContain(use);
    }
  });

  it('keeps dangerouslySetInnerHTML at zero on every production layer (MAN-174 P3)', async () => {
    const jsxInjection = await check({
      'surfaces/web/src/inject.tsx': "export const Raw = ({ html }: { html: string }) => <div dangerouslySetInnerHTML={{ __html: html }} />;\n",
    });
    expect(jsxInjection.ok).toBe(false);
    expect(jsxInjection.stats.semanticRatchets.dangerousHtml).toBe(1);
    expect(jsxInjection.violations.some(v => v.includes('ratchet [dangerousHtml]') && v.includes('surfaces/web/src/inject.tsx:1'))).toBe(true);

    const objectProp = await check({
      'surfaces/web/src/inject-props.ts': "export const props = { dangerouslySetInnerHTML: { __html: '<b>x</b>' } };\n",
    });
    expect(objectProp.ok).toBe(false);
    expect(objectProp.stats.semanticRatchets.dangerousHtml).toBe(1);

    const computedProp = await check({
      'surfaces/web/src/inject-computed.ts': "export const props = { ['dangerouslySetInnerHTML']: { __html: '<b>x</b>' } };\n",
    });
    expect(computedProp.ok).toBe(false);
    expect(computedProp.stats.semanticRatchets.dangerousHtml).toBe(1);

    const shorthandProp = await check({
      'surfaces/web/src/inject-shorthand.ts': [
        "const dangerouslySetInnerHTML = { __html: '<b>x</b>' };",
        'export const props = { dangerouslySetInnerHTML };',
      ].join('\n'),
    });
    expect(shorthandProp.ok).toBe(false);
    expect(shorthandProp.stats.semanticRatchets.dangerousHtml).toBe(1);

    const elementAccess = await check({
      'surfaces/web/src/inject-element-access.ts': "export const read = (el: any) => el['dangerouslySetInnerHTML'];\n",
    });
    expect(elementAccess.ok).toBe(false);
    expect(elementAccess.stats.semanticRatchets.dangerousHtml).toBe(1);

    const clean = await check({
      'surfaces/web/src/plain.tsx': "export const Plain = ({ text }: { text: string }) => <span>{text}</span>;\n",
    });
    expect(clean.ok).toBe(true);
    expect(clean.stats.semanticRatchets.dangerousHtml).toBe(0);

    // Test files are not production sources and stay outside the ratchet.
    const testOnly = await check({
      'surfaces/web/src/inject.test.tsx': "export const props = { dangerouslySetInnerHTML: { __html: '<b>x</b>' } };\n",
    });
    expect(testOnly.ok).toBe(true);
    expect(testOnly.stats.semanticRatchets.dangerousHtml).toBe(0);
  });

  it('keeps text-level HTML sink writes at zero repo-wide with zero allowlist (ADR-0037)', async () => {
    const leakingSink = await check({
      'runtime/companion/canvas.ts': "export function mount(el: HTMLElement, html: string) { el.innerHTML = html; }\n",
    });
    expect(leakingSink.ok).toBe(false);
    expect(leakingSink.stats.semanticRatchets.htmlSinkWrites).toBe(1);
    expect(leakingSink.violations.some(v => v.includes('ratchet [htmlSinkWrites]'))).toBe(true);

    const retiredKit = await check({
      'packages/presentation-runtime/micro-canvas-kit.ts': "export const mount = (el: any, html: string) => { el.innerHTML = html; };\n",
    });
    expect(retiredKit.ok).toBe(false);
    expect(retiredKit.stats.semanticRatchets.htmlSinkWrites).toBe(1);

    const retiredShell = await check({
      'runtime/host/core/http-kit.ts': "export const write = (el: any, html: string) => { el.innerHTML = html; };\n",
    });
    expect(retiredShell.ok).toBe(false);
    expect(retiredShell.stats.semanticRatchets.htmlSinkWrites).toBe(1);
  });

  it('keeps @mangekyo/runtime-host self-package subpaths inside the layer DAG (MAN-183)', async () => {
    const forward = await check({
      'runtime/host/core/id.ts': 'export const id = 1;\n',
      'runtime/host/core/id-alias.ts': "import { id } from '@mangekyo/runtime-host/core/id';\nexport const alias = id;\n",
      'runtime/host/knowledge/kb.ts': "import { id } from '@mangekyo/runtime-host/core/id';\nexport const kb = id;\n",
      'runtime/host/companion/cp.ts': "import { kb } from '@mangekyo/runtime-host/knowledge/kb';\nexport const cp = kb;\n",
    });
    expect(forward.ok).toBe(true);
    expect(forward.stats.semanticRatchets.runtimeHostLayerViolations).toBe(0);

    const reverse = await check({
      'runtime/host/core/a.ts': "import { c } from '@mangekyo/runtime-host/companion/c';\nexport const a = c;\n",
      'runtime/host/companion/c.ts': 'export const c = 1;\n',
    });
    expect(reverse.ok).toBe(false);
    expect(reverse.stats.semanticRatchets.runtimeHostLayerViolations).toBe(1);
    expect(reverse.violations.some(v => v.includes('ratchet [runtimeHostLayerViolations]'))).toBe(true);
    expect(reverse.violations.some(v => v.includes('"core" -> "companion"'))).toBe(true);

    const sameRank = await check({
      'runtime/host/research/r.ts': "import { c } from '@mangekyo/runtime-host/classroom-workbook/c';\nexport const r = c;\n",
      'runtime/host/classroom-workbook/c.ts': 'export const c = 1;\n',
    });
    expect(sameRank.ok).toBe(false);
    expect(sameRank.stats.semanticRatchets.runtimeHostLayerViolations).toBe(1);
    expect(sameRank.violations.some(v => v.includes('"research" -> "classroom-workbook"'))).toBe(true);

    const externalRuntime = await check({
      'runtime/host/companion/c.ts': [
        "import { x } from '@mangekyo/runtime-teaching/core/x';",
        "import { y } from '@mangekyo/runtime-host-extra/companion/y';",
        'export const c = x + y;',
      ].join('\n'),
    });
    expect(externalRuntime.ok).toBe(true);
    expect(externalRuntime.stats.semanticRatchets.runtimeHostLayerViolations).toBe(0);
  });

  it('rejects undeclared runtime/host root files (MAN-174)', async () => {
    // Depth-3 host root files used to escape the layer DAG; only the entry point is allowed now.
    const allowedRoot = await check({ 'runtime/host/server.ts': 'export const boot = 1;\n' });
    expect(allowedRoot.ok).toBe(true);
    expect(allowedRoot.stats.semanticRatchets.runtimeHostLayerViolations).toBe(0);

    const rootEscape = await check({
      'runtime/host/glue.ts': "import { kb } from './knowledge/kb.ts';\nexport const glue = kb;\n",
      'runtime/host/knowledge/kb.ts': 'export const kb = 1;\n',
    });
    expect(rootEscape.ok).toBe(false);
    expect(rootEscape.stats.semanticRatchets.runtimeHostLayerViolations).toBe(1);
    expect(rootEscape.violations.join('\n')).toContain(
      'runtime/host/glue.ts: runtime/host root file escapes the layer DAG',
    );
  });

  it('fails non-literal runtime dynamic imports except the single loadHostModule hook (MAN-174)', async () => {
    const dynamicRuntime = await check({
      'runtime/host/core/loader.ts': 'export const load = (p: string) => import(p);\n',
      'runtime/host/core/legacy.ts': 'export const req = (p: string) => require(p);\n',
    });
    expect(dynamicRuntime.ok).toBe(false);
    expect(dynamicRuntime.violations.join('\n')).toContain('runtime/host/core/loader.ts: 1 dynamic import/require');
    expect(dynamicRuntime.violations.join('\n')).toContain('runtime/host/core/legacy.ts: 1 dynamic import/require');

    const serverSource = extraImport => [
      "import { pathToFileURL } from 'node:url';",
      'const loadHostModule = async <T>(envName: string): Promise<T | undefined> => {',
      '  const mod = process.env[envName];',
      '  if (!mod) return undefined;',
      '  const loaded = (await import(pathToFileURL(mod).href)) as T | undefined;',
      ...(extraImport ? ['  const extra = (await import(pathToFileURL(`${mod}-extra`).href)) as T | undefined;'] : []),
      ...(extraImport ? ['  return (loaded ?? extra) as T | undefined;'] : ['  return loaded;']),
      '};',
      'export const load = loadHostModule;',
    ].join('\n');
    const allowedHook = await check({ 'runtime/host/server.ts': serverSource(false) });
    expect(allowedHook.ok).toBe(true);

    const secondHook = await check({ 'runtime/host/server.ts': serverSource(true) });
    expect(secondHook.ok).toBe(false);
    expect(secondHook.violations.join('\n')).toContain('runtime/host/server.ts: 1 dynamic import/require');

    const serverOutsideHook = await check({
      'runtime/host/server.ts': 'export const load = (p: string) => import(p);\n',
    });
    expect(serverOutsideHook.ok).toBe(false);
    expect(serverOutsideHook.violations.join('\n')).toContain('runtime/host/server.ts: 1 dynamic import/require');
  });

  it('counts type-position import() as a host deep internal import edge (MAN-174)', async () => {
    const typeDeep = await check({
      'runtime/host/core/typed.ts': [
        "export type PlanToday = import('../../../modules/plan/today.ts').Today;",
        "export type KernelHost = typeof import('../../../kernel/src/host-api.ts');",
        'export const typed = 1;',
      ].join('\n'),
    });
    expect(typeDeep.ok).toBe(false);
    expect(typeDeep.stats.semanticRatchets.hostDeepInternalImports).toEqual({ modules: 1, executors: 0, kernel: 1 });
    expect(typeDeep.violations.join('\n')).toContain(
      'deep relative import "../../../modules/plan/today.ts" into modules/',
    );
  });

  it('counts host deep internal imports in .tsx/.mts/.cts, not just .ts (MAN-175)', async () => {
    const zeroBaseline = JSON.stringify({
      version: 2,
      semanticRatchets: { hostDeepInternalImports: { modules: 0, executors: 0, kernel: 0 } },
    });

    const extensions = await check({
      'scripts/ratchet-baselines.json': zeroBaseline,
      'runtime/host/core/view.tsx': [
        "import { today } from '../../../modules/plan/today.ts';",
        'export const view = () => <div>{today}</div>;',
      ].join('\n'),
      'runtime/host/core/tool.mts': [
        "export type KernelHost = typeof import('../../../kernel/src/host-api.ts');",
        'export const tool = 1;',
      ].join('\n'),
      'runtime/host/core/legacy.cts': "export { teach } from '../../../executors/teaching/teach.ts';\n",
      'runtime/host/core/excluded.test.tsx': "import { today } from '../../../modules/plan/today.ts';\nexport const t = today;\n",
    });
    expect(extensions.stats.semanticRatchets.hostDeepInternalImports).toEqual({ modules: 1, executors: 1, kernel: 1 });
    expect(extensions.ok).toBe(false);
    expect(extensions.violations.join('\n')).toContain(
      'deep relative import "../../../modules/plan/today.ts" into modules/',
    );
    expect(extensions.violations.join('\n')).toContain(
      'deep relative import "../../../kernel/src/host-api.ts" into kernel/',
    );
    expect(extensions.violations.join('\n')).toContain(
      'deep relative import "../../../executors/teaching/teach.ts" into executors/',
    );
  });

  it('counts moduleRootFiles per module and only shrinks the baseline downward', async () => {
    const baseFiles = {
      'modules/demo/package.json': JSON.stringify({
        name: '@mangekyo/module-demo',
        exports: { '.': './module.ts' },
      }),
      'modules/demo/module.ts': 'export default {};\n',
      'modules/demo/index.ts': 'export const indexEntry = 1;\n',
      'modules/demo/root-helper.ts': 'export const helper = 1;\n',
      'modules/demo/root-helper.test.ts': 'export const testOnly = 1;\n',
      'modules/demo/views/v.ts': 'export const v = 1;\n',
    };

    const unconfigured = await check(baseFiles);
    expect(unconfigured.ok).toBe(false);
    expect(unconfigured.stats.semanticRatchets.moduleRootFiles).toEqual({ demo: 1 });
    expect(unconfigured.violations.some(v => v.includes('ratchet [moduleRootFiles.demo]'))).toBe(true);

    const allowed = await check({
      ...baseFiles,
      'scripts/ratchet-baselines.json': JSON.stringify({
        version: 2,
        semanticRatchets: { moduleRootFiles: { demo: 1 } },
      }),
    });
    expect(allowed.ok).toBe(true);
    expect(allowed.stats.semanticRatchets.moduleRootFiles).toEqual({ demo: 1 });

    const shrunk = await withTempRepo({
      'modules/demo/package.json': baseFiles['modules/demo/package.json'],
      'modules/demo/module.ts': baseFiles['modules/demo/module.ts'],
      'modules/demo/views/root-helper.ts': 'export const helper = 1;\n',
      'scripts/ratchet-baselines.json': JSON.stringify({
        version: 2,
        semanticRatchets: { moduleRootFiles: { demo: 1 } },
      }),
    }, async root => {
      const res = await updateRatchetBaselines(root);
      expect(res.ok).toBe(true);
      expect(res.changed).toBe(true);
      return JSON.parse(await fs.readFile(path.join(root, 'scripts/ratchet-baselines.json'), 'utf8'));
    });
    expect(shrunk.semanticRatchets.moduleRootFiles.demo).toBe(0);
  });

  it('enforces hostDeepInternalImports sub-ratchets for modules, executors, and kernel', async () => {
    const zeroBaseline = JSON.stringify({
      version: 2,
      semanticRatchets: { hostDeepInternalImports: { modules: 0, executors: 0, kernel: 0 } },
    });

    const clean = await check({
      'scripts/ratchet-baselines.json': zeroBaseline,
      'runtime/host/core/a.ts': [
        "import { factId } from '@mangekyo/kernel';",
        "import { id } from './id.ts';",
        'export const a = factId + id;',
      ].join('\n'),
      'runtime/host/core/id.ts': 'export const id = 1;\n',
    });
    expect(clean.ok).toBe(true);
    expect(clean.stats.semanticRatchets.hostDeepInternalImports).toEqual({ modules: 0, executors: 0, kernel: 0 });

    const deep = await check({
      'scripts/ratchet-baselines.json': zeroBaseline,
      'runtime/host/core/a.ts': [
        "import { today } from '../../../modules/plan/today.ts';",
        "import type { Goal } from '../../../modules/plan/goal.ts';",
        "import { teach } from '../../../executors/teaching/teach.ts';",
        "import { k } from '../../../kernel/src/host-api.ts';",
        'export type A = Goal;',
        'export const a = today + teach + k;',
      ].join('\n'),
    });
    expect(deep.ok).toBe(false);
    expect(deep.stats.semanticRatchets.hostDeepInternalImports).toEqual({ modules: 2, executors: 1, kernel: 1 });
    expect(deep.violations.some(v => v.includes('ratchet [hostDeepInternalImports.modules]'))).toBe(true);
    expect(deep.violations.some(v => v.includes('ratchet [hostDeepInternalImports.executors]'))).toBe(true);
    expect(deep.violations.some(v => v.includes('ratchet [hostDeepInternalImports.kernel]'))).toBe(true);

    const ignored = await check({
      'scripts/ratchet-baselines.json': zeroBaseline,
      'runtime/host/core/a.test.ts': "import { today } from '../../../modules/plan/today.ts';\nexport const a = today;",
      'runtime/host/core/tests/helper.ts': "import { today } from '../../../../modules/plan/today.ts';\nexport const c = today;",
    });
    expect(ignored.ok).toBe(true);
    expect(ignored.stats.semanticRatchets.hostDeepInternalImports).toEqual({ modules: 0, executors: 0, kernel: 0 });

    // `*.spec.ts` and bare `fixtures/` are production-audited since MAN-206; only real test
    // entrypoints/directories stay outside the host deep import count.
    const auditedScaffolding = await check({
      'scripts/ratchet-baselines.json': zeroBaseline,
      'runtime/host/core/a.spec.ts': "import { today } from '../../../modules/plan/today.ts';\nexport const b = today;",
      'runtime/host/core/fixtures/deck.ts': "import { today } from '../../../../modules/plan/today.ts';\nexport const d = today;",
    });
    expect(auditedScaffolding.ok).toBe(false);
    expect(auditedScaffolding.stats.semanticRatchets.hostDeepInternalImports).toEqual({ modules: 2, executors: 0, kernel: 0 });
  });

  it('--update-ratchet shrinks hostDeepInternalImports sub-counts independently and refuses to raise them', async () => {
    const initialBaselines = {
      version: 2,
      semanticRatchets: { hostDeepInternalImports: { modules: 3, executors: 2, kernel: 2 } },
    };
    await withTempRepo(
      {
        'scripts/ratchet-baselines.json': JSON.stringify(initialBaselines, null, 2),
        'runtime/host/core/a.ts': [
          "import { today } from '../../../modules/plan/today.ts';",
          "import { k } from '../../../kernel/src/host-api.ts';",
          'export const a = today + k;',
        ].join('\n'),
      },
      async root => {
        const res = await updateRatchetBaselines(root);
        expect(res.ok).toBe(true);
        expect(res.changed).toBe(true);
        const persisted = JSON.parse(await fs.readFile(path.join(root, 'scripts/ratchet-baselines.json'), 'utf8'));
        expect(persisted.semanticRatchets.hostDeepInternalImports).toEqual({ modules: 1, executors: 0, kernel: 1 });
      },
    );

    await withTempRepo(
      {
        'scripts/ratchet-baselines.json': JSON.stringify({
          version: 2,
          semanticRatchets: { hostDeepInternalImports: { modules: 0, executors: 0, kernel: 0 } },
        }, null, 2),
        'runtime/host/core/a.ts': "import { today } from '../../../modules/plan/today.ts';\nexport const a = today;",
      },
      async root => {
        const res = await updateRatchetBaselines(root);
        expect(res.ok).toBe(false);
        const persisted = JSON.parse(await fs.readFile(path.join(root, 'scripts/ratchet-baselines.json'), 'utf8'));
        expect(persisted.semanticRatchets.hostDeepInternalImports.modules).toBe(0);
      },
    );
  });
});

describe('test-layer inversion gate (MAN-196)', () => {
  it('forbids kernel tests from importing modules or runtime implementations', async () => {
    const toModules = await check({
      'kernel/src/counterexample.test.ts': "import { merge } from '../../modules/capture/extraction.ts';\nexport const x = merge;",
    });
    expect(toModules.ok).toBe(false);
    expect(toModules.stats.testLayerInversions).toBe(1);
    expect(toModules.violations.some(v => v.includes('test-layer inversion kernel -> modules'))).toBe(true);

    const toRuntime = await check({
      'kernel/src/reads.test.ts': "import { studio } from '../../runtime/host/core/studio-reads.ts';\nexport const x = studio;",
    });
    expect(toRuntime.ok).toBe(false);
    expect(toRuntime.violations.some(v => v.includes('test-layer inversion kernel -> runtime'))).toBe(true);
  });

  it('forbids modules tests from importing runtime and shared tests from importing modules', async () => {
    const modulesToRuntime = await check({
      'modules/plan/forecast.test.ts': "import { gather } from '../../runtime/host/research/transparency.ts';\nexport const x = gather;",
    });
    expect(modulesToRuntime.ok).toBe(false);
    expect(modulesToRuntime.violations.some(v => v.includes('test-layer inversion modules -> runtime'))).toBe(true);

    const sharedToModules = await check({
      'surfaces/shared/presentation/genui.test.mjs': "import { controls } from '../../../modules/content/views/question-controls.ts';\nexport const x = controls;",
    });
    expect(sharedToModules.ok).toBe(false);
    expect(sharedToModules.violations.some(v => v.includes('test-layer inversion shared -> modules'))).toBe(true);
  });

  it('MAN-207 审计未解析的加载、模块目录与伪装成测试的上层实现', async () => {
    const found = await check({
      'kernel/src/load.test.ts': "const dir = new URL('../../modules/learner', import.meta.url); await loadModuleDirectory(dir);",
      'modules/demo/views/runtime.test.mjs': 'await import(pathToModule);',
      'surfaces/shared/example.test.ts': "import '../../modules/demo/fixtures/not-approved.ts';",
      'modules/demo/exports.test.ts': "export * from '../../runtime/host/core/test/relay.ts';",
    });
    expect(found.stats.testLayerInversions).toBe(4);
    expect(found.violations.join(' ')).toContain('non-literal');
    expect(found.violations.join(' ')).toContain('kernel -> modules');
  });

  it('allows downward test dependencies and fixture/helper targets', async () => {
    const downward = await check({
      'modules/plan/forecast.test.ts': "import { kernel } from '../../kernel/src/index.ts';\nimport { sandbox } from '../../executors/code-sandbox/index.ts';\nexport const x = kernel ?? sandbox;",
      'runtime/host/core/capture.test.ts': "import { merge } from '../../../modules/capture/extraction.ts';\nexport const x = merge;",
    });
    expect(downward.ok).toBe(true);
    expect(downward.stats.testLayerInversions).toBe(0);
    expect(downward.stats.testFilesAudited).toBe(2);

    const fixtureWhitelist = await check({
      'kernel/src/counterexample.test.ts': "import { load } from '../../runtime/host/companion/test/modules.ts';\nexport const x = load;",
      'modules/plan/forecast.test.ts': "import { fixture } from '../../runtime/host/companion/test/fixtures/correction-micro-variant.ts';\nexport const x = fixture;",
    });
    expect(fixtureWhitelist.ok).toBe(true);
    expect(fixtureWhitelist.stats.testFilesAudited).toBe(2);
  });

  it('also audits package-specifier imports, not only relative paths', async () => {
    const packageImport = await check({
      'modules/learner/package.json': '{"name":"@mangekyo/module-learner"}',
      'runtime/host/package.json': '{"name":"@mangekyo/runtime-host"}',
      'modules/learner/forecast.test.ts': "import { gather } from '@mangekyo/runtime-host/classroom-workbook/workbook-appeal';\nexport const x = gather;",
    });
    expect(packageImport.ok).toBe(false);
    expect(packageImport.violations.some(v => v.includes('test-layer inversion modules -> runtime'))).toBe(true);
  });
});

describe('ADR-0040 advisory package lineBudgetsMode', () => {
  it('treats package total overruns as advisories while enforcing singleFileMax, ratchets, and release immutability', async () => {
    const advisoryBaseline = JSON.stringify({
      version: 2,
      lineBudgetsMode: 'advisory',
      lineBudgets: {
        kernel: 2,
        packagesContracts: 100,
        packagesPresentationRuntime: 100,
        runtimeTotal: 100,
        surfacesShared: 100,
        surfacesWeb: 100,
        singleFileMax: 5,
        modules: { demo: 2 },
      },
      semanticRatchets: { fakeModuleExports: 0 },
    }, null, 2);

    const overrun = await check({
      'scripts/ratchet-baselines.json': advisoryBaseline,
      'kernel/a.ts': 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\nexport const d = 4;\n',
      'modules/demo/package.json': JSON.stringify({ name: '@mangekyo/module-demo' }),
      'modules/demo/views/v.ts': 'export const x = 1;\nexport const y = 2;\nexport const z = 3;\nexport const w = 4;\n',
    });
    expect(overrun.ok).toBe(true);
    expect(overrun.violations).toEqual([]);
    expect(overrun.advisories.some(a => a.includes('kernel/ total 4 lines exceeds'))).toBe(true);
    expect(overrun.advisories.some(a => a.includes('modules/demo/ total 4 lines exceeds'))).toBe(true);

    const fileCapBreach = await check({
      'scripts/ratchet-baselines.json': advisoryBaseline,
      'kernel/a.ts': Array(6).fill('export const a = 1;').join('\n'),
    });
    expect(fileCapBreach.ok).toBe(false);
    expect(fileCapBreach.violations.some(v => v.includes('exceeds 5 line limit'))).toBe(true);

    const semanticBreach = await check({
      'scripts/ratchet-baselines.json': advisoryBaseline,
      'modules/demo/package.json': JSON.stringify({
        name: '@mangekyo/module-demo',
        exports: { './facts/thing': './thing.ts' },
      }),
      'modules/demo/thing.ts': 'export const thing = 1;\n',
    });
    expect(semanticBreach.ok).toBe(false);
    expect(semanticBreach.violations.some(v => v.includes('ratchet [fakeModuleExports]'))).toBe(true);

    await withTempRepo(
      {
        'scripts/ratchet-baselines.json': JSON.stringify({
          version: 2,
          lineBudgetsMode: 'advisory',
          lineBudgets: {
            kernel: 200,
            packagesContracts: 100,
            packagesPresentationRuntime: 100,
            runtimeTotal: 100,
            surfacesShared: 100,
            surfacesWeb: 100,
            modules: { demo: 150 },
          },
          semanticRatchets: { fakeModuleExports: 0 },
        }, null, 2),
        'kernel/a.ts': 'export const k = 1;\n',
        'modules/demo/package.json': JSON.stringify({ name: '@mangekyo/module-demo' }),
        'modules/demo/views/v.ts': 'export const v = 1;\n',
      },
      async root => {
        const res = await updateRatchetBaselines(root, { release: true });
        expect(res.ok).toBe(true);
        expect(res.changed).toBe(false);
        const persisted = JSON.parse(await fs.readFile(path.join(root, 'scripts/ratchet-baselines.json'), 'utf8'));
        expect(persisted.lineBudgets.kernel).toBe(200);
        expect(persisted.lineBudgets.modules.demo).toBe(150);
      },
    );
  });
});
