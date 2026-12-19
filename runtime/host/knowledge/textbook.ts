import { propose_revision } from '../core/propose-revision.ts';
import type { ExampleContrasts } from '@mangekyo/presentation-runtime/worked-example';
import type { CuriosityEchoCandidate } from '@mangekyo/module-learner/views/curiosity-isolation';
import { readCuriosity } from './curiosity.ts';
import { busFactReader } from '../core/read-support.ts';
import { readShadowEvidence } from './shadow-observations.ts';
import type { ProviderSettings } from '@mangekyo/executor-llm-transport/settings';
import type { PythonDeriverHost } from '@mangekyo/python-deriver';
import { pythonAttemptsLimit } from '@mangekyo/teaching/agent-tools';
import { researchRepresentationWithModel } from '@mangekyo/teaching/skills/faculty-representation-research-skill';
import {
  assistTextbookBlockWithModel, authorTextbookWithModel, textbookFailureMessage,
} from '@mangekyo/teaching/skills/textbook-author-skill';
import { learningToolError, type ToolErrorCode, type ToolNext } from '@mangekyo/teaching/tool-error';
import { openLearningLimit, type WorkspaceWriteReceipt } from '@mangekyo/teaching/workspace-tools';
import { canonicalJsonString, matchKernelError } from '@mangekyo/kernel';
import {
  classifyKernelError, commandId, createCommandReadContext, factId, FactReadDeniedError, isFactReadDenied, isFactUnavailable,
  isKernelErrorKind, learnerId, listFactIds, listLiveFactRows, mapKernelError, readAvailable, readFactRevHistory,
  isUneditedCompanionDraft, readCommandProposals, readRecordedCommand, snapshotFactReaders, stableId, workerStorage,
  type BusWitness, type CommandHooks, type CommandId, type CommandReceipt, type Db, type DbTransaction, type ExternalSourceCheck,
  type FactId, type FactSnapshot, type Json, type LearnerId, type LoadedModule, type ReadContext,
  type ReadTransaction, type Revision, type Tick,
} from '@mangekyo/kernel/host-api';
import { organizerNote, organizerNoteType, projectLegacyTextbookNote as legacyView } from '@mangekyo/module-activity/views/organizer-note';
import { parseLearningReference, sourceReference } from '@mangekyo/module-activity/views/source-values';
import {
  bindPulseReader, isTextbookPulseUnavailable, parseTextbookPulseClaim, projectTextbookPulse, reopenPulseWitnesses,
  textbookPulseClaimMatches, textbookPulseKnowledgeEdges,
} from '@mangekyo/module-activity/views/textbook-pulse-evidence';
import { readMisconceptions } from './misconceptions.ts';
import { stripMkxToFallback } from '@mangekyo/presentation-runtime/mkx';
import { assetType } from '@mangekyo/module-content/views/asset-contract';
import {
  createKnowledgeEdgeCommand, knowledgeEdgeType, parseEdgeWrite, withdrawKnowledgeEdgeCommand,
} from '@mangekyo/module-content/views/knowledge-edge';
import { normalizeKnowledgeName, openKnowledgeName } from '@mangekyo/module-content/views/knowledge-entity';
import { compact, editSequence, hasPurpose, key, pageId, revision, sourceUseOf } from '@mangekyo/module-content/views/parse';
import { textbookConceptLimit } from '@mangekyo/module-content/views/textbook-authoring';
import { authorBook, prepareBook, publishBook } from './textbook-publishing.ts';
import {
  applyClassroomDistillPatch, distillClassroomBlocks, type ClassroomDistillCandidate,
} from '@mangekyo/module-content/views/textbook-classroom-patch';
import {
  defaultTextbookBlockIds, filterRebasedPreviewItems, previewTextbookProposal, rebaseTextbookProposal, textbookPositionAnchors,
  parseSavePage, parseTextbookRevision, previewTextbookRevision, selectTextbookEdits, type TextbookEdit, type TextbookRevision,
} from '@mangekyo/module-content/views/textbook-edits';
import {
  extractBlockSummaryText, projectElasticTextbook, stickyTextbookBlocks,
  type ElasticMasteryConceptInput, type ElasticTextbookProjection,
} from '@mangekyo/module-content/views/textbook-elastic';
import {
  chapterConceptPair, isTextbookLinkKind, readTextbookBlockConcepts,
} from '@mangekyo/module-content/views/textbook-mastery-pulse';
import {
  checkTextbookBasis, openTextbookBlock, parseTextbookBasis, parseTextbookPage, textbookPageFrom, textbookPageType,
} from '@mangekyo/module-content/views/textbook-page';
import {
  accessPurpose, checkBodyReference, creationPurposes, pageView, parseProposalBlockSelection,
  projectTextbookProposalView, TextbookReferenceScopeError, textbookShelfPage,
  textbookWriteReceipt as writeReceipt, type TextbookPageView, type TextbookSummary, type TextbookWriteReceipt,
} from '@mangekyo/module-content/views/textbook-view';
import { readThoughtPinsByConcept, thoughtPinPurpose, type ThoughtPinNoteSnapshot } from '@mangekyo/module-content/views/thought-pin';
import {
  findTextbookPreviewFailure, findUnopenedTextbookLink, violatesTextbookBlockAnchor,
} from '@mangekyo/module-content/views/workspace-slice';
import type { ConceptAuthoringContext } from '@mangekyo/module-learner/views/authoring-basis';
import { projectTextbookShelf, recordFlowAttempts } from '@mangekyo/module-learner/views/record-flow';
import { clip, str, type CanonicalMasteryState } from '@mangekyo/module-learner/views/mastery';
import {
  collectMinefieldConceptIds, deterministicMinefieldCreatedAt, pickMinefieldText, projectTextbookMinefield,
  type MinefieldThoughtPin, type TextbookMinefieldPayload,
} from '@mangekyo/module-plan/views/textbook-minefield';
import { selectTransitionPrimer, type TransitionPrimer, type TransitionPrimerConcept } from '@mangekyo/module-plan/views/transfer-bridge';
import { interrogateSource } from './source-interrogation.ts';
import { openReceiptSource } from '../core/capture-receipt.ts';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import type { WorkspaceWitness } from '../core/context.ts';
import {
  authoringTransport, clientRequest, isRequestError, RequestError, requestError, rethrowEndpointError, runAuthorizedModelRoute,
  runConfirmedEndpointEffect, type ProviderResolution,
} from '../core/endpoint-kit.ts';
import { checkStudioExternalFact, confirmExternalSourceRead } from '../core/external-source-host.ts';
import {
  fieldError, parseField, parseRequest, purpose as teaching, purposeReader, studioHost, studioLearner, studioModule,
} from '../core/identity.ts';
import { authoringWitnesses, loadAuthorizedRecordFlowSnapshot, loadRecordFlowSnapshot } from '../core/record-flow.ts';
import { findTextbookEditReceipt } from '@mangekyo/module-content/views/textbook-receipt';
import { readSavedWorkbookAssessment } from '../core/workbook-assessment-read.ts';
import { studioWorkbookSourceResolver } from './posttest-reads.ts';
import { readCurrentQuestionVerification } from './iqdb.ts';
import { assembleTeachingContext, loadAuthoringBasis } from './learner-context.ts';
import { masteryEvaluator } from './mastery-evaluator.ts';
import { resolveSource, type WorkspaceSourceRecipient } from './source-read.ts';
import { readDogEars } from './textbook-dog-ears.ts';
import { readReflectionPins } from './textbook-reflections.ts';
import { readElasticSediments } from './textbook-sediments.ts';
import { openStrategicAlignment } from './strategic-alignment.ts';
import { signClassroomUndo, textbookUndoToken, undoClassroomPatch, undoTextbookReceipt } from '../core/decisions.ts';

export type { TextbookMinefieldPayload };

export class TextbookConflictError extends Error {
  readonly previousReceipt?: CommandReceipt;
  constructor(
    readonly code: 'REVISION_CONFLICT' | 'REQUEST_ID_CONFLICT' | 'CLIENT_EDIT_SEQ_CONFLICT',
    readonly current: TextbookPageView, readonly originalEdit: TextbookRevision,
    readonly requestId: string, previousReceipt?: CommandReceipt,
  ) {
    super('教材已在别处更新，原编辑已保留，请核对当前版本。');
    this.name = 'TextbookConflictError';
    if (previousReceipt !== undefined) this.previousReceipt = previousReceipt;
  }
  toJSON() {
    const { message: error, code, current, originalEdit, requestId, previousReceipt } = this;
    return { error, code, current, originalEdit, requestId, ...compact({ previousReceipt }) };
  }
}

type TextbookWriteHttpError = { readonly status: 400 | 403 | 404 | 409; readonly message: string };
const CONFLICT_MSG_RE = /^(教材差异的目标已变更|教材差异的位置已变更|教材块自采纳后已变更|教材块位置自采纳后已变更)/;
const staleConflict = (): TextbookWriteHttpError => ({ status: 409, message: '教材或提议已变更，请刷新。' });

function classifyTextbookWriteError(error: unknown): TextbookWriteHttpError | null {
  return matchKernelError<TextbookWriteHttpError | null>(error, {
    duplicate_command: () => ({ status: 409, message: '编辑内容和上次不同，请刷新后重试。' }),
    already_exists: () => ({ status: 409, message: '教材标识已经存在。' }),
    not_found: () => ({ status: 404, message: '找不到要编辑的教材或引用。' }),
    denied: () => ({ status: 403, message: '当前用途不能读取或引用这份内容。' }),
    retracted: () => ({ status: 409, message: '这份教材已经撤回。' }),
    purpose_write_denied: () => ({ status: 403, message: '当前用途不能编辑这份教材。' }),
    proposal_not_found: () => ({ status: 404, message: '找不到教材提议。' }),
    proposal_decided: staleConflict,
    revision_conflict: staleConflict,
    otherwise: ({ cause }) => {
      if (!(cause instanceof Error)) return null;
      if (cause.message === '教材依据已变更。') return { status: 403, message: '教材来源已变更。' };
      if (cause.message === '找不到可撤回的教材变更。') return { status: 404, message: cause.message };
      if (cause.message === 'Only an unedited companion draft can be revised') return staleConflict();
      if (CONFLICT_MSG_RE.test(cause.message) || cause.message === '教材差异的依据已合入后续版本。')
        return { status: 409, message: cause.message };
      return /^(教材|请一并选择|引用|插入位置|来源)/.test(cause.message) ? { status: 400, message: cause.message } : null;
    },
  });
}

export type TextbookLinkedConcept = {
  readonly id: string; readonly title: string; readonly edgeId: string; readonly edgeRev: number;
  readonly blockId?: string; readonly summary?: string; readonly masteryState?: CanonicalMasteryState;
};
type TextbookShelfSummary = TextbookSummary & {
  readonly conceptIds?: readonly string[]; readonly linkedConceptTitles?: readonly string[]; readonly linkedConceptCount?: number;
};
type MasteryPulseView = { blocks?: readonly { blockId: string; concepts?: readonly ElasticMasteryConceptInput[] }[] };
type EdgeEndpointLike = { kind?: string; sourceUse?: { id?: string }; blockId?: string };
type EdgeShapeLike = { kind?: string; from?: EdgeEndpointLike; to?: EdgeEndpointLike } | null | undefined;
const STORAGE = 'storage';
const MASTERY_RANK: Readonly<Record<CanonicalMasteryState, number>> = { unknown: 0, steady: 1, decaying: 2, fragile: 3 };
const ownFact = (tx: ReadTransaction) => (fact: { ref: { learner: string } }) => fact.ref.learner === tx.learner;
const preferredPurpose = (purposes: readonly string[]): 'storage' | 'teaching' =>
  hasPurpose(purposes, teaching) ? teaching : STORAGE;
const extractConceptTitle = (value: Record<string, unknown>, fallback: string) =>
  str(value.title) || str(value.canonicalName) || fallback;
const extractConceptSummary = (value: Record<string, unknown>): string | undefined => {
  const blocks = (Array.isArray(value.blocks) ? value.blocks : []) as { body?: { kind?: string; text?: unknown; fallback?: unknown } }[];
  for (const block of blocks) {
    const body = block?.body;
    const text = body?.kind === 'mkx' ? body.fallback : body?.kind === 'text' ? body.text : undefined;
    if (typeof text === 'string' && text.trim()) return clip(stripMkxToFallback(text), 120) || undefined;
  }
  return typeof value.summary === 'string' ? clip(stripMkxToFallback(value.summary), 120) || undefined : undefined;
};
async function chapterEdges(tx: ReadTransaction, page: string, purpose: string, order: 'changed_desc' | 'id') {
  const rows = await listLiveFactRows(tx, { types: [knowledgeEdgeType], purpose, order });
  return rows.flatMap(({ id, data, currentRev }) => {
    const edge = data as EdgeShapeLike;
    const pair = chapterConceptPair(edge, page);
    const conceptId = pair?.concept.sourceUse?.id;
    return pair && conceptId ? [{ edgeId: id, edgeRev: currentRev, kind: edge?.kind, blockId: pair.chapter.blockId, conceptId }] : [];
  });
}
type SnapshotReader = ReturnType<ReturnType<typeof snapshotFactReaders>>;
type PageReadTarget = {
  readonly id: string; readonly rev: number; readonly accessEpoch: string; readonly purpose: readonly string[];
  readonly blocks: readonly { readonly id: string }[]; readonly archived?: boolean;
};
export type TextbookPulseHost = {
  readonly python: Pick<PythonDeriverHost, 'derive'>;
  readonly backtrace: (
    tx: ReadTransaction, read: { fact: SnapshotReader['fact'] }, facts: ReturnType<typeof snapshotFactReaders>,
  ) => Parameters<typeof projectTextbookPulse>[2];
};
const makePulseAccess = <R extends { preloadFollowing(ids: readonly FactId[]): Promise<void> }>(
  tx: ReadTransaction, purpose: string, read: R,
) => ({
  learner: tx.learner, purpose, recipient: tx.learner, read,
  isUnavailable: isTextbookPulseUnavailable, preloadFollowingEdges: (ids: readonly FactId[]) => read.preloadFollowing(ids),
});
export async function textbookMasteryPulse(tx: ReadTransaction, check: ExternalSourceCheck, page: PageReadTarget, host: TextbookPulseHost) {
  const [snapshot, own] = [snapshotFactReaders(tx), ownFact(tx)];
  const read = bindPulseReader(
    snapshot(teaching, own), async fact => { await checkStudioExternalFact(tx, fact, teaching, 'learner'); },
  ) as SnapshotReader;
  const access = {
    ...makePulseAccess(tx, teaching, read),
    reopenLegacyQuestion: async (pin: { id: string; rev: number }) => {
      const source = await resolveSource(tx, pin.id, { recipient: 'workspace', purpose: teaching, maySend: own });
      return source?.kind === 'question' && source.sourceRef.fact.id === pin.id && source.sourceRef.fact.rev === pin.rev;
    },
  };
  const reopen = (refs: readonly BusWitness[]) => reopenPulseWitnesses(refs, async ref => {
    const fact = await read.reopen(ref);
    if (fact.type !== ref.type || fact.ref.rev !== ref.rev || fact.accessEpoch !== ref.accessEpoch) return;
    await checkStudioExternalFact(tx, fact, teaching, 'learner', source => check(source).then(() => fact));
    return ref;
  });
  type PulseCtx = Parameters<typeof projectTextbookPulse>[0];
  return projectTextbookPulse(
    {
      tx, page, access: access as unknown as PulseCtx['access'], read: read as unknown as PulseCtx['read'],
      slot: readCurrentQuestionVerification(tx), limit: pythonAttemptsLimit,
      resolveSource: studioWorkbookSourceResolver(teaching, () => true) as unknown as PulseCtx['resolveSource'],
      readFormalAssessment: ((inner, ...args) =>
        readSavedWorkbookAssessment(inner as ReadTransaction, ...args)) as NonNullable<PulseCtx['readFormalAssessment']>,
    },
    masteryEvaluator('textbook', host.python, reopen),
    host.backtrace(tx, { fact: read.fact }, snapshot),
  );
}
export async function readTextbookMinefield(
  tx: ReadTransaction, check: ExternalSourceCheck, page: PageReadTarget, masteryPulse?: unknown,
): Promise<TextbookMinefieldPayload> {
  if (page.archived || !hasPurpose(page.purpose, thoughtPinPurpose))
    return { pitfalls: [], thoughtPins: [], mistakeCrystals: [] };
  const read = bindPulseReader(
    snapshotFactReaders(tx)(thoughtPinPurpose, ownFact(tx)),
    async fact => { await checkStudioExternalFact(tx, fact, thoughtPinPurpose, 'learner', source => check(source).then(() => fact)); },
  );
  const baseAccess = makePulseAccess(tx, thoughtPinPurpose, read);
  const edgeRows = await textbookPulseKnowledgeEdges(tx, thoughtPinPurpose);
  const blockEdges = edgeRows.filter(r => isTextbookLinkKind(r.kind)).map(r => r.id);
  const explainsEdges = edgeRows.filter(r => r.kind === 'explains').map(r => r.id);
  const pagePin = { id: factId(page.id), rev: page.rev as Revision, accessEpoch: page.accessEpoch as Tick };
  const blockConceptIds: FactId[] = [];
  if (blockEdges.length <= 128) {
    for (const block of page.blocks) {
      await readTextbookBlockConcepts(
        baseAccess as Parameters<typeof readTextbookBlockConcepts>[0],
        { block: { ...pagePin, blockId: block.id }, edges: { complete: true, edgeIds: blockEdges } },
        proof => { for (const link of proof.concepts) blockConceptIds.push(link.conceptId); },
      ).catch(() => {});
    }
  }
  const topConcepts = collectMinefieldConceptIds(blockConceptIds, masteryPulse);
  if (explainsEdges.length && explainsEdges.length <= 128) await read.preloadFollowing(explainsEdges);
  const conceptTitles = new Map<string, string>();
  const thoughtPins: MinefieldThoughtPin[] = [];
  const authorization = `textbook-minefield-l0:${page.id}:${page.rev}`;
  const readNote = async ({ source }: { readonly source: { readonly id: FactId; readonly rev: Revision } }) => {
    const noteFact = await read.fact(source.id, { mode: 'pinned', rev: source.rev });
    const [meta] = await readFactRevHistory(tx, { factIds: [source.id], rev: source.rev, kind: 'value', limit: 1 });
    const text = pickMinefieldText(noteFact.value, ['text', 'markdown', 'title']);
    if (!meta?.sticky || !text) return undefined;
    const raw = noteFact.value as Record<string, unknown>;
    return {
      ref: noteFact.ref, text, sticky: true, purpose: noteFact.purpose, accessEpoch: noteFact.accessEpoch,
      createdAt: deterministicMinefieldCreatedAt(raw),
      ...(raw.source !== undefined ? { source: raw.source as Exclude<ThoughtPinNoteSnapshot['source'], undefined> } : {}),
    };
  };
  for (const conceptId of topConcepts) {
    try {
      const fact = await read.fact(conceptId, { mode: 'following' });
      conceptTitles.set(conceptId, pickMinefieldText(fact.value, ['title', 'name', 'label']) ?? conceptId);
      if (!explainsEdges.length || explainsEdges.length > 128) continue;
      const conceptPin = sourceUseOf(fact);
      const pins = await readThoughtPinsByConcept(
        { ...baseAccess, read: read as Parameters<typeof readThoughtPinsByConcept>[0]['read'] },
        { conceptId, concept: conceptPin, edgeIds: explainsEdges, gate: { kind: 'explicit-l0', authorization } },
        readNote,
      );
      for (const pin of pins) thoughtPins.push({ id: pin.ref.id, rev: pin.ref.rev, note: pin.text });
    } catch (error) {
      if (!isTextbookPulseUnavailable(error)) throw error;
    }
  }
  const mistakeCrystals = topConcepts.length
    ? await readMisconceptions(tx, ownFact(tx), topConcepts)
        .then(({ items: crystals }) => crystals.map(({ value }) => ({
          id: value.id, conceptId: value.conceptId, rule: value.rule,
          sourceCount: value.evidenceRefs.filter(e => e.direction === 'support').length,
        }))).catch(err => (isTextbookPulseUnavailable(err) ? [] : Promise.reject(err)))
    : [];
  return projectTextbookMinefield({ page, masteryPulse, conceptTitles, thoughtPins, mistakeCrystals });
}
export async function readTextbookLinkedConcepts(
  tx: ReadTransaction, check: ExternalSourceCheck,
  pageRef: { readonly id: string; readonly purpose?: string }, masteryPulse?: MasteryPulseView,
): Promise<readonly TextbookLinkedConcept[]> {
  const readPurpose = pageRef.purpose ?? STORAGE;
  const edges = await chapterEdges(tx, pageRef.id, readPurpose, 'changed_desc');
  if (!edges.length) return [];
  const masteryByConcept = new Map<string, CanonicalMasteryState>();
  for (const blk of masteryPulse?.blocks ?? []) {
    for (const c of blk.concepts ?? []) {
      const prev = masteryByConcept.get(c.conceptId);
      if (!prev || MASTERY_RANK[c.state] > MASTERY_RANK[prev]) masteryByConcept.set(c.conceptId, c.state);
    }
  }
  const read = snapshotFactReaders(tx)(readPurpose, ownFact(tx));
  const byKey = new Map<string, TextbookLinkedConcept>();
  for (const { edgeId, edgeRev, conceptId, blockId: anchor } of edges) {
    try {
      let conceptFact = await read.fact(factId(conceptId), { mode: 'following' });
      const seen = new Set<string>([conceptFact.ref.id]);
      while (conceptFact.type === assetType && typeof (conceptFact.value as Record<string, unknown> | null)?.merged_into === 'string') {
        const nextId = (conceptFact.value as { merged_into: string }).merged_into;
        if (seen.has(nextId)) break;
        seen.add(nextId);
        conceptFact = await read.fact(factId(nextId), { mode: 'following' });
      }
      await checkStudioExternalFact(tx, conceptFact, readPurpose, 'learner');
      await check(conceptFact);
      const cVal = conceptFact.value && typeof conceptFact.value === 'object' ? (conceptFact.value as Record<string, unknown>) : null;
      if (conceptFact.type !== assetType || cVal?.kind !== 'concept') continue;
      const blockId = typeof anchor === 'string' && anchor ? anchor : undefined;
      const dedupeKey = `${conceptFact.ref.id}\0${blockId ?? ''}`;
      if (byKey.has(dedupeKey)) continue;
      const [summary, masteryState] = [extractConceptSummary(cVal), masteryByConcept.get(conceptFact.ref.id)];
      byKey.set(dedupeKey, {
        id: conceptFact.ref.id, title: extractConceptTitle(cVal, conceptFact.ref.id), edgeId, edgeRev,
        ...(blockId ? { blockId } : {}), ...(summary ? { summary } : {}), ...(masteryState ? { masteryState } : {}),
      });
    } catch (error) {
      if (!isTextbookPulseUnavailable(error)) throw error;
    }
  }
  return [...byKey.values()];
}
const DAY_MS = 86_400_000;
async function readTransitionPrimer(
  tx: ReadTransaction, page: { readonly id: string; readonly title: string }, masteryPulse: MasteryPulseView | undefined,
  linkedConcepts: readonly TextbookLinkedConcept[], campaignPhase: string | undefined, calmShield: boolean,
): Promise<TransitionPrimer | null> {
  if (!masteryPulse || calmShield) return null;
  const linked = new Map(linkedConcepts.map(concept => [concept.id, concept]));
  const byId = new Map<string, TransitionPrimerConcept>();
  for (const block of masteryPulse.blocks ?? []) {
    for (const concept of block.concepts ?? []) {
      const meta = linked.get(concept.conceptId);
      if (!meta || concept.state === 'unknown') continue;
      byId.set(concept.conceptId, {
        conceptId: concept.conceptId, title: meta.title, state: 'observed', retrievability: concept.retrievability ?? null,
        daysSinceLastTouch: Number.NaN, ...(meta.summary ? { summary: meta.summary } : {}),
      });
    }
  }
  if (!byId.size) return null;
  const snap = await loadRecordFlowSnapshot(tx);
  const concepts: TransitionPrimerConcept[] = [];
  for (const concept of byId.values()) {
    const neighbors = snap.neighborsById.get(concept.conceptId) ?? [];
    const prereq = neighbors.some(neighbor =>
      neighbor.direction === 'out' && (neighbor.relation === 'prereq_of' || neighbor.relation === 'prerequisite') &&
        linked.has(neighbor.targetId));
    const interleaved = neighbors.some(neighbor =>
      isTextbookLinkKind(neighbor.relation) && neighbor.targetId !== page.id &&
      snap.factsById.get(neighbor.targetId)?.type === textbookPageType);
    const relation = prereq ? 'prerequisite' : interleaved ? 'cross_chapter_interleaving' : null;
    if (!relation) continue;
    const lastTouch = recordFlowAttempts(concept.conceptId, snap).find(attempt => attempt.occurredAt)?.occurredAt;
    const days = lastTouch ? Math.floor((Date.now() - Date.parse(lastTouch)) / DAY_MS) : Number.NaN;
    concepts.push({ ...concept, daysSinceLastTouch: days, relation });
  }
  return selectTransitionPrimer({ ...(campaignPhase !== undefined ? { campaignPhase } : {}), openingTitle: page.title, concepts });
}
export function parseTextbookGenerateRequest(input: Record<string, unknown>) {
  const requestId = clientRequest(input.requestId);
  const mode = input.mode ?? 'full';
  if (mode !== 'full' && mode !== 'cheatsheet') throw fieldError('mode', '教材模式无效。', mode);
  const topic = str(input.topic);
  const conceptId = input.conceptId === undefined ? undefined : parseField(input.conceptId, 'conceptId', pageId);
  const { conceptIds } = input;
  if (conceptIds !== undefined && !Array.isArray(conceptIds)) throw fieldError('conceptIds', '知识点标识列表无效。', conceptIds);
  const extraConceptIds = conceptIds?.map((value, i) => parseField(value, `conceptIds.${i}`, pageId)) ?? [];
  const primaryConceptId = conceptId ?? extraConceptIds[0];
  if (!topic && !primaryConceptId) throw fieldError('topic', '请提供主题或知识点标识。', input.topic);
  const allConceptIds = primaryConceptId ? [...new Set([primaryConceptId, ...extraConceptIds])] : [];
  if (allConceptIds.length > textbookConceptLimit)
    throw fieldError('conceptIds', `一本教材最多选择 ${textbookConceptLimit} 个知识点。`, allConceptIds.length);
  return { requestId, mode, topic, primaryConceptId, allConceptIds } as const;
}

// A replayed effect can predate the skill's public error mapping. Jobs also persist uncaught messages verbatim.
function protectTextbookOutput<Input, Rest extends unknown[], Result>(
  action: 'generate' | 'assist', run: (input: Input, signal?: AbortSignal, ...rest: Rest) => Promise<Result>,
) {
  return async (input: Input, signal?: AbortSignal, ...rest: Rest) => {
    try {
      return await run(input, signal, ...rest);
    } catch (error) {
      signal?.throwIfAborted();
      const request = isRequestError(error) ? error : undefined;
      const code = request?.responseCode;
      if (request && request.status < 500 && code !== 'invalid_draft' && code !== 'invalid_input') throw request;
      const timeout = request?.message === textbookFailureMessage(action, 'timeout');
      const message = textbookFailureMessage(action, timeout ? 'timeout' : code);
      if (request?.message !== message) console.warn('[textbook]', action, error instanceof Error ? error.message : 'unknown');
      throw requestError(request?.status ?? 502, message, code ?? 'model_failed');
    }
  };
}

export function openTextbook(
  db: Db, contentModule: LoadedModule, hooks: CommandHooks, pulse?: TextbookPulseHost,
  issueBank?: (
    tx: DbTransaction, input: { requestId: string; questionRefs: readonly { id: FactId; rev: Revision }[]; deletionWatermark?: string },
  ) => Promise<{ id: FactId }>,
  authoring?: {
    verificationConfigured?: boolean;
    loadProvider?: () => Promise<ProviderSettings>; authorTextbook?: typeof authorTextbookWithModel;
    assistBlock?: typeof assistTextbookBlockWithModel;
    researchRepresentation?: typeof researchRepresentationWithModel;
  },
) {
  const hostFor = (learner: LearnerId) => studioHost(db, { learner });
  const revisionCommandId = (learner: LearnerId, requestId: string) =>
    commandId(stableId('textbook-command', learner, reviseTextbookCommand, requestId));
  const contentHandler = (learner: LearnerId, tx?: DbTransaction) => hostFor(learner).commandHandler([contentModule], hooks, tx);
  const strategic = openStrategicAlignment(db);
  const assistFn = authoring?.assistBlock ?? assistTextbookBlockWithModel;
  const researchFn = authoring?.researchRepresentation ?? (authoring?.authorTextbook ? undefined : researchRepresentationWithModel);
  const effectReqId = (
    res: { authorize?: unknown; provider: { activeProviderId: string }; workspaceRevision: string }, reqId: string,
  ) => (res.authorize ? stableId(reqId, res.provider.activeProviderId, res.workspaceRevision) : reqId);
  const decisionId = (proposalId: string) => commandId(stableId('textbook-proposal-decision', proposalId));
  const readCalmShield = async (override?: boolean) =>
    override !== undefined ? override : ((await strategic.getAlignment().catch(() => null))?.campaignArc.policy.calmShield ?? false);
  const candidateToEdit = (c: ClassroomDistillCandidate, existingIds: Set<string>): TextbookEdit => {
    if (c.operation === 'replace') return { kind: 'rewrite', blockId: c.targetBlockId, body: c.body };
    const blockId = c.newBlockId ?? `${c.targetBlockId}-distill-${c.id}`;
    if (existingIds.has(blockId)) return { kind: 'rewrite', blockId, body: c.body };
    existingIds.add(blockId);
    return { kind: 'insert_after', blockId, afterId: c.targetBlockId, body: c.body };
  };
  const invalid = (message: string): never => { throw requestError(400, message); };
  const parseInput = <T>(parse: () => T) => parseRequest(parse, '教材数据无效。');
  const parsedPageId = (v: unknown, field = 'pageId') => parseField(v, field, pageId);
  const scopedLearner = (v: unknown): LearnerId => {
    if (typeof v !== 'string') return invalid('学习者标识无效。');
    try { return learnerId(v); } catch { return invalid('学习者标识无效。'); }
  };
  const defaultLearner = (v: unknown): LearnerId => (v === undefined ? studioLearner : scopedLearner(v));
  const scopedRead = (input: { learner: unknown; purpose?: unknown }) => ({
    learner: scopedLearner(input.learner), purpose: parseInput(() => accessPurpose(input.purpose)),
  });
  const writeTx = <T>(learner: LearnerId, fn: (tx: DbTransaction) => Promise<T>) => hostFor(learner).lockedTx(fn).catch(translateWrite);
  const readTextbookHead = async (tx: ReadTransaction, id: FactId) => {
    const fact = await createCommandReadContext(tx, STORAGE).fact(id, { mode: 'following' });
    if (fact.type !== textbookPageType) throw requestError(404, '这份内容不是个人教材。');
    return { fact, page: textbookPageFrom(fact) };
  };
  const readFollowingOr404 = (read: Pick<ReadContext, 'fact'>, factKey: FactId, message: string) =>
    read.fact(factKey, { mode: 'following' }).catch(error => {
      if (isFactUnavailable(error)) throw requestError(404, message);
      throw error;
    });
  const linkedConceptsOf = async (learner: LearnerId, id: FactId) => {
    const updated = await get({ learner, id });
    return updated.kind === 'textbook' ? updated.linkedConcepts : [];
  };
  const sendContent = (
    learner: LearnerId, tx: DbTransaction,
    spec: { actor: 'learner' | 'companion'; purpose: string; type: string; id: CommandId; input: unknown },
  ) => propose_revision(hostFor(learner).boundHandler([contentModule], hooks, tx), {
    ...spec, input: spec.input as Json,
  }).then(result => result.receipt);
  const runAuthoringEffect = async <T extends { readonly usage: { readonly reportedModel?: string } }>(opts: {
    scope: string; requestId: string; learner: LearnerId; signal?: AbortSignal; missing: string;
    prepare: (res: ProviderResolution) => Promise<{
      purpose: string; facts: ReadonlyMap<unknown, FactSnapshot>; input: Json; run: (effectId: string) => Promise<T>;
    }>;
  }) => runAuthorizedModelRoute('authoring', async (resolution, audit) => {
    const prep = await opts.prepare(resolution);
    const out = await runConfirmedEndpointEffect(db, {
      scope: opts.scope, requestId: effectReqId(resolution, opts.requestId), learner: opts.learner,
      provider: resolution.provider, signal: opts.signal, purpose: prep.purpose, maySend: resolution.maySend, facts: prep.facts,
      authorize: resolution.authorize, input: prep.input, missing: () => new Error(opts.missing),
    }, async effectId => {
      const output = await prep.run(effectId);
      return { ...output, servedModelAudit: audit(output.usage.reportedModel) };
    });
    await resolution.authorize?.();
    return { result: out, ...(out.usage.reportedModel ? { servedModel: out.usage.reportedModel } : {}) };
  }, { loadProvider: authoring?.loadProvider, signal: opts.signal }).catch(rethrowEndpointError);
  const translateRead = (error: unknown): never => {
    if (isRequestError(error)) throw error;
    if (error instanceof TextbookReferenceScopeError) throw requestError(403, error.message);
    throw mapKernelError(error, {
      not_found: () => requestError(404, '找不到这份教材或笔记。'),
      denied: () => requestError(403, '当前用途不能读取这份内容或其引用。'),
    });
  };
  const translateWrite = (error: unknown): never => {
    if (isRequestError(error)) throw error;
    const mapped = classifyTextbookWriteError(error);
    throw mapped ? requestError(mapped.status, mapped.message) : error;
  };
  async function readFact(
    tx: ReadTransaction, check: ExternalSourceCheck, use: string, id: string, rev?: unknown, reader = busFactReader(tx, use),
  ) {
    const fact = await reader.fact(
      pageId(id), rev === undefined ? { mode: 'following' } : { mode: 'pinned', rev: revision(rev) },
    );
    await checkStudioExternalFact(tx, fact, STORAGE, 'learner');
    const sources: FactSnapshot[] = [fact];
    if (fact.type === textbookPageType) {
      const page = textbookPageFrom(fact);
      if (
        (page.basis?.length || page.blocks.some(({ body }) => body.kind === 'reference' || body.kind === 'image')) &&
        !(await resolveSource(tx, sourceReference(fact, { kind: 'whole' }), { recipient: 'learner', track: s => sources.push(s) }))
      ) throw new FactReadDeniedError('recipient', '教材的来源已不可用。');
    }
    for (const source of sources) await check(source);
    return fact;
  }
  const runRead = <T>(
    learner: LearnerId, fn: (tx: ReadTransaction, check: ExternalSourceCheck) => Promise<T>,
    onError = translateRead, publish?: (tx: DbTransaction, check: ExternalSourceCheck) => Promise<T>,
  ) => confirmExternalSourceRead(db, learner, fn, publish).catch(onError);
  const checkedFactReader = (tx: ReadTransaction, check: ExternalSourceCheck, use: string): Pick<ReadContext, 'fact'> => ({
    fact: (async (id: FactId, options: Parameters<ReadContext['fact']>[1]) =>
      readFact(tx, check, use, id, options.mode === 'pinned' ? options.rev : undefined)) as ReadContext['fact'],
  });
  async function readPageAndPulse(tx: ReadTransaction, check: ExternalSourceCheck, use: string, fact: FactSnapshot, includePulse: boolean) {
    const view = await pageView(createCommandReadContext(tx, use), fact);
    const pulseExtra = includePulse && pulse ? await textbookMasteryPulse(tx, check, view, pulse) : undefined;
    const masteryPulse = pulseExtra?.masteryPulse as MasteryPulseView | undefined;
    return { view, pulseExtra, masteryPulse };
  }
  const previewProposal = (tx: ReadTransaction, check: ExternalSourceCheck, edit: TextbookRevision) =>
    previewTextbookProposal({ learner: tx.learner, read: checkedFactReader(tx, check, teaching) }, edit);
  async function proposalView(
    tx: ReadTransaction, check: ExternalSourceCheck,
    proposal: { id: CommandId; input: unknown; state: 'pending' | 'confirmed' | 'rejected' | 'conflict' },
  ) {
    const edit = parseTextbookRevision(proposal.input);
    const { basePage, preview: { base, items: rawItems } } = await previewProposal(tx, check, edit);
    const current = await readFact(tx, check, STORAGE, base.id);
    const changed = proposal.state === 'pending' && current.ref.rev !== edit.expectedRev;
    const currentPage = changed ? textbookPageFrom(current) : basePage;
    const { items, rebaseable } = changed
      ? filterRebasedPreviewItems(basePage, currentPage, rawItems)
      : { items: rawItems, rebaseable: false };
    const sticky = stickyTextbookBlocks(basePage);
    if (changed) for (const id of stickyTextbookBlocks(currentPage)) sticky.add(id);
    const reviewed = items.map(item => sticky.has(item.edit.blockId) || textbookPositionAnchors(item.edit).some(id => sticky.has(id))
      ? { ...item, sticky: true } : item);
    const key = decisionId(proposal.id);
    const decision = await readRecordedCommand(tx, key);
    return projectTextbookProposalView(
      proposal, base, reviewed, current.ref.rev, decision?.receipt as CommandReceipt | undefined, key, rebaseable,
    );
  }
  async function get(input: {
    learner: unknown; id: unknown; rev?: unknown; purpose?: unknown; expandAll?: boolean; preExamCalmShield?: boolean;
    includeCuriosity?: boolean;
  }): Promise<
    | (TextbookPageView & {
        readonly exampleContrasts?: ExampleContrasts;
        readonly reflections?: Awaited<ReturnType<typeof readReflectionPins>>;
        readonly dogEaredMap?: Awaited<ReturnType<typeof readDogEars>>;
        readonly elastic?: ElasticTextbookProjection; readonly preExamCalmShield?: boolean;
        readonly linkedConcepts: readonly TextbookLinkedConcept[];
        readonly curiosityEcho?: CuriosityEchoCandidate | null;
      })
    | ReturnType<typeof legacyView>
  > {
    const { learner, purpose } = scopedRead(input);
    const alignment = await strategic.getAlignment().catch(() => null);
    const preExamCalmShield = input.preExamCalmShield ?? alignment?.campaignArc.policy.calmShield ?? false;
    return runRead(learner, async (tx, check) => {
      const fact = await readFact(tx, check, purpose, pageId(input.id), input.rev);
      if (fact.type === organizerNoteType) return legacyView(fact);
      if (fact.type !== textbookPageType) throw requestError(404, '这份内容不是个人教材或旧笔记。');
      const latest = input.rev === undefined;
      const { view: page, pulseExtra, masteryPulse: mp } = await readPageAndPulse(tx, check, purpose, fact, latest);
      const dogEaredMap = latest && purpose === STORAGE ? await readDogEars(tx, page) : {};
      const reflections = latest && purpose === STORAGE ? await readReflectionPins(tx, fact, check) : undefined;
      const view = {
        ...page, dogEaredMap,
        ...(reflections && { reflections: preExamCalmShield ? { ...reflections, pending: [] } : reflections }),
      };
      const linkedConcepts = await readTextbookLinkedConcepts(tx, check, { id: view.id, purpose }, mp);
      const transitionPrimer = await readTransitionPrimer(tx, view, mp, linkedConcepts, alignment?.campaignArc.phase, preExamCalmShield)
        .catch(error => { if (isFactUnavailable(error)) return null; throw error; });
      const masteryByBlock: Record<string, readonly ElasticMasteryConceptInput[]> = Object.create(null);
      for (const blk of mp?.blocks ?? []) if (blk.concepts?.length) masteryByBlock[blk.blockId] = blk.concepts;
      const asOf = new Date().toISOString();
      const reflectionIds = new Set([
        ...textbookPageFrom(fact).reflectionDecisions?.map(item => item.sourceId) ?? [],
        ...reflections?.pending.map(item => item.sourceId) ?? [],
      ]);
      const { sedimentsByBlock, anchors, exampleContrasts } = latest
        ? await readElasticSediments(tx, view, masteryByBlock, asOf, reflectionIds, preExamCalmShield, purpose)
        : { sedimentsByBlock: {}, anchors: new Map<never, never>() };
      const pinned = new Set(reflections?.pinned.map(item => item.blockId));
      const shadowLinesByBlock = new Map<string, string>();
      if (latest && !input.expandAll) {
        const bySentence = Map.groupBy(await readShadowEvidence(tx, asOf, { check }), row => row.evidence.sentence.trim());
        for (const { id, body } of view.blocks) {
          const selfAssessment = body.kind === 'text' ? bySentence.get(body.text.trim())?.[0]?.evidence : undefined;
          if (selfAssessment?.thin) shadowLinesByBlock.set(id, selfAssessment.sentence);
        }
      }
      const elastic = projectElasticTextbook({
        dogEaredBlockIds: new Set(Object.keys(dogEaredMap)),
        page: { title: view.title, blocks: view.blocks }, asOf, masteryByBlock, preExamCalmShield, sedimentsByBlock,
        shadowLinesByBlock,
        blockMeta: Object.fromEntries(view.blocks.map(({ id }) => [id, {
          ...(pinned.has(id) && { sticky: true }), ...(anchors.has(id) && { faultInhibitionAnchor: anchors.get(id)! }),
        }])),
        ...(input.expandAll ? { expandAllOverride: true } : {}),
        ...(alignment ? { campaignPhase: alignment.campaignArc.phase } : {}),
      });
      const curiosityEcho = input.includeCuriosity && purpose === STORAGE && input.rev === undefined
        ? (await readCuriosity(tx, [view.title, ...linkedConcepts.map(c => c.title)])).echo : null;
      return {
        ...(exampleContrasts && { exampleContrasts }),
        ...view, ...pulseExtra, elastic, preExamCalmShield, linkedConcepts, ...(transitionPrimer ? { transitionPrimer } : {}),
        ...(input.includeCuriosity ? { curiosityEcho } : {}),
      };
    });
  }
  async function conflict(
    code: TextbookConflictError['code'], input: { learner: unknown; purpose?: unknown },
    originalEdit: TextbookRevision, requestId: string, previousReceipt?: CommandReceipt,
  ): Promise<never> {
    const current = await get({ learner: input.learner, id: originalEdit.id, purpose: input.purpose });
    if (current.kind !== 'textbook') throw requestError(409, '旧笔记是只读内容，不能作为教材修订。');
    throw new TextbookConflictError(code, current, originalEdit, requestId, previousReceipt);
  }
  async function distillInTransaction(
    tx: DbTransaction, learner: LearnerId, id: FactId, requestId: string, candidates: readonly ClassroomDistillCandidate[],
    nowIso: string, preExamCalmShield: boolean, stickyBlockIds?: readonly string[], basis?: TextbookRevision['basis'],
    expectedRev?: number,
  ) {
    const { fact, page: basePage } = await readTextbookHead(tx, id);
    if (expectedRev !== undefined && fact.ref.rev !== expectedRev)
      throw requestError(409, '教材已更新，请重新核对段落。');
    const patch = applyClassroomDistillPatch({
      pageId: id, page: basePage, candidates, stickyBlockIds: stickyBlockIds ?? [], nowIso, preExamCalmShield,
    });
    let currentRev = fact.ref.rev;
    let l1Undo = patch.l1Undo;
    const existingIds = new Set(basePage.blocks.map(b => b.id));
    if (expectedRev !== undefined && candidates.some(c => c.newBlockId && existingIds.has(c.newBlockId)))
      throw requestError(409, '原话已钉入教材，请刷新后查看。');
    if (!patch.suppressedByShield && patch.l1Applied.length > 0) {
      const byBlock = new Map<string, TextbookEdit>();
      for (const cand of patch.l1Applied) {
        const edit = candidateToEdit(cand, existingIds);
        byBlock.set(edit.blockId, edit);
      }
      const l1CmdId = commandId(stableId('textbook-distill-l1', learner, id, requestId));
      const l1Receipt = await sendContent(learner, tx, {
        actor: 'learner', purpose: STORAGE, type: reviseTextbookCommand, id: l1CmdId,
        input: { id, expectedRev: currentRev, clientEditSeq: currentRev + 1, edits: [...byBlock.values()],
          updateSource: 'material', ...compact({ basis }) },
      });
      currentRev = l1Receipt.wrote[0]!.rev;
      if (l1Undo) {
        const undoToken = signClassroomUndo(await workerStorage(tx), learner, id, l1CmdId, Date.parse(l1Undo.expiresAt));
        l1Undo = { ...l1Undo, undoToken };
      }
    }
    const l2ProposalIds: CommandId[] = [];
    if (!patch.suppressedByShield && patch.l2Parked.length > 0) {
      const l2Purpose = preferredPurpose(fact.purpose);
      for (const parked of patch.l2Parked) {
        const l2Edit = candidateToEdit(parked.candidate, new Set(existingIds));
        const pId = commandId(stableId('textbook-distill-l2', learner, id, requestId, parked.patchId));
        await sendContent(learner, tx, {
          actor: 'companion', purpose: l2Purpose, type: reviseTextbookCommand, id: pId,
          input: { id, expectedRev: currentRev, clientEditSeq: currentRev + 1, edits: [l2Edit],
            updateSource: 'material', ...compact({ basis }) },
        });
        l2ProposalIds.push(pId);
      }
    }
    return {
      pageId: id, rev: currentRev, suppressedByShield: patch.suppressedByShield, l1Applied: patch.l1Applied,
      ...(l1Undo ? { l1Undo, undoToken: l1Undo.undoToken } : {}),
      l2Parked: patch.l2Parked, l2ProposalIds, l2Archived: patch.l2Archived, skippedBlockIds: patch.skippedBlockIds,
      href: `/textbooks/page#textbook=${encodeURIComponent(id)}`,
    };
  }
  return {
    get,
    insertBase: async (input: { learner: LearnerId; id: string; requestId: string; blockId: string; purpose: string }) => {
      const page = await get(input);
      if (page.kind !== 'textbook' || !page.blocks.some(block => block.id === input.blockId)) return page.rev;
      // Recover only the base. revise still checks the full command identity, including the page and body.
      const key = revisionCommandId(input.learner, input.requestId);
      const prior = await hostFor(input.learner).snapshot(tx => readRecordedCommand(tx, key));
      if (prior?.state !== 'done' || prior.type !== reviseTextbookCommand)
        throw requestError(409, '这一块已在目标教材页中，请刷新查看。');
      const edit = (prior.input as { input: TextbookRevision }).input;
      if (edit.id !== page.id) throw requestError(409, '这次请求已用于其他教材页，请刷新后重试。');
      return edit.expectedRev;
    },
    minefield: async (input: { learner: unknown; id: unknown; rev?: unknown; purpose?: unknown }) => {
      const { learner, purpose } = scopedRead(input);
      return runRead(learner, async (tx, check) => {
        const fact = await readFact(tx, check, purpose, pageId(input.id), input.rev);
        if (fact.type !== textbookPageType) throw requestError(404, '这份内容不是个人教材。');
        const { view, masteryPulse } = await readPageAndPulse(tx, check, purpose, fact, input.rev === undefined);
        return { minefield: await readTextbookMinefield(tx, check, view, masteryPulse) };
      });
    },
    proposals: async (input: { learner: unknown; id: unknown; preExamCalmShield?: boolean }) => {
      const [learner, id] = [scopedLearner(input.learner), parsedPageId(input.id)];
      const calmShield = await readCalmShield(input.preExamCalmShield);
      return runRead(learner, async (tx, check) => {
        textbookPageFrom(await readFact(tx, check, STORAGE, id));
        const proposals = [];
        for (const proposal of await readCommandProposals(tx, reviseTextbookCommand, { id })) {
          try {
            const { proposalId, status, base } = await proposalView(tx, check, proposal);
            proposals.push({ proposalId, status, base });
          } catch (error) {
            if (!(isFactUnavailable(error) || (error instanceof Error && error.message === '教材依据已变更。'))) throw error;
          }
        }
        if (!calmShield) return { proposals };
        const visible = proposals.filter(p => p.status !== 'proposed');
        return { proposals: visible, suppressedByShield: true as const, hiddenCount: proposals.length - visible.length };
      }, translateWrite);
    },
    proposal: async (input: { learner: unknown; id: unknown }, proposalId: string, selection?: 'accept' | { blockIds: unknown }) => {
      const [learner, id, proposalKey] = [scopedLearner(input.learner), parsedPageId(input.id), commandId(proposalId)];
      const read = async (tx: ReadTransaction, check: ExternalSourceCheck) => {
        const [proposal] = await readCommandProposals(tx, reviseTextbookCommand, { id }, proposalKey);
        if (!proposal) throw requestError(404, '找不到教材提议。');
        return proposalView(tx, check, proposal);
      };
      if (!selection) return runRead(learner, read, translateWrite);
      const explicit = selection === 'accept' ? undefined : parseInput(() => parseProposalBlockSelection(selection.blockIds));
      const decide = (tx: DbTransaction, selected: string[], resolver: Parameters<ReturnType<typeof contentHandler>['decideProposal']>[1]) =>
        contentHandler(learner, tx).decideProposal({
          learner, purpose: STORAGE, type: reviseTextbookCommand, id: decisionId(proposalKey), proposalId: proposalKey, selection: selected,
        }, resolver);
      if (explicit?.length === 0) {
        await writeTx(learner, tx => decide(tx, explicit, async (_inner, proposedInput) => {
          if (parseTextbookRevision(proposedInput).id !== id) throw requestError(404, '找不到教材提议。');
          return null;
        }));
        return runRead(learner, read, translateWrite)
          .catch(() => ({ proposalId, status: 'rejected' as const, base: null, items: [], blockIds: [], result: null }));
      }
      return runRead(learner, read, translateWrite, async (tx, check) => {
        const view = await read(tx, check);
        if (!explicit && (view.status === 'conflict' || view.status === 'rejected')) {
          throw requestError(409, '教材或提议已变更，请刷新后逐块核对。');
        }
        const selected = explicit ?? parseInput(() => parseProposalBlockSelection(defaultTextbookBlockIds(view.items)));
        await decide(tx, selected, async (inner, proposedInput) => {
          const edit = parseTextbookRevision(proposedInput);
          if (edit.id !== id) throw requestError(404, '找不到教材提议。');
          const { preview, basePage } = await previewProposal(inner, check, edit);
          const current = await readFact(inner, check, STORAGE, id);
          const chosen = parseInput(() => selectTextbookEdits(preview, selected));
          if (current.ref.rev === edit.expectedRev) return chosen as Json;
          const currentPage = textbookPageFrom(current);
          await checkTextbookBasis(checkedFactReader(inner, check, STORAGE), [...(currentPage.basis ?? []), ...(edit.basis ?? [])]);
          return rebaseTextbookProposal(basePage, currentPage, current.ref.rev, chosen) as unknown as Json;
        });
        return read(tx, check);
      });
    },
    distillBlock: async (input: {
      learner?: unknown; pageId: unknown; classroomId: string; requestId: unknown;
      expectedRev?: number;
      items: Parameters<typeof distillClassroomBlocks>[0]['items']; stickyBlockIds?: readonly string[];
      nowIso?: string; preExamCalmShield?: boolean;
    }) => {
      const [learner, id, requestId] = [defaultLearner(input.learner), parsedPageId(input.pageId), clientRequest(input.requestId)];
      const [nowIso, preExamCalmShield] = [input.nowIso ?? new Date().toISOString(), await readCalmShield(input.preExamCalmShield)];
      const candidates = distillClassroomBlocks({ classroomId: input.classroomId, items: input.items });
      return writeTx(learner, tx => distillInTransaction(
        tx, learner, id, requestId, candidates, nowIso, preExamCalmShield, input.stickyBlockIds, undefined, input.expectedRev,
      ));
    },
    interrogate: async (materialId: string, input: Record<string, unknown>) => {
      const learner = studioLearner;
      if (input.action !== 'quote') return hostFor(learner).snapshot(tx => interrogateSource(tx, materialId, input));
      const requestId = clientRequest(input.requestId);
      if (await readCalmShield()) throw requestError(409, '考前静默期间不改动教材，原件已收好。');
      return writeTx(learner, async tx => {
        const result = await interrogateSource(tx, materialId, input);
        if (result.kind !== 'quote') return result;
        const { revision, title } = result;
        const proposalId = commandId(stableId('source-quote', learner, materialId, requestId));
        const receipt = await sendContent(learner, tx, {
          actor: 'companion', purpose: teaching, type: reviseTextbookCommand, id: proposalId, input: revision,
        });
        if (receipt.state !== 'proposed') throw requestError(409, '未能提交待审摘录。');
        return { kind: 'proposed' as const, title, pageId: revision.id, proposalId };
      });
    },
    mergeReceipt: async (materialId: string, input: Record<string, unknown>) => {
      const learner = studioLearner;
      const requestId = clientRequest(input.requestId);
      const material = parsedPageId(materialId);
      if (await readCalmShield()) throw requestError(409, '考前静默期间不改动教材，原件已收好。');
      return writeTx(learner, async tx => {
        const { receipt, source, doc, target } = await openReceiptSource(tx, material, input.expectedRev);
        const action = receipt.suggestedActions[0];
        if (receipt.state !== 'learning' || action?.kind !== 'merge_textbook' || action.pageId !== input.pageId ||
            action.pageRev !== input.pageRev || receipt.matchedConcept.id !== input.conceptId)
          throw requestError(409, '教材或概念落点已变更，请刷新后重试。');
        const text = [doc.learnerNote, doc.extraction.text].filter(Boolean).join('\n').trim().slice(0, 2000).toWellFormed();
        if (!text) throw requestError(409, '还没有可并入的文字，请等待识别或补充原文。');
        const body = { kind: 'text' as const, text };
        const basis = [{ id: source.ref.id, rev: source.ref.rev, epoch: source.accessEpoch, type: source.type }];
        const blockId = `intake-${material}`;
        if (!target) {
          const id = factId(stableId('capture-page', learner, material, requestId));
          const cmd = commandId(stableId('capture-page-create', id));
          const page = {
            title: receipt.matchedConcept.title, blocks: [{ id: blockId, parentId: null, body }], basis, updateSource: 'material',
          };
          await sendContent(learner, tx, {
            actor: 'companion', purpose: teaching, type: createTextbookCommand, id: cmd,
            input: { id, clientEditSeq: 1, purpose: [STORAGE, teaching], page },
          });
          return { pageId: id, undo_token: cmd };
        }
        const { book, before } = target;
        const id = factId(book.id);
        const { page } = await readTextbookHead(tx, id);
        if (page.blocks.some(block => block.id === blockId)) throw requestError(409, '这份原件已经并入教材。');
        const candidates = distillClassroomBlocks({
          classroomId: source.ref.id,
          items: [{
            id: material, kind: 'explanation', operation: 'insert_after', targetBlockId: book.blockId,
            newBlockId: blockId, body, summary: doc.title,
          }],
        });
        const patch = await distillInTransaction(
          tx, learner, id, stableId('capture-merge', material, requestId), candidates,
          new Date().toISOString(), false, book.sticky ? [book.blockId] : [], basis,
        );
        if (patch.undoToken) return { pageId: id, undo_token: patch.undoToken };
        const proposalId = patch.l2ProposalIds[0];
        if (!proposalId) throw requestError(409, '教材内容已变更。');
        return { pageId: id, proposalId, blockId, before, addition: text };
      });
    },
    undo: async (input: { learner: unknown; id: unknown; nowIso?: string }, token: unknown) => {
      const [learner, id] = [scopedLearner(input.learner), parsedPageId(input.id)];
      const undoToken = textbookUndoToken(token);
      if (typeof undoToken !== 'string') return undoClassroomPatch(db, hooks, learner, id, undoToken, input.nowIso).catch(translateWrite);
      return hostFor(learner).lockedTx(async tx => {
        return undoTextbookReceipt({
          read: createCommandReadContext(tx, STORAGE),
          recorded: async cmdId => await readRecordedCommand(tx, cmdId) ?? undefined,
          revisionCommands: async (page, after, through) => {
            const revs = Array.from({ length: through - after }, (_, i) => after + i + 1);
            const history = await readFactRevHistory(tx, {
              factIds: [page], types: [textbookPageType], revs, kind: 'value', order: 'rev_asc',
            });
            return history.map(row => row.commandId);
          },
          send: (req, bindRead) => bindRead
            ? hostFor(learner).commandHandler([contentModule], hooks, tx, {
                bindCommandRead: (_tx, _command, read) => bindRead(read),
              })(req)
            : contentHandler(learner, tx)(req),
        }, {
          learner, page: id, token: undoToken, decisionId: async (_l, _p, pId) => decisionId(pId),
          storageProposalId: async (_l, _p, cId) => commandId(stableId('textbook-storage-proposal', cId)),
        });
      }).catch(error => {
        if (isFactReadDenied(error) && error.reason === 'retracted') throw requestError(409, '教材已撤回。');
        return translateWrite(error);
      });
    },
    list: async (input: { learner: unknown; purpose?: unknown; shelf?: boolean }) => {
      const { learner, purpose } = scopedRead(input);
      return runRead(learner, async (tx, check) => {
        const ids = await listFactIds(tx, { types: [textbookPageType, organizerNoteType], order: 'changed_desc' });
        const [pages, legacyNotes]: [TextbookShelfSummary[], TextbookSummary[]] = [[], []];
        const shelfSnap = input.shelf ? (await loadAuthorizedRecordFlowSnapshot(tx, { purpose: STORAGE })).snap : undefined;
        for (let offset = 0; offset < ids.length; offset += 64) {
          const reader = snapshotFactReaders(tx)(purpose, () => true);
          const page = ids.slice(offset, offset + 64);
          await reader.preloadFollowing(page);
          for (const id of page) {
            const fact = await readAvailable(() => readFact(tx, check, purpose, id, undefined, reader));
            if (!fact) continue;
            const tb = fact.type === textbookPageType ? textbookPageFrom(fact) : undefined;
            if (tb?.archived) continue;
            const { graphNeighbors, ...metadata } = tb && shelfSnap ? projectTextbookShelf(shelfSnap, fact.ref.id) : { graphNeighbors: [] };
            const linked = graphNeighbors.filter(n => n.kind === 'concept' && isTextbookLinkKind(n.relation));
            const conceptIds = [...new Set(linked.map(n => n.id))], conceptTitles = [...new Set(linked.map(n => n.title))];
            const view = tb ? {
              title: tb.title, kind: 'textbook' as const, readOnly: false,
              ...(shelfSnap ? {
                ...textbookShelfPage(tb), ...metadata,
                ...(conceptTitles.length ? {
                  conceptIds, linkedConceptTitles: conceptTitles, linkedConceptCount: conceptIds.length,
                } : {}),
              } : {}),
            } : { title: organizerNote(fact.value).title, kind: 'legacyNote' as const, readOnly: true };
            (tb ? pages : legacyNotes).push({ id, rev: fact.ref.rev, purpose: fact.purpose, ...view } as TextbookShelfSummary);
          }
        }
        return { pages, legacyNotes };
      });
    },
    claim: async (input: { learner: unknown; id: unknown }, claim: Record<string, unknown>) => {
      const learner = scopedLearner(input.learner);
      if (!pulse || !issueBank) throw requestError(404, '教材快检未开放。');
      const id = parsedPageId(input.id);
      const selected = parseInput(() => parseTextbookPulseClaim(claim, id));
      return runRead(learner, async (tx, check) => {
        const fact = await readFact(tx, check, teaching, id);
        if (fact.type !== textbookPageType) throw requestError(404, '这份内容不是教材。');
        const { pulseExtra } = await readPageAndPulse(tx, check, teaching, fact, true);
        if (!textbookPulseClaimMatches(pulseExtra!, selected)) throw requestError(409, '这道快检题当前不可领取。');
        return null;
      }, translateWrite, tx => issueBank(tx, {
        requestId: selected.requestId, questionRefs: [{ id: selected.id, rev: selected.rev }],
        ...(selected.deletionWatermark !== undefined ? { deletionWatermark: selected.deletionWatermark } : {}),
      }));
    },
    openBlock: async (input: { learner: unknown; id: unknown; rev?: unknown; blockId: unknown; mode?: unknown; purpose?: unknown }) => {
      const { learner, purpose } = scopedRead(input);
      return runRead(learner, async (tx, check) => {
        const read = createCommandReadContext(tx, purpose);
        const base = await readFact(tx, check, purpose, pageId(input.id), input.rev);
        if (base.type !== textbookPageType) throw requestError(404, '旧笔记没有教材块。');
        const mode = input.mode ?? 'pinned';
        if (mode !== 'pinned' && mode !== 'following') return invalid('教材块定位方式无效。');
        const opened = await openTextbookBlock(read, base.ref, key(input.blockId), mode);
        await readFact(tx, check, purpose, opened.ref.id, opened.ref.rev);
        const source = await checkBodyReference(read, learner, opened.block.id, opened.block.body);
        return { kind: 'textbookBlock' as const, ...opened, source };
      });
    },
    create: async (input: {
      learner: unknown; id?: unknown; requestId: unknown; clientEditSeq: unknown; purpose?: unknown; page: unknown;
    }): Promise<TextbookWriteReceipt> => {
      const [learner, requestId] = [scopedLearner(input.learner), clientRequest(input.requestId)];
      const [purposes, page] = [parseInput(() => creationPurposes(input.purpose)), parseInput(() => parseTextbookPage(input.page))];
      const id = input.id === undefined
        ? factId(stableId('textbook-page', learner, requestId, canonicalJsonString(page))) : pageId(input.id);
      const clientEditSeq = parseInput(() => editSequence(input.clientEditSeq));
      const { receipt } = await propose_revision(hostFor(learner).boundHandler([contentModule], hooks), {
        actor: 'learner', purpose: purposes.access, type: createTextbookCommand,
        id: commandId(stableId('textbook-command', learner, createTextbookCommand, requestId)),
        input: { id, clientEditSeq, purpose: purposes.fact, page } as unknown as Json,
      }).catch(translateWrite);
      return writeReceipt(receipt, requestId, { id, clientEditSeq, expectedRev: null });
    },
    revise: async (input: {
      learner: unknown; id: unknown; expectedRev: unknown; clientEditSeq: unknown; edits: unknown; requestId: unknown; purpose?: unknown;
    }): Promise<TextbookWriteReceipt> => {
      const { learner, purpose } = scopedRead(input);
      const requestId = clientRequest(input.requestId);
      const originalEdit = parseInput(() => parseTextbookRevision({
        id: input.id, expectedRev: input.expectedRev, clientEditSeq: input.clientEditSeq, edits: input.edits,
      }));
      const cmdKey = revisionCommandId(learner, requestId);
      try {
        const outcome = await hostFor(learner).lockedTx(async tx => {
          const { rows: [prior] } = await findTextbookEditReceipt(
            tx, reviseTextbookCommand, purpose, originalEdit.id, String(originalEdit.clientEditSeq),
          );
          if (prior && prior.id !== cmdKey) {
            const priorInput = typeof prior.input === 'string' ? JSON.parse(prior.input) : prior.input;
            const same = canonicalJsonString((priorInput as { input: unknown }).input) === canonicalJsonString(originalEdit);
            return { kind: same ? ('replay' as const) : ('conflict' as const), receipt: prior.receipt };
          }
          const edit = originalEdit.edits[0];
          if (!prior && edit?.kind === 'learner_reflection_pin') {
            const { fact } = await readTextbookHead(tx, originalEdit.id);
            const { pending } = await readReflectionPins(tx, fact);
            if (purpose !== STORAGE || !pending.some(item => item.sourceId === edit.sourceId && item.sourceRev === edit.sourceRev &&
                item.accessEpoch === edit.accessEpoch && item.conceptId === edit.conceptId && item.blockId === edit.blockId &&
                item.quoteRange?.start === edit.quoteRange?.start && item.quoteRange?.end === edit.quoteRange?.end)) {
              throw requestError(409, '原话或授权已变化，请刷新教材。');
            }
          }
          return {
            kind: 'written' as const,
            receipt: await sendContent(learner, tx, {
              actor: 'learner', purpose, type: reviseTextbookCommand, id: cmdKey, input: originalEdit,
            }),
          };
        });
        return outcome.kind === 'conflict'
          ? conflict('CLIENT_EDIT_SEQ_CONFLICT', input, originalEdit, requestId, outcome.receipt)
          : writeReceipt(outcome.receipt, requestId, originalEdit);
      } catch (error) {
        if (
          error instanceof Error &&
          (error.message === '目标事实不是教材页。' || error.message === `Fact type is not registry-owned: ${originalEdit.id}`) &&
          (await get({ learner, id: originalEdit.id, purpose: input.purpose })).kind === 'legacyNote'
        ) throw requestError(409, '旧笔记保留原所有者，只能读取，不能作为教材修订。');
        const { kind } = classifyKernelError(error);
        if (kind === 'revision_conflict' || (error instanceof Error && error.message === 'Fact update conflict'))
          return conflict('REVISION_CONFLICT', input, originalEdit, requestId);
        if (kind === 'duplicate_command') return conflict('REQUEST_ID_CONFLICT', input, originalEdit, requestId);
        return translateWrite(error);
      }
    },
    generate: protectTextbookOutput('generate', async (
      input: Record<string, unknown>, signal?: AbortSignal, onStage?: (stage: string) => Promise<void> | void, jobId?: string,
    ) => {
      const learner = defaultLearner(input.learner);
      const { requestId, mode, topic, primaryConceptId, allConceptIds } = parseTextbookGenerateRequest(input);
      await onStage?.('connect');
      let prepared!: { context: ConceptAuthoringContext; witnesses: ReturnType<typeof authoringWitnesses> };
      const authored = await runAuthoringEffect({
        scope: 'textbook-generate', requestId: jobId ? stableId('textbook-job', requestId, jobId) : requestId,
        learner, ...(signal ? { signal } : {}), missing: '教材模型未给出确定回执。',
        prepare: async resolution => {
          const { context, craftPlaybooks, witnesses, snapshots } = await hostFor(learner).snapshot(async tx => {
            const { context, craftPlaybooks, snapshots } = await loadAuthoringBasis(tx, {
              ...(topic ? { topic } : {}), ...(primaryConceptId ? { conceptId: primaryConceptId } : {}),
              ...(allConceptIds.length ? { conceptIds: allConceptIds } : {}), mode,
              allowUnverifiedPractice: !authoring?.verificationConfigured,
              surface: mode === 'cheatsheet' ? 'textbook_cheatsheet' : 'textbook_full', includeCraftPlaybooks: true,
            }, resolution.maySend);
            if (allConceptIds.some(id => !context.conceptIds.includes(id)))
              throw new RequestError(404, '部分知识点当前不可用于编书，请核对教学授权。', 'no_sufficient_basis');
            if (!context.hasSufficientBasis)
              throw new RequestError(404, '当前还没有足够的学习资料或练习记录作为教材依据。', 'no_sufficient_basis');
            return { context, craftPlaybooks, snapshots, witnesses: authoringWitnesses(snapshots, context.witnessFactIds) };
          });
          if (!context.topic?.trim()) throw new RequestError(400, '缺少教材主题，无法生成教材。');
          prepared = { context, witnesses };
          await onStage?.('thinking');
          return {
            purpose: teaching, facts: snapshots,
            input: {
              mode, topic, ...(primaryConceptId ? { conceptId: primaryConceptId } : {}),
              ...(allConceptIds.length ? { conceptIds: allConceptIds } : {}), provider: resolution.provider.model,
            } as Json,
            run: async providerEffectId => {
              let representationPlan;
              if (mode === 'full' && researchFn) {
                try {
                  const res = await researchFn({
                    topic: context.topic, mode,
                    mistakes: context.mistakes.map(m => m.summary).slice(0, 6),
                    stickingPoints: context.stickingPoints.map(s => (typeof s === 'string' ? s : s.excerpt)).slice(0, 6),
                    sourceTitles: context.sourceSnippets.map(s => s.title).slice(0, 6),
                    ...(craftPlaybooks.length ? { craftPlaybooks } : {}),
                  }, {
                    provider: resolution.provider, requestId: stableId(providerEffectId, 'rep-research'),
                    transport: authoringTransport, timeoutMs: 60_000, ...(signal ? { signal } : {}),
                  });
                  representationPlan = res.plan;
                } catch (err) {
                  if (signal?.aborted) throw err;
                }
              }
              return authorBook(
                {
                  ...context, mode, ...(craftPlaybooks.length ? { craftPlaybooks } : {}),
                  ...(representationPlan ? { representationPlan } : {}),
                },
                {
                  provider: resolution.provider, requestId: providerEffectId, transport: authoringTransport,
                  ...(signal ? { signal } : {}),
                }, authoring?.authorTextbook,
              );
            },
          };
        },
      });
      await onStage?.('writing');
      const built = await prepareBook({
        requestId, draft: authored.draft, purpose: teaching,
        context: {
          learner, hasSufficientBasis: true, topic: prepared.context.topic,
          ...(prepared.context.concept ? { conceptId: prepared.context.concept.id } : {}),
          conceptIds: prepared.context.conceptIds, witnesses: prepared.witnesses,
          candidateQuestions: prepared.context.candidateQuestions ?? [],
        },
      }).catch(rethrowEndpointError);
      const token = commandId(stableId('textbook-generate', requestId, 'page'));
      await hostFor(learner).lockedTx(async tx => {
        signal?.throwIfAborted();
        const bound = hostFor(learner).boundHandler([contentModule], hooks, tx);
        await publishBook(bound, teaching, token, built.page, { requestId, edges: built.edges });
      }).catch(translateWrite);
      return {
        ...built.summary, href: `/textbooks/page#textbook=${encodeURIComponent(built.summary.id)}`,
        undo_token: token,
      };
    }),
    assist: protectTextbookOutput('assist', async (
      input: { learner?: unknown; id: unknown; requestId?: unknown; blockId?: unknown; action?: unknown; note?: unknown },
      signal?: AbortSignal,
    ) => {
      const [learner, id, requestId] = [defaultLearner(input.learner), parsedPageId(input.id), clientRequest(input.requestId)];
      const [blockId, action] = [parseField(input.blockId, 'blockId', key), input.action];
      if (action !== 'analogy' && action !== 'interactive_lab')
        throw fieldError('action', '共创助手动作无效。', action);
      if (input.note !== undefined && typeof input.note !== 'string') throw fieldError('note', '补充说明无效。', input.note);
      const note = typeof input.note === 'string' && input.note.trim() ? input.note.trim().slice(0, 240) : undefined;
      const snap = await runRead(learner, async (tx, check) => {
        const fact = await readFact(tx, check, STORAGE, id);
        if (fact.type !== textbookPageType) throw requestError(404, '这份内容不是个人教材。');
        const page = textbookPageFrom(fact);
        const idx = page.blocks.findIndex(b => b.id === blockId);
        if (idx < 0) throw requestError(404, '找不到目标段落。');
        const targetText = extractBlockSummaryText(page.blocks[idx]!.body) || page.title;
        const surroundingContext = page.blocks.slice(Math.max(0, idx - 2), Math.min(page.blocks.length, idx + 3))
          .filter(b => b.id !== blockId).map(b => extractBlockSummaryText(b.body)).filter(Boolean).join('\n').slice(0, 1_600);
        return { fact, page, targetText, surroundingContext, readPurpose: preferredPurpose(fact.purpose) };
      });
      const assisted = await runAuthoringEffect({
        scope: 'textbook-assist', requestId, learner, ...(signal ? { signal } : {}), missing: '共创助手未给出确定回执。',
        prepare: async resolution => {
          if (!resolution.maySend(snap.fact)) throw requestError(403, '当前模型尚未获准读取该教材。');
          const assembledContext = await hostFor(learner).snapshot(tx =>
            assembleTeachingContext(tx, 'textbook_full', resolution.maySend, {
              query: `${snap.page.title} ${snap.targetText}`.slice(0, 160)
            })
              .catch(() => undefined),
          );
          return {
            purpose: snap.readPurpose, facts: new Map([[snap.fact.ref.id, snap.fact]]),
            input: { id, blockId, action, ...(note ? { note } : {}), provider: resolution.provider.model } as Json,
            run: providerEffectId => assistFn({
              pageTitle: snap.page.title, targetText: snap.targetText, action,
              ...(snap.surroundingContext ? { surroundingContext: snap.surroundingContext } : {}),
              ...(note ? { note } : {}), ...(assembledContext ? { assembledContext } : {}),
            }, {
              provider: resolution.provider, requestId: providerEffectId, transport: authoringTransport, ...(signal ? { signal } : {}),
            }),
          };
        },
      });
      const cmdId = commandId(stableId('textbook-assist', learner, id, requestId));
      const insertedBlockId = `assist-${stableId('textbook-assist-blk', learner, id, requestId).slice(-16).toLowerCase()}`;
      const handled = await writeTx(learner, async tx => {
        const recorded = await readRecordedCommand(tx, cmdId);
        if (recorded?.state === 'done') return (recorded.receipt as CommandReceipt).wrote[0]!.rev;
        const { fact: current, page } = await readTextbookHead(tx, id);
        if (!page.blocks.some(b => b.id === blockId)) throw requestError(404, '找不到目标段落。');
        const receipt = await sendContent(learner, tx, {
          actor: 'learner', purpose: STORAGE, type: reviseTextbookCommand, id: cmdId,
          input: {
            id, expectedRev: current.ref.rev, clientEditSeq: current.ref.rev + 1,
            edits: [{ kind: 'insert_after', blockId: insertedBlockId, afterId: blockId, body: assisted.body }],
          },
        });
        return receipt.wrote[0]!.rev;
      });
      return { id, rev: handled, insertedBlockId, action, undo_token: cmdId, page: await get({ learner, id }) };
    }),
    linkConcept: async (input: {
      learner?: unknown; id: unknown; requestId?: unknown; conceptId?: unknown; title?: unknown; summary?: unknown; blockId?: unknown;
    }) => {
      const [learner, id, requestId] = [defaultLearner(input.learner), parsedPageId(input.id), clientRequest(input.requestId)];
      const blockId = input.blockId == null || input.blockId === '' ? undefined : parseField(input.blockId, 'blockId', key);
      const targetConceptId = input.conceptId == null || input.conceptId === '' ? undefined : parsedPageId(input.conceptId, 'conceptId');
      const rawTitle = str(input.title);
      const normalized = !targetConceptId && rawTitle.length <= 120 ? normalizeKnowledgeName(rawTitle) : '';
      if (!targetConceptId && !normalized)
        throw fieldError('title', '请指定已有知识点或输入新知识点名称。', input.title);
      if (input.summary != null && typeof input.summary !== 'string') throw fieldError('summary', '知识点摘要无效。', input.summary);
      const summary = str(input.summary).slice(0, 600);
      const linked = await writeTx(learner, async tx => {
        const read = createCommandReadContext(tx, STORAGE);
        const { fact, page } = await readTextbookHead(tx, id);
        if (blockId !== undefined && !page.blocks.some(b => b.id === blockId)) throw requestError(404, '找不到要关联的教材段落。');
        const pageUse = sourceUseOf(fact);
        const entityPurpose = preferredPurpose(fact.purpose);
        let conceptFact: FactSnapshot;
        if (targetConceptId) {
          conceptFact = await readFollowingOr404(read, targetConceptId, '找不到目标知识点。');
          if (conceptFact.type !== assetType || (conceptFact.value as { kind?: string } | null)?.kind !== 'concept')
            throw requestError(404, '找不到目标知识点。');
        } else {
          const existing = await openKnowledgeName(read, 'concept', normalized);
          if (existing) conceptFact = existing.snapshot;
          else {
            const newEntityId = factId(stableId('textbook-concept-entity', learner, normalized));
            await sendContent(learner, tx, {
              actor: 'learner', purpose: entityPurpose, type: 'content.createKnowledgeEntity',
              id: commandId(stableId('textbook-concept-create', learner, id, requestId)),
              input: {
                id: newEntityId, purpose: entityPurpose,
                entity: { kind: 'concept', canonicalName: rawTitle, aliases: [], merged_into: null },
                resolution: { decision: 'no-match', reason: '在活教材中新建并关联知识点', candidates: [], sourceUses: [pageUse] },
                ...(summary ? { summary } : {}),
              },
            });
            conceptFact = await read.fact(newEntityId, { mode: 'following' });
          }
        }
        const title = extractConceptTitle(conceptFact.value as Record<string, unknown>, rawTitle || conceptFact.ref.id);
        const existing = (await chapterEdges(tx, id, STORAGE, 'id')).find(edge =>
          edge.kind === 'explains' && edge.conceptId === conceptFact.ref.id && (edge.blockId ?? undefined) === blockId);
        if (existing) return { id: conceptFact.ref.id, title, edgeId: existing.edgeId, edgeRev: existing.edgeRev };
        const conceptUse = sourceUseOf(conceptFact);
        const linkPurpose: 'storage' | 'teaching' =
          entityPurpose === teaching && preferredPurpose(conceptFact.purpose) === teaching ? teaching : STORAGE;
        const edgeReceipt = await sendContent(learner, tx, {
          actor: 'learner', purpose: linkPurpose, type: createKnowledgeEdgeCommand,
          id: commandId(stableId('textbook-concept-edge-cmd', learner, id, requestId)),
          input: parseEdgeWrite({
            id: factId(stableId('textbook-concept-edge', learner, id, conceptFact.ref.id, blockId ?? '', requestId)),
            purpose: linkPurpose,
            edge: {
              kind: 'explains', from: { kind: 'chapter', sourceUse: pageUse, ...(blockId ? { blockId } : {}) },
              to: { kind: 'concept', sourceUse: conceptUse }, sourceUses: [pageUse, conceptUse], scope: page.title,
            },
          }),
        });
        const edge = edgeReceipt.wrote[0]!;
        return { id: conceptFact.ref.id, title, edgeId: edge.id, edgeRev: edge.rev };
      });
      return { ...linked, ...(blockId ? { blockId } : {}), linkedConcepts: await linkedConceptsOf(learner, id) };
    },
    unlinkConcept: async (input: { learner?: unknown; id: unknown; edgeId: unknown }) => {
      const [learner, id, edgeId] = [defaultLearner(input.learner), parsedPageId(input.id), parsedPageId(input.edgeId, 'edgeId')];
      await writeTx(learner, async tx => {
        const edgeFact = await readFollowingOr404(createCommandReadContext(tx, STORAGE), edgeId, '找不到该知识点关联。');
        const ev = edgeFact.value as EdgeShapeLike;
        if (edgeFact.type !== knowledgeEdgeType || (ev?.from?.sourceUse?.id !== id && ev?.to?.sourceUse?.id !== id))
          throw requestError(404, '找不到该知识点关联。');
        await sendContent(learner, tx, {
          actor: 'learner', purpose: STORAGE, type: withdrawKnowledgeEdgeCommand,
          id: commandId(stableId('textbook-concept-unlink', learner, id, edgeId, String(edgeFact.ref.rev))),
          input: { id: edgeFact.ref.id, expectedRev: edgeFact.ref.rev },
        });
      });
      return { status: 'unlinked' as const, edgeId, linkedConcepts: await linkedConceptsOf(learner, id) };
    },
  };
}
export const createTextbookCommand = 'content.createTextbookPage';
export const reviseTextbookDraftCommand = 'content.reviseTextbookDraft';
export const reviseTextbookCommand = 'content.reviseTextbookPage';
const followingRead = { mode: 'following' } as const;
const savePageRetry = { tool: 'save_page' as const, args: {}, why: '按工具声明提供新建字段或局部修改。' };
const reopenTextbookAction = (refs: string | string[]) => ({ tool: 'open_learning' as const, args: { refs }, why: '重新打开当前获准的依据及页版本。' });
function classifyWorkspaceTextbookWriteError(cause: unknown) {
  if (!(cause instanceof Error)) return null;
  const { message } = cause;
  if (isKernelErrorKind(cause, 'revision_conflict') || message === 'Only an unedited companion draft can be revised') {
    return { code: 'version_conflict', field: 'expected_rev', message: '教材版本已变更，请重新打开。', reopen: true } as const;
  }
  if (message === '教材依据已变更。') return { code: 'basis_stale', field: 'links', message: '教材来源已变更。', reopen: true } as const;
  return /^(教材|请先打开教材块|引用|插入位置|来源)/.test(message)
    ? { code: 'invalid_args', field: 'patch', message, reopen: false } as const
    : null;
}

export function openWorkspaceTextbook(options: {
  db: Db; turn: string; authorize(tx: ReadTransaction): Promise<void>; maySend: WorkspaceSourceRecipient;
  opened: ReadonlyMap<string, WorkspaceWitness>; basis(): readonly WorkspaceWitness[];
  currentPage?: { id: string; rev: number } | undefined; saved(receipt: WorkspaceWriteReceipt, witness?: WorkspaceWitness): void;
}) {
  const { db, turn, opened } = options;
  const host = studioHost(db, { actor: 'companion' });
  const reader = (tx: ReadTransaction) => purposeReader(tx, options.maySend);
  const err = (code: ToolErrorCode, field: string, message: string, next: ToolNext = savePageRetry) =>
    learningToolError(code, field, message, next);
  function parsePageRequest(args: Record<string, unknown>, step: number) {
    let parsed: ReturnType<typeof parseSavePage>;
    try { parsed = parseSavePage(args); } catch (cause) {
      return err('invalid_args', 'args', cause instanceof Error ? cause.message : '教材保存参数无效。');
    }
    const links = args.links ?? [];
    if (!Array.isArray(links) || links.length > openLearningLimit || !links.every(l => typeof l === 'string'))
      return err('invalid_args', 'links', '请提供至多 8 个本轮已打开的来源引用。');
    const references = links.map(parseLearningReference);
    if (references.some(r => !r)) return err('invalid_args', 'links', '请使用记录 id 或 sourceRef。');
    const missingLink = findUnopenedTextbookLink(references.filter(r => r !== undefined), opened);
    if (missingLink) return err('evidence_not_opened', 'links', '请先打开要使用的来源。', reopenTextbookAction(missingLink));
    const cmdKey = commandId(stableId('save-page-command', turn, String(step)));
    const base = parsed.kind === 'patch'
      ? (parsed.ref === 'current_page' ? options.currentPage : parseLearningReference(parsed.ref)) : undefined;
    const target = typeof base === 'string' ? { id: base, rev: undefined } : base && ('fact' in base ? base.fact : base);
    const id = factId(target?.id ?? stableId('save-page', turn, String(step)));
    if (parsed.kind === 'patch' && !base) return err('invalid_args', 'ref', '请使用已打开的个人教材引用。', reopenTextbookAction(parsed.ref));
    if (violatesTextbookBlockAnchor(base, parsed)) return err('invalid_args', 'patch', '块引用只可修改该块或在其后插入。', reopenTextbookAction(id));
    return { parsed, cmdKey, id, pinned: target?.rev, reopen: target?.id ?? links };
  }
  return async (args: Record<string, unknown>, step: number) => {
    const request = parsePageRequest(args, step);
    if ('ok' in request) return request;
    const { parsed, cmdKey, id, pinned, reopen } = request;
    const finishSaved = (rev: number, title: string, epoch: string) => {
      options.saved(
        { id, rev, title, page: { status: 'saved', undo_token: cmdKey } },
        { id, rev, type: textbookPageType, epoch, mode: 'pinned' },
      );
      return { ok: true, status: 'saved', ref: id, rev, undo_token: cmdKey };
    };
    try {
      const basis = parseTextbookBasis(
        options.basis().filter(w => w.id !== id).map(({ id: wId, rev, epoch, type }) => ({ id: wId, rev, epoch, type })),
      );
      const handle = host.boundHandler([await studioModule('content')], {
        ...createStudioCommandHooks({ afterFactsChanged: options.authorize }),
        async beforeProposal(tx, request) {
          await options.authorize(tx);
          const input = parseTextbookRevision(request.input);
          const read = reader(tx);
          if ((await read.fact(input.id, followingRead)).ref.rev !== input.expectedRev)
            throw new Error(`Fact revision conflict: ${input.id}`);
          await checkTextbookBasis(read, input.basis ?? []);
        },
      });
      if (parsed.kind === 'create') {
        const { receipt } = await propose_revision(handle, {
          actor: 'companion', purpose: teaching, id: cmdKey, type: createTextbookCommand,
          input: { id, clientEditSeq: step, purpose: [STORAGE, teaching], page: { ...parsed.page, basis } },
        });
        return finishSaved(receipt.wrote[0]!.rev, parsed.page.title, '0');
      }
      const versions = [...opened.values()].filter(w =>
        w.id === id && w.type === textbookPageType && (pinned === undefined || w.rev === pinned));
      const openedHead = versions.findLast(w => w.rev === parsed.expectedRev) ?? versions.at(-1);
      if (!openedHead) return err('evidence_not_opened', 'ref', '本轮尚未打开这份教材版本。', reopenTextbookAction(id));
      if (parsed.expectedRev !== undefined && parsed.expectedRev !== openedHead.rev)
        return err('version_conflict', 'expected_rev', '预期版本和已打开版本不一致。', reopenTextbookAction(id));
      const input = parseTextbookRevision({ id, expectedRev: openedHead.rev, clientEditSeq: step, edits: parsed.edits, basis });
      const plan = await host.snapshot(async tx => {
        const read = reader(tx);
        const [current, existing] = await Promise.all([read.fact(id, followingRead), readRecordedCommand(tx, cmdKey)]);
        if (!existing && current.ref.rev !== input.expectedRev) throw new Error(`Fact revision conflict: ${id}`);
        await checkTextbookBasis(read, input.basis ?? []);
        const [draft, preview, baseFact] = await Promise.all([
          existing ? existing.type === reviseTextbookDraftCommand : isUneditedCompanionDraft(tx, id),
          previewTextbookRevision({ learner: tx.learner, read }, input, parsed.positioned),
          read.fact(id, { mode: 'pinned', rev: input.expectedRev }),
        ]);
        const page = textbookPageFrom(baseFact);
        await checkTextbookBasis(read, page.basis ?? []);
        const sticky = stickyTextbookBlocks(page);
        const protectedBlock = input.edits.some(edit => sticky.has(edit.blockId));
        return { title: page.title, epoch: current.accessEpoch, draft: draft && !protectedBlock, preview };
      });
      const previewFailure = findTextbookPreviewFailure(plan.draft || parsed.positioned, plan.preview.items);
      if (previewFailure) return err('invalid_args', 'patch', previewFailure, reopenTextbookAction(id));
      const result = await propose_revision(handle, {
        actor: 'companion', purpose: teaching, id: cmdKey,
        type: plan.draft ? reviseTextbookDraftCommand : reviseTextbookCommand, input,
      }, { sticky: !plan.draft });
      if (result.autonomy !== 'green') {
        options.saved({ id, rev: input.expectedRev, title: plan.title, page: { status: 'proposed', proposalId: cmdKey } });
        const { base, items } = plan.preview;
        return {
          ok: true, status: 'proposed', ref: id, rev: input.expectedRev, proposalId: result.proposal_id, base, items,
          ...(result.confirmationRequired && { confirmationRequired: true }),
        };
      }
      return finishSaved(result.receipt.wrote[0]!.rev, plan.title, plan.epoch);
    } catch (cause) {
      if (isFactUnavailable(cause))
        return err('access_revoked', 'ref', '本轮打开的教材或来源已不可用。', reopenTextbookAction(reopen));
      const classified = classifyWorkspaceTextbookWriteError(cause);
      if (!classified) throw cause;
      const { code, field, message } = classified;
      const next = classified.reopen ? reopenTextbookAction(code === 'basis_stale' ? reopen : id) : savePageRetry;
      return err(code, field, message, next);
    }
  };
}
