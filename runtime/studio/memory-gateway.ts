import { createHash } from 'node:crypto';
import type { Db, FactSnapshot, ReadTransaction } from '../../kernel/src/host-api.ts';
import { recordLocalRead } from '../../kernel/src/work/effects.ts';
import { recallStudyCandidates } from '../../executors/memory-engine/retrieve.ts';
import { withOptionalQueryEmbedding } from '../../executors/memory-engine/embedding-client.ts';
import { type StudioMemoryScope } from '../../modules/activity/current-object-basis.ts';
import { readLearningOverview } from '../../modules/activity/learning-overview.ts';
import { isSourceFactId, sourceReference } from '../../modules/activity/source-values.ts';
import { workbookAttempt, workbookAttemptType } from '../../modules/activity/workbook-values.ts';
import {
  collectMemoryGatewayRecall,
  recallPacket,
  recallRegions,
  type MemoryIntent,
  type RegionPage,
} from '../../modules/companion/memory-gateway-host.ts';
import { retrieveStudioContext } from '../../modules/companion/studio-retrieval.ts';
import { learnerPreferenceType } from '../../modules/learner/preference-values.ts';
import { memoryGraphNeighbors, projectLearnerModelFlowSignals } from '../../modules/learner/record-flow.ts';
import { openObjectiveCitations } from '../../modules/companion/belief-studio-host.ts';
import { openHypothesisObject } from './hypothesis-object.ts';
import { purpose, purposeReader, slotType, studioHost, studioLearner, toWitness } from './identity.ts';
import { currentMemoryClaims, openClaimEvidence, readClaimValue } from './memory-claims.ts';
import { checkStudioNotionFact } from './notion.ts';
import { textSlice } from './reading.ts';
import { loadAuthorizedRecordFlowSnapshot } from './record-flow.ts';
import { openUnderstandingCitations } from './research-understanding.ts';
import { graphStudioEngine, resolveSource, type WorkspaceSourceRecipient } from './source-read.ts';

export type MemoryScope = StudioMemoryScope;
export { memoryScopeForObject } from '../../modules/activity/current-object-basis.ts';
export const studioRetrieval = (tx: ReadTransaction, maySend: WorkspaceSourceRecipient | 'learner') => ({
  reader: purposeReader(tx, maySend === 'learner' ? () => true : maySend), checkRecipient: (fact: FactSnapshot) => checkStudioNotionFact(tx, fact, purpose, maySend),
  openEdge: async (id: string) => (await graphStudioEngine.openKnowledgeEdge(tx, id, maySend === 'learner' ? { recipient: 'learner' } : { recipient: 'workspace', maySend }))?.opened.map(([fact, mode]) => toWitness(fact, mode)),
  openCitations: (refs: Parameters<typeof openUnderstandingCitations>[1]) => openUnderstandingCitations(tx, refs, purpose, maySend === 'learner' ? () => true : maySend),
  openObject: (data: Parameters<typeof openHypothesisObject>[1]) => openHypothesisObject(tx, data, maySend === 'learner' ? () => true : maySend),
  openSource: (id: string, track: (fact: FactSnapshot) => void) => resolveSource(tx, id, maySend === 'learner' ? { recipient: 'learner', track } : { recipient: 'workspace', maySend, track }, 'following'),
});

export async function readMemoryGateway(options: {
  db: Db; owner: { kind: 'session' | 'derivation'; id: string; step: string }; scope: MemoryScope;
  intent: MemoryIntent; maxBytes: number; expand?: RegionPage; maySend: WorkspaceSourceRecipient;
  authorize: (tx: ReadTransaction) => Promise<void>; ownTurn?: string; query?: string; beliefTools?: boolean; scene?: 'companion_turn' | 'classroom_prep'; retrievalQuery?: string; retrievalAnchors?: readonly string[];
}) {
  const { db, owner, scope, intent, maxBytes, expand, maySend, authorize, ownTurn, query } = options;
  const host = studioHost(db), regions = recallRegions(intent, maxBytes, expand);
  const queryOpts = { ...(options.beliefTools ? { beliefTools: true } : {}), ...(ownTurn ? { ownTurn } : {}), ...(query ? { query } : {}) };
  const automatic = !expand && intent === 'tutoring';
  const access = { recipient: 'workspace' as const, maySend };
  const collect = async (tx: ReadTransaction) => {
    const collected = await collectMemoryGatewayRecall(tx, scope, new Date().toISOString(), regions, { management: intent === 'management', ...queryOpts,
      ...(automatic ? { retrieval: options.scene ?? 'companion_turn', retrievalQuery: options.retrievalQuery ?? '', retrievalAnchors: options.retrievalAnchors ?? [] } : {}) }, {
      purpose, slotType, learnerPreferenceType, workbookAttemptType, isSourceFactId,
      retrieve: (inner, input, hard, now, held) => retrieveStudioContext(inner, input, studioRetrieval(inner, maySend), withOptionalQueryEmbedding(recallStudyCandidates), hard, now, held),
      parseWorkbookAttempt: workbookAttempt,
      answerSlotRef: (fact, itemId) => sourceReference(fact, { kind: 'answer-slot', itemId, slotId: 'answer' }),
      textSlice,
      makeReader: inner => purposeReader(inner, maySend),
      toWitness: (fact: FactSnapshot) => toWitness(fact, 'following'),
      maySend,
      readOverview: inner => readLearningOverview(inner, { callerPurpose: purpose, maySend: (_p, fact) => maySend(fact) }) as never,
      readLearnerSignals: async (inner, focusIds) => {
        const { snap, snapshots } = await loadAuthorizedRecordFlowSnapshot(inner, { purpose, maySend });
        return { snapshots, neighbors: id => memoryGraphNeighbors(snap, id), signals: automatic ? [] : projectLearnerModelFlowSignals(focusIds, snap) };
      },
      openGraphEdge: async (inner, id) => (await graphStudioEngine.openKnowledgeEdge(inner, id, access))?.opened.map(([fact, mode]) => toWitness(fact, mode)),
      currentClaims: currentMemoryClaims,
      readClaimValue,
      openClaimEvidence: (inner, evidence, excerpt, start, legacy) => openClaimEvidence(inner, evidence as never, excerpt, start, legacy) as never,
      openObjectiveCitations: (inner, refs) => openObjectiveCitations(inner, refs, purpose, maySend),
      openHypothesisObject: (inner, data) => openHypothesisObject(inner, data, maySend),
      openUnderstandingCitations: (inner, refs) => openUnderstandingCitations(inner, refs, purpose, maySend),
      resolveSource: (inner, ref, mode, track) =>
        resolveSource(inner, ref, { recipient: 'workspace', maySend, ...(track ? { track } : {}) }, mode),
    });
    return recallPacket(intent, regions, collected.results, automatic ? Math.min(3200, maxBytes) : maxBytes,
      text => createHash('sha256').update(text).digest('hex'), expand, collected.omissions, automatic);
  };
  let recall: Awaited<ReturnType<typeof collect>> | undefined;
  const receipt = await recordLocalRead(db, {
    learner: studioLearner, ownerKind: owner.kind, ownerId: owner.id, stepKey: owner.step, label: 'local:learning-memory',
    input: { purpose, intent, maxBytes, scope, ...queryOpts, ...(options.scene ? { scene: options.scene, anchors: options.retrievalAnchors ?? [] } : {}), ...(expand ? { expand } : {}) },
  }, async tx => {
    recall = await collect(tx);
    return JSON.stringify(recall.audit);
  }, authorize);
  recall ??= await host.snapshot(async tx => {
    await authorize(tx);
    return collect(tx);
  });
  return JSON.stringify(recall.audit) === receipt ? recall : undefined;
}
