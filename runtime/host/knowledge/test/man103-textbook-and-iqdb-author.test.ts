import { describe, expect, it, vi } from 'vitest';
import { deletionWatermark, factId, openDurableJobs, type DbTransaction, type FactId, type Tick } from '@mangekyo/kernel/host-api';
import { AuthoringError } from '@mangekyo/teaching/authoring-shared';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { assetType } from '@mangekyo/module-content/views/asset-contract';
import { knowledgeEdgeType } from '@mangekyo/module-content/views/knowledge-edge';
import type { ConceptAuthoringContext } from '@mangekyo/module-learner/views/authoring-basis';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { stableId, studioHost, studioLearner, studioModule } from '../../core/identity.ts';
import { openWorkbook } from '../../classroom-workbook/workbook.ts';
import { studioTestCommands } from '../../companion/test/modules.ts';
import { mockProviderSettings } from '../../companion/test/fixtures/studio-config.ts';
import { startStudioHttp, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import { seedStudioFact } from '../../companion/test/fixtures/studio-pg.ts';
import { openIqdb, type IqdbAuthoringDeps } from '../iqdb.ts';
import { TextbookAuthorSkill } from '@mangekyo/teaching/skills/textbook-author-skill';
import { loadAuthoringBasis } from '../learner-context.ts';
import { openTextbook, parseTextbookGenerateRequest } from '../textbook.ts';

const C_LENZ = factId(stableId('man103', 'concept-lenz'));
const C_FARADAY = factId(stableId('man103', 'concept-faraday'));
const C_TODAY = factId(stableId('man103', 'concept-today'));
const paperId = factId(stableId('man103', 'paper'));
const provider = async () => ({
  ...mockProviderSettings({ id: 'man103', baseUrl: 'http://127.0.0.1:3425/v1', model: 'man103-model', reasoningEffort: 'low', apiKey: '' }),
  allowSearch: false,
});

function authoredQuestion(context: ConceptAuthoringContext, suffix = '') {
  return {
    mode: 'concept_gap' as const,
    title: `${context.topic}练习${suffix}`,
    prompt: `请根据已学概念完成一道条件辨析题${suffix}，答案为 2。`,
    answer: '2',
    explanation: '核对条件后代入即可得到 2。',
    rubric: ['写出判断依据'],
    hints: ['回想定义', '核对条件', '给出结论'] as [string, string, string],
    difficulty: 'standard' as const,
    conceptIds: context.concept ? [context.concept.id] : [],
    sourceIds: [],
    verification: {
      status: 'verified' as const, method: 'dual_solve_and_python' as const, pythonChecked: true, solverAnswers: ['2', '2'],
    },
  };
}

async function seedConcept(tx: DbTransaction, tick: Tick, id: FactId, title: string, tags?: readonly string[]) {
  await seedStudioFact(tx, tick, id, assetType, {
    kind: 'concept', title,
    blocks: [{ id: 'summary', parentId: null, body: { kind: 'text', text: `${title}的条件、结论与典型边界。` } }],
    ...(tags ? { tags: [...tags] } : {}),
  }, ['storage', 'teaching']);
}

it('MAN-328 sanitizes iqdb author failures for durable jobs, HTTP and receipt replay', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const content = await studioModule('content');
    await studioHost(db).lockedTx(tx => tx.withLearnerWrite(tick => seedConcept(tx, tick, C_LENZ, '楞次定律')));
    const fail = vi.fn(async () => {
      throw new AuthoringError('model_failed', 'mkx_invalid: Invalid mkx attribute <Line stroke> PRIVATE');
    });
    const iqdb = openIqdb(db, false, async () => ({ id: paperId }), content, createStudioCommandHooks(), undefined, undefined, {
      loadProvider: provider, authorQuestions: fail,
    });
    const input = { mode: 'concept_gap', conceptId: C_LENZ, format: 'interactive' };
    const jobs = openDurableJobs(db, {
      learner: studioLearner,
      handlers: { iqdb_author: { run: ctx => iqdb.author({ ...ctx.input, requestId: ctx.requestId }, ctx.signal) } },
    });
    const job = await jobs.start('iqdb_author', { ...input, requestId: 'man328-job' });
    await jobs.executeByExecutionRef(job.executionRef!);
    const message = '新题还没通过检查，请再试一次。';
    expect(await jobs.get(job.id)).toMatchObject({
      status: 'failed', error: { status: 502, code: 'model_failed', message },
    });
    const { origin, close } = await startStudioHttp(db, { iqdb });
    try {
      const api = studioJsonApi(origin, { strict: true });
      const post = () => api('POST', '/api/iqdb/author', { ...input, requestId: 'man328-http' });
      for (const response of [await post(), await post()]) {
        expect(response).toMatchObject({ status: 502, body: { code: 'model_failed', error: message } });
        expect(JSON.stringify(response.body)).not.toMatch(/mkx|stroke|PRIVATE/);
      }
      expect(fail).toHaveBeenCalledTimes(2);
    } finally {
      await close();
    }
  }, { postgres: false });
}, 20_000);

describe('MAN-103 textbook and iqdb authoring basis', () => {
  it('iqdb.author never sends memoryHeld notes, assertions, or mistake crystals into context or witnesses', async () => {
    await withLearnerDatabase(studioLearner, async db => {
      const content = await studioModule('content');
      const heldNote = factId(stableId('man103-hold', 'note'));
      const heldAssertion = factId(stableId('man103-hold', 'assertion'));
      const heldCrystal = factId(stableId('man103-hold', 'crystal'));
      const attempts = ['a1', 'a2', 'a3'].map(key => factId(stableId('man103-hold', key)));
      await studioHost(db).lockedTx(tx => tx.withLearnerWrite(async tick => {
        await seedConcept(tx, tick, C_LENZ, '楞次定律');
        await seedStudioFact(tx, tick, heldNote, 'activity.organizerNote', {
          title: '封存概念笔记', text: 'HELD_NOTE_SECRET', links: [{ kind: 'concept', id: C_LENZ }],
        }, ['storage', 'teaching']);
        await seedStudioFact(tx, tick, factId(stableId('man103-hold', 'note-edge')), knowledgeEdgeType, {
          kind: 'targets_concept',
          from: { kind: 'note', sourceUse: { id: heldNote, rev: 1, accessEpoch: '0' } },
          to: { kind: 'concept', sourceUse: { id: C_LENZ, rev: 1, accessEpoch: '0' } },
          sourceUses: [{ id: heldNote, rev: 1, accessEpoch: '0' }, { id: C_LENZ, rev: 1, accessEpoch: '0' }],
        }, ['storage', 'teaching']);
        await seedStudioFact(tx, tick, heldAssertion, 'companion.memoryAssertion', {
          text: 'HELD_ASSERTION_SECRET', links: [{ kind: 'concept', id: C_LENZ }], evidence: [],
        }, ['storage', 'teaching']);
        for (const attempt of attempts) {
          await seedStudioFact(tx, tick, attempt, 'activity.workbookAttempt', {
            paperId: factId(stableId('man103-hold', `paper-${attempt}`)),
            submittedAt: '2026-12-01T00:00:00Z',
            feedback: [{ questionId: 'q1', result: 'incorrect' }],
          }, ['storage', 'teaching']);
        }
        await seedStudioFact(tx, tick, heldCrystal, 'companion.mistakeCrystal', {
          conceptId: C_LENZ, patternKey: 'held-crystal', rule: 'HELD_CRYSTAL_SECRET', supersedes: null,
          sourceRefs: attempts.map(id => ({ id, rev: 1, accessEpoch: '0', itemId: 'q1' })),
        }, ['storage', 'teaching']);
        for (const target of [heldNote, heldAssertion, heldCrystal]) {
          await seedStudioFact(tx, tick, factId(stableId('man103-hold', `hold-${target}`)), 'companion.memoryHold', {
            held: true, target, reason: '隐私封存',
          }, ['storage', 'teaching']);
        }
      }));

      let captured: ConceptAuthoringContext | undefined;
      const iqdb = openIqdb(db, false, async () => ({ id: paperId }), content, createStudioCommandHooks(), undefined, undefined, {
        loadProvider: provider,
        authorQuestions: async context => {
          captured = context as ConceptAuthoringContext;
          return { questions: [authoredQuestion(captured)], usage: { model: 'man103-model', durationMs: 1 } };
        },
      });
      await iqdb.author({ requestId: 'man103-privacy', mode: 'concept_gap', conceptId: C_LENZ, issuePaper: false });
      expect(captured).toBeDefined();
      const serialized = JSON.stringify(captured);
      expect(serialized).not.toContain('HELD_NOTE_SECRET');
      expect(serialized).not.toContain('HELD_ASSERTION_SECRET');
      expect(serialized).not.toContain('HELD_CRYSTAL_SECRET');
      expect(captured!.witnessFactIds).not.toEqual(expect.arrayContaining([heldNote, heldAssertion, heldCrystal]));
    }, { postgres: false });
  }, 20_000);

  it('textbook.generate resolves a compound Chinese topic into multiple concepts', async () => {
    await withLearnerDatabase(studioLearner, async db => {
      const content = await studioModule('content');
      await studioHost(db).lockedTx(tx => tx.withLearnerWrite(async tick => {
        await seedConcept(tx, tick, C_LENZ, '楞次定律');
        await seedConcept(tx, tick, C_FARADAY, '法拉第电磁感应定律');
      }));
      let captured: ConceptAuthoringContext | undefined;
      const textbook = openTextbook(db, content, createStudioCommandHooks(), undefined, undefined, {
        loadProvider: provider,
        authorTextbook: async context => {
          captured = context as ConceptAuthoringContext;
          return {
            draft: {
              mode: 'full', title: `${context.topic}活教材`, summary: '组合概念摘要。', tags: [], sourceIds: [],
              sections: [{ heading: '联合辨析', kind: 'explanation', body: '比较两个定律的条件与结论。' }],
            },
            usage: { model: 'man103-model', durationMs: 1 },
          };
        },
      });
      const generated = await textbook.generate({
        learner: studioLearner,
        requestId: 'man103-compound-topic',
        mode: 'full',
        topic: '楞次定律与法拉第电磁感应定律综合',
      });
      expect(generated.title).toContain('综合');
      expect(captured?.conceptIds).toEqual(expect.arrayContaining([C_LENZ, C_FARADAY]));
      const page = await textbook.get({ learner: studioLearner, id: generated.id });
      expect(page.kind).toBe('textbook');
      if (page.kind === 'textbook') expect(page.linkedConcepts.map(concept => concept.id)).toEqual(expect.arrayContaining([C_LENZ, C_FARADAY]));
    }, { postgres: false });
  }, 20_000);

  it('concept_gap authors and issues a /today paper with only a topic or with no explicit anchor', async () => {
    await withLearnerDatabase(studioLearner, async db => {
      const content = await studioModule('content');
      await studioHost(db).lockedTx(tx => tx.withLearnerWrite(async tick => {
        await seedConcept(tx, tick, C_TODAY, '电磁感应');
      }));
      const contexts: ConceptAuthoringContext[] = [];
      const iqdb = openIqdb(db, false, async () => ({ id: paperId }), content, createStudioCommandHooks(), undefined, undefined, {
        loadProvider: provider,
        savePaper: async () => ({ id: paperId }),
        authorQuestions: async context => {
          const basis = context as ConceptAuthoringContext;
          contexts.push(basis);
          return { questions: [authoredQuestion(basis, String(contexts.length))], usage: { model: 'man103-model', durationMs: 1 } };
        },
      });
      const byTopic = await iqdb.author({
        requestId: 'man103-today-topic', mode: 'concept_gap', topic: '电磁感应', count: 1, issuePaper: true,
      });
      const byFallback = await iqdb.author({ requestId: 'man103-today-fallback', mode: 'concept_gap', count: 1, issuePaper: true });
      expect(byTopic).toMatchObject({ paperId });
      expect(byFallback).toMatchObject({ paperId });
      expect(contexts).toHaveLength(2);
      expect(contexts.every(context => context.concept?.id === C_TODAY)).toBe(true);
    }, { postgres: false });
  }, 20_000);
});

it('MAN-266 targets the chosen concept, subject and authorized frozen mistake and retains the verification note',
  { timeout: 20_000 }, async () => {
    await withLearnerDatabase(studioLearner, async db => {
      const [activity, content] = await Promise.all([studioModule('activity'), studioModule('content')]);
      await studioHost(db).lockedTx(tx => tx.withLearnerWrite(async tick => {
        await seedConcept(tx, tick, C_LENZ, '楞次定律', ['学科：物理']);
        await seedConcept(tx, tick, C_TODAY, '细胞呼吸', ['学科：生物']);
      }));
      const { send } = studioTestCommands(db, [activity], 'man266-targeting', 'storage');
      const attemptId = factId(stableId('man266-attempt'));
      const submittedAt = new Date().toISOString();
      const wrongPrompt = '改变线圈方向后，比较感应电流。';
      await send('activity.saveWorkbookPaper', 'paper', { id: paperId, data: {
        title: '电磁感应', savedAt: submittedAt, questions: [
          { id: 'q1', kind: 'exact', prompt: wrongPrompt, answers: ['反向'], explanation: '方向由磁通量变化决定' },
          { id: 'q2', kind: 'exact', prompt: '写出电压单位。', answers: ['V'] },
        ],
      } });
      await send('activity.submitWorkbookAttempt', 'submit', { id: attemptId, data: {
        paperId, requestId: 'man266-workbook-submit', submittedAt, answers: { q1: '同向', q2: 'V' },
      } });
      const workbook = openWorkbook(db, activity);
      expect(await workbook.review()).toContainEqual(expect.objectContaining({ attemptId, questionId: 'q1', occurredAt: submittedAt }));
      const summary = '已完成 1/2 次答案核对。待人工核验。';
      let generated = 0;
      const authorQuestions = vi.fn<NonNullable<IqdbAuthoringDeps['authorQuestions']>>(async context => ({
        questions: [{
          ...authoredQuestion(context as ConceptAuthoringContext, String(++generated)),
          verification: { status: 'unverified' as const, method: 'none' as const, solverAnswers: ['2'], pythonChecked: false, summary },
        }],
        usage: { model: 'man103-model', durationMs: 1 },
      }));
      const iqdb = openIqdb(db, false, workbook.issueBank, content, createStudioCommandHooks(), activity, undefined, {
        loadProvider: provider, authorQuestions,
      });
      await iqdb.author({ requestId: 'man266-specific-concept', mode: 'concept_gap', conceptId: C_TODAY });
      expect(authorQuestions.mock.calls[0]?.[0]).toMatchObject({ conceptIds: [C_TODAY] });
      await iqdb.author({ requestId: 'man266-specific-subject', mode: 'concept_gap', subject: '物理' });
      expect(authorQuestions.mock.calls[1]?.[0]).toMatchObject({ topic: '物理', conceptIds: [C_LENZ] });

      const target = { mode: 'concept_gap', attemptId, mistakeItemId: 'q1' };
      await expect(iqdb.author({ ...target, requestId: 'man266-no-teaching-use' })).rejects.toMatchObject({ status: 404 });
      await send('activity.setWorkspaceTeaching', 'grant-paper', { id: paperId, expectedRev: 1, enabled: true });
      await send('activity.setWorkspaceTeaching', 'grant-attempt', { id: attemptId, expectedRev: 1, enabled: true });
      await expect(iqdb.author({ ...target, mistakeItemId: 'q2', requestId: 'man266-correct-item' }))
        .rejects.toMatchObject({ status: 404 });
      expect(authorQuestions).toHaveBeenCalledTimes(2);
      const authored = await iqdb.author({ ...target, requestId: 'man266-specific-mistake' });
      expect(authorQuestions.mock.calls[2]?.[0]).toMatchObject({
        mistakes: [expect.objectContaining({ attemptId, itemId: 'q1', questionPrompt: wrongPrompt })],
      });
      expect(authored.questions).toMatchObject([{ verificationStatus: 'unverified_ai', verification: { summary } }]);
      const questionId = authored.questions[0]!.id;
      expect((await iqdb.questions()).questions).toContainEqual(expect.objectContaining({
        id: questionId, verificationStatus: 'unverified_ai', verificationSummary: summary,
      }));

      await send('activity.setWorkspaceTeaching', 'withdraw-paper', { id: paperId, expectedRev: 2, enabled: false });
      await expect(iqdb.author({ ...target, requestId: 'man266-paper-revoked' })).rejects.toMatchObject({ status: 404 });
      expect(authorQuestions).toHaveBeenCalledTimes(3);
    }, { postgres: false });
  },
);

it.each([8, 12])('MAN-307 编书保留全部 %i 个物理概念，微检验能按原题版开练', async count => {
  await withLearnerDatabase(studioLearner, async db => {
    const [content, activity] = await Promise.all([studioModule('content'), studioModule('activity')]);
    const hooks = createStudioCommandHooks();
    const host = studioHost(db);
    const conceptIds = Array.from({ length: count }, (_, i) => factId(stableId('man307', String(i))));
    const last = conceptIds.at(-1)!;
    await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
      for (const [i, id] of conceptIds.entries()) await seedConcept(tx, tick, id, `物理概念${i}`, ['学科：物理']);
      await seedConcept(tx, tick, C_TODAY, '无关概念');
    }));
    const workbook = openWorkbook(db, activity);
    const iqdb = openIqdb(db, false, workbook.issueBank, content, hooks, activity, undefined, {
      loadProvider: provider, savePaper: workbook.save,
      authorQuestions: async context => ({
        questions: [authoredQuestion(context as ConceptAuthoringContext)], usage: { model: 'man307', durationMs: 1 },
      }),
    });
    const createQuestion = async (conceptId: string) => {
      const result = await iqdb.author({ requestId: 'question-' + conceptId, conceptId, mode: 'concept_gap' });
      return result.questions[0]!.id;
    };
    const unrelated = await createQuestion(C_TODAY);
    const questionId = await createQuestion(last);
    const input = { mode: 'full', conceptIds } as const;
    const blocked = await host.snapshot(tx => loadAuthoringBasis(tx, {
      ...input, allowUnverifiedPractice: true,
    }, fact => fact.ref.id !== questionId));
    expect(blocked.context.candidateQuestions ?? []).toEqual([]);
    let captured: Parameters<typeof TextbookAuthorSkill.buildPrompt>[0]['context'] | undefined;
    const textbook = openTextbook(db, content, hooks, undefined, undefined, {
      loadProvider: provider,
      authorTextbook: async context => {
        captured = context;
        const check = { kind: 'check', heading: '检查', body: '该条件能够推出什么结论？', explanation: '先核对条件。' };
        const draft = TextbookAuthorSkill.parse({
          title: '电磁感应与动量', summary: '概念联结', sections: [
            { ...check, questionId }, { ...check, questionId: unrelated }, { ...check, questionId: stableId('invented') },
          ],
        }, '', { context, mode: input.mode });
        return { draft, usage: { model: 'man307', durationMs: 1 } };
      },
    });
    const generated = await textbook.generate({ ...input, requestId: 'man307-generate', conceptId: conceptIds[0] });
    expect(captured?.conceptIds).toEqual(conceptIds);
    expect(captured?.relatedConcepts?.map(c => c.id)).toEqual(expect.arrayContaining(conceptIds.slice(1)));
    expect(captured?.candidateQuestions).toEqual([{
      questionId, rev: 1, conceptIds: [last], prompt: expect.stringContaining('条件辨析题'),
    }]);
    expect(captured?.witnessFactIds).toContain(questionId);
    const page = await textbook.get({ learner: studioLearner, id: generated.id });
    if (page.kind !== 'textbook') throw new Error('未生成教材');
    expect(page.linkedConcepts.map(c => c.id).sort()).toEqual([...conceptIds].sort());
    const shelf = await textbook.list({ learner: studioLearner, shelf: true });
    expect(shelf.pages.find(p => p.id === page.id)).toMatchObject({
      linkedConceptCount: count, conceptIds: expect.arrayContaining(conceptIds),
      linkedConceptTitles: expect.arrayContaining(conceptIds.map((_, i) => `物理概念${i}`)),
    });
    const references = page.blocks.flatMap(b => b.body.kind === 'reference' ? [b.body] : []);
    expect(references).toMatchObject([{ role: 'question', target: { fact: { id: questionId, rev: 1 } } }]);
    const { id, rev } = references[0]!.target.fact;
    const watermark = await host.snapshot(tx => deletionWatermark(tx));
    const issued = await iqdb.papers({ requestId: 'man307-practice', sourceRef: { id, rev } }, watermark);
    const submitted = await workbook.submit(issued.id, { requestId: 'man307-answer', answers: { q1: '2' } });
    expect(submitted.attempts).toHaveLength(1);
    await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
      const source = { id: unrelated, rev: 1, accessEpoch: '0' };
      const target = { id: last, rev: 1, accessEpoch: '0' };
      await seedStudioFact(tx, tick, factId(stableId('man307-edge')), knowledgeEdgeType, {
        kind: 'targets_concept', from: { kind: 'question', sourceUse: source }, to: { kind: 'concept', sourceUse: target },
        sourceUses: [source, target], scope: '动量',
      }, ['storage', 'teaching']);
      await seedStudioFact(tx, tick, factId(stableId('man307-hold')), 'companion.memoryHold', {
        held: true, target: questionId, reason: '封存',
      }, ['storage', 'teaching']);
    }));
    const updated = await host.snapshot(tx => loadAuthoringBasis(tx, {
      ...input, allowUnverifiedPractice: true,
    }, () => true));
    expect(updated.context.candidateQuestions).toMatchObject([{ questionId: unrelated, conceptIds: [last] }]);
    await expect(textbook.generate({
      ...input, requestId: 'man307-missing', conceptIds: [last, stableId('missing')],
    })).rejects.toMatchObject({ status: 404 });
  }, { postgres: false });
}, 30_000);

it('MAN-307 合并主概念并去重后，超过十二个明确拒绝', () => {
  const conceptIds = Array.from({ length: 12 }, (_, i) => stableId('man307', String(i)));
  const request = { requestId: 'man307-limit', conceptIds };
  expect(parseTextbookGenerateRequest({ ...request, conceptId: conceptIds[0] }).allConceptIds).toEqual(conceptIds);
  expect(() => parseTextbookGenerateRequest({ ...request, conceptId: stableId('another') })).toThrow('最多选择 12');
});
