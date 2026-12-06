import { expect, it } from 'vitest';
import { factId, readEffectiveDerivation, type Revision, type Tick } from '../../../../kernel/src/host-api.ts';
import { testDatabaseUrl, withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { studioHost, studioLearner, studioModule } from '../../core/identity.ts';
import { openTakeaway, loadPaperHintsAndTakeaways } from '../takeaway.ts';
import { loadFaultPatternsForLearner } from '../fault-pattern-routes.ts';
import { modelCompetitionType } from '../../../../modules/learner/model-competition.ts';
import { mistakeCrystalType } from '../../../../modules/companion/mistake-crystal-def.ts';
import { workbookAttemptType, workbookPaperType } from '../../../../modules/activity/views/workbook-values.ts';

const id = (n: number) => factId(String(n).padStart(26, '0'));

it('persists lateral_intuition independently, projects masterFirst30s, and projects evidence without publishing model competition', async () => {
  await withLearnerDatabase(
    studioLearner,
    async db => {
      const activity = await studioModule('activity');
      const takeaways = openTakeaway(db, activity);
      const paperId = id(101);
      const conceptId = id(200);
      const [a1, a2, a3] = [id(201), id(202), id(203)];
      const host = studioHost(db);
      const seedFacts = (entries: readonly { id: string; type: string; data: unknown }[]) =>
        host.lockedTx(tx => tx.withLearnerWrite(async tick => {
          for (const e of entries) {
            await tx.insert('facts', { learner_id: studioLearner, id: e.id, type: e.type, current_rev: 1, created_tick: tick, changed_tick: tick, access_epoch: '0', purpose: ['storage', 'teaching'], sticky: false });
            await tx.insert('fact_revs', { learner_id: studioLearner, fact_id: e.id, rev: 1, kind: 'value', author: 'learner', command_id: e.id, tick, data: JSON.stringify(e.data), purpose: ['storage', 'teaching'], sticky: false });
          }
          return tick;
        }));
      const wrongAttempt = (aid: string) => ({
        id: aid, type: workbookAttemptType,
        data: { paperId, submittedAt: '2026-12-01T00:00:00Z', paper: { questions: [{ id: 'q1' }] }, feedback: [{ questionId: 'q1', result: 'incorrect', errorStage: 'modeling' }] },
      });

      await seedFacts([
        { id: paperId, type: workbookPaperType, data: { title: '惯性卷', materialId: null, savedAt: '2026-12-01T00:00:00Z', questions: [{ id: 'q1', kind: 'exact', prompt: '惯性判断', answers: ['匀速'], selfCheck: false, explanation: null }] } },
        wrongAttempt(a1),
      ]);
      const first = await loadFaultPatternsForLearner(db, conceptId);
      expect(first.patterns).toEqual([]);
      expect((await loadFaultPatternsForLearner(db)).unattributed).toMatchObject([{ attemptId: a1, itemId: 'q1' }]);

      await seedFacts([
        wrongAttempt(a2),
        wrongAttempt(a3),
        { id: id(210), type: mistakeCrystalType, data: { conceptId, patternKey: 'force_maintains_motion', rule: '总以为力维持运动', supersedes: null, sourceRefs: [a1, a2, a3].map(aid => ({ id: aid, rev: 1 as Revision, accessEpoch: '0' as Tick, itemId: 'q1' })) } },
      ]);

      const lat = await takeaways.recordHintExposure(paperId, { paperRev: 1, itemId: 'q1', level: 'lateral_intuition', channel: 'geometric_picture' });
      expect(lat).toMatchObject({ recorded: true, itemId: 'q1', level: 'lateral_intuition', order: 2 });

      const hints = await host.snapshot(tx =>
        loadPaperHintsAndTakeaways(tx, paperId, [{ id: 'q1', prompt: '求导', explanation: '先看复合结构。再用链式法则。' }]),
      );
      expect(hints.masterFirst30s.q1?.problemEye).toContain('复合结构');

      const res = await loadFaultPatternsForLearner(db, conceptId);
      expect(res.quietMode).toBe(true);
      expect(res.patterns).toHaveLength(1);
      expect(res.patterns[0]).toMatchObject({
        competition: { state: 'unknown' }, patternKey: 'force_maintains_motion', sources: { backtraceAttemptIds: [a1, a2, a3] },
      });
      expect(await host.snapshot(tx => readEffectiveDerivation(tx, { slotType: modelCompetitionType, slotKey: conceptId, requireCurrent: true }))).toBeUndefined();
      expect([...res.patterns[0]!.anchor.formatted].length).toBeLessThanOrEqual(90);
    },
    { postgres: Boolean(testDatabaseUrl) },
  );
}, 30_000);
