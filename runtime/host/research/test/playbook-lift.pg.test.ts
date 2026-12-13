import { expect, vi } from 'vitest';
import { derivationId, factId, type FactId, type Revision, type Tick } from '@mangekyo/kernel/host-api';
import { recordMemoryUtilization } from '@mangekyo/executor-memory-engine/utilization';
import { createPythonDeriverHost } from '@mangekyo/python-deriver';
import { playbook } from '@mangekyo/module-learner/views/playbook';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import {
  displayPaperItems, mutateFactAccess, questionAssessmentContract, seedDerivationSlot, seedStudioFact,
  simpleQuestionAsset, studioPgTest,
} from '../../companion/test/fixtures/studio-pg.ts';
import { openWorkbook } from '../../classroom-workbook/workbook.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { readPlaybookRecall } from '../../knowledge/learner-context.ts';
import { openRetentionTarget, readPosttestIssuance } from '../../knowledge/posttest-reads.ts';
import { openPlaybookEffectiveness, scanDataEntropy } from '../faculty-orchestrator.ts';
import { bindLiftCommand, reopenRetentionPairs, runWeeklyLiftV2 } from '../playbook-lift-runner.ts';
import { createPosttestWriter } from '../retention-posttest.ts';

const id = (key: string) => factId(stableId('man-285', key));
const ref = (key: string) => ({ id: id(key), rev: 1 as Revision, accessEpoch: '0' as Tick });
const at = (day: number) => new Date(Date.UTC(2026, 0, day)).toISOString();
const hooks = createStudioCommandHooks();

studioPgTest('MAN-285 周核验从试用、初步有效走到独立验证，负反馈立即停用', async db => {
  const [activity, learner] = await loadStudioTestModules('activity', 'learner');
  const host = studioHost(db);
  const { send } = studioTestCommands(db, [learner], 'lift', 'background-research');
  const book = id('book');
  const purpose = ['storage', 'teaching', 'background-research'];
  await host.tx(tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, id('note'), 'activity.organizerNote', { title: '边界', markdown: '先画图', source: null }, purpose);
    for (let i = 1; i <= 8; i++) {
      await seedStudioFact(tx, tick, id('turn' + i), 'activity.studyTurn', {}, purpose);
      await seedStudioFact(tx, tick, id('practice' + i), 'activity.organizerNote', {}, purpose);
    }
  }));
  await send('learner.proposePlaybook', 'book', {
    id: book, data: {
      version: 1, strategyId: 'bounds', polarity: 'effective', scope: { triggerConcepts: ['bounds'] },
      preconditions: ['区间题'], action_how: ['先画图'], counterexamples: [], exit_conditions: ['验算'],
      reflection: { rationale: '区间边界', metric: '独立变式', evidence_refs: [ref('note')] },
    },
  });
  const python = createPythonDeriverHost();
  const batch = { db, learner: studioLearner, hooks, python, executeCommand: bindLiftCommand(db, studioLearner, learner, hooks) };
  const recall = (concept: string) => host.snapshot(async tx => {
    const read = host.read(tx, 'teaching');
    return readPlaybookRecall(await read.fact(book, { mode: 'following' }), Date.parse(at(30)),
      source => read.fact(source.id, { mode: 'following' }), tx, [concept]);
  });
  const desk = openPlaybookEffectiveness(db, learner);
  const current = () => host.snapshot(async tx => playbook(
    (await host.read(tx, 'storage').fact(book, { mode: 'following' })).value, { allowStatus: true },
  ));
  const options = { asOf: at(30) };
  const writer = createPosttestWriter((tx, req) => host.commandHandler([activity], hooks, tx)(req));
  const submit = async (i: number, baseline?: FactId) => {
    const key = id((baseline ? 'post' : 'pre') + i);
    const forecastId = derivationId(stableId('forecast', key));
    const requestedAt = at(baseline ? i + 2 : 1);
    vi.setSystemTime(new Date(requestedAt));
    const { id: paperId, itemId } = await host.lockedTx(tx => writer.save(tx, {
      requestId: key, title: '区间', materialId: null, questions: [{ kind: 'exact', prompt: '最小整数？', answers: ['1'] }],
    }));
    const opened = await host.snapshot(tx => openRetentionTarget(tx, host.read(tx, 'teaching'), paperId, itemId));
    const { target, paper } = opened;
    const through = at(29);
    const effectiveTick = await host.tx(tx => tx.withLearnerWrite(async tick => {
      const input = {
        observedThrough: tick, window: { requestedAt, through }, observations: [],
        target: { ...target, condition: baseline ? 'variant' : 'same-item', dimensions: { kcId: 'bounds' } },
        canonicalEvidence: {
          clock_watermark: tick, as_of_at: requestedAt, events: baseline ? [{
            ref: baseline, rev: 1, occurred_at: at(2), concept_ids: ['bounds'], item_novelty: 'isomorphic',
            help_level: 'independent', outcome: 'incorrect', score_norm: 0, claim_ids: [],
          }] : [],
        },
      };
      await seedDerivationSlot(tx, tick, {
        id: forecastId, slotType: 'predict.forecast', slotKey: key, deriver: 'learner/retention-forecast@1',
        manifest: { version: 1, learner: studioLearner, purpose: 'teaching', gatherTick: tick, inputs: [] },
        value: { kind: 'value', value: { input, method: { id: 'cognition', version: '6.1' }, estimate: { kind: 'unknown' } } },
      });
      return tick;
    }));
    if (baseline) await host.lockedTx(async tx => {
      const turn = id('turn' + i);
      await recordMemoryUtilization(tx, 'companion_turn', turn, [{ fact: { id: book, rev: 2 }, feedback: 'used' }]);
      // Only the PostgreSQL timestamp is outside the virtual learner clock.
      await tx.query('UPDATE memory_utilization SET recorded_at=$1 WHERE event_source=$2', [at(i + 3), turn]);
    });
    vi.setSystemTime(new Date(at(baseline ? i + 7 : 2)));
    const issued = await host.lockedTx(tx => writer.start(tx, {
      forecastKey: key, forecastId, effectiveTick, paper: target.paper, paperEpoch: opened.accessEpoch,
      itemId, gradingVersion: 'workbook-v1', through,
    }, paper, requestedAt));
    const { issuance } = await host.snapshot(tx => readPosttestIssuance(tx, host.read(tx, 'teaching'), issued.id));
    return host.lockedTx(tx => writer.submit(tx, issued.id, issuance, paper, { answer: baseline ? '1' : '0' }));
  };

  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const early = await runWeeklyLiftV2({
      ...batch, reopenPairs: reopenRetentionPairs,
      reopenEpisodes: async () => [1, 2, 3].map(i => ({
        exposure: ref('turn' + i), exposedAt: at(i), feedback: 'used', coExposureCount: 1,
        attempts: [{ submission: ref('practice' + i), occurredAt: at(i + 1), score: 1, pPrior: .75 }],
      })),
    }, options);
    expect(early.results).toMatchObject([{ status: 'applied', verdict: 'provisional_effective' }]);
    expect(await current()).toMatchObject({ status: 'provisional_effective', lift: { verdict: 'provisional_effective' } });
    expect(await recall('other')).toBeUndefined();
    expect(await recall('bounds')).toMatchObject({ trial: true, verified: false, status: 'provisional_effective' });
    expect((await desk.read()).entries).toMatchObject([{ status: 'provisional_effective' }]);
    const attempts: FactId[] = [];
    for (let i = 1; i <= 8; i++) attempts.push(await submit(i, await submit(i)));
    const result = await runWeeklyLiftV2({ ...batch, reopenPairs: reopenRetentionPairs }, options);
    expect(result.results).toMatchObject([{ status: 'applied', verdict: 'verified', lanes: { lane2: 'computed' } }]);
    expect(await current()).toMatchObject({ status: 'verified', lift: { verdict: 'verified' } });
    expect(await recall('other')).toMatchObject({ verified: true, trial: false });
    expect((await desk.read()).entries).toMatchObject([{ status: 'verified', evidence: { summary: { eligiblePairs: 8 } } }]);
    const replay = await runWeeklyLiftV2({
      ...batch, reopenPairs: reopenRetentionPairs,
      reopenEpisodes: async () => [{
        exposure: ref('turn1'), exposedAt: at(4), feedback: 'used', coExposureCount: 1,
        attempts: [{ submission: { ...ref('turn1'), id: attempts[0]! }, occurredAt: at(8), score: 1, pPrior: .75 }],
      }],
    }, options);
    expect(replay.results, JSON.stringify(replay.results)).toMatchObject([{ status: 'applied', verdict: 'verified' }]);
    await mutateFactAccess(db, attempts[0]!, { purpose: ['storage'], bumpEpoch: true });
    expect(await recall('bounds')).toBeUndefined();
    const stopped = await runWeeklyLiftV2({
      ...batch, reopenEpisodes: async () => [{
        exposure: ref('turn1'), exposedAt: at(29), feedback: 'negative', coExposureCount: 1, attempts: [],
      }],
    }, options);
    expect(stopped.results, JSON.stringify(stopped.results)).toMatchObject([{ status: 'applied', verdict: 'demoted' }]);
    expect((await current()).status).toBe('demoted');
    expect(await recall('bounds')).toBeUndefined();
  } finally {
    vi.useRealTimers();
    await python.close();
  }
}, { timeout: 30_000 });

studioPgTest('MAN-285 普通练习交卷前测可经变式边重开、单对撤权后仍保曝光历史，且熵扫描可读教学核验', async db => {
  const [activity, content, learner] = await loadStudioTestModules('activity', 'content', 'learner');
  const host = studioHost(db);
  const { send: sendResearch } = studioTestCommands(db, [learner], 'lift-ord', 'background-research');
  const { send: sendTeach } = studioTestCommands(db, [content], 'lift-ord-teach', 'teaching');
  const { send: sendStorage } = studioTestCommands(db, [activity], 'lift-ord-store', 'storage');
  const oid = (key: string) => factId(stableId('man-285-ord', key));
  const oref = (key: string) => ({ id: oid(key), rev: 1 as Revision, accessEpoch: '0' as Tick });
  const purpose = ['storage', 'teaching', 'background-research'];
  await host.tx(tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, oid('note'), 'activity.organizerNote', { title: '边界', markdown: '先画图', source: null }, purpose);
    for (let i = 1; i <= 9; i++) await seedStudioFact(tx, tick, oid('turn' + i), 'activity.studyTurn', {}, purpose);
  }));
  const book = oid('book');
  await sendResearch('learner.proposePlaybook', 'book', {
    id: book, data: {
      version: 1, strategyId: 'bounds-ord', polarity: 'effective', scope: { triggerConcepts: ['bounds'] },
      preconditions: ['区间题'], action_how: ['先画图'], counterexamples: [], exit_conditions: ['验算'],
      reflection: { rationale: '区间边界', metric: '普通交卷前测', evidence_refs: [oref('note')] },
    },
  });
  const python = createPythonDeriverHost();
  const batch = { db, learner: studioLearner, hooks, python, executeCommand: bindLiftCommand(db, studioLearner, learner, hooks) };
  const writer = createPosttestWriter((tx, req) => host.commandHandler([activity], hooks, tx)(req));
  const wb = openWorkbook(db, activity);
  const preAttempts: FactId[] = [];
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    for (let i = 1; i <= 9; i++) {
      const origQ = oid('orig-q' + i), varQ = oid('var-q' + i);
      const origPrompt = `原题最小整数 ${i}？`, varPrompt = `变式最小整数 ${i}？`;
      await sendTeach('content.saveQuestion', 'orig-' + i, {
        id: origQ, purpose: 'teaching', asset: { ...simpleQuestionAsset('原题', origPrompt), ...questionAssessmentContract('1') },
      });
      await sendTeach('content.saveQuestion', 'var-' + i, {
        id: varQ, purpose: 'teaching', asset: { ...simpleQuestionAsset('变式', varPrompt), ...questionAssessmentContract('1') },
      });
      const edge = {
        kind: 'variant_of', scope: '区间边界',
        from: { kind: 'question', sourceUse: oref('orig-q' + i) },
        to: { kind: 'question', sourceUse: oref('var-q' + i) },
        sourceUses: [oref('orig-q' + i), oref('var-q' + i)],
        variant: { familyId: origQ, relation: 'numbers_only', preserved: ['区间'], changed: ['数值'], spoilsNext: 'none' },
      };
      await sendTeach('content.recordKnowledgeEdgeEvidence', 'proof-' + i, {
        id: oid('proof' + i), purpose: 'teaching', method: 'trusted_source', edge,
      });
      await sendTeach('content.createVerifiedKnowledgeEdge', 'edge-' + i, {
        id: oid('edge' + i), purpose: 'teaching', edge, verification: oref('proof' + i),
      });
      const prePaper = oid('pre-paper' + i), preAttempt = oid('pre-attempt' + i);
      preAttempts.push(preAttempt);
      vi.setSystemTime(new Date(at(2)));
      await sendStorage('activity.saveWorkbookPaper', 'pre-paper-' + i, {
        id: prePaper, data: {
          title: '普通练习卷', materialId: null, savedAt: at(1),
          questions: [{ id: 'pre-q', kind: 'exact', prompt: origPrompt, answers: ['1'], sourceQuestionRef: oref('orig-q' + i) }],
        },
      });
      await sendStorage('activity.setWorkspaceTeaching', 'teach-pre-paper-' + i, { id: prePaper, expectedRev: 1, enabled: true });
      await displayPaperItems(wb, prePaper, 2, ['pre-q']);
      await sendStorage('activity.submitWorkbookAttempt', 'pre-attempt-' + i, {
        id: preAttempt, data: {
          paperId: prePaper, paperRev: 2, requestId: 'pre-attempt-' + i, submittedAt: at(2), answers: { 'pre-q': '0' },
        },
      });
      await sendStorage('activity.setWorkspaceTeaching', 'teach-pre-attempt-' + i, { id: preAttempt, expectedRev: 1, enabled: true });
      const key = oid('post' + i), forecastId = derivationId(stableId('forecast-ord', key)), requestedAt = at(i + 2);
      vi.setSystemTime(new Date(requestedAt));
      const { id: postPaper, itemId } = await host.lockedTx(tx => writer.save(tx, {
        requestId: key, title: '变式后测', materialId: null,
        questions: [{ kind: 'exact', prompt: varPrompt, answers: ['1'], sourceQuestionRef: oref('var-q' + i) }],
      }));
      const opened = await host.snapshot(tx => openRetentionTarget(tx, host.read(tx, 'teaching'), postPaper, itemId));
      const { target, paper } = opened;
      const through = at(29);
      const effectiveTick = await host.tx(tx => tx.withLearnerWrite(async tick => {
        const input = {
          observedThrough: tick, window: { requestedAt, through }, observations: [],
          target: { ...target, condition: 'variant', dimensions: { kcId: 'bounds' } },
          canonicalEvidence: {
            clock_watermark: tick, as_of_at: requestedAt, events: [{
              ref: preAttempt, rev: 2, occurred_at: at(2), concept_ids: ['bounds'], item_novelty: 'isomorphic',
              help_level: 'independent', outcome: 'incorrect', score_norm: 0, claim_ids: [],
            }],
          },
        };
        await seedDerivationSlot(tx, tick, {
          id: forecastId, slotType: 'predict.forecast', slotKey: key, deriver: 'learner/retention-forecast@1',
          manifest: { version: 1, learner: studioLearner, purpose: 'teaching', gatherTick: tick, inputs: [] },
          value: { kind: 'value', value: { input, method: { id: 'cognition', version: '6.1' }, estimate: { kind: 'unknown' } } },
        });
        return tick;
      }));
      await host.lockedTx(async tx => {
        const turn = oid('turn' + i);
        await recordMemoryUtilization(tx, 'companion_turn', turn, [{ fact: { id: book, rev: 1 }, feedback: 'used' }]);
        await tx.query('UPDATE memory_utilization SET recorded_at=$1 WHERE event_source=$2', [at(i + 3), turn]);
      });
      vi.setSystemTime(new Date(at(i + 7)));
      const issued = await host.lockedTx(tx => writer.start(tx, {
        forecastKey: key, forecastId, effectiveTick, paper: target.paper, paperEpoch: opened.accessEpoch,
        itemId, gradingVersion: 'workbook-v1', through,
      }, paper, requestedAt));
      const { issuance } = await host.snapshot(tx => readPosttestIssuance(tx, host.read(tx, 'teaching'), issued.id));
      await host.lockedTx(tx => writer.submit(tx, issued.id, issuance, paper, { answer: '1' }));
    }
    const result = await runWeeklyLiftV2({ ...batch, reopenPairs: reopenRetentionPairs }, { asOf: at(30) });
    expect(result.results).toMatchObject([{ status: 'applied', verdict: 'verified', lanes: { lane2: 'computed' } }]);
    await mutateFactAccess(db, preAttempts[8]!, { purpose: ['storage'], bumpEpoch: true });
    const recomputed = await runWeeklyLiftV2({ ...batch, reopenPairs: reopenRetentionPairs }, { asOf: at(30) });
    expect(recomputed.results).toMatchObject([{ status: 'applied', verdict: 'verified', lanes: { lane2: 'computed' } }]);
    const stale = await host.snapshot(tx => scanDataEntropy(tx, Date.parse(at(100))));
    expect(stale).toContainEqual(expect.objectContaining({ dimension: 'stale_verified_playbooks', subjectId: book }));
  } finally {
    vi.useRealTimers();
    await python.close();
  }
}, { timeout: 60_000 });
