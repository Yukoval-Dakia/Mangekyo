import { expect, it } from 'vitest';
import { createPythonDeriverHost } from '../../../../executors/python-deriver/host.ts';
import { factId, type FactId, type Tick } from '../../../../kernel/src/declarations/ids.ts';
import { testDatabaseUrl, withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { intakeWriteTargets } from '../../core/intake.ts';
import { startStudioHttp, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import { seedStudioFact, simpleQuestionAsset } from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { openIqdb } from '../../knowledge/iqdb.ts';
import { openTransparency } from '../../research/transparency.ts';
import { openWorkbook } from '../workbook.ts';

const use = (id: FactId, rev = 1) => ({ id, rev, accessEpoch: '0' });

const withTestDb = (run: Parameters<typeof withLearnerDatabase>[1]) =>
  withLearnerDatabase(studioLearner, run, { postgres: Boolean(testDatabaseUrl) });

async function presentAndSubmit(
  api: ReturnType<typeof studioJsonApi<Record<string, unknown>>>,
  paperId: string,
  items: readonly string[],
  requestId: string,
  answers: Record<string, string>,
) {
  const permit = await api('POST', `/api/papers/${paperId}/presentation`, {
    kind: 'question', paper: { id: paperId, rev: 1 }, items, phase: 'permit',
  });
  expect(permit.status).toBe(200);
  const displayed = await api('POST', `/api/papers/${paperId}/presentation`, {
    kind: 'question', paper: { id: paperId, rev: 1 }, items, phase: 'displayed',
    permit: String((permit.body as { permit: string }).permit),
  });
  expect(displayed.status).toBe(200);
  const submitted = await api('POST', `/api/papers/${paperId}/attempts`, { requestId, answers });
  expect(submitted.status).toBe(200);
  return submitted.body;
}

it(
  'MAN-70 chain 1: preserves paper conceptIds and drives graph counts, cognition@6.1 mastery, and exam forecast out of cold_start',
  { timeout: 45_000 },
  async () => {
    await withTestDb(async db => {
      const [activity, capture, content] = await loadStudioTestModules('activity', 'capture', 'content');
      const python = createPythonDeriverHost();
      const workbook = openWorkbook(db, activity!);
      const transparency = openTransparency(db, { python, backtrace: () => async () => null });
      const { send } = studioTestCommands(db, [activity!, capture!, content!], 'man70-c1', 'teaching', {
        crossModuleWrites: intakeWriteTargets,
      });
      const id = (k: string) => factId(stableId('man70-c1', k));
      try {
        await send('activity.saveWorkspaceEntry', 'note', {
          id: id('note'), entry: { kind: 'page', title: '微积分笔记', body: '导数与极限', tags: [], links: [] }, basis: [],
        });
        for (const [key, name] of [['c1', '导数定义'], ['c2', '极限计算']] as const) {
          await send('content.createKnowledgeEntity', key, {
            id: id(key), purpose: 'teaching',
            entity: { kind: 'concept', canonicalName: name, aliases: [], merged_into: null },
            resolution: { decision: 'no-match', reason: '新概念', candidates: [], sourceUses: [use(id('note'))] },
          });
        }
        await studioHost(db).lockedTx(async tx => {
          await seedStudioFact(tx, '10' as Tick, id('exam'), 'plan.rule', {
            kind: 'exam', date: '2027-06-01', title: '期末考', maximumScore: 100,
            scope: ['导数定义', '极限计算'],
            weights: [{ topic: '导数定义', weight: 60 }, { topic: '极限计算', weight: 40 }],
          }, ['storage']);
        });

        const { origin, close } = await startStudioHttp(db, { workbook, transparency });
        const api = studioJsonApi<Record<string, unknown>>(origin, { strict: true });
        try {
          const initialGraph = await api('GET', '/api/knowledge/graph');
          expect(initialGraph.body.nodes).toEqual(expect.arrayContaining([
            expect.objectContaining({ id: id('c1'), counts: expect.objectContaining({ questions: 0 }), mastery: expect.objectContaining({
              status: 'unknown', independentCount: 0 }) }),
            expect.objectContaining({ id: id('c2'), counts: expect.objectContaining({ questions: 0 }), mastery: expect.objectContaining({
              status: 'unknown', independentCount: 0 }) }),
          ]));
          expect(await transparency.examForecast()).toMatchObject({ kind: 'unknown', reason: 'cold_start' });

          const saved = await api('POST', '/api/papers', {
            requestId: 'man70-c1-paper-1',
            title: '概念直绑练习卷',
            questions: [
              { id: 'q1', kind: 'exact', prompt: 'x^2 的导数？', answers: ['2x'], conceptIds: [id('c1')] },
              { id: 'q2', kind: 'exact', prompt: '综合：lim (x^2-1)/(x-1) as x->1', answers: ['2'], conceptIds: [id('c1'), id('c2')] },
            ],
          });
          expect(saved.status).toBe(201);
          const paperId = String(saved.body.id);
          const detail = await api('GET', `/api/papers/${paperId}`);
          expect((detail.body.questions as readonly Record<string, unknown>[]).map(q => q.conceptIds)).toEqual([
            [id('c1')],
            [id('c1'), id('c2')],
          ]);

          const countedGraph = await api('GET', '/api/knowledge/graph');
          const countById = new Map((countedGraph.body.nodes as readonly { id: string; counts: { questions: number } }[]).map(n => [n.id,
            n.counts.questions]));
          expect(countById.get(id('c1'))).toBe(2);
          expect(countById.get(id('c2'))).toBe(1);
          expect(countedGraph.body.nodes).toContainEqual(expect.objectContaining({
            id: id('c2'), questions: [{ id: paperId + '#q2', paperId, title: '概念直绑练习卷 · 第 2 题' }],
          }));

          // S11 fail-closed: submitting a separate unpresented paper does NOT update mastery.
          const unpresPaper = await api('POST', '/api/papers', {
            requestId: 'man70-c1-paper-unpres', title: '未呈现测试卷',
            questions: [{ id: 'q1', kind: 'exact', prompt: 'x 的导数？', answers: ['1'], conceptIds: [id('c1')] }],
          });
          expect(unpresPaper.status).toBe(201);
          const unpresented = await api('POST', `/api/papers/${unpresPaper.body.id}/attempts`, {
            requestId: 'man70-c1-no-pres', answers: { q1: '1' },
          });
          expect(unpresented.status).toBe(200);
          const stillUnknown = await api('GET', '/api/knowledge/graph');
          expect(stillUnknown.body.nodes).toEqual(expect.arrayContaining([
            expect.objectContaining({ id: id('c1'), mastery: expect.objectContaining({ status: 'unknown', independentCount: 0 }) }),
          ]));

          // Present and submit across 2 fresh papers (including multi-KC q2 -> [c1, c2]) so graph mastery & exam forecast exit cold_start.
          await presentAndSubmit(api, paperId, ['q1', 'q2'], 'man70-c1-att-1', { q1: '2x', q2: '2' });
          const p2 = await api('POST', '/api/papers', {
            requestId: 'man70-c1-paper-2', title: '概念直绑二卷',
            questions: [
              { id: 'q1', kind: 'exact', prompt: 'x^3 的导数？', answers: ['3x^2'], conceptIds: [id('c1')] },
              { id: 'q2', kind: 'exact', prompt: 'lim sin(x)/x as x->0', answers: ['1'], conceptIds: [id('c2')] },
            ],
          });
          await presentAndSubmit(api, String(p2.body.id), ['q1', 'q2'], 'man70-c1-att-2', { q1: '3x^2', q2: '1' });

          const p3 = await api('POST', '/api/papers', {
            requestId: 'man70-c1-paper-3', title: '概念直绑三卷',
            questions: [{ id: 'q1', kind: 'exact', prompt: 'x^4 的导数？', answers: ['4x^3'], conceptIds: [id('c1')] }],
          });
          await presentAndSubmit(api, String(p3.body.id), ['q1'], 'man70-c1-att-3', { q1: '4x^3' });

          const afterGraph = await api('GET', '/api/knowledge/graph');
          const nodes = new Map((afterGraph.body.nodes as readonly { id: string; mastery: Record<string, unknown> }[]).map(n => [n.id,
            n.mastery]));
          for (const [key, count] of [['c1', 3], ['c2', 2]] as const) {
            const node = nodes.get(id(key))!;
            expect(node).toMatchObject({ status: 'fading', retrievability: expect.any(Number) });
            expect(Number(node.independentCount)).toBeGreaterThanOrEqual(count);
            const [low, high] = node.masteryInterval as [number, number];
            expect(high - low).toBeGreaterThan(0.50);
          }

          // Exited cold_start & reached 100% weighted scope coverage (only awaiting posttest calibration reconciliations).
          expect(await transparency.examForecast()).toMatchObject({ kind: 'unknown', reason: 'uncalibrated_predictions' });
        } finally {
          await close();
        }
      } finally {
        await python.close();
      }
    });
  },
);

it(
  'MAN-70 chain 2: unblocks IQDB proposals/papers and quick-paper without local WASM while honestly marking unverified_ai',
  { timeout: 30_000 },
  async () => {
    await withTestDb(async db => {
      const [activity, capture, content] = await loadStudioTestModules('activity', 'capture', 'content');
      const workbook = openWorkbook(db, activity!);
      const hooks = createStudioCommandHooks();
      const iqdb = openIqdb(db, false, workbook.issueBank, content!, hooks, activity!, capture!, { savePaper: workbook.save });
      const { send } = studioTestCommands(db, [activity!, capture!, content!], 'man70-c2', 'teaching', {
        hooks, crossModuleWrites: intakeWriteTargets,
      });
      const id = (k: string) => factId(stableId('man70-c2', k));

      await send('activity.saveWorkspaceEntry', 'note', {
        id: id('note'), entry: { kind: 'page', title: '物理笔记', body: '牛顿定律', tags: [], links: [] }, basis: [],
      });
      for (const [key, name] of [['cA', '牛顿第二定律'], ['cB', '动量定理']] as const) {
        await send('content.createKnowledgeEntity', key, {
          id: id(key), purpose: 'teaching',
          entity: { kind: 'concept', canonicalName: name, aliases: [], merged_into: null },
          resolution: { decision: 'no-match', reason: '新概念', candidates: [], sourceUses: [use(id('note'))] },
        });
      }
      // Question with response_schema + assessment_contract.kcLinks (no WASM verification, no targets_concept edge)
      await send('content.saveQuestion', 'q-contract', {
        id: id('q-contract'), purpose: 'teaching',
        asset: {
          ...simpleQuestionAsset('AI自编合力题', '质量 2kg 物体加速度 3m/s^2，求合力大小？'),
          response_schema: [{ slotId: 'answer', schemaVersion: '1', fields: [{ kind: 'text', path: '' }] }],
          assessment_contract: [{
            criterionId: 'c1', inputs: [{ slotId: 'answer', path: '' }], maximum: 1,
            missingEvidence: 'insufficient-evidence', evaluator: { id: 'frozen-value-match', version: '1' },
            parameters: { alternatives: [[{ kind: 'text', value: '6' }]] },
            kcLinks: [{ kcId: id('cA'), weight: 1, role: 'target', source: 'authored' }],
          }],
        },
      });
      // Question with prompt + solution rubric (Wave 1 onboarding AI format, no response_schema) linked via targets_concept
      await send('content.saveQuestion', 'q-inline', {
        id: id('q-inline'), purpose: 'teaching',
        asset: {
          kind: 'question', title: 'AI自编冲量题', promptBlockId: 'prompt',
          blocks: [
            { id: 'prompt', parentId: null, body: { kind: 'text', text: '求恒力 F 作用时间 t 的冲量' } },
            { id: 'answer', parentId: null, body: { kind: 'text', text: '参考答案：I = Ft\n评分要点：写出冲量定义式' } },
          ],
        },
      });
      await send('content.createKnowledgeEdge', 'edge-b', {
        id: id('edge-b'), purpose: 'teaching',
        edge: {
          kind: 'targets_concept', scope: 'man70',
          from: { kind: 'question', sourceUse: use(id('q-inline')) },
          to: { kind: 'concept', sourceUse: use(id('cB')) },
          sourceUses: [use(id('q-inline')), use(id('cB'))],
        },
      });

      const { origin, close } = await startStudioHttp(db, { workbook, iqdb });
      const api = studioJsonApi<Record<string, unknown>>(origin, { strict: true });
      try {
        const listRes = await api('GET', '/api/iqdb/questions');
        const list = (listRes.body as { questions: readonly Record<string, unknown>[] }).questions;
        const contractRow = list.find(q => q.id === id('q-contract'));
        expect(list.find(q => q.id === id('q-inline'))?.conceptIds).toEqual([id('cB')]);
        expect(contractRow).toMatchObject({
          conceptIds: [id('cA')],
          status: 'needs_verification',
          practiceReady: true,
          verificationStatus: 'unverified_ai',
        });

        const proposal = await api('POST', '/api/iqdb/proposals', {
          requestId: 'man70-c2-prop-01', need: '合力', durationMinutes: 10, coverage: [],
          questionRefs: [{ id: id('q-contract'), rev: 1 }],
        });
        expect(proposal.status).toBe(201);
        expect(proposal.body).toMatchObject({
          next: 'issue',
          gaps: expect.arrayContaining(['unverified_ai_question']),
        });

        const issuedPaper = await api('POST', '/api/iqdb/papers', {
          requestId: 'man70-c2-paper-01', proposalId: String(proposal.body.proposalId),
        });
        expect(issuedPaper.status).toBe(201);
        expect(issuedPaper.body).toMatchObject({ id: expect.any(String), verificationStatus: 'unverified_ai' });
        const bankPaper = await api('GET', `/api/papers/${issuedPaper.body.id}`);
        expect((bankPaper.body.questions as readonly Record<string, unknown>[])[0]).toMatchObject({
          kind: 'bank',
          conceptIds: [id('cA')],
          sourceQuestionRef: { id: id('q-contract'), rev: 1 },
          verificationStatus: 'unverified_ai',
        });

        // Quick-paper discovers q-contract via assessment_contract.kcLinks AND q-inline via targets_concept!
        const quickA = await api('POST', `/api/knowledge/graph/${id('cA')}/quick-paper`, { requestId: 'man70-c2-qp-a' });
        expect(quickA.status).toBe(201);
        expect(quickA.body).toMatchObject({ kind: 'paper', questionCount: 1, verificationStatus: 'unverified_ai' });
        const quickADetail = await api('GET', `/api/papers/${quickA.body.paperId}`);
        expect((quickADetail.body.questions as readonly Record<string, unknown>[])[0]).toMatchObject({
          kind: 'bank',
          conceptIds: [id('cA')],
          verificationStatus: 'unverified_ai',
        });

        const quickB = await api('POST', `/api/knowledge/graph/${id('cB')}/quick-paper`, { requestId: 'man70-c2-qp-b' });
        expect(quickB.status).toBe(201);
        expect(quickB.body).toMatchObject({ kind: 'paper', questionCount: 1, verificationStatus: 'unverified_ai' });
      } finally {
        await close();
      }
    });
  },
);

it(
  'MAN-70 chain 3: closes mistake corrections with real server-graded answers and honest PRD mastery evolution',
  { timeout: 45_000 },
  async () => {
    await withTestDb(async db => {
      const [activity, capture, content] = await loadStudioTestModules('activity', 'capture', 'content');
      const python = createPythonDeriverHost();
      const workbook = openWorkbook(db, activity!);
      const transparency = openTransparency(db, { python, backtrace: () => async () => null });
      const { send } = studioTestCommands(db, [activity!, capture!, content!], 'man70-c3', 'teaching', {
        crossModuleWrites: intakeWriteTargets,
      });
      const id = (k: string) => factId(stableId('man70-c3', k));
      try {
        await send('activity.saveWorkspaceEntry', 'note', {
          id: id('note'), entry: { kind: 'page', title: '代数笔记', body: '二次方程', tags: [], links: [] }, basis: [],
        });
        await send('content.saveQuestion', 'square', {
          id: id('square'), purpose: 'teaching', asset: simpleQuestionAsset('三的平方', '3 * 3 = ?'),
        });
        await send('content.createKnowledgeEntity', 'cErr', {
          id: id('cErr'), purpose: 'teaching',
          entity: { kind: 'concept', canonicalName: '韦达定理', aliases: [], merged_into: null },
          resolution: { decision: 'no-match', reason: '新概念', candidates: [], sourceUses: [use(id('note'))] },
        });
        await send('content.createKnowledgeEntity', 'cErr2', {
          id: id('cErr2'), purpose: 'teaching',
          entity: { kind: 'concept', canonicalName: '因式分解', aliases: [], merged_into: null },
          resolution: { decision: 'no-match', reason: '新概念', candidates: [], sourceUses: [use(id('note'))] },
        });
        const { origin, close } = await startStudioHttp(db, { workbook, transparency });
        const api = studioJsonApi<Record<string, unknown>>(origin, { strict: true });
        try {
          const saved = await api('POST', '/api/papers', {
            requestId: 'man70-c3-paper', title: '订正闭环卷',
            questions: [
              { id: 'q1', kind: 'exact', prompt: '3 * 3 = ?', answers: ['9'], conceptIds: [id('cErr')],
                sourceQuestionRef: { id: id('square'), rev: 1 } },
              { id: 'q2', kind: 'exact', prompt: '2 + 2 = ?', answers: ['4'], conceptIds: [id('cErr2')] },
            ],
          });
          const paperId = String(saved.body.id);
          const attemptBody = await presentAndSubmit(api, paperId, ['q1', 'q2'], 'man70-c3-att', { q1: '7', q2: '5' });
          expect(await workbook.review()).toContainEqual(expect.objectContaining({
            paperId, questionId: 'q1', conceptIds: [id('cErr')], title: '订正闭环卷', question: { title: '三的平方' },
          }));
          const attemptId = String((attemptBody.attempts as readonly { id: string }[])[0]!.id);

          const beforeGraph = await api('GET', '/api/knowledge/graph');
          expect((beforeGraph.body.nodes as readonly Record<string, unknown>[]).find(n => n.id === id('cErr'))).toMatchObject({
            mastery: { status: 'fragile', independentCount: 1 },
          });
          const beforeMem = await api('GET', '/api/memory/overview');
          const beforeWeak = (beforeMem.body as { weaknessSummary: { priorityConcepts: readonly Record<string,
            unknown>[] } }).weaknessSummary.priorityConcepts.find(c => c.conceptId === id('cErr'));
          expect(beforeWeak).toMatchObject({ uncorrectedErrorCount: 1 });

          // Submit a WRONG correction answer first: stays fragile & uncorrected.
          const wrongCorr = await api('POST', `/api/papers/${paperId}/attempts/${attemptId}/corrections`, {
            attemptRev: 1, itemId: 'q1', correctedAnswer: '8', note: '还是算错了',
          });
          expect(wrongCorr.status).toBe(200);
          expect(wrongCorr.body).toMatchObject({ id: expect.any(String), verdict: 'incorrect', correctedAnswer: '8', note: '还是算错了' });
          const midDetail = await api('GET', `/api/papers/${paperId}`);
          const midAttempt = (midDetail.body.attempts as readonly Record<string, unknown>[])[0]!;
          expect(midAttempt.correctedItemIds ?? []).not.toContain('q1');
          expect((midAttempt.corrections as Record<string, unknown>).q1).toMatchObject({ verdict: 'incorrect', correctedAnswer: '8' });
          const midGraph = await api('GET', '/api/knowledge/graph');
          expect((midGraph.body.nodes as readonly Record<string, unknown>[]).find(n => n.id === id('cErr'))).toMatchObject({
            mastery: { status: 'fragile', independentCount: 1, correctionCount: 1 },
          });

          // Submit a REVISED CORRECT correction answer: honestly evolves fragile -> fading (NEVER steady!), independentCount unchanged!
          const rightCorr = await api('POST', `/api/papers/${paperId}/attempts/${attemptId}/corrections`, {
            attemptRev: 1, itemId: 'q1', correctedAnswer: '9', note: '3乘3等于9',
          });
          expect(rightCorr.status).toBe(200);
          expect(rightCorr.body).toMatchObject({ id: expect.any(String), verdict: 'correct', correctedAnswer: '9', note: '3乘3等于9' });
          const afterDetail = await api('GET', `/api/papers/${paperId}`);
          const afterAttempt = (afterDetail.body.attempts as readonly Record<string, unknown>[])[0]!;
          expect(afterAttempt.correctedItemIds).toContain('q1');
          expect((afterAttempt.corrections as Record<string, unknown>).q1).toMatchObject({ verdict: 'correct', correctedAnswer: '9',
            note: '3乘3等于9' });

          const afterGraph = await api('GET', '/api/knowledge/graph');
          const cErrNode = (afterGraph.body.nodes as readonly { id: string; mastery: Record<string, unknown> }[]).find(n =>
            n.id === id('cErr'))!;
          expect(cErrNode.mastery).toMatchObject({
            status: 'fading',
            independentCount: 1,
            correctionCount: 2,
            lastCorrectionAt: expect.any(String),
            basisRefs: expect.arrayContaining([expect.objectContaining({ type: 'activity.workbookCorrection' })]),
          });
          expect(cErrNode.mastery.status).not.toBe('steady');

          const afterMem = await api('GET', '/api/memory/overview');
          const afterWeak = (afterMem.body as { weaknessSummary: { priorityConcepts: readonly Record<string,
            unknown>[] } }).weaknessSummary.priorityConcepts.find(c => c.conceptId === id('cErr'));
          expect(afterWeak?.uncorrectedErrorCount ?? 0).toBe(0);

          // Backward compatibility: legacy boolean mark without correctedAnswer still works on q2.
          const legacyCorr = await api('POST', `/api/papers/${paperId}/attempts/${attemptId}/corrections`, {
            attemptRev: 1, itemId: 'q2',
          });
          expect(legacyCorr.status).toBe(200);
          expect(legacyCorr.body).toMatchObject({ id: expect.any(String) });
        } finally {
          await close();
        }
      } finally {
        await python.close();
      }
    });
  },
);
