import { expect, vi } from 'vitest';
import { factId, stableId } from '@mangekyo/kernel/host-api';
import type { PythonDeriverHost } from '@mangekyo/python-deriver';
import { importVocabDeckCommand } from '@mangekyo/module-content/views/vocab-deck';
import { vocabEncounterId } from '@mangekyo/module-learner/views/vocab-encounter';
import { clientRequest } from '../../core/identity.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { holdSeed, mutateFactAccess, seedStudioFacts, studioPgTest } from '../../companion/test/fixtures/studio-pg.ts';
import { openMemorize } from '../memorize.ts';

function futureScheduleHost(futureIso: string): PythonDeriverHost {
  return {
    derive: async (_method: string, input: unknown) => ({
      kind: 'ok', outcome: {
        kind: 'value', value: {
          beliefs_v2: ((input as { concept_graph?: { nodes?: readonly { kc_id: string }[] } })
            .concept_graph?.nodes ?? []).map(({ kc_id }) => ({
            kc_id, state: 'observed', probability: 0.35,
            control_state: { r_long: 0.72, r_mrr: 0.65, s_long: 7, crossing_at: futureIso },
          })),
        },
      },
    }),
    close: async () => {},
  } as unknown as PythonDeriverHost;
}

studioPgTest('MAN-490 区分不再到期与无权读取，核验本轮巩固卡版本与首错记录', async db => {
  const id = (name: string) => stableId('man490', name);
  const mods = await loadStudioTestModules('content', 'learner', 'activity', 'companion');
  const { send } = studioTestCommands(db, mods, id, 'storage');
  const deckId = id('physics-deck');
  const deckB = id('other-deck');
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
  const revisit = (deck: string | null, ...keys: string[]) => memorize.session(new URLSearchParams([
    ...(deck ? [['deck', deck] as [string, string]] : []),
    ['timeZone', 'UTC'],
    ...keys.map(k => ['revisit', k] as [string, string]),
  ]));
  const hold = async (name: string, target: string) => {
    const hid = factId(id(name));
    await seedStudioFacts(db, [holdSeed(hid, target)]);
    return hid;
  };
  const recordEnc = (
    requestId: string, deck: string, outcome: 'correct' | 'incorrect', extra: Record<string, unknown> = {},
  ) => memorize.encounter({
    requestId, key: force0.key, lang: 'en', deckId: deck, day: initial.day, ...extra,
    signal: { outcome, hintUsed: false, latencyMs: 200, taskMode: 'recognize', sourceOrigin: 'imported' },
  });

  const initial = await revisit(deckId);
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
  expect((await revisit(deckId, force0.key)).revisitCards?.[0]?.cardVersion).not.toBe(force0.cardVersion);
  await memorize.updateDeck(deckId, { requestId: 'man490-disable', expectedRev: 2, enabled: false });
  expect((await revisit(null, force0.key)).revisitCards).toEqual([]);

  const matId = factId(id('bio-material'));
  const text = 'Active transport uses a carrier protein across membranes.';
  await seedStudioFacts(db, [[matId, 'activity.textMaterial', { title: '细胞膜', text }, ['storage', 'teaching']]]);
  await memorize.mark({
    requestId: 'man490-mark-carrier', kind: 'material', language: 'en', head: 'carrier',
    region: 'passage', start: text.indexOf('carrier'), end: text.indexOf('carrier') + 'carrier'.length,
    materialId: matId, materialRev: 1,
  });
  expect((await revisit('personal', 'carrier')).revisitCards)
    .toMatchObject([{ key: 'carrier', head: 'carrier', example: text }]);

  const holdMat = await hold('hold-mat', matId);
  expect((await revisit('personal', 'carrier')).revisitCards).toEqual([]);
  await mutateFactAccess(db, holdMat, { retract: true });
  await mutateFactAccess(db, matId, { purpose: ['storage'] });
  expect((await revisit('personal', 'carrier')).revisitCards).toEqual([]);

  const req2 = 'man490-force-second';
  await memorize.updateDeck(deckId, { requestId: 'man490-reenable', expectedRev: 3, enabled: true });
  await recordEnc(req2, deckId, 'correct');
  const holdEnc = await hold('hold-enc2', vocabEncounterId(clientRequest(req2)));
  expect((await revisit(deckId, force0.key)).revisitCards?.[0]?.latestEncounter).toBeUndefined();
  await mutateFactAccess(db, holdEnc, { retract: true });
  expect((await revisit(deckId, force0.key)).revisitCards?.[0]?.latestEncounter?.requestId).toBe(req2);

  await send(importVocabDeckCommand, 'import-deck-b', {
    deckId: deckB, lang: 'en', deckKind: 'vocab', enabled: true, title: '另一本词书', media: [],
    entries: [{ head: 'force', lang: 'en', gloss: '力', mediaKeys: [], tags: [] }],
  });
  const reqB = 'man490-force-deck-b';
  await recordEnc(reqB, deckB, 'incorrect');
  expect((await revisit(deckId, force0.key)).revisitCards?.[0]?.latestEncounter).toBeUndefined();
  expect((await revisit(deckB, force0.key)).revisitCards?.[0]?.latestEncounter?.requestId).toBe(reqB);

  const holdDeckB = await hold('hold-deck-b', factId(deckB));
  expect((await revisit(deckB, force0.key)).revisitCards?.[0]?.latestEncounter).toBeUndefined();
  await mutateFactAccess(db, holdDeckB, { retract: true });

  await recordEnc('man490-force-concept', deckB, 'incorrect', { conceptId: factId(id('concept-490')) });
  expect((await revisit(deckB, force0.key)).revisitCards?.[0]?.latestEncounter).toBeUndefined();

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
  await revisit(deckId, 'unauth-probe-1', 'unauth-probe-2');
  expect(queriedParams.some(p => p.includes('unauth-probe-1') || p.includes('unauth-probe-2'))).toBe(false);
});
