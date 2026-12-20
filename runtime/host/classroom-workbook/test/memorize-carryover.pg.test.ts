import { expect, vi } from 'vitest';
import { factId, stableId } from '@mangekyo/kernel/host-api';
import type { PythonDeriverHost } from '@mangekyo/python-deriver';
import { importVocabDeckCommand } from '@mangekyo/module-content/views/vocab-deck';
import { vocabEncounterId } from '@mangekyo/module-learner/views/vocab-encounter';
import { clientRequest, studioLearner } from '../../core/identity.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { mutateFactAccess, seedStudioFact, studioPgTest } from '../../companion/test/fixtures/studio-pg.ts';
import { openMemorize } from '../memorize.ts';

function futureScheduleHost(futureIso: string): PythonDeriverHost {
  return {
    derive: async (_method: string, input: unknown) => {
      const slice = input as { concept_graph?: { nodes?: readonly { kc_id: string }[] } };
      const beliefs = (slice.concept_graph?.nodes ?? []).map(({ kc_id }) => ({
        kc_id,
        state: 'observed',
        probability: 0.35,
        control_state: { r_long: 0.72, r_mrr: 0.65, s_long: 7, crossing_at: futureIso },
      }));
      return { kind: 'ok', outcome: { kind: 'value', value: { beliefs_v2: beliefs } } };
    },
    close: async () => {},
  } as unknown as PythonDeriverHost;
}

studioPgTest('MAN-490 区分不再到期与无权读取，核验本轮巩固卡版本与首错记录', async db => {
  const id = (name: string) => stableId('man490', name);
  const [content, learner, activity, companion] = await loadStudioTestModules(
    'content', 'learner', 'activity', 'companion',
  );
  const send = studioTestCommands(db, [content, learner, activity, companion], id, 'storage').send;
  const deckId = id('physics-deck');
  await send(importVocabDeckCommand, 'import-deck', {
    deckId, lang: 'en', deckKind: 'vocab', enabled: true, title: '物理核心词', media: [],
    entries: [
      { head: 'force', lang: 'en', gloss: '作用力', mediaKeys: [], tags: [] },
      { head: 'speed', lang: 'en', gloss: '速率', mediaKeys: [], tags: [] },
      { head: 'mass', lang: 'en', gloss: '质量', mediaKeys: [], tags: [] },
    ],
  });
  const futureIso = new Date(Date.now() + 7 * 86_400_000).toISOString();
  const memorize = openMemorize(db, undefined, futureScheduleHost(futureIso));
  const initial = await memorize.session(new URLSearchParams({ deck: deckId, timeZone: 'UTC' }));
  const force0 = initial.cards.find(c => c.head === 'force')!;
  expect(force0.cardVersion).toBeTruthy();
  const reqId = 'man490-force-first-wrong';
  await memorize.encounter({
    requestId: reqId, key: force0.key, lang: 'en', deckId, opportunity: force0.opportunity, day: initial.day,
    signal: { outcome: 'incorrect', hintUsed: false, latencyMs: 320, taskMode: 'recognize', sourceOrigin: 'imported' },
  });
  const plain = await memorize.session(new URLSearchParams({ deck: deckId, timeZone: 'UTC' }));
  expect(plain.cards.map(c => c.head).sort()).toEqual(['mass', 'speed']);
  expect(plain.revisitCards).toBeUndefined();

  const verified = await memorize.session(new URLSearchParams([
    ['deck', deckId], ['timeZone', 'UTC'], ['revisit', force0.key],
  ]));
  expect(verified.cards.map(c => c.head).sort()).toEqual(['mass', 'speed']);
  expect(verified.revisitCards).toMatchObject([{
    key: force0.key, head: 'force', cardVersion: force0.cardVersion,
    latestEncounter: { day: initial.day, outcome: 'incorrect', opportunity: force0.opportunity, requestId: reqId },
  }]);

  await memorize.updateDeck(deckId, { requestId: 'man490-rename', expectedRev: 1, title: '物理词汇 v2' });
  const revised = await memorize.session(new URLSearchParams([
    ['deck', deckId], ['timeZone', 'UTC'], ['revisit', force0.key],
  ]));
  expect(revised.revisitCards?.[0]?.cardVersion).not.toBe(force0.cardVersion);

  await memorize.updateDeck(deckId, { requestId: 'man490-disable', expectedRev: 2, enabled: false });
  const todayDisabled = await memorize.session(new URLSearchParams([
    ['timeZone', 'UTC'], ['revisit', force0.key],
  ]));
  expect(todayDisabled.revisitCards).toEqual([]);

  const matId = factId(id('bio-material'));
  const text = 'Active transport uses a carrier protein across membranes.';
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, matId, 'activity.textMaterial', { title: '细胞膜', text }, ['storage', 'teaching'])));
  await memorize.mark({
    requestId: 'man490-mark-carrier', kind: 'material', language: 'en', head: 'carrier',
    region: 'passage', start: text.indexOf('carrier'), end: text.indexOf('carrier') + 'carrier'.length,
    materialId: matId, materialRev: 1,
  });
  const personalOk = await memorize.session(new URLSearchParams([
    ['deck', 'personal'], ['timeZone', 'UTC'], ['revisit', 'carrier'],
  ]));
  expect(personalOk.revisitCards).toMatchObject([{ key: 'carrier', head: 'carrier', example: text }]);

  const holdId = factId(id('hold-mat'));
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, holdId, 'companion.memoryHold', { target: matId, held: true }, ['storage'])));
  expect((await memorize.session(new URLSearchParams([
    ['deck', 'personal'], ['timeZone', 'UTC'], ['revisit', 'carrier'],
  ]))).revisitCards).toEqual([]);

  await mutateFactAccess(db, holdId, { retract: true });
  await mutateFactAccess(db, matId, { purpose: ['storage'] });
  const personalRevoked = await memorize.session(new URLSearchParams([
    ['deck', 'personal'], ['timeZone', 'UTC'], ['revisit', 'carrier'],
  ]));
  expect(personalRevoked.revisitCards).toEqual([]);

  const req2 = 'man490-force-second';
  await memorize.updateDeck(deckId, { requestId: 'man490-reenable', expectedRev: 3, enabled: true });
  await memorize.encounter({
    requestId: req2, key: force0.key, lang: 'en', deckId, day: initial.day,
    signal: { outcome: 'correct', hintUsed: false, latencyMs: 200, taskMode: 'recognize', sourceOrigin: 'imported' },
  });
  const enc2Id = vocabEncounterId(clientRequest(req2));
  const holdEnc = factId(id('hold-enc2'));
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, holdEnc, 'companion.memoryHold', { target: enc2Id, held: true }, ['storage'])));
  const heldEncRes = await memorize.session(new URLSearchParams([
    ['deck', deckId], ['timeZone', 'UTC'], ['revisit', force0.key],
  ]));
  expect(heldEncRes.revisitCards?.[0]?.latestEncounter).toBeUndefined();
  await mutateFactAccess(db, holdEnc, { retract: true });
  const unheldEncRes = await memorize.session(new URLSearchParams([
    ['deck', deckId], ['timeZone', 'UTC'], ['revisit', force0.key],
  ]));
  expect(unheldEncRes.revisitCards?.[0]?.latestEncounter?.requestId).toBe(req2);

  const deckB = id('other-deck');
  await send(importVocabDeckCommand, 'import-deck-b', {
    deckId: deckB, lang: 'en', deckKind: 'vocab', enabled: true, title: '另一本词书', media: [],
    entries: [{ head: 'force', lang: 'en', gloss: '力', mediaKeys: [], tags: [] }],
  });
  const reqB = 'man490-force-deck-b';
  await memorize.encounter({
    requestId: reqB, key: force0.key, lang: 'en', deckId: deckB, day: initial.day,
    signal: { outcome: 'incorrect', hintUsed: false, latencyMs: 180, taskMode: 'recognize', sourceOrigin: 'imported' },
  });
  const wrongDeckRes = await memorize.session(new URLSearchParams([
    ['deck', deckId], ['timeZone', 'UTC'], ['revisit', force0.key],
  ]));
  expect(wrongDeckRes.revisitCards?.[0]?.latestEncounter).toBeUndefined();
  const rightDeckRes = await memorize.session(new URLSearchParams([
    ['deck', deckB], ['timeZone', 'UTC'], ['revisit', force0.key],
  ]));
  expect(rightDeckRes.revisitCards?.[0]?.latestEncounter?.requestId).toBe(reqB);

  const holdDeckB = factId(id('hold-deck-b'));
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, holdDeckB, 'companion.memoryHold', { target: factId(deckB), held: true }, ['storage'])));
  expect((await memorize.session(new URLSearchParams([
    ['deck', deckB], ['timeZone', 'UTC'], ['revisit', force0.key],
  ]))).revisitCards?.[0]?.latestEncounter).toBeUndefined();
  await mutateFactAccess(db, holdDeckB, { retract: true });

  const cid = factId(id('concept-490'));
  await memorize.encounter({
    requestId: 'man490-force-concept', key: force0.key, lang: 'en', deckId: deckB, conceptId: cid, day: initial.day,
    signal: { outcome: 'incorrect', hintUsed: false, latencyMs: 180, taskMode: 'recognize', sourceOrigin: 'imported' },
  });
  expect((await memorize.session(new URLSearchParams([
    ['deck', deckB], ['timeZone', 'UTC'], ['revisit', force0.key],
  ]))).revisitCards?.[0]?.latestEncounter).toBeUndefined();

  const origSnap = db.snapshot.bind(db);
  const queriedParams: unknown[][] = [];
  using _snap = vi.spyOn(db, 'snapshot').mockImplementation((scope, read, opts) => origSnap(scope, tx => {
    const origQuery = tx.query;
    vi.spyOn(tx, 'query').mockImplementation((sql, params) => {
      if (params) queriedParams.push([...params]);
      return origQuery(sql, params);
    });
    return read(tx);
  }, opts));
  await memorize.session(new URLSearchParams([
    ['deck', deckId], ['timeZone', 'UTC'], ['revisit', 'unauth-probe-1'], ['revisit', 'unauth-probe-2'],
  ]));
  expect(queriedParams.some(p => p.includes('unauth-probe-1') || p.includes('unauth-probe-2'))).toBe(false);
});
