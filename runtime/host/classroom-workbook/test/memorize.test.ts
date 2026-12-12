import { describe, expect, it, vi } from 'vitest';
import { factId, stableId } from '@mangekyo/kernel/host-api';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { vocabDeckChunkId, vocabDeckChunkType, vocabDeckType } from '@mangekyo/module-content/views/vocab-deck';
import recordVocabEncounterCmd from '../../../../modules/learner/commands/record-vocab-encounter.ts';
import vocabEncounterFact from '../../../../modules/learner/facts/vocab-encounter.ts';
import { projectFaultMicrocardDrips } from '@mangekyo/module-plan/views/asymmetric-recipe';
import { countStabilizedMicrocardsByDrip, parseMicroDrillStudyRecord } from '@mangekyo/module-plan/views/micro-drill';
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
      const params = new URLSearchParams({ plan: 'today', contextHit: 'Regular exercise improves circulation.', size: '4' });
      const todayRes = await memorize.session(params);
      expect(todayRes.cards.slice(0, 2).map(c => c.head).sort()).toEqual(['antidote', 'circulation']);
      expect(todayRes.source.kind).toBe('today');
      await host.lockedTx(tx =>
        tx.withLearnerWrite(async tick => {
          const restricted = factId(stableId('text-material', 'private-source'));
          const savedAt = '2026-12-08T00:00:00.000Z';
          await seedStudioFact(tx, tick, restricted, 'activity.textMaterial', {
            title: '仅保存的题源', text: '材料原文', savedAt,
          }, ['storage']);
          for (const [word, materialId] of [['apple', restricted], ['cherry', matId]] as const) {
            await seedStudioFact(tx, tick, factId(stableId('workbook-paper', word)), 'activity.workbookPaper', {
              title: '材料练习', materialId, savedAt,
              questions: [{ id: 'q', kind: 'numeric', prompt: `Count each ${word}.`, answer: 2, tolerance: 0, unit: null, explanation: null }],
            }, ['storage', 'teaching']);
          }
        }),
      );
      // 即使试卷本身允许教学，也不能用仅保存的上游材料命中 apple。
      const opened = await memorize.session(params);
      expect(opened.cards.slice(0, 3).map(c => c.head).sort()).toEqual(['antidote', 'cherry', 'circulation']);
    }, { postgres: false });
  }, 20_000);

  it('MAN-114: 导入词书 2 对 2 错完成复习后，overview.learned 如实计为 2', async () => {
    await withLearnerDatabase(studioLearner, async db => {
      const host = studioHost(db);
      const deckId = factId(stableId('vocab-deck', 'man114-learned'));
      const entries = [
        { head: 'apple', lang: 'en' as const, gloss: '苹果', mediaKeys: [], tags: [] },
        { head: 'banana', lang: 'en' as const, gloss: '香蕉', mediaKeys: [], tags: [] },
        { head: 'cherry', lang: 'en' as const, gloss: '樱桃', mediaKeys: [], tags: [] },
        { head: 'durian', lang: 'en' as const, gloss: '榴莲', mediaKeys: [], tags: [] },
      ];
      await host.lockedTx(tx =>
        tx.withLearnerWrite(async tick => {
          await seedStudioFact(tx, tick, deckId, vocabDeckType, {
            title: 'MAN-114 导入词书', lang: 'en', entryCount: entries.length, mediaCount: 0,
            enabled: true, importedAt: '2026-12-08T00:00:00.000Z', mediaManifest: [],
          }, ['storage']);
          await seedStudioFact(tx, tick, vocabDeckChunkId(String(deckId), 0), vocabDeckChunkType, {
            deckId: String(deckId), index: 0, entries,
          }, ['storage']);
        }),
      );
      const noCognition = {
        derive: async () => ({ kind: 'failed' as const, reason: 'test cognition unavailable' }),
        warmup: () => {},
        close: async () => {},
      };
      const memorize = openMemorize(db, { onFactsChanged: async () => {} }, noCognition);
      for (const [index, entry] of entries.entries()) {
        await memorize.encounter({
          requestId: `man114-encounter-${index}`,
          key: entry.head,
          lang: entry.lang,
          day: '2026-12-08',
          signal: {
            outcome: index < 2 ? 'correct' : 'incorrect',
            hintUsed: false,
            latencyMs: 900,
            taskMode: 'recognize',
            sourceOrigin: 'imported',
          },
        }, '0');
      }
      const overview = await memorize.overview(new URLSearchParams({ day: '2026-12-08' }));
      expect(overview.decks.find(deck => deck.id === deckId)).toMatchObject({ learned: 2, entryCount: 4 });

      const qaDeckId = factId(stableId('vocab-deck', 'man114-qa-learned'));
      const qaEntries = [
        { head: '法拉第电磁感应定律的表达式是什么？', lang: 'zh' as const, gloss: '$E = -n\\frac{d\\Phi}{dt}$', mediaKeys: [], tags: [] },
        { head: '楞次定律的内容是什么？', lang: 'zh' as const, gloss: '阻碍磁通量变化', mediaKeys: [], tags: [] },
      ];
      await host.lockedTx(tx =>
        tx.withLearnerWrite(async tick => {
          await seedStudioFact(tx, tick, qaDeckId, vocabDeckType, {
            title: 'MAN-114 理科问答卡', lang: 'zh', entryCount: qaEntries.length, mediaCount: 0,
            enabled: true, importedAt: '2026-12-08T00:00:00.000Z', mediaManifest: [],
          }, ['storage']);
          await seedStudioFact(tx, tick, vocabDeckChunkId(String(qaDeckId), 0), vocabDeckChunkType, {
            deckId: String(qaDeckId), index: 0, entries: qaEntries,
          }, ['storage']);
        }),
      );
      await memorize.encounter({
        requestId: 'man114-qa-encounter-0',
        key: qaEntries[0]!.head,
        lang: 'zh',
        day: '2026-12-08',
        signal: { outcome: 'correct', hintUsed: false, latencyMs: 900, taskMode: 'recall', sourceOrigin: 'imported' },
      }, '0');
      const qaOverview = await memorize.overview(new URLSearchParams({ day: '2026-12-08' }));
      expect(qaOverview.decks.find(deck => deck.id === qaDeckId)).toMatchObject({ deckKind: 'qa', learned: 0, entryCount: 2 });
    }, { postgres: false });
  }, 25_000);

  it('encounter 保留 conceptId/dripId 并写入 fault_microcard 驱动 Today 同构变式回攻', async () => {
    await withLearnerDatabase(studioLearner, async db => {
      const memorize = openMemorize(db);
      const dripId = 'drip:att-man49-1:kc-domain';
      const conceptId = 'kc-domain';
      const reqId = 'man49-enc-drip-1';
      const encounter = {
        requestId: reqId,
        key: 'domain',
        lang: 'en',
        conceptId,
        dripId,
        day: '2026-12-08',
        signal: { outcome: 'correct', hintUsed: false, latencyMs: 950, taskMode: 'recognize', sourceOrigin: 'personal' },
      };
      const receipt = await memorize.encounter(encounter, '0');
      expect(receipt).toMatchObject({ conceptId, dripId, stabilizedCardCount: 1 });
      expect(await memorize.encounter(encounter, '0')).toMatchObject({ conceptId, dripId, stabilizedCardCount: 1 });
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
      const assisted = { ...encounter, requestId: 'man49-enc-drip-hint', signal: { ...encounter.signal, hintUsed: true } };
      expect(await memorize.encounter(assisted, '0')).toMatchObject({ stabilizedCardCount: 0 });
      const hintedId = factId(stableId('fault-microcard-encounter', assisted.requestId));
      const hinted = await host.snapshot(tx => host.read(tx, 'teaching').fact(hintedId, { mode: 'following' }));
      expect(parseMicroDrillStudyRecord((hinted.value as { text: string }).text)).toMatchObject({ outcome: 'partial' });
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
