import { createRequire } from 'node:module';
import { expect, it } from 'vitest';
import { globalTurnSteeringRegistry } from '@mangekyo/executor-agent-platform';
import { studyTurn } from '@mangekyo/module-activity/views/turn-values';
import { createPgliteDb } from '../../../../kernel/src/db/pglite.ts';
import { applyKernelSchema } from '../../../../kernel/src/schema.ts';
import { firstTurn, studioLearner } from '../../core/identity.ts';
import { caseId, openStudio, readOwnStudyTurn } from '../sessions.ts';
import { mockProviderSettings, openStudioTestConfig } from './fixtures/studio-config.ts';
import { loadStudioTestModule } from './modules.ts';

it('keeps account confirmation, workspace downgrade and replay distinct across submissions', { timeout: 30_000 }, async () => {
  const { PGlite } = createRequire(new URL('../../../../kernel/package.json', import.meta.url))('@electric-sql/pglite') as {
    PGlite: new () => Parameters<typeof createPgliteDb>[0];
  };
  const db = createPgliteDb(new PGlite());
  const config = openStudioTestConfig('session-submit-');
  try {
    await applyKernelSchema(db);
    const accountRevision = 'b3ce6da0-a112-4ac1-a78f-fcf5007b63f7';
    const settings = mockProviderSettings({ credentialRevision: accountRevision });
    const { activeProviderId: providerId, baseUrl, protocol, model, reasoningEffort } = settings;
    const route = { providerId, baseUrl, protocol, model, reasoningEffort, accountRevision };
    const grant = { id: 'notes', url: 'https://notes.invalid/mcp', allowedTools: ['read_note'] };
    config.writeSettings({ version: 2, ...settings, mcpServers: [{ ...grant, token: 'private-test-token' }] });
    const access = (enabled: boolean) => config.writeAccess({ version: 1, routes: {
      [providerId]: { enabled, baseUrl, protocol, credentialRevision: accountRevision, revision: 'grant-1' },
    } });
    access(true);
    let enableJit = false;
    const studio = await openStudio(db, await loadStudioTestModule('activity'), { enableJit: async () => enableJit });
    const start = (id: string, requested: unknown) => studio.start('companion', id, '问题', undefined, undefined, requested);
    const saved = (id: string) => db.snapshot({ learner: studioLearner }, async tx => studyTurn((await readOwnStudyTurn(tx, id)).value));
    const conflict = { status: 409, responseCode: 'provider_account_confirmation_required' };
    const stale = { ...route, accountRevision: 'stale' };
    await expect(start('authorized', stale)).rejects.toMatchObject(conflict);
    const first = await start('authorized', route);
    expect(first.id).toBe(firstTurn('authorized'));
    expect(await saved(first.id)).toMatchObject({
      workspaceRevision: 'grant-1', learningToolsVersion: 1, agentVersion: 2, accountRevision, accountConfirmation: 1,
    });
    const unconfirmed = await saved((await start('unconfirmed', undefined)).id);
    expect(unconfirmed.agentVersion).toBe(2);
    expect(unconfirmed.learningToolsVersion).toBeUndefined();
    expect(unconfirmed.accountConfirmation).toBeUndefined();
    enableJit = true;
    await expect(start('jit', undefined)).rejects.toMatchObject(conflict);
    const jit = await saved((await start('jit', route)).id);
    expect(jit).toMatchObject({ accountRevision, jitContextVersion: 1, jitCounterId: 'default-char-bound-v1' });
    access(false);
    await expect(start('authorized', stale)).rejects.toMatchObject(conflict);
    await expect(start('authorized', route)).resolves.toMatchObject({ id: first.id });
    expect(() => caseId('riding')).toThrow('对话类型无效');
    const granted = await studio.start('companion', 'granted-tools', '问题', undefined, [grant], route);
    const toolTurn = await saved(granted.id);
    expect(toolTurn.mcpGrants).toEqual([grant]);
    expect(toolTurn.mcpRevision).toMatch(/^[a-f0-9]{64}$/);
    const exercise = await studio.start('independent', 'pending-exercise');
    await expect(studio.answer(exercise.id, exercise.currentTurnId, '补充', 'blocked')).rejects.toMatchObject({
      status: 409, message: '请先等同伴完成这一轮。',
    });
    await expect(studio.start('independent', 'no-tools', undefined, undefined, [grant])).rejects.toMatchObject({ status: 400 });
    const staleGrant = { ...grant, allowedTools: ['edit_note'] };
    await expect(studio.start('companion', 'stale-tools', '问题', undefined, [staleGrant])).rejects.toMatchObject({ status: 409 });
    const plain = await saved((await start('downgraded', route)).id);
    expect(plain.agentVersion).toBe(1);
    expect(plain.jitContextVersion).toBeUndefined();
    expect(plain.workspaceRevision).toBeUndefined();
    expect(plain.accountRevision).toBeUndefined();
    const steer = (text: string) => studio.answer(plain.sessionId, plain.sessionId, text, 'steer');
    try {
      await steer('补充');
      await steer('补充');
      await expect(steer('不同补充')).rejects.toMatchObject({ status: 409 });
      const registry = globalTurnSteeringRegistry.registerTurn(plain.sessionId);
      expect(await registry.pollSteer()).toMatchObject([{ id: 'steer', text: '补充' }]);
    } finally {
      globalTurnSteeringRegistry.unregisterTurn(plain.sessionId);
    }
  } finally {
    await db.close();
    config.close();
  }
});
