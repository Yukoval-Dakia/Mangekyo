import { expect, it, vi } from 'vitest';
import { factId, readEffectiveDerivation, type Db, type FactId } from '@mangekyo/kernel/host-api';
import { closedPosttest, issuePosttestCommand } from '@mangekyo/module-activity/views/retention-posttest';
import {
  saveWorkbookPaperCommand, submitWorkbookAttemptCommand, workbookGradingVersion,
} from '@mangekyo/module-activity/views/workbook-values';
import { cognitiveRebuttalType } from '@mangekyo/module-learner/views/cognitive-rebuttal-values';
import { createPythonDeriverHost } from '../../../../executors/python-deriver/host.ts';
import { testDatabaseUrl, withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { startStudioHttp, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import { seedDerivationSlot, seedStudioFact } from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { stableId, studioLearner } from '../../core/identity.ts';
import { posttestAttemptFor, posttestIdFor } from '../../knowledge/posttest-reads.ts';
import { openTextbook } from '../../knowledge/textbook.ts';
import { openTransparency } from '../../research/transparency.ts';

const id = (key: string) => factId(stableId('man153', key));
const conceptId = id('concept');
const asOf = '2026-12-10T09:00:00.000Z';

const forecastIdFor = (index: number) => id(`forecast-${index}`);
const forecastKeyFor = (index: number) => id(`forecast-key-${index}`);
type Sitting = { index: number; paperId: FactId; submissionId: FactId; submittedAt: string };
type Transparency = ReturnType<typeof openTransparency>;

async function seedExamAndCalibration(db: Db, sittings: readonly Sitting[]) {
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, id('exam'), 'plan.rule', {
      kind: 'exam', date: '2027-01-15', title: '代数期末', maximumScore: 1000,
      scope: ['因式分解'], weights: [{ topic: '因式分解', weight: 100 }],
    }, ['storage']);
    const manifest = (inputs: unknown[]) => ({ version: 1, learner: studioLearner, purpose: 'teaching', gatherTick: tick, inputs });
    const witness = (sourceId: FactId) => ({ kind: 'fact', id: sourceId, rev: 1, accessEpoch: '0', mode: 'pinned' });
    for (const { index, paperId, submissionId, submittedAt } of sittings) {
      const forecastId = forecastIdFor(index), forecastKey = forecastKeyFor(index);
      await seedDerivationSlot(tx, tick, {
        id: forecastId, slotType: 'predict.forecast', slotKey: forecastKey, deriver: 'learner/retention-forecast@1',
        value: { kind: 'value', value: {
          method: { id: 'cognition', version: '6.1' },
          estimate: { kind: 'probabilistic', probability: 0.9, interval: [0.8, 1], uncertainty: 0.1, effectiveEvidence: 2 },
          input: {
            target: {
              activity: 'frozen-workbook-item', itemId: 'q1', paper: { id: paperId, rev: 1 },
              condition: 'same-item', gradingVersion: 'workbook-v1', dimensions: { kcId: conceptId },
            },
            window: { requestedAt: submittedAt, through: asOf }, observedThrough: tick, observations: [],
          },
        } },
        manifest: manifest([witness(paperId)]),
      });
      await seedDerivationSlot(tx, tick, {
        id: id(`rec-${index}`), slotKey: id(`rec-key-${index}`),
        slotType: 'predict.reconciliation', deriver: 'learner/retention-reconciliation@1',
        value: { kind: 'value', value: {
          forecastId, status: 'matched', observedThrough: tick,
          observation: { submission: { id: submissionId, rev: 1 }, submittedAt, admittedAt: tick,
            result: 'correct', exposure: { kind: 'independent' } },
        } },
        manifest: manifest([
          { kind: 'slot', slotType: 'predict.forecast', slotKey: forecastKey, derivationId: forecastId, mode: 'following' },
          witness(submissionId),
        ]),
      });
    }
  }));
}

it('MAN-153 认知反驳改变图谱、学情与校准考分，撤回后恢复', { timeout: 45_000 }, async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-06T09:00:00.000Z'));
  try {
    await withLearnerDatabase(studioLearner, async db => {
      const [activity, content] = await loadStudioTestModules('activity', 'content');
      const { send } = studioTestCommands(db, [activity, content], 'man153', 'teaching');
      await send('activity.saveWorkspaceEntry', 'note', {
        id: id('note'), entry: { kind: 'page', title: '代数笔记', body: '因式分解', tags: [], links: [] }, basis: [],
      });
      await send('content.createKnowledgeEntity', 'concept', {
        id: conceptId, purpose: 'teaching',
        entity: { kind: 'concept', canonicalName: '因式分解', aliases: [], merged_into: null },
        resolution: {
          decision: 'no-match', reason: '新概念', candidates: [], sourceUses: [{ id: id('note'), rev: 1, accessEpoch: '0' }],
        },
      });
      const python = createPythonDeriverHost();
      const pulseHost = { python, backtrace: () => async () => null };
      const transparency = openTransparency(db, pulseHost);
      const textbook = openTextbook(db, content, createStudioCommandHooks(), pulseHost);
      try {
        const { origin, close } = await startStudioHttp(db, { textbook, transparency });
        const post = studioJsonApi<{ ref?: { id: string }; undo_token?: string }>(origin);
        const get = async <T>(path: string) => {
          const response = await studioJsonApi<T>(origin, { strict: true })('GET', path);
          expect(response.status, JSON.stringify(response.body)).toBe(200);
          return response.body;
        };
        const page = await textbook.create({
          learner: studioLearner, requestId: 'man153-textbook', clientEditSeq: 1, purpose: ['storage', 'teaching'],
          page: { title: '因式分解', blocks: [{ id: 'factor', parentId: null, body: { kind: 'text', text: '提取公因式。' } }] },
        });
        await textbook.linkConcept({
          learner: studioLearner, id: page.id, requestId: 'man153-link-concept', conceptId, blockId: 'factor',
        });
        async function readMastery() {
          const graph = await get<Awaited<ReturnType<Transparency['knowledgeGraph']>>>('/api/knowledge/graph');
          const memory = await get<Awaited<ReturnType<Transparency['memoryOverview']>>>('/api/memory/overview');
          const forecast = await transparency.examForecast();
          const { masteryPulse } = await get<{ masteryPulse: { blocks: { concepts: readonly {
            conceptId: string; state: string; masteryInterval?: readonly [number, number];
          }[] }[] } }>(`/api/textbooks/${page.id}`);
          return {
            graph: graph.nodes.find(n => n.id === conceptId)!.mastery,
            memory: memory.conceptProfiles.find(p => p.conceptId === conceptId)!,
            forecast,
            pulse: masteryPulse.blocks.flatMap(block => block.concepts).find(c => c.conceptId === conceptId)!,
          };
        }
        try {
          const sittings: Sitting[] = [];
          for (const [index, answer] of ['2', '1', '1', '1'].entries()) {
            const startedAt = `2026-12-0${6 + index}T08:59:00.000Z`;
            const submittedAt = `2026-12-0${6 + index}T09:00:00.000Z`;
            vi.setSystemTime(new Date(submittedAt));
            const questionId = id(`question-${index}`), paperId = id(`paper-${index}`);
            const title = `因式分解练习 ${index + 1}`, prompt = `第 ${index + 1} 题的公因式是多少？`;
            await send('activity.saveWorkspaceEntry', `question-${index}`, {
              id: questionId, entry: { kind: 'question', title, body: prompt, answer: '1', tags: [], links: [] }, basis: [],
            });
            const from = { id: questionId, rev: 1, accessEpoch: '0' };
            const to = { id: conceptId, rev: 1, accessEpoch: '0' };
            await send('content.createKnowledgeEdge', `edge-${index}`, {
              id: id(`edge-${index}`), purpose: 'teaching', edge: {
                kind: 'targets_concept', scope: 'algebra',
                from: { kind: 'question', sourceUse: from }, to: { kind: 'concept', sourceUse: to }, sourceUses: [from, to],
              },
            });
            await send(saveWorkbookPaperCommand, `paper-${index}`, {
              id: paperId, condition: closedPosttest, data: {
                title, materialId: null, savedAt: startedAt,
                questions: [{ id: 'q1', kind: 'exact', prompt, answers: ['1'], sourceQuestionRef: { id: questionId, rev: 1 } }],
              },
            });
            const issuanceId = posttestIdFor(forecastIdFor(index)), submissionId = posttestAttemptFor(issuanceId);
            await send(issuePosttestCommand, `issue-${index}`, { id: issuanceId, data: {
              condition: closedPosttest, gradingVersion: workbookGradingVersion,
              forecastId: forecastIdFor(index), forecastKey: forecastKeyFor(index), effectiveTick: '0',
              paper: { id: paperId, rev: 1 }, paperEpoch: '0', itemId: 'q1', startedAt, through: asOf,
            } });
            await send(submitWorkbookAttemptCommand, `attempt-${index}`, {
              id: submissionId, condition: closedPosttest, data: {
                paperId: issuanceId, requestId: `man153-attempt-${index}`, submittedAt, answers: { q1: answer },
              },
            });
            sittings.push({ index, paperId, submissionId, submittedAt });
          }
          await seedExamAndCalibration(db, sittings.slice(1, 3));
          vi.setSystemTime(new Date(asOf));
          const baseline = await readMastery();
          expect(baseline.graph).toMatchObject({ status: 'fading', independentCount: 4, masteryInterval: expect.any(Array) });
          expect(baseline.memory).toMatchObject({ beliefState: 'observed', retrievability: baseline.graph.retrievability });
          expect(baseline.pulse).toMatchObject({ state: 'decaying', masteryInterval: expect.any(Array) });
          expect(baseline.forecast, JSON.stringify(baseline.forecast)).toMatchObject({ kind: 'interval', calibrationSampleCount: 2 });
          const width = (state: typeof baseline) => state.graph.masteryInterval![1] - state.graph.masteryInterval![0];
          expect(width(baseline)).toBeGreaterThan(0.50);
          const currentForecast = () => db.snapshot({ learner: studioLearner }, tx => readEffectiveDerivation(tx, {
            slotType: 'predict.forecast', slotKey: stableId('exam-score-forecast', id('exam'), '1'), requireCurrent: true,
          }));

          for (const kind of ['lucky_guess', 'execution_slip', 'feel_shaky'] as const) {
            const target = kind === 'lucky_guess' ? sittings.at(-1) : kind === 'execution_slip' ? sittings[0] : undefined;
            const recorded = await post('POST', '/api/memory/rebuttals', {
              requestId: `man153-${kind}`, conceptId, kind, targetSubmissionId: target?.submissionId,
            });
            expect(recorded.status).toBe(200);
            expect(recorded.body).toMatchObject({ ref: { id: expect.any(String) }, undo_token: expect.any(String) });
            const changed = await readMastery();
            if (kind === 'lucky_guess') expect(changed.graph.retrievability).toBeLessThan(baseline.graph.retrievability!);
            if (kind === 'execution_slip') expect(changed.graph.masteryInterval).not.toEqual(baseline.graph.masteryInterval);
            if (kind === 'feel_shaky') expect(width(changed)).toBeGreaterThan(width(baseline));
            expect(changed.memory.masteryInterval).toEqual(changed.graph.masteryInterval);
            expect(changed.memory.masteryInterval).not.toEqual(baseline.memory.masteryInterval);
            expect(changed.pulse.masteryInterval).not.toEqual(baseline.pulse.masteryInterval);
            expect(changed.forecast).toMatchObject({ kind: 'interval' });
            expect(changed.forecast).not.toEqual(baseline.forecast);
            expect((await currentForecast())?.manifest).toMatchObject({
              inputs: expect.arrayContaining([expect.objectContaining({ id: recorded.body.ref!.id, mode: 'following' })]),
            });
            const undone = await post('POST', `/api/memory/rebuttals/${recorded.body.ref!.id}/undo`, {
              undo_token: recorded.body.undo_token,
            });
            expect(undone.status).toBe(200);
            expect(await currentForecast()).toBeUndefined();
            expect(await readMastery()).toEqual(baseline);
            const restored = await currentForecast();
            expect(restored?.id).toBeTruthy();
            expect(await transparency.examForecast()).toEqual(baseline.forecast);
            expect((await currentForecast())?.id).toBe(restored?.id);
          }
          const teachingGraph = '/api/knowledge/graph?purpose=teaching';
          const readTeachingMastery = async () => {
            const graph = await get<Awaited<ReturnType<Transparency['knowledgeGraph']>>>(teachingGraph);
            return graph.nodes.find(n => n.id === conceptId)!.mastery;
          };
          const teachingBefore = await readTeachingMastery();
          expect(teachingBefore.status).toBe('fading');
          await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
            seedStudioFact(tx, tick, id('storage-only'), cognitiveRebuttalType, {
              conceptId, kind: 'feel_shaky', declaredAt: asOf,
            }, ['storage']),
          ));
          expect(await readTeachingMastery()).toEqual(teachingBefore);
          const storageGraph = await get<Awaited<ReturnType<Transparency['knowledgeGraph']>>>('/api/knowledge/graph');
          expect(storageGraph.nodes.find(n => n.id === conceptId)!.mastery.masteryInterval).not.toEqual(baseline.graph.masteryInterval);
        } finally {
          await close();
        }
      } finally {
        await python.close();
      }
    }, { postgres: Boolean(testDatabaseUrl) });
  } finally {
    vi.useRealTimers();
  }
});
