import { factId, type Db } from '@mangekyo/kernel/host-api';
import {
  seedStudioBatch, seedStudioFact, simpleQuestionAsset,
} from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModule, studioTestCommands } from '../../companion/test/modules.ts';
import { stableId, studioLearner } from '../../core/identity.ts';

export async function contentCommands(db: Db, requestScope: string, purpose = 'teaching') {
  const content = await loadStudioTestModule('content');
  return { content, ...studioTestCommands(db, [content], requestScope, purpose) };
}

export async function seedConcepts(db: Db, conceptIds: readonly string[]) {
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
    for (const id of conceptIds) {
      const blocks = [{ id: 'a', parentId: null, body: { kind: 'text', text: id } }];
      await seedStudioFact(tx, tick, id, 'content.asset', { kind: 'concept', title: id, blocks }, ['storage', 'teaching']);
    }
  }));
}

export async function seedLegacyQuestionEdge(
  db: Db, sendAs: ReturnType<typeof studioTestCommands>['sendAs'], conceptId: string, title: string,
) {
  const seed = (key: string, type: string, value: unknown) => db.tx({ learner: studioLearner }, tx =>
    tx.withLearnerWrite(tick => seedStudioFact(tx, tick, key, type, value, ['storage', 'teaching'])));
  await seed(conceptId, 'content.asset', {
    kind: 'concept', title, blocks: [{ id: 'a', parentId: null, body: { kind: 'text', text: title } }],
  });
  const legacy = stableId('legacy-question');
  await seed(legacy, 'activity.workspaceEntry', {
    kind: 'question', title: '旧题', body: '1+2=?', answer: 'hidden_answer', rubric: 'hidden_rubric', basis: [],
  });
  const sourceUses = [legacy, conceptId].map(id => ({ id, rev: 1, accessEpoch: '0' }));
  const edge = await sendAs('content.createKnowledgeEdge', 'legacy', {
    id: stableId('legacy-edge'), purpose: 'teaching', edge: {
      kind: 'targets_concept', scope: 'legacy', sourceUses,
      from: { kind: 'question', sourceUse: sourceUses[0] }, to: { kind: 'concept', sourceUse: sourceUses[1] },
    },
  }, 'companion');
  return { legacy, edge };
}

export async function seedRelatedEdge(
  db: Db, sendAs: ReturnType<typeof studioTestCommands>['sendAs'], key: string,
) {
  const sourceUses = [0, 1, 2].map(n => ({ id: stableId('concept', key, String(n)), rev: 1, accessEpoch: '0' }));
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
    for (const { id } of sourceUses) await seedStudioFact(tx, tick, id, 'content.asset', {
      kind: 'concept', title: id, blocks: [{ id: 'a', parentId: null, body: { kind: 'text', text: id } }],
    }, ['storage', 'teaching']);
  }));
  const { proposals: [proposalId] } = await sendAs('content.createKnowledgeEdge', key, {
    id: stableId('edge', key), purpose: 'teaching', edge: {
      kind: 'related_to', scope: key, sourceUses,
      from: { kind: 'concept', sourceUse: sourceUses[0] }, to: { kind: 'concept', sourceUse: sourceUses[1] },
    },
  }, 'companion');
  return { sourceUses, proposalId: proposalId! };
}

export async function seedTailGrantGraph(
  db: Db, send: ReturnType<typeof studioTestCommands>['send'], id: (n: number) => string,
) {
  await send('content.saveQuestion', 'question', { id: id(600), purpose: 'storage', asset: simpleQuestionAsset(id(600)) });
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
    const purpose = ['storage', 'teaching'];
    const concepts = Array.from({ length: 513 }, (_, i) => {
      const title = id(i + 1);
      const blocks = [{ id: 'a', parentId: null, body: { kind: 'text', text: title } }];
      return { id: title, data: { kind: 'concept', title, blocks } };
    });
    await seedStudioBatch(tx, tick, 'content.asset', [
      ...concepts, { id: id(601), data: simpleQuestionAsset(id(601)) },
    ], purpose);
    const edges = Array.from({ length: 1025 }, (_, i) => {
      const refs = i === 0 ? [600, 513, 2] : [601, 1 + (i % 512)];
      const sourceUses = refs.map(n => ({ id: id(n), rev: 1, accessEpoch: '0' }));
      const data = {
        scope: String(i), kind: 'targets_concept', sourceUses,
        from: { kind: 'question', sourceUse: sourceUses[0] }, to: { kind: 'concept', sourceUse: sourceUses[1] },
      };
      return { id: id(1000 + i), data };
    });
    await seedStudioBatch(tx, tick, 'content.knowledgeEdge', edges, purpose);
  }));
}

export async function seedPaperMaterialGraph(db: Db) {
  const id = (key: string) => factId(stableId('paper-material', key));
  const materialId = id('material');
  const title = 'confidential-paper-title';
  const concept = id('concept');
  const paper = id('paper');
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
    const seed = (key: string, type: string, value: unknown) =>
      seedStudioFact(tx, tick, id(key), type, value, ['storage', 'teaching']);
    await seed('material', 'activity.textMaterial', { title, text: title });
    await seed('intake', 'activity.intakeDocument', { title, materialId, purposePreset: 'learning' });
    await seed('paper', 'activity.workbookPaper', {
      title, materialId, savedAt: new Date().toISOString(),
      questions: [{ id: 'item', kind: 'exact', prompt: '1+1', answers: ['2'], selfCheck: false, conceptIds: [concept] }],
    });
    for (const kind of ['concept', 'archetype']) await seed(kind, 'content.asset', {
      kind, title: kind, blocks: [{ id: 'a', parentId: null, body: { kind: 'text', text: kind } }],
    });
    await seed('original', 'content.asset', {
      ...simpleQuestionAsset('original'), basis: [{ id: paper, rev: 1, epoch: '0', type: 'activity.workbookPaper' }],
    });
    await seed('variant', 'content.asset', simpleQuestionAsset('variant'));
    const edge = (kind: string, keys: string[], from: string, to: string, extra = {}) => {
      const sourceUses = keys.map(key => ({ id: id(key), rev: 1, accessEpoch: '0' }));
      return seed(kind, 'content.knowledgeEdge', {
        scope: 'test', kind, sourceUses, ...extra, from: { kind: from, sourceUse: sourceUses[0] },
        to: { kind: to, sourceUse: sourceUses[1] },
      });
    };
    await edge('instance_of', ['original', 'archetype'], 'question', 'archetype');
    await edge('variant_of', ['variant', 'original'], 'question', 'question', {
      variant: { familyId: 'math', preserved: ['sum'], changed: ['input'], spoilsNext: 'former' },
    });
    await edge('related_to', ['concept', 'archetype', 'intake'], 'concept', 'archetype');
  }));
  return { id, materialId, title, concept, paper };
}
