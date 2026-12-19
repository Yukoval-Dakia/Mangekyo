import { factId, type Db, type Revision } from '@mangekyo/kernel/host-api';
import { locateQuoteInBlocks } from '@mangekyo/module-capture/views/passage-location';
import { openWorkspaceAccess } from '../../companion/workspace-access.ts';
import { startStudioHttp, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import { seedStudioFact, simpleQuestionAsset } from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { stableId, studioLearner } from '../../core/identity.ts';
import { createBusSurfaceRoutePack, encodePassageRef, passagePayloadFromProjection } from '../bus-surface.ts';

export const id = (key: string) => factId(stableId('man119', key));
export const scope = { learner: studioLearner };
export const endpoint = (kind: string, key: string, blockId?: string) => ({
  kind, sourceUse: { id: id(key), rev: 1, accessEpoch: '0' }, ...(blockId ? { blockId } : {}),
});
export const edge = (kind: string, from: ReturnType<typeof endpoint>, to: ReturnType<typeof endpoint>) =>
  ({ kind, from, to, scope: '运动', sourceUses: [from.sourceUse, to.sourceUse] });
export const concept = endpoint('concept', 'speed');
export const text = '速度是位移对时间的变化率。';
export const block = (id: string, text: string) => ({ id, parentId: null, body: { kind: 'text', text } });
export const teaching = ['storage', 'teaching'];
export const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
export const tiers = ['save_only', 'turn_only', 'ephemeral_24h'];

export async function seed(db: Db) {
  await db.tx(scope, tx => tx.withLearnerWrite(async tick => {
    const put = (key: string, type: string, data: object) => seedStudioFact(tx, tick, id(key), type, data, teaching);
    await put('speed', 'content.asset', { kind: 'concept', title: '速度', blocks: [] });
    await put('external', 'capture.source', { kind: 'external', connectorId: 'missing', sourceSelectionId: id('missing') });
    for (const key of ['book', 'old', 'weak', ...tiers]) {
      await put(key, 'content.textbookPage', {
        title: key === 'book' ? '运动' : '速度笔记',
        blocks: [block('b', key === 'book' ? '匀速运动' : text), block('other', text)],
        ...(tiers.includes(key) ? { purposePreset: key } : {}),
      });
      await put('edge-' + key, 'content.knowledgeEdge', {
        ...edge('explains', endpoint('chapter', key, 'b'), concept), ...(key === 'weak' ? { confidence: 0.1 } : {}),
      });
    }
  }));
}

export async function note(
  db: Db, key: string, noteText: string, days = 40, source = 'old', blockId = 'b',
  extra = {}, author = 'learner',
) {
  const createdAt = daysAgo(days);
  const projection = locateQuoteInBlocks([{ id: blockId, text }], { blockId, quote: text })!;
  const ref = encodePassageRef(passagePayloadFromProjection(id(source), 1 as Revision, projection));
  await db.tx(scope, tx => tx.withLearnerWrite(tick => seedStudioFact(tx, tick, id(key), 'activity.passageAnnotation', {
    annotationId: id(key), sourceId: id(source), kind: 'note', requestId: key, createdAt, updatedAt: createdAt,
    note: noteText, ref, rev: 1, anchor: { blockId }, basis: [{ id: id(source), rev: 1, epoch: '0' }], ...extra,
  }, teaching, { author })));
}

export type AmbientResponseBody = {
  ambientBacklinks: { ref: string; ageDays: number; relationLabel: string; excerpt: string }[];
  ambientPassage?: { quote: string; href: string };
};

export async function openAmbientBacklinks(db: Db) {
  await seed(db);
  const http = await startStudioHttp(db, { routePacks: [createBusSurfaceRoutePack(db)] });
  return {
    api: studioJsonApi<AmbientResponseBody>(http.origin, { strict: true }),
    close: http.close,
  };
}

export async function openNoteAccess(db: Db, commandScope: string) {
  const [activity, content, capture, plan] = await loadStudioTestModules('activity', 'content', 'capture', 'plan');
  const { send } = studioTestCommands(db, [activity], commandScope, 'storage');
  const access = openWorkspaceAccess(db, activity, content, capture, plan);
  return { send, access };
}

export async function openActivityCommands(db: Db, commandScope: string) {
  const [activity] = await loadStudioTestModules('activity');
  const { send } = studioTestCommands(db, [activity], commandScope, 'storage');
  return { send, activity };
}

export async function seedPrerequisiteGraph(db: Db) {
  const prior = endpoint('concept', 'prior');
  const dependency = edge('prereq_of', prior, concept);
  await db.tx(scope, tx => tx.withLearnerWrite(async tick => {
    const put = (key: string, type: string, data: object) => seedStudioFact(tx, tick, id(key), type, data, teaching);
    await put('prior', 'content.asset', { kind: 'concept', title: '位移', blocks: [] });
    await put('question', 'content.asset', simpleQuestionAsset('计算位移'));
    await put('proof', 'content.knowledgeEdgeEvidence', { method: 'independent_check', edge: dependency });
    await put('dependency', 'content.knowledgeEdge', { ...dependency, verification: endpoint('concept', 'proof').sourceUse });
    await put('targets', 'content.knowledgeEdge', edge('targets_concept', endpoint('question', 'question'), prior));
  }));
}

export function passageRef(sourceKey: string, blockId: string, quote: string) {
  const projection = locateQuoteInBlocks([{ id: blockId, text }], { blockId, quote })!;
  return encodePassageRef(passagePayloadFromProjection(id(sourceKey), 1 as Revision, projection));
}
