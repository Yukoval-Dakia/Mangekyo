import { promises as fs } from 'node:fs';
import os from 'node:os'; import path from 'node:path';
import { expect, it } from 'vitest';
import { checkStructure } from './check-structure.mjs';

const check = async files => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mangekyo-structure-')); try { for (const [name, text] of Object.entries(files)) { const file = path.join(root, name); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, text); } return await checkStructure(root); }
  finally { await fs.rm(root, { recursive: true, force: true }); } };
it('enforces executable packing, web boundaries, and file size', async () => {
  expect((await check({ 'kernel/a.ts': 'a(); b(); c();' })).ok).toBe(false);
  expect((await check({ 'kernel/a.ts': 'for (let i = 0; i < 3; i++) {}\na(); b();' })).ok).toBe(true);
  expect((await check({ 'surfaces/web/src/a.ts': "import { factId } from '@mangekyo/kernel'; import { x } from '../../../modules/x';" })).ok).toBe(false);
  expect((await check({ 'surfaces/web/src/a.ts': "import type { BankAnswerRowWire } from '@mangekyo/kernel'; import { type BankAnswerRowWire as Row } from '@mangekyo/kernel';" })).ok).toBe(true);
  expect((await check({ 'surfaces/web/src/a.ts': Array(1651).fill('x').join('\n') })).ok).toBe(false);
  const buildCheck = await check({ 'runtime/studio/build.ts': "import { x } from '../../surfaces/web/src/a.ts';\nexport { x };", 'runtime/studio/dist/a.ts': 'a(); b(); c();' });
  expect(buildCheck.ok).toBe(false);
  expect(buildCheck.stats.runtimeFiles).toBe(1);
  expect((await check({ 'surfaces/shared/a.ts': "import { x } from '../../runtime/studio/x.ts';" })).ok).toBe(false);
  expect((await check({ 'surfaces/shared/a.ts': "import { x } from '../web/src/a.ts';" })).ok).toBe(false);
  expect((await check({ 'surfaces/shared/a.ts': "import { x } from '../../modules/plan/a.ts';" })).ok).toBe(false);
  expect((await check({ 'surfaces/shared/a.ts': Array(2001).fill('x').join('\n') })).ok).toBe(false);
  expect((await check({ 'surfaces/shared/a.ts': "import { b } from './b.ts';\nexport { b };", 'surfaces/shared/b.ts': 'export const b = 1;' })).stats).toMatchObject({ sharedFiles: 2, sharedLines: 3 });
  expect((await check({
    'modules/plan/package.json': '{"name":"@mangekyo/module-plan"}',
    'modules/plan/views/today-summary.ts': 'export const ok = 1;',
    'modules/companion/package.json': '{"name":"@mangekyo/module-companion"}',
    'modules/companion/a.ts': "import { ok } from '@mangekyo/module-plan/views/today-summary';\nexport { ok };",
  })).ok).toBe(true);
  expect((await check({ 'modules/x/foo-host.ts': 'export const x = 1;' })).ok).toBe(false);
  expect((await check({ 'kernel/src/foo-studio-host.ts': 'export const x = 1;' })).ok).toBe(false);
  const splitRuntime = await check({ 'runtime/alpha/a.ts': Array(5000).fill('export const a = 1;').join('\n'), 'runtime/beta/b.ts': Array(5000).fill('export const b = 1;').join('\n') });
  expect(splitRuntime.ok).toBe(true);
  expect(splitRuntime.stats.runtimeLines).toBe(10000);
  expect((await check({ 'runtime/alpha/a.ts': Array(8001).fill('export const a = 1;').join('\n') })).ok).toBe(false);
});

it('enforces MAN-22 No-Orphan Wiring audit across commands, derivers, tools, and routes', async () => {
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

  const orphanTool = await check({
    'executors/teaching/learning-tools.ts': "export const onDemandTools = ['ghost_unwired_tool'] as const;",
  });
  expect(orphanTool.ok).toBe(false);
  expect(orphanTool.violations.some(v => v.includes('ghost_unwired_tool'))).toBe(true);

  const orphanRoute = await check({
    'runtime/demo/routes.ts': "export function createDemoRoutePack() { return (kit: any) => { kit.get('/api/demo/uncalled-endpoint', () => ({})); }; }",
    'runtime/companion/server.ts': "import { createDemoRoutePack } from '../demo/routes.ts';\nexport const mounted = [createDemoRoutePack];",
  });
  expect(orphanRoute.ok).toBe(false);
  expect(orphanRoute.violations.some(v => v.includes('/api/demo/uncalled-endpoint'))).toBe(true);

  const wiredRoute = await check({
    'runtime/demo/routes.ts': "export function createDemoRoutePack() { return (kit: any) => { kit.get('/api/demo/live-endpoint', () => ({})); }; }",
    'runtime/companion/server.ts': "import { createDemoRoutePack } from '../demo/routes.ts';\nexport const mounted = [createDemoRoutePack];",
    'surfaces/web/src/demo.ts': "export const path = '/demo/live-endpoint';",
  });
  expect(wiredRoute.ok).toBe(true);
});
