import { factId, type Db } from '@mangekyo/kernel/host-api';
import {
  conceptAsset, knowledgeEdge, seedStudioBatch, seedStudioFact, seedStudioFacts, simpleQuestionAsset,
} from '../../companion/test/fixtures/studio-pg.ts';
import { startStudioHttp } from '../../companion/test/fixtures/studio-http.ts';
import { openMemoryManagement } from '../../companion/memory-management.ts';
import { openRelationReview } from '../organizer-relations.ts';
import { openWorkbook } from '../../classroom-workbook/workbook.ts';
import { loadStudioTestModule, loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { stableId, studioLearner } from '../../core/identity.ts';

export async function contentCommands(db: Db, requestScope: string, purpose = 'teaching') {
  const content = await loadStudioTestModule('content');
  return { content, ...studioTestCommands(db, [content], requestScope, purpose) };
}

const grants = ['storage', 'teaching'];
const concept = (title: string) => conceptAsset(title, {
  blocks: [{ id: 'a', parentId: null, body: { kind: 'text', text: title } }],
});

export const seedConcepts = (db: Db, ids: readonly string[]) =>
  seedStudioFacts(db, ids.map(id => [id, 'content.asset', concept(id), grants]));

export async function seedLegacyQuestionEdge(
  db: Db, sendAs: ReturnType<typeof studioTestCommands>['sendAs'], conceptId: string, title: string,
) {
  const legacy = stableId('legacy-question');
  const question = { kind: 'question', title: '旧题', body: '1+2=?', answer: 'hidden_answer', rubric: 'hidden_rubric' };
  await seedStudioFacts(db, [
    [conceptId, 'content.asset', concept(title), grants],
    [legacy, 'activity.workspaceEntry', { ...question, basis: [] }, grants],
  ]);
  const edge = await sendAs('content.createKnowledgeEdge', 'legacy', {
    id: stableId('legacy-edge'), purpose: 'teaching',
    edge: knowledgeEdge('targets_concept', 'question', legacy, 'concept', conceptId, { scope: 'legacy' }),
  }, 'companion');
  return { legacy, edge };
}

export async function startGraphHttp(db: Db, scope: string, purpose = 'teaching') {
  const [activity, companion, content] = await loadStudioTestModules('activity', 'companion', 'content');
  const http = await startStudioHttp(db, {
    relationReview: openRelationReview(db, content), workbook: openWorkbook(db, activity),
    memoryManagement: openMemoryManagement(db, activity, companion),
  });
  return { ...http, ...studioTestCommands(db, [content], scope, purpose) };
}

export async function seedRelatedEdge(
  db: Db, sendAs: ReturnType<typeof studioTestCommands>['sendAs'], key: string,
) {
  const sourceUses = [0, 1, 2].map(n => ({ id: stableId('concept', key, String(n)), rev: 1, accessEpoch: '0' }));
  await seedConcepts(db, sourceUses.map(s => s.id));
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
  const asset = simpleQuestionAsset(id(600), '1 + 1');
  asset.blocks.push({ id: 'answer', parentId: null, body: { kind: 'text', text: '2' } });
  await send('content.saveQuestion', 'question', { id: id(600), purpose: 'storage', asset });
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
    const concepts = Array.from({ length: 513 }, (_, i) => ({ id: id(i + 1), data: concept(id(i + 1)) }));
    await seedStudioBatch(tx, tick, 'content.asset', [
      ...concepts, { id: id(601), data: simpleQuestionAsset(id(601)) },
    ], grants);
    const edges = Array.from({ length: 1025 }, (_, i) => {
      const refs = i === 0 ? [600, 513, 2] : [601, 1 + (i % 512)];
      const sourceUses = refs.map(n => ({ id: id(n), rev: 1, accessEpoch: '0' }));
      const data = {
        scope: String(i), kind: 'targets_concept', sourceUses,
        from: { kind: 'question', sourceUse: sourceUses[0] }, to: { kind: 'concept', sourceUse: sourceUses[1] },
      };
      return { id: id(1000 + i), data };
    });
    await seedStudioBatch(tx, tick, 'content.knowledgeEdge', edges, grants);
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
      seedStudioFact(tx, tick, id(key), type, value, grants);
    await seed('material', 'activity.textMaterial', { title, text: title });
    await seed('intake', 'activity.intakeDocument', { title, materialId, purposePreset: 'learning' });
    const item = { id: 'item', kind: 'exact', prompt: '1+1', answers: ['2'], selfCheck: false, conceptIds: [concept] };
    await seed('paper', 'activity.workbookPaper', {
      title, materialId, savedAt: new Date().toISOString(), questions: [item],
    });
    for (const kind of ['concept', 'archetype']) await seed(kind, 'content.asset', {
      kind, title: kind, blocks: [{ id: 'a', parentId: null, body: { kind: 'text', text: kind } }],
    });
    await seed('original', 'content.asset', {
      ...simpleQuestionAsset('original'), basis: [{ id: paper, rev: 1, epoch: '0', type: 'activity.workbookPaper' }],
    });
    await seed('variant', 'content.asset', simpleQuestionAsset('variant'));
    const instance = knowledgeEdge('instance_of', 'question', id('original'), 'archetype', id('archetype'));
    await seed(instance.kind, 'content.knowledgeEdge', instance);
    const variant = { familyId: 'math', preserved: ['sum'], changed: ['input'], spoilsNext: 'former' };
    await seed('variant_of', 'content.knowledgeEdge',
      knowledgeEdge('variant_of', 'question', id('variant'), 'question', id('original'), { variant }));
    const related = knowledgeEdge('related_to', 'concept', concept, 'archetype', id('archetype'));
    related.sourceUses.push({ id: id('intake'), rev: 1, accessEpoch: '0' });
    await seed(related.kind, 'content.knowledgeEdge', related);
  }));
  return { id, materialId, title, concept, paper };
}

export async function seedMotifSources(db: Db) {
  const key = (name: string) => factId(stableId('motif', name));
  const disciplines = ['A', 'B'];
  const motifBridge = { disciplines, sharedSkeleton: 's', analogyBreakdown: 'b' };
  for (const discipline of disciplines) {
    const source = { id: key('raw' + discipline), rev: 1, epoch: '0', type: 'activity.textMaterial' };
    const asset = conceptAsset(discipline, { discipline, basis: [source] });
    await seedStudioFacts(db, [
      [source.id, source.type, { title: 'raw' + discipline, text: discipline }, grants],
      [key(discipline), 'content.asset', asset, grants],
    ]);
  }
  const bridge = knowledgeEdge('shares_motif', 'concept', key('A'), 'concept', key('B'), { motifBridge });
  await seedStudioFacts(db, [[key('bridge'), 'content.knowledgeEdge', bridge, grants]]);
  return async (side: string, author = 'learner') => {
    const note = key(author + side);
    const edge = knowledgeEdge('explains', 'note', note, 'concept', key(side));
    await seedStudioFacts(db, [
      [note, 'activity.organizerNote', { title: side, markdown: side, source: null }, grants, { author }],
      [key('edge' + note), 'content.knowledgeEdge', edge, grants],
    ]);
    return note;
  };
}
