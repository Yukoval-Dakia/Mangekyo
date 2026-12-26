import { expect } from 'vitest';
import { observeSnapshotQueries } from './workbook-evidence.ts';
import type { CanonicalEvidenceSliceV2 } from '@mangekyo/kernel';
import { factId, stableId } from '@mangekyo/kernel/host-api';
import type { PythonDeriverHost } from '@mangekyo/python-deriver';
import { importVocabDeckCommand } from '@mangekyo/module-content/views/vocab-deck';
import { vocabEncounterId } from '@mangekyo/module-learner/views/vocab-encounter';
import { readVocabScheduleEvidence } from '@mangekyo/module-learner/views/memorize-read';
import { clientRequest, studioLearner } from '../../core/identity.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import {
  mutateFactAccess, seedMemoryHold, seedStudioFacts, studioPgTest,
} from '../../companion/test/fixtures/studio-pg.ts';
import { openMemorize } from '../memorize.ts';

const scheduleHost = (crossing_at: string): PythonDeriverHost => ({
  async derive(_method, input) {
    const nodes = (input as CanonicalEvidenceSliceV2).concept_graph?.nodes ?? [];
    const beliefs_v2 = nodes.map(({ kc_id }) => ({
      kc_id, state: 'observed', probability: 0.9, control_state: { r_long: 0.72, r_mrr: 0.65, s_long: 22, crossing_at },
    }));
    return { kind: 'ok', outcome: { kind: 'value', value: { beliefs_v2 } } };
  },
  warmup() {},
  async close() {},
});

studioPgTest('MAN-490 MAN-421 MAN-487 MAN-488 MAN-564 依出处核验巩固卡、实际题面和独立进度', async db => {
  const id = (name: string) => stableId('man490', name);
  const mods = await loadStudioTestModules('content', 'learner', 'activity', 'companion');
  const { send } = studioTestCommands(db, mods, id, 'storage');
  const deckId = id('physics-deck');
  const deckB = id('other-deck');
  const add = (deckId: string, title: string, entries: object[]) =>
    send(importVocabDeckCommand, deckId, {
      deckId, title, lang: 'en', deckKind: 'vocab', enabled: true, media: [],
      entries: entries.map(e => ({ lang: 'en', mediaKeys: [], tags: [], ...e })),
    });
  await add(deckId, '物理核心词', [
    { head: 'force', gloss: '作用力' }, { head: 'speed', gloss: '速率' }, { head: 'mass', gloss: '质量' },
  ]);
  const futureIso = new Date(Date.now() + 7 * 86_400_000).toISOString();
  const memorize = openMemorize(db, undefined, scheduleHost(futureIso));
  const revisit = (deck: string | null, ...keys: string[]) => memorize.session(new URLSearchParams([
    ...(deck ? [['deck', deck] as [string, string]] : []),
    ['timeZone', 'UTC'],
    ...keys.map(k => ['revisit', k] as [string, string]),
  ]));
  const hold = async (name: string, target: string) => {
    const hid = factId(id(name));
    await seedMemoryHold(db, hid, target);
    return hid;
  };
  const recordEnc = (
    requestId: string, deckId: string | undefined, outcome: 'correct' | 'incorrect',
    { hintUsed = false, taskMode = 'recognize', ...card }: Record<string, unknown> = {},
  ) => memorize.encounter({
    requestId, key: force0.key, lang: 'en', deckId, day: initial.day, ...card,
    signal: { outcome, hintUsed, latencyMs: 200, sourceOrigin: deckId ? 'imported' : 'personal', taskMode },
  });

  const initial = await revisit(deckId);
  expect(initial.source).toEqual({ kind: 'deck', label: '物理核心词' });
  const today = { kind: 'today', label: '今日一组' };
  expect((await revisit(null)).source).toEqual(today);
  const force0 = initial.cards.find(c => c.head === 'force')!;
  expect(force0.cardVersion).toBeTruthy();
  const reqId = 'man490-force-first-wrong';
  await recordEnc(reqId, deckId, 'incorrect', { opportunity: force0.opportunity });
  const plain = await revisit(deckId);
  expect([plain.cards.map(c => c.head).sort(), plain.revisitCards]).toEqual([['mass', 'speed'], undefined]);

  const verified = await revisit(deckId, force0.key);
  expect(verified.cards.map(c => c.head).sort()).toEqual(['mass', 'speed']);
  expect(verified.revisitCards).toMatchObject([{
    key: force0.key, head: 'force', cardVersion: force0.cardVersion,
    latestEncounter: { day: initial.day, outcome: 'incorrect', opportunity: force0.opportunity, requestId: reqId },
  }]);

  await memorize.updateDeck(deckId, { requestId: 'man490-rename', expectedRev: 1, title: '物理词汇 v2' });
  const renamed = (await revisit(deckId, force0.key)).revisitCards;
  expect(renamed).toMatchObject([{ key: force0.key, cardVersion: expect.any(String) }]);
  expect(renamed![0]!.cardVersion).not.toBe(force0.cardVersion);
  await memorize.updateDeck(deckId, { requestId: 'man490-disable', expectedRev: 2, enabled: false });
  expect((await revisit(null, force0.key)).revisitCards).toEqual([]);

  const matId = factId(id('bio-material'));
  const text = 'Active transport uses a carrier protein across membranes.';
  const other = 'The carrier binds a second carrier.';
  const material = { title: '细胞膜', text: text + ' ' + other };
  await seedStudioFacts(db, [[matId, 'activity.textMaterial', material, ['storage', 'teaching']]]);
  const mark = (start: number) => memorize.mark({
    requestId: 'mark-carrier-' + start, kind: 'material', language: 'en', head: 'carrier',
    region: 'passage', start, end: start + 'carrier'.length, materialId: matId, materialRev: 1,
  });
  await mark(text.indexOf('carrier'));
  expect((await revisit('personal', 'carrier')).revisitCards)
    .toMatchObject([{ key: 'carrier', head: 'carrier', example: text }]);
  await recordEnc('old-transfer', undefined, 'correct', { key: 'carrier', taskMode: 'transfer', hintUsed: true });
  const due = openMemorize(db, undefined, scheduleHost(new Date(0).toISOString()));
  const personal = async () => (await due.session(new URLSearchParams({ deck: 'personal' }))).cards[0];
  expect(await personal()).toMatchObject({ example: text, mode: 'cloze' });
  await mark(material.text.indexOf('carrier', text.length));
  expect(await personal()).toMatchObject({ example: other, mode: 'transfer' });

  const holdMat = await hold('hold-mat', matId);
  expect((await revisit('personal', 'carrier')).revisitCards).toEqual([]);
  await mutateFactAccess(db, holdMat, { retract: true });
  await mutateFactAccess(db, matId, { purpose: ['storage'] });
  expect((await revisit('personal', 'carrier')).revisitCards).toEqual([]);

  const req2 = 'man490-force-second';
  await memorize.updateDeck(deckId, { requestId: 'man490-reenable', expectedRev: 3, enabled: true });
  await recordEnc(req2, deckId, 'correct');
  const holdEnc = await hold('hold-enc2', vocabEncounterId(clientRequest(req2)));
  const latest = async (id: string) => (await revisit(id, force0.key)).revisitCards?.[0]?.latestEncounter;
  expect(await latest(deckId)).toBeUndefined();
  await mutateFactAccess(db, holdEnc, { retract: true });
  expect((await latest(deckId))?.requestId).toBe(req2);

  await add(deckB, '另一本词书', [
    { head: 'force', gloss: '强迫', example: 'Do not force it.' },
    { head: 'velocity', gloss: '速度', example: 'Velocity vs acceleration.', cloze: { target: 'acceleration' } },
  ]);
  const [fresh, conflict] = (await revisit(deckB)).cards;
  expect((await revisit(null)).source).toEqual(today);
  expect(fresh).toMatchObject({ head: 'force', gloss: '强迫', example: 'Do not force it.' });
  expect(fresh?.opportunity).toBeTruthy();
  expect(fresh?.opportunity).not.toBe(force0.opportunity);
  expect(conflict).toMatchObject({ head: 'velocity', mode: 'recall' });
  expect(conflict).not.toHaveProperty('cloze');
  const legacy = recordEnc('man487-legacy', deckB, 'correct', { key: 'velocity', taskMode: 'cloze' });
  await expect(legacy).rejects.toMatchObject({ status: 409 });
  const summary = async (id: string) => (await memorize.overview(new URLSearchParams())).decks.find(d => d.id === id);
  expect(await summary(deckB)).toMatchObject({ learned: 0, dueCount: 2 });
  const reqB = 'man490-force-deck-b';
  await recordEnc(reqB, deckB, 'incorrect', { opportunity: fresh!.opportunity });
  expect(await summary(deckId)).toMatchObject({ learned: 1, dueCount: 2 });
  const evidence = await db.snapshot({ learner: studioLearner }, tx => readVocabScheduleEvidence(tx));
  expect(evidence?.slice.concept_graph?.nodes).toHaveLength(3);
  expect(evidence?.slice.events.find(e => e.representation === 'transfer'))
    .toMatchObject({ item_novelty: 'same', help_level: 'hinted' });
  expect(await Promise.all([deckId, deckB].map(latest))).toMatchObject([{ requestId: req2 }, { requestId: reqB }]);

  const holdDeckB = await hold('hold-deck-b', factId(deckB));
  expect(await latest(deckB)).toBeUndefined();
  await mutateFactAccess(db, holdDeckB, { retract: true });

  await recordEnc('man490-force-concept', deckB, 'incorrect', { conceptId: factId(id('concept-490')) });
  expect(await latest(deckB)).toBeUndefined();

  const queriedParams: unknown[] = [];
  using _snap = observeSnapshotQueries(db, (_, params) => queriedParams.push(...params));
  await revisit(deckId, 'unauth-probe-1', 'unauth-probe-2');
  expect(queriedParams.length).toBeGreaterThan(0);
  expect(JSON.stringify(queriedParams)).not.toMatch(/unauth-probe-[12]/);
});
