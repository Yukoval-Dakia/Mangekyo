import { expect, vi } from 'vitest';
import { studioPgTest } from './fixtures/studio-pg.ts';
import { createHttpRouteKit, type CompiledHttpRoute } from '../../core/http-kit.ts';
import type { StudioRouteKit } from '../../core/context.ts';
import { createCompanionRoutePack, type CompanionRouteDeps } from '../routes.ts';
import { companionPersonaType } from '../../../../modules/companion/persona.ts';
import { factId } from '../../../../kernel/src/host-api.ts';
import { openClaimFact } from '../memory-overview.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';

function mountPersonaRoutes(deps: CompanionRouteDeps) {
  const routes: CompiledHttpRoute[] = [];
  const kit = createHttpRouteKit(routes, { readJson: async () => ({}), parseWatermark: () => '0' });
  const getSpy = vi.spyOn(kit, 'get');
  const putSpy = vi.spyOn(kit, 'put');
  createCompanionRoutePack(deps)(kit as unknown as StudioRouteKit);
  const gets = new Map(getSpy.mock.calls.map(([p, h]) => [p, h as (params: string[], url: URL) => Promise<unknown>]));
  const puts = new Map(putSpy.mock.calls.map(([p, h]) => [p, h as (input: Record<string, unknown>) => Promise<unknown>]));
  return {
    get: (path: string) => gets.get(path)!([], new URL(`http://studio${path}`)),
    put: (path: string, body: Record<string, unknown>) => puts.get(path)!(body),
  };
}

studioPgTest('persona 服务端单一写入口：24h 临时完整帮助往返 + 过期自然回弹 + 旧风格字段可撤销', async db => {
  const personaId = factId(stableId('companion-persona', 'studio'));
  const host = studioHost(db);
  const api = mountPersonaRoutes({ db, studio: {} as never, workspace: {} as never, memoryManagement: {} as never, recall: {} as never });

  const empty = (await api.get('/api/me/persona')) as { persona: Record<string, unknown>; temporaryFullSupportActive: boolean };
  expect(empty.persona).toEqual({ addressAs: '你' });
  expect(empty.temporaryFullSupportActive).toBe(false);

  const saved = (await api.put('/api/me/persona', { addressAs: '小林', note: '先给反例再总结' })) as {
    persona: Record<string, unknown>; temporaryFullSupportActive: boolean;
  };
  expect(saved.persona).toEqual({ addressAs: '小林', note: '先给反例再总结' });
  expect('tone' in saved.persona).toBe(false);
  expect('strictness' in saved.persona).toBe(false);
  expect('hintPacing' in saved.persona).toBe(false);

  const legacy = (await api.put('/api/me/persona', { addressAs: '小林', tone: 'warm', strictness: 'balanced', hintPacing: 'gradual' })) as { persona: Record<string, unknown> };
  expect(legacy.persona).toEqual({ addressAs: '小林', tone: 'warm', strictness: 'balanced', hintPacing: 'gradual' });
  const natural = (await api.put('/api/me/persona', { addressAs: '小林' })) as { persona: Record<string, unknown> };
  expect(natural.persona).toEqual({ addressAs: '小林' });

  const on = (await api.put('/api/me/persona', { temporaryFullSupport: true })) as { persona: Record<string, unknown>; temporaryFullSupportActive: boolean };
  expect(on.persona.temporaryFullSupportUntil).toBeTruthy();
  expect(on.temporaryFullSupportActive).toBe(true);
  expect(on.persona.addressAs).toBe('小林');
  const remaining = Date.parse(String(on.persona.temporaryFullSupportUntil)) - Date.now();
  expect(remaining).toBeGreaterThan(23 * 3600_000);
  expect(remaining).toBeLessThanOrEqual(24 * 3600_000);

  const stored = await host.snapshot(tx => openClaimFact(tx, personaId, 'storage'));
  expect(stored?.type).toBe(companionPersonaType);
  expect(stored?.ref.rev).toBe(4);
  expect((stored?.value as Record<string, unknown>).temporaryFullSupportUntil).toBeTruthy();

  const expired = new Date(Date.now() - 60_000).toISOString();
  await host.lockedTx(async tx => {
    await tx.withLearnerWrite(async tick => {
      await tx.insert('facts', {
        learner_id: tx.learner, purpose: ['storage'], id: personaId, type: companionPersonaType,
        current_rev: 5, created_tick: tick, changed_tick: tick,
      });
      await tx.insert('fact_revs', {
        learner_id: tx.learner, purpose: ['storage'], fact_id: personaId, rev: 5, kind: 'value',
        author: 'learner', command_id: `persona-expire-${expired}`, tick,
        data: JSON.stringify({ addressAs: '小林', temporaryFullSupportUntil: expired }),
      });
    });
  });

  const bounced = (await api.get('/api/me/persona')) as { persona: Record<string, unknown>; temporaryFullSupportActive: boolean };
  expect(bounced.persona).toEqual({ addressAs: '小林' });
  expect(bounced.temporaryFullSupportActive).toBe(false);
  expect(bounced.persona.temporaryFullSupportUntil).toBeUndefined();

  const off = (await api.put('/api/me/persona', { temporaryFullSupport: false })) as { persona: Record<string, unknown>; temporaryFullSupportActive: boolean };
  expect(off.persona.temporaryFullSupportUntil).toBeUndefined();
  expect(off.temporaryFullSupportActive).toBe(false);

  await expect(api.put('/api/me/persona', { temporaryFullSupportUntil: 'tomorrow' })).rejects.toThrow();
  await expect(api.put('/api/me/persona', { addressAs: '小林', tone: 'rude' })).rejects.toThrow();
});
