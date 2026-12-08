import { describe, expect, it } from 'vitest';
import { factId, type DbTransaction, type FactId, type Tick } from '../../../../kernel/src/host-api.ts';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { assetType } from '../../../../modules/content/views/asset-contract.ts';
import { knowledgeEdgeType } from '../../../../modules/content/views/knowledge-edge.ts';
import type { ConceptAuthoringContext } from '../../../../modules/learner/views/authoring-basis.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { stableId, studioHost, studioLearner, studioModule } from '../../core/identity.ts';
import { mockProviderSettings } from '../../companion/test/fixtures/studio-config.ts';
import { seedStudioFact } from '../../companion/test/fixtures/studio-pg.ts';
import { openIqdb } from '../iqdb.ts';
import { openTextbook } from '../textbook.ts';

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

async function seedConcept(tx: DbTransaction, tick: Tick, id: FactId, title: string) {
  await seedStudioFact(tx, tick, id, assetType, {
    kind: 'concept', title,
    blocks: [{ id: 'summary', parentId: null, body: { kind: 'text', text: `${title}的条件、结论与典型边界。` } }],
  }, ['storage', 'teaching']);
}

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
