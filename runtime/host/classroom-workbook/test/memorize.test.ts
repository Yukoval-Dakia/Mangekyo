import { describe, expect, it, vi } from 'vitest';
import { factId, stableId } from '../../../../kernel/src/host-api.ts';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { vocabDeckChunkId, vocabDeckChunkType, vocabDeckType } from '../../../../modules/content/views/vocab-deck.ts';
import recordVocabEncounterCmd from '../../../../modules/learner/commands/record-vocab-encounter.ts';
import vocabEncounterFact from '../../../../modules/learner/facts/vocab-encounter.ts';
import { projectFaultMicrocardDrips } from '../../../../modules/plan/asymmetric-recipe.ts';
import { countStabilizedMicrocardsByDrip, parseMicroDrillStudyRecord } from '../../../../modules/plan/views/micro-drill.ts';
import { seedStudioFact } from '../../companion/test/fixtures/studio-pg.ts';
import { studioHost, studioLearner } from '../../core/identity.ts';

vi.mock('../../core/index.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../../core/index.ts')>();
  return {
    ...actual,
    studioModule: async (name: Parameters<typeof actual.studioModule>[0]) => {
      try {
        return await actual.studioModule(name);
      } catch (err) {
        if (name === 'learner' && err instanceof Error && err.message.includes('model-competition.ts')) {
          return {
            name: 'learner',
            facts: new Map([[vocabEncounterFact.type, vocabEncounterFact]]),
            commands: new Map([[recordVocabEncounterCmd.type, recordVocabEncounterCmd]]),
            derivers: new Map(),
            slots: new Map(),
          } as unknown as Awaited<ReturnType<typeof actual.studioModule>>;
        }
        throw err;
      }
    },
  };
});

import { openMemorize } from '../memorize.ts';

describe('memorize host: plan=today contextHits & fault_microcard stabilization loop', () => {
  it('GET /api/memorize/session?plan=today 消费教学材料与查询 contextHits 优先排入命中词', async () => {
    await withLearnerDatabase(studioLearner, async db => {
      const host = studioHost(db);
      const deckId = factId(stableId('vocab-deck', 'man49-host-today'));
      const matId = factId(stableId('text-material', 'man49-mat'));
      const entries = [
        { head: 'apple', lang: 'en' as const, gloss: '苹果', mediaKeys: [], tags: [] },
        { head: 'banana', lang: 'en' as const, gloss: '香蕉', mediaKeys: [], tags: [] },
        { head: 'cherry', lang: 'en' as const, gloss: '樱桃', mediaKeys: [], tags: [] },
        { head: 'antidote', lang: 'en' as const, gloss: '解毒剂', mediaKeys: [], tags: [] },
        { head: 'circulation', lang: 'en' as const, gloss: '循环', mediaKeys: [], tags: [] },
      ];
      await host.lockedTx(tx =>
        tx.withLearnerWrite(async tick => {
          await seedStudioFact(tx, tick, deckId, vocabDeckType, {
            title: '雅思测试词书', lang: 'en', entryCount: entries.length, mediaCount: 0,
            enabled: true, importedAt: '2026-12-08T00:00:00.000Z', mediaManifest: [],
          }, ['storage']);
          await seedStudioFact(tx, tick, vocabDeckChunkId(String(deckId), 0), vocabDeckChunkType, {
            deckId: String(deckId), index: 0, entries,
          }, ['storage']);
          await seedStudioFact(tx, tick, matId, 'activity.textMaterial', {
            title: 'Reading Passage', text: 'There is no known antidote to the poison.', savedAt: '2026-12-08T00:00:00.000Z',
          }, ['storage', 'teaching']);
        }),
      );
      const memorize = openMemorize(db);
      const todayRes = await memorize.session(new URLSearchParams({
        plan: 'today',
        contextHit: 'Regular exercise improves circulation.',
        size: '4',
      }));
      expect(todayRes.cards.slice(0, 2).map(c => c.head).sort()).toEqual(['antidote', 'circulation']);
      expect(todayRes.source.kind).toBe('today');
    }, { postgres: false });
  }, 20_000);

  it('encounter 保留 conceptId/dripId 并写入 fault_microcard 驱动 Today 同构变式回攻', async () => {
    await withLearnerDatabase(studioLearner, async db => {
      const memorize = openMemorize(db);
      const dripId = 'drip:att-man49-1:kc-domain';
      const conceptId = 'kc-domain';
      const reqId = 'man49-enc-drip-1';
      const receipt = await memorize.encounter({
        requestId: reqId,
        key: 'domain',
        lang: 'en',
        conceptId,
        dripId,
        day: '2026-12-08',
        signal: { outcome: 'correct', hintUsed: false, latencyMs: 950, taskMode: 'recognize', sourceOrigin: 'personal' },
      }, '0');
      expect(receipt).toMatchObject({ conceptId, dripId, stabilizedCardCount: 1 });
      const microId = factId(stableId('fault-microcard-encounter', reqId));
      const host = studioHost(db);
      const record = await host.snapshot(async tx => {
        const fact = await host.read(tx, 'teaching').fact(microId, { mode: 'following' });
        return parseMicroDrillStudyRecord((fact.value as { text: string }).text);
      });
      expect(record).toMatchObject({ kind: 'fault_microcard', taskId: dripId, outcome: 'correct', conceptId });
      const stabilized = countStabilizedMicrocardsByDrip(record ? [record] : []);
      const drips = projectFaultMicrocardDrips([{
        attemptId: 'att-man49-1', questionId: 'q1', conceptId, conceptTitle: '换元定义域约束',
        errorStage: 'modeling', witnessKind: 'direct_criterion', occurredAt: '2026-12-08T00:00:00.000Z',
        stabilizedCardCount: stabilized.get(dripId) ?? 0,
      }]);
      expect(drips[0]?.reentrySuggestion).toMatchObject({ kind: 'reentry_isomorphic_variant', conceptId });
      // Hinted pass or subsequent lapse must NOT falsely keep stabilizedCardCount=1.
      const lapsed = await memorize.encounter({
        requestId: 'man49-enc-drip-2',
        key: 'domain',
        lang: 'en',
        conceptId,
        dripId,
        day: '2026-12-08',
        signal: { outcome: 'incorrect', hintUsed: false, latencyMs: 1400, taskMode: 'recognize', sourceOrigin: 'personal' },
      }, '0');
      expect(lapsed).toMatchObject({ conceptId, dripId, stabilizedCardCount: 0 });
    }, { postgres: false });
  }, 20_000);
});
