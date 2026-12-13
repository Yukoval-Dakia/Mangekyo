import { createLearnerContextAssembler } from '../../knowledge/learner-context.ts';
import { expect, vi } from 'vitest';
import { studioPgTest } from './fixtures/studio-pg.ts';
import { createHttpRouteKit, type CompiledHttpRoute } from '../../core/http-kit.ts';
import type { StudioRouteKit } from '../../core/context.ts';
import { createCompanionRoutePack, type CompanionRouteDeps } from '../routes.ts';
import { companionPersonaType } from '@mangekyo/module-companion/views/persona';
import { factId } from '@mangekyo/kernel/host-api';
import { openClaimFact } from '../../research/memory-overview.ts';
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
  const personaId = factId(stableId('companion-persona', studioLearner));
  const host = studioHost(db);
  const api = mountPersonaRoutes({ db, studio: {} as never, workspace: {} as never, memoryManagement: {} as never, recall: {} as never });

  const empty = (await api.get('/api/me/persona')) as { persona: Record<string, unknown>; temporaryFullSupportActive: boolean };
  expect(empty.persona).toEqual({ addressAs: '你' });
  expect(empty.temporaryFullSupportActive).toBe(false);

  const saved = (await api.put('/api/me/persona', { addressAs: '小林', note: '先给反例再总结' })) as {
    persona: Record<string, unknown>;
    temporaryFullSupportActive: boolean;
  };
  expect(saved.persona).toEqual({ addressAs: '小林', note: '先给反例再总结' });
  expect('tone' in saved.persona).toBe(false);
  expect('strictness' in saved.persona).toBe(false);
  expect('hintPacing' in saved.persona).toBe(false);

  const legacy = (await api.put('/api/me/persona', { addressAs: '小林', tone: 'warm', strictness: 'balanced', hintPacing: 'gradual' })) as {
    persona: Record<string, unknown>;
  };
  expect(legacy.persona).toEqual({ addressAs: '小林', tone: 'warm', strictness: 'balanced', hintPacing: 'gradual' });
  const natural = (await api.put('/api/me/persona', { addressAs: '小林' })) as { persona: Record<string, unknown> };
  expect(natural.persona).toEqual({ addressAs: '小林' });

  const on = (await api.put('/api/me/persona', { temporaryFullSupport: true })) as {
    persona: Record<string, unknown>;
    temporaryFullSupportActive: boolean;
  };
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

  const assemble = (now: string, query: string, allow = true) => host.snapshot(tx =>
    createLearnerContextAssembler(tx, { pacing: { carePaused: false, sameProblemStuckRounds: 0 } }).assemble({
      surface: 'copilot', privacyProfile: 'standard', purposeMask: ['teaching'], query, now,
      timeZone: 'UTC', recipientCheck: async () => allow,
    }),
  );
  const midday = new Date(String(on.persona.temporaryFullSupportUntil));
  midday.setUTCHours(12, 0, 0, 0);
  if (midday.getTime() >= Date.parse(String(on.persona.temporaryFullSupportUntil))) midday.setUTCDate(midday.getUTCDate() - 1);
  const nextDay = new Date(midday.getTime() + 86_400_000).toISOString();
  const supported = await assemble(midday.toISOString(), '怎么列式？');
  expect(supported).toMatchObject({ dialoguePacing: 'stop_grilling_anchor' });
  expect(supported.blocks.find(b => b.id === 'B1')?.renderedText).toContain('称呼:小林|节拍:停追问');
  expect(supported.witnesses.some(w => w.id === personaId && w.rev === 4)).toBe(true);
  const denied = await assemble(midday.toISOString(), '怎么列式？', false);
  expect(denied).toMatchObject({ dialoguePacing: 'gentle_probe' });
  expect(denied.blocks.find(b => b.id === 'B1')?.renderedText).not.toContain('小林');
  expect(await assemble(nextDay, '怎么列式？')).toMatchObject({ dialoguePacing: 'gentle_probe' });
  expect(await assemble(nextDay, '【好奇心旷野】\n雨滴的形状')).toMatchObject({ dialoguePacing: 'free_coexplore' });
  expect(await assemble(nextDay, '[当前聚焦讲义块 1]\n好烦')).toMatchObject({ dialoguePacing: 'stop_grilling_anchor' });

  const expired = new Date(Date.now() - 60_000).toISOString();
  await api.put('/api/me/persona', { addressAs: '小林', temporaryFullSupportUntil: expired });
  const lapsed = await host.snapshot(tx => openClaimFact(tx, personaId, 'storage'));
  expect(lapsed?.ref.rev).toBe(5);
  expect((lapsed?.value as Record<string, unknown>).temporaryFullSupportUntil).toBe(expired);

  const bounced = (await api.get('/api/me/persona')) as { persona: Record<string, unknown>; temporaryFullSupportActive: boolean };
  expect(bounced.persona).toEqual({ addressAs: '小林' });
  expect(bounced.temporaryFullSupportActive).toBe(false);
  expect(bounced.persona.temporaryFullSupportUntil).toBeUndefined();

  const off = (await api.put('/api/me/persona', { temporaryFullSupport: false })) as {
    persona: Record<string, unknown>;
    temporaryFullSupportActive: boolean;
  };
  expect(off.persona.temporaryFullSupportUntil).toBeUndefined();
  expect(off.temporaryFullSupportActive).toBe(false);

  await api.put('/api/me/persona', { temporaryFullSupport: true });
  const renamed = await api.put('/api/me/persona', { updateAddress: '林同学' });
  expect(renamed).toMatchObject({ persona: { addressAs: '林同学' }, temporaryFullSupportActive: true });
  const reset = await api.put('/api/me/persona', { restoreBaseline: true });
  expect(reset).toMatchObject({ persona: { addressAs: '林同学' }, temporaryFullSupportActive: false });
  await expect(api.put('/api/me/persona', { temporaryFullSupportUntil: '2999-01-01' })).rejects.toThrow();
  await expect(api.put('/api/me/persona', { temporaryFullSupportUntil: 'tomorrow' })).rejects.toThrow();
  await expect(api.put('/api/me/persona', { addressAs: '小林', tone: 'rude' })).rejects.toThrow();
});
