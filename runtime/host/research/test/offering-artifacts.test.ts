import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { factId, listLiveFactRows, type Revision, type Tick } from '@mangekyo/kernel/host-api';
import { ownWordsClaim } from '@mangekyo/module-activity/views/takeaway-values';
import { manageOffering, readOffering } from '@mangekyo/module-companion/views/offering';
import { recordSurfaceActivity } from '@mangekyo/module-companion/views/surface-activity';
import * as critique from '@mangekyo/module-content/views/critique-project';
import { questionStateId } from '@mangekyo/module-content/views/question-state';
import { researchDatabase } from './fixtures/research-pg.ts';
import { openStudioTestConfig } from '../../companion/test/fixtures/studio-config.ts';
import { savePaper } from '../../companion/test/companion-test-helpers.ts';
import {
  conceptAsset, eraseStudioFact, mapIds, mutateFactAccess, seedMemoryHold, seedStudioFacts, simpleQuestionAsset,
} from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { learnerTtsCacheDir, putCachedSpeech } from '../../core/tts-cache.ts';
import * as tts from '../../knowledge/tts-route.ts';
import { openFacultyArtifacts } from '../faculty-artifacts.ts';
import { isRestrictedOfferingFact, verifyOfferingArtifactIntegrity } from '../offering-artifact-checks.ts';
import { openOfferingArtifacts, type TemporaryViewOperation, type TemporaryViewState } from '../offering-artifacts.ts';

const dev = { online: true,
  supports: ['reminder', 'evidence', 'compare', 'mkx', 'audio', 'transcript', 'paper', 'practice'] as const };
const mkPage = (title: string, updatedAt = '2027-06-06T08:00:00Z') => ({ title, basis: [], updatedAt,
  blocks: [{ id: 'b1', parentId: null, body: { kind: 'mkx', source: '<Card>移项守恒</Card>', fallback: '说明', title } }] });
const mkEssay = (id: string, title: string, body: string, at: string) => critique.appendDraftRevision(
  critique.lockStudioSpine(critique.createStudioProject({ id, title, kind: 'essay', goal: '论证', nowIso: at }),
    { thesisOrGoal: '主线', structureNodes: ['引言', '论据'], nowIso: at }), { body, nowIso: at });
const ids = <const K extends readonly string[]>(p: string, keys: K) => mapIds(keys, k => factId(stableId(p, k)));
const goal = (id: string) => [id, 'activity.studyGoal', { text: '目标', status: 'active' }, ['storage']] as const;

it('MAN-519 跨领域组合、统一对照与可恢复临时视图', { timeout: 25_000 }, () => researchDatabase(async db => {
  const [activity, companion] = await loadStudioTestModules('activity', 'companion');
  const [act, comp] = [studioTestCommands(db, [activity], 'm519-act', 'storage'),
    studioTestCommands(db, [companion], 'm519-comp', 'teaching')];
  const [goalId, pageId, paperId, d1, d2, a1, a2] = ids('m519', ['g', 'pg', 'pp', 'd1', 'd2', 'a1', 'a2']);
  const now = Date.parse('2027-06-06T10:00:00Z');
  await seedStudioFacts(db, [
    goal(goalId), [pageId, 'content.textbookPage', mkPage('方程移项')],
    [d1, 'content.studioProject', mkEssay('e1', '初稿', '首\n旧', '2027-06-05T10:00:00Z')],
    [d2, 'content.studioProject', mkEssay('e2', '二稿', '首\n新', '2027-06-06T09:00:00Z')],
  ]);
  await savePaper(act.send, paperId, '移项错题', [
    { id: 'q1', kind: 'exact', prompt: 'x+3=102', answers: ['秘密答案'], selfCheck: false, explanation: '密解' },
  ], '2027-06-05T08:00:00.000Z', 'p1');
  for (const [k, id, submittedAt, ans] of [['s1', a1, '2027-06-05T09:00:00.000Z', '48'],
    ['s2', a2, '2027-06-06T09:00:00.000Z', '41']] as const)
    await act.send('activity.submitWorkbookAttempt', k,
      { id, data: { paperId, requestId: 'm519-req-' + k, submittedAt, answers: { q1: ans } } });
  const svc = openOfferingArtifacts(db, { probeAudio: async () => ({ ready: false }) });
  expect(await svc.composeDraft({ target: a1, compareWith: [a2], anchor: 'inline', now })).toBeUndefined();
  for (const id of [paperId, a1, a2])
    await act.send('activity.setWorkspaceTeaching', 'g-' + id, { id, expectedRev: 1, enabled: true });
  const drafts = [
    ['mkx', (await svc.composeDraft({ target: pageId, anchor: 'focus', preferredMode: 'mkx', now }))!],
    ['att', (await svc.composeDraft({ target: a1, compareWith: [a2], anchor: 'inline', now }))!],
    ['ess', (await svc.composeDraft({ target: d1, compareWith: [d2], anchor: 'inline', now }))!],
  ] as const;
  for (const [k, d] of drafts) await comp.sendAs(manageOffering, k, d.preparedInput, 'companion');
  const facts = () => studioHost(db).snapshot(tx => listLiveFactRows(tx, { limit: 100 }));
  const before = await facts();
  expect(await svc.resolveOffering(drafts[0][1].id, { now, device: { online: true, supports: ['evidence'] } }))
    .toMatchObject({ fallbackUsed: true, view: { kind: 'evidence' } });
  const attV = (await svc.resolveOffering(drafts[1][1].id, { now, device: dev }))!;
  expect(attV).toMatchObject({ rendition: { refs: [a1, a2] }, view: { kind: 'compare', pairKind: 'attempt_pair' } });
  expect(JSON.stringify(attV)).not.toMatch(/秘密答案|密解/);
  const op = (operation: TemporaryViewOperation, state?: TemporaryViewState) =>
    svc.resolveOffering(drafts[2][1].id, { now, device: dev, operation, ...(state ? { state } : {}) });
  const sel = (await op({ op: 'select', mode: 'reminder' }))!;
  const ord = (await op({ op: 'reorder', order: [d2, d1] }))!;
  const fld = (await op({ op: 'fold', ref: d2 }, ord.state))!;
  const rem = (await op({ op: 'remove', ref: d2 }, fld.state))!;
  const res = (await op({ op: 'restore' }, rem.state))!;
  expect([sel.view.kind, ord.state.order, fld.state.folded, rem.actions.some(a => a.ref === d2), res.view]).toEqual([
    'reminder', [d2, d1], [d2], false, expect.objectContaining({ kind: 'compare', pairKind: 'draft_pair' }),
  ]);
  expect(await facts()).toEqual(before);
}));

it('MAN-519 考前分日边界、安全隔离、缺音频降级与失效零泄漏', { timeout: 25_000 }, () => researchDatabase(async db => {
  using fetchSpy = vi.spyOn(globalThis, 'fetch');
  const [companion, content, plan] = await loadStudioTestModules('companion', 'content', 'plan');
  const [comp, store] = [studioTestCommands(db, [companion], 'm519-tc', 'teaching'),
    studioTestCommands(db, [companion, content, plan], 'm519-sc', 'storage')];
  const [goalId, pageId, secId, resQ, ownId, conId, ruleId, holdId, okM, ppM, d6M, prM, rvM, stM, mgC] = ids(
    'm519t', ['g', 'tp', 'sec', 'rq', 'ow', 'cn', 'ex', 'hl', 'ok', 'pp', 'd6', 'pr', 'rv', 'st', 'mg']);
  const [t4, t2, t1, t0] = mapIds(['06', '08', '09', '10'], d => Date.parse(`2027-06-${d}T09:00:00Z`));
  const [resStateId, stop] = [await questionStateId(resQ), { action: 'stop', scope: 'all', reason: '停发' }];
  const claim = ownWordsClaim({ paperId: pageId, attempt: { id: pageId, rev: 1 as Revision }, itemId: 'q1',
    requestId: 'm519-ow', text: '暗语口诀' }, undefined, '1' as Tick);
  const material = (id: string, extra: object) =>
    [id, 'activity.textMaterial', { title: '材', text: '文', ...extra }] as const;
  const restricted = simpleQuestionAsset('受限题', 'x?');
  await seedStudioFacts(db, [
    goal(goalId),
    [pageId, 'content.textbookPage', mkPage('要点', '2027-06-05T08:00:00Z'), ['storage', 'teaching']],
    [secId, 'activity.textMaterial', { title: '私', text: '仅存' }, ['storage']],
    [resQ, 'content.asset', restricted],
    [resStateId, 'content.questionState', { questionId: resQ, recheck: 0, last: stop, restrictions: [stop] }],
    [ownId, 'companion.claim', claim],
    [conId, 'content.asset', conceptAsset('未测概念', {
      blocks: [{ id: 'c1', parentId: null, body: { kind: 'text', text: '定义' } }],
    })],
    material(okM, { privacyPreset: 'learning' }), material(ppM, { privacyPreset: 'turn_only' }),
    material(d6M, { d06Tier: 'save_only' }), material(prM, { privacy: 'private' }),
    material(rvM, { revoked: true }), material(stM, { status: 'deleted' }),
    [mgC, 'content.asset', conceptAsset('旧', { mergedInto: conId })],
  ]);
  const cfg = openStudioTestConfig('m519-tts-',
    { MANGEKYO_TTS_BASE_URL: 'https://tts.example.test/v1', MANGEKYO_TTS_API_KEY: 'k' });
  try {
    const tc = await tts.resolveTtsRuntimeConfig();
    const [keyA, dirA] = [tts.speechCacheKey({ ...tc, protocol: tc.resolvedProtocol }, '隔离串讲', 'learner-a'),
      learnerTtsCacheDir(cfg.directory, 'learner-a')];
    mkdirSync(dirA, { recursive: true });
    writeFileSync(join(dirA, keyA), Buffer.from('mp3'));
    const probe = (learnerId: string) => tts.probePreparedSpeechAudio('隔离串讲', { learnerId, cacheDir: cfg.directory });
    expect([(await probe('learner-a')).ready, (await probe('learner-b')).ready]).toEqual([true, false]);
    putCachedSpeech('learner-a', keyA, { bytes: Buffer.from('mp3'), format: 'mp3', protocol: 'openai-speech' });
    expect((await probe('learner-b')).ready).toBe(false);
  } finally { await tts.purgeTtsCache(cfg.directory); cfg.close(); }
  const exam = (date: string) => ({ kind: 'exam', date, title: '期中', scope: [], weights: [] });
  await store.send('plan.saveRule', 'r1', { id: ruleId, expectedRev: null, data: exam('2027-06-10') });
  let audioMtime: number | null = t4 - 3600_000;
  const svc = openOfferingArtifacts(db, { probeAudio: async () => audioMtime === null ? { ready: false }
    : { ready: true, format: 'mp3', bytes: 2048, voiceConfigId: 'v1', mtimeMs: audioMtime } });
  const fac = openFacultyArtifacts(db, content, companion, createStudioCommandHooks(), async () => true);
  expect([typeof fac.publishChildArtifact, await tts.probePreparedSpeechAudio('未缓存', { learnerId: studioLearner })])
    .toEqual(['function', { ready: false }]);
  const compAt = (target: typeof pageId, now: number, preferredMode?: 'audio' | 'practice' | 'paper') =>
    svc.composeDraft({ target: target, anchor: 'inline', hours: 168, now, timeZone: 'UTC',
      ...(preferredMode ? { preferredMode } : {}) });
  const res = (value: unknown) => isRestrictedOfferingFact({ type: 'activity.textMaterial', value });
  expect(await compAt(okM, t4)).toBeDefined();
  for (const data of [{ status: 'revoked' }, { privacy: 'curiosity' }]) expect(res(data)).toBe(true);
  for (const [label, target] of Object.entries({ secId, resQ, ownId, ppM, d6M, prM, rvM, stM })) {
    expect(await compAt(target, t4), label).toBeUndefined();
  }
  expect(await compAt(resQ, t4, 'practice')).toBeUndefined();
  expect(await svc.composeDraft({ target: pageId, compareWith: [mgC], anchor: 'inline', now: t4, timeZone: 'UTC' }))
    .toBeUndefined();
  const [aud, cmp] = [(await compAt(pageId, t4, 'audio'))!, (await svc.composeDraft(
    { target: pageId, compareWith: [conId], anchor: 'inline', hours: 168, now: t4, timeZone: 'UTC' }))!];
  await comp.sendAs(manageOffering, 'reg-a', aud.preparedInput, 'companion');
  await comp.sendAs(manageOffering, 'reg-c', cmp.preparedInput, 'companion');
  const views = await Promise.all((['paper', 'transcript'] as const).map(mode =>
    svc.resolveOffering(cmp.id, { now: t4, timeZone: 'UTC', device: dev, operation: { op: 'select', mode } })));
  for (const result of views) {
    expect(result?.view).toBeDefined();
    expect(JSON.stringify(result!.view)).not.toMatch(/薄弱概念|已稳要点/);
  }
  await store.send(recordSurfaceActivity, 'sub', { id: factId(stableId('m519-sub')), data: {
    action: 'subscribe', at: t2, digest: factId(stableId('m519-dg')), watermark: '0', surface: 'today',
    id: aud.id, revision: 1, planRevision: factId(stableId('m519-pr')), subscription: aud.id,
  } });
  const resAt = (now: number, extra: { manual?: boolean; expectedRevision?: number } = {}) =>
    svc.resolveOffering(aud.id, { now, timeZone: 'UTC', device: dev, ...extra });
  audioMtime = t2;
  const [t2Fresh, t2Re] = [(await resAt(t2))!, (await compAt(pageId, t2, 'audio'))!];
  expect([t2Fresh.view.kind, t2Fresh.availableModes.includes('audio'), t2Re.draft.artifact.primary.kind,
    t2Re.draft.artifact.preparedAt]).toEqual(['transcript', false, 'transcript', Date.parse('2027-06-05T08:00:00Z')]);
  audioMtime = null;
  const t2V = (await resAt(t2))!;
  expect([t2V.fallbackUsed, t2V.view.kind, t2V.actions.some(a => a.kind === 'play')])
    .toEqual([true, 'transcript', false]);
  expect([await compAt(pageId, t2, 'practice'), (await compAt(pageId, t2, 'paper'))?.draft.artifact.primary.kind])
    .toEqual([undefined, 'paper']);
  expect([await resAt(t1), (await resAt(t1, { manual: true }))?.view.kind, await resAt(t0, { manual: true })])
    .toEqual([undefined, 'transcript', undefined]);
  await store.send('plan.saveRule', 'r2', { id: ruleId, expectedRev: 1, data: exam('2027-06-20') });
  const checkHeld = () => studioHost(db).snapshot(async tx => verifyOfferingArtifactIntegrity(tx,
    (await readOffering(tx, aud.id, t1))!, await listLiveFactRows(tx, { ids: [pageId], purpose: 'teaching' }),
    { now: t1, timeZone: 'UTC', skipAudioProbe: true }));
  expect([(await resAt(t1))?.view.kind, await resAt(t1, { expectedRevision: 9 }), await checkHeld()])
    .toEqual(['transcript', undefined, true]);
  await seedMemoryHold(db, holdId, pageId);
  expect([await resAt(t1), await checkHeld()]).toEqual([undefined, false]);
  await mutateFactAccess(db, holdId, { retract: true });
  await store.send('content.reviseTextbookPage', 'rev', {
    id: pageId, expectedRev: 1, clientEditSeq: 1,
    edits: [{ kind: 'rewrite', blockId: 'b1', body: { kind: 'text', text: '改后' } }],
  });
  expect(await resAt(t1), '改版').toBeUndefined();
  await mutateFactAccess(db, pageId, { bumpEpoch: true });
  expect(await resAt(t1), '升代').toBeUndefined();
  await eraseStudioFact(db, pageId, stableId('m519-er'), { expectedRev: 2 });
  expect(await resAt(t1), '擦除').toBeUndefined();
  expect(fetchSpy).not.toHaveBeenCalled();
}));
