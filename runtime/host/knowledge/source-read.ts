import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import { learningPythonReadLabel, questionNegativeRefs } from '@mangekyo/teaching/question-read-receipts';
import {
  createAuthorizedFactReader,
  FactReadDeniedError,
  factId,
  isExternalSourceUnconfirmed,
  isFactNotFound,
  isFactReadDenied,
  isFactUnavailable,
  listCompletedEffects,
  listEffectRows,
  listErasureRequestsRows,
  listSlotStates,
  parseManifest,
  readable,
  readCommandsLog,
  readEdgeDirectory,
  readFactOrigin,
  readFactRevHistory,
  readObjectCatalog,
  revisionsOnlyChangeGrants,
  snapshotFactReaders,
  turnOnlyPurpose,
  type ExternalSourceCheck,
  type ExternalSourceRecipient,
  type FactId,
  type FactSnapshot,
  type Json,
  type ReadContext,
  type ReadTransaction,
  type Revision,
  type Tick,
} from '@mangekyo/kernel/host-api';
import { preservesUnexposedPractice } from '@mangekyo/module-activity/views/arithmetic-practice-history';
import passageAnnotation from '@mangekyo/module-activity/facts/passage-annotation';
import { helpExposureType } from '@mangekyo/module-activity/views/help-exposure-values';
import { materialType, storagePurpose, textMaterial } from '@mangekyo/module-activity/views/library-values';
import { isCuriosityIsolated } from '@mangekyo/module-learner/views/curiosity-isolation';
import { parseMisconceptionPattern, misconceptionPatternType, type MisconceptionPattern } from '@mangekyo/module-learner/views/misconception-pattern';
import {
  resolveMisconceptionParent, type MisconceptionParentReader,
} from '@mangekyo/module-content/views/misconception-source';
import { classifyPatternSource } from '@mangekyo/module-learner/views/misconception-state';
import { readIndependentSealedPractice } from '@mangekyo/module-activity/views/sealed-practice';
import teachingFeedbackSlot from '@mangekyo/module-activity/slots/feedback';
import {
  isSourceFactId,
  sourceReference,
  sourceRefV1,
  type SourceAnchorV1,
  type SourceFactRef,
  type SourceRefV1,
} from '@mangekyo/module-activity/views/source-values';
import { studyTurn, studyTurnType } from '@mangekyo/module-activity/views/turn-values';
import { isOwnWordsClaim } from '@mangekyo/module-activity/views/takeaway-values';
import { claimType } from '@mangekyo/module-companion/views/claim';
import { checkMemoryClaimsCurrent } from '@mangekyo/module-companion/views/memory-claims';
import { posttestSubmissionType } from '@mangekyo/module-activity/views/retention-posttest';
import {
  sameWorkbookJson, workbookAttempt, workbookAttemptType, workbookPaper, workbookPaperType,
  type WorkbookAttempt,
} from '@mangekyo/module-activity/views/workbook-values';
import { readFrozenWorkbookBank } from '@mangekyo/module-activity/views/workbook-bank';
import { frozenWorkbookRevision, licensedQuestionCopy } from '@mangekyo/module-activity/views/evidence-read';
import { readActivitySubmissionBirth } from '@mangekyo/module-activity/views/learning-attempt-read';
import type { StudioDiagnosisAccess } from '@mangekyo/module-activity/views/diagnosis-contracts';
import { currentIntakeBasis } from '@mangekyo/module-content/views/intake-question-bank';
import { isWorkbookUnavailable } from '@mangekyo/module-activity/views/workbook-read-helpers';
import {
  catchUnavailable, memoAsync, optionalRecord, recordAt, tryOr,
} from '@mangekyo/module-activity/views/validation';
import { openedSubmission, projectSource as project } from '@mangekyo/module-activity/views/workspace';
import {
  workspaceEntry, workspaceEntryType, WorkspaceInputError, workspaceShareableTypes,
} from '@mangekyo/module-activity/views/workspace-entry-values';
import { WorkspaceSearchError } from '@mangekyo/module-activity/views/workspace-search';
import { verifyWorkspaceEntryBasis } from '@mangekyo/module-activity/views/workspace-values';
import { captureSourceType, isExternalSourceData, sourceEnvelope } from '@mangekyo/module-capture/views/source';
import { boardBasisReader, isBoardCandidate } from './board-basis.ts';
import { intakeFactType, type IntakeDocument } from '@mangekyo/module-capture/views/intake-document';
import { permittedMaterialIds } from '../core/learning-materials.ts';
import { listMemoryHolds } from './memory-holds.ts';
import {
  annotationAnchor, extractPassageBlocks, INTAKE_REF, OWN_REF, projectionFromPayload,
} from './bus-passage-ref.ts';
import { applyWidenedBasisEpochs, resolveWithWidenedBasis } from '@mangekyo/module-content/views/textbook-view';
import { independentArithmeticV1, openArithmeticPractice } from '@mangekyo/module-content/views/arithmetic-practice';
import { stripMkxToFallback } from '@mangekyo/presentation-runtime/mkx';
import {
  AssetBasisError, assetBlockText, assetBodyReference, assetType, checkQuestionTeachingSources,
  isPurposeWidenedContinuation, openAssetReference, parseAsset, questionPrompt, type Asset, type QuestionAsset,
} from '@mangekyo/module-content/views/asset-contract';
import {
  hasHeldKnowledgeSource,
  KnowledgeEdgeBasisError,
  knowledgeEdgeEvidenceType,
  knowledgeEdgeType,
  knowledgeUseKey,
  matchingKnowledgeEdgeEvidence, motifCheckText,
  parseEdgeEvidence,
  parseKnowledgeEdge, verifyKnowledgeEdge,
  type KnowledgeEdge,
  type KnowledgeEdgeKind,
} from '@mangekyo/module-content/views/knowledge-edge';
import { openTextbookReference, textbookPageFrom, textbookPageType } from '@mangekyo/module-content/views/textbook-page';
import { arr, rec as objRec } from '@mangekyo/module-learner/views/mastery';
import { traverseKnowledgeGraph, type Traversed } from '@mangekyo/module-plan/views/knowledge-traversal';
import { explicitTurnFocus, teachingMemoryBasis } from './teaching-memory-basis.ts';
import type { GraphRefusalState } from '@mangekyo/module-content/views/graph-evolution';
import { externalSourceRecipient } from '../core/endpoint-kit.ts';
import {
  checkStudioExternalFact,
  externalSourceSendBasis,
  savedExternalSourceWitnesses,
  verifyExternalSourceFact,
} from '../core/external-source-host.ts';
import {
  modelRecipientId, purpose as teachingPurpose, storageRead, syntheticStudyRecords, teachingRead,
} from '../core/identity.ts';
import {
  intakeTextOf,
  isMaterialIntakePair,
  materialIntakeReference,
  readOwnStudyTurn,
  relatedIntakeId,
  relatedMaterialId,
  teachingTurnAllowed,
  textSlice,
} from '../core/reading.ts';
import { decodeReadCursor, encodeReadCursor, readCursorAuthority } from './read-cursor.ts';
import { acceptsExtendedSourceRoot, verifyExtendedSourceBasis } from './source-read-domains.ts';

export type SourceReadMode = 'pinned' | 'following';
export type SourceTrack = (fact: FactSnapshot, mode?: SourceReadMode, submissionOnly?: true) => void;
export type WorkspaceSourceRecipient = ExternalSourceRecipient;
const vocabularyAccess = Symbol('vocabulary');
export type SourceAccess = {
  track?: SourceTrack;
  trackWorkbookBasis?: (basis: NonNullable<Awaited<ReturnType<typeof openWorkbookQuestionSources>>>) => void;
  exactReadModes?: true;
  trackAssetBasis?: true;
  rootType?: string;
  held?: ReadonlySet<string>;
  readExternalWitness?: (fact: FactSnapshot) => Promise<FactSnapshot>;
} & ({ recipient: 'learner' } | {
  recipient: 'workspace'; maySend: WorkspaceSourceRecipient; purpose?: string; ownerExternalRead?: true; [vocabularyAccess]?: true;
});
export type ResolvedWorkspaceSource = {
  readonly id: FactId;
  readonly rev: Revision;
  readonly sourceRef: SourceRefV1;
  readonly kind?: string;
  readonly title: string;
  readonly content: string | number | null;
  readonly [key: string]: unknown;
};
export type GraphQuery = {
  conceptId: string;
  hops: number;
  direction: 'inbound' | 'outbound' | 'both';
  edgeKinds: readonly KnowledgeEdgeKind[];
  conceptsOnly?: boolean;
  cursor?: string;
  skipEdges?: number;
  maxBytes?: number;
  filterDigest?: unknown;
};
export type EdgeHit = Traversed<NonNullable<Awaited<ReturnType<typeof openKnowledgeEdge>>>['value']>;

const whole: SourceAnchorV1 = { kind: 'whole' };
const widenedBasis = new AsyncLocalStorage<ReadonlyMap<string, string>>();
const isEndpointType = (type: string) =>
  type === workspaceEntryType || type === assetType || type === textbookPageType || type === misconceptionPatternType;
const graphReadUnavailable = (error: unknown) => isFactUnavailable(error) || error instanceof KnowledgeEdgeBasisError;

export const sourcePurpose = (access: SourceAccess) =>
  access.recipient === 'learner' ? storagePurpose : (access.purpose ?? teachingPurpose);
export const sourceMaySend = (access: SourceAccess, fact: FactSnapshot) => access.recipient === 'learner' || access.maySend(fact);

const withWidened = <T extends Parameters<typeof applyWidenedBasisEpochs>[0]>(raw: T) =>
  applyWidenedBasisEpochs(raw, widenedBasis.getStore() ?? new Map()) as T;
const parseAssetFact = (fact: FactSnapshot) => withWidened(parseAsset(fact.value));

const isNamedKnowledgeEntity = (asset: Asset) =>
  (asset.kind === 'concept' || asset.kind === 'method' || asset.kind === 'archetype') && !!asset.title.trim();

type SourceReader = ReturnType<typeof createAuthorizedFactReader>;
const sourceReader = (readers: ReturnType<typeof snapshotFactReaders>, access: SourceAccess) =>
  readers(sourcePurpose(access), fact => sourceMaySend(access, fact));
const readPinned = (reader: SourceReader, ref: SourceFactRef) =>
  reader.fact(factId(ref.id), { mode: 'pinned', rev: ref.rev as Revision });
const questionAnchor = (anchor: SourceAnchorV1) => anchor.kind === 'question' && anchor.itemId === 'question';
const acceptsRoot = (fact: FactSnapshot, access: SourceAccess, ref?: SourceRefV1) =>
  (!access.rootType || fact.type === access.rootType) && (!ref || fact.type === ref.fact.type) &&
  (fact.type === assetType || fact.type === intakeFactType || fact.type === textbookPageType ||
    fact.type === misconceptionPatternType || fact.type === passageAnnotation.type ||
    workspaceShareableTypes.includes(fact.type) || acceptsExtendedSourceRoot(fact));

async function validOriginal(reader: SourceReader, ref: SourceRefV1, access: SourceAccess): Promise<boolean> {
  const original = await readPinned(reader, ref.fact);
  if (!acceptsRoot(original, access, ref)) return false;
  const { anchor, textFact } = ref;
  if (textFact) {
    const text = await readPinned(reader, textFact);
    if (!isMaterialIntakePair(original.ref.id, text)) return false;
    if (anchor.kind !== 'text') return !!project(text, anchor, access.recipient);
    const oldText = intakeTextOf(text).text;
    const slice = textSlice(oldText, anchor.start, anchor.end - anchor.start);
    return !!project(text, { ...anchor, start: slice.offset, end: slice.nextOffset ?? oldText.length }, access.recipient);
  }
  if (original.type !== assetType) return !!project(original, anchor, access.recipient);
  if (questionAnchor(anchor)) {
    const asset = parseAssetFact(original);
    return asset.kind === 'question' && !!questionPrompt(asset);
  }
  if (anchor.kind === 'whole' && isNamedKnowledgeEntity(parseAssetFact(original))) return true;
  return !!(await openArithmeticPractice(reader, original.ref.id, original));
}

async function projectAsset(
  reader: SourceReader, fact: FactSnapshot, asset: Asset, anchor: SourceAnchorV1, pinnedQuestion: boolean,
) {
  if (anchor.kind !== 'whole' && !questionAnchor(anchor)) return;
  const rawTags = optionalRecord(fact.value)?.tags;
  const tags = Array.isArray(rawTags) ? rawTags.filter((t): t is string => typeof t === 'string') : [];
  if (anchor.kind === 'whole' && isNamedKnowledgeEntity(asset)) {
    const content = asset.blocks
      .map(({ body }) => assetBlockText(body))
      .filter(Boolean)
      .join('\n\n');
    return {
      projection: {
        kind: asset.kind, title: asset.title, content: content || asset.title,
        ...(tags.length ? { tags } : {}),
      },
    };
  }
  const practice = pinnedQuestion ? undefined : await openArithmeticPractice(reader, fact.ref.id, fact);
  const question = practice ?? (asset.kind === 'question' ? { title: asset.title, prompt: questionPrompt(asset) } : undefined);
  if (!question) return;
  return {
    projection: {
      kind: 'question', title: question.title, content: stripMkxToFallback(question.prompt),
      ...(tags.length ? { tags } : {}),
    },
    state: practice?.state,
  };
}

function sourceTraversal(
  tx: ReadTransaction, access: SourceAccess, reader: Pick<SourceReader, 'fact'>,
  target?: { id: string; reference: SourceRefV1 | undefined },
) {
  const vocabulary = access.recipient === 'workspace' && access[vocabularyAccess];
  const hideHeld = access.recipient === 'workspace' && !access.ownerExternalRead;
  const holds = memoAsync(async () => access.held ?? listMemoryHolds(tx));
  const isHeld = async (id: string) => hideHeld && (await holds()).has(id);
  const seen = new Map<string, { fact: FactSnapshot; pinned: boolean }>();
  const linked = new Set<FactId>();
  const [path, checkedAttempts] = [new Set<string>(), new Set<string>()];
  const questionSources: Parameters<SourceTrack>[] = [];
  const heldFacts = holds;
  let rootAsset: Asset | undefined;

  // 选词重读获准的原文。只有每一版都只改用途，才能沿用旧材料依据。
  async function matchesBasis(source: FactSnapshot, { rev, epoch }: { rev: Revision; epoch: string }) {
    const exact = source.ref.rev === rev && source.accessEpoch === epoch;
    if (!vocabulary) return exact;
    const id = source.ref.id;
    if (!vocabularyMaterial(source.type)) {
      if (exact) return true;
      // 非材料依据沿用教材的逐版扩权规则。曾收窄用途的旧见证不能复用。
      const pinned = source.ref.rev === rev ? source : await reader.fact(id, { mode: 'pinned', rev });
      return Boolean(await isPurposeWidenedContinuation(reader, pinned, epoch));
    }
    const current = await reader.fact(id, { mode: 'following' });
    if (current.ref.rev === rev && current.accessEpoch === epoch) return true;
    const steps = current.ref.rev - rev;
    if (steps <= 0 || BigInt(current.accessEpoch) - BigInt(epoch) !== BigInt(steps)) return false;
    if (source.ref.rev !== rev) await reader.fact(id, { mode: 'pinned', rev, requirePurpose: teachingPurpose });
    return revisionsOnlyChangeGrants(tx, id, rev, current.ref.rev);
  }

  async function visitEntry(fact: FactSnapshot) {
    const entry = workspaceEntry(fact.value);
    const checkQuestions = target && access.recipient === 'workspace' &&
      (entry.kind === 'observation' || entry.kind === 'annotation');
    for (const witness of entry.basis) {
      const src = await visit(witness.id);
      if (!src || !await matchesBasis(src, witness)) return false;
      if (!checkQuestions || src.type !== workbookAttemptType || checkedAttempts.has(witness.id)) continue;
      const opened = await openWorkbookQuestionSources(tx, src, {
        ...access,
        purpose: sourcePurpose(access),
        track: (...proof: Parameters<SourceTrack>) => questionSources.push(proof),
      });
      if (!opened) return false;
      checkedAttempts.add(witness.id);
    }
    return entry.links.every(link => linked.has(factId(link)));
  }

  async function visitPage(fact: FactSnapshot, root: boolean) {
    const asset = fact.type === assetType ? parseAssetFact(fact) : undefined;
    if (root) rootAsset = asset;
    const page = asset ?? withWidened(textbookPageFrom(fact));
    const ownerPage = access.recipient === 'learner' && fact.type === textbookPageType;
    const classroom = fact.type === textbookPageType && page.basis?.some(b => b.type === 'activity.classroom');
    if (classroom && (await heldFacts()).has(fact.ref.id)) return false;
    for (const src of page.basis ?? []) {
      if (classroom && (await heldFacts()).has(src.id)) return false;
      const opened = await visit(src.id, src.rev, ownerPage ? src.type : undefined);
      if (classroom && !opened?.purpose.some(p => p === teachingPurpose || p === 'all')) return false;
      if (!opened || opened.type !== src.type || !await matchesBasis(opened, src)) return false;
    }
    for (const block of page.blocks) {
      const ref = assetBodyReference(block.body);
      if (!ref) continue;
      if (ref.fact.learner !== tx.learner || !(await visit(ref.fact.id, ref.fact.rev))) return false;
      await openTextbookReference(reader, ref);
    }
    return true;
  }

  async function visitPaper(paper: WorkbookAttempt['paper']) {
    // 冻结题库见证不含普通题源和整卷原件。选词还需核查二者，包括条目间接引用的卷。
    if (vocabulary) {
      if (paper.materialId && (await visit(paper.materialId))?.type !== materialType) return false;
      for (const { kind, sourceQuestionRef } of paper.questions) {
        if (kind === 'bank' || !sourceQuestionRef) continue;
        const ref = await licensedQuestionCopy(tx, sourceQuestionRef, teachingPurpose);
        const question = await visit(ref.id, ref.rev as Revision);
        if (!question || !isEndpointType(question.type)) return false;
      }
    }
    const bankSources: [FactSnapshot, SourceReadMode][] = [];
    await readFrozenWorkbookBank(reader, paper, (...proof) => bankSources.push(proof));
    for (const [src, mode] of bankSources) {
      if (!(await visit(src.ref.id, mode === 'pinned' ? src.ref.rev : undefined))) return false;
    }
    return true;
  }

  async function visitConcept(conceptId: string): Promise<boolean> {
    if ((await heldFacts()).has(conceptId)) return false;
    const fact = await visit(conceptId);
    if (!fact || fact.type !== assetType) return false;
    const asset = withWidened(parseAssetFact(fact));
    return asset.kind === 'concept' && (asset.merged_into === null || asset.merged_into === undefined);
  }

  async function visitPattern(pinned: FactSnapshot): Promise<boolean> {
    const held = await heldFacts();
    if (held.has(pinned.ref.id)) return false;
    let initial: MisconceptionPattern;
    try { initial = parseMisconceptionPattern(pinned.value); } catch { return false; }
    if (initial.withdrawn) return false;
    let current = await readable(() => reader.fact(pinned.ref.id, { mode: 'following' }));
    if (!current) return false;
    const seen = new Set<string>();
    let conceptId: FactId | undefined;
    for (let depth = 0; depth < 16; depth += 1) {
      if (seen.has(current.ref.id) || held.has(current.ref.id)) return false;
      seen.add(current.ref.id);
      let pattern: MisconceptionPattern;
      try { pattern = parseMisconceptionPattern(current.value); } catch { return false; }
      if (pattern.withdrawn) return false;
      if (conceptId === undefined) {
        conceptId = pattern.conceptId;
        if (!await visitConcept(conceptId)) return false;
      } else if (pattern.conceptId !== conceptId) return false;
      for (const entry of pattern.sourceRefs) {
        if (held.has(entry.id)) return false;
        const source = await visit(entry.id);
        if (!source || source.type !== entry.origin || objRec(source.value).turnOnly === true ||
            source.purpose.some(use => use === 'turn-only' || use.startsWith('turn-only:'))) return false;
        if (source.ref.rev === entry.rev) {
          if (source.accessEpoch !== entry.accessEpoch) return false;
        } else {
          if (entry.origin !== 'activity.workbookAttempt' || source.ref.rev < entry.rev) return false;
          if (BigInt(source.accessEpoch) - BigInt(entry.accessEpoch) !== BigInt(source.ref.rev - entry.rev)) return false;
          if (!await revisionsOnlyChangeGrants(tx, factId(entry.id), entry.rev as Revision, source.ref.rev)) return false;
        }
        if (entry.origin === 'activity.studyTurn' && !entry.turnUses?.length) return false;
        if (!await classifyPatternSource(reader as Pick<ReadContext, 'fact'>, pattern, entry, source)) return false;
      }
      if (pattern.mergedIntoId === null) return true;
      if (seen.has(pattern.mergedIntoId) || held.has(pattern.mergedIntoId)) return false;
      const nextId = pattern.mergedIntoId;
      const next = await readable(() => reader.fact(nextId, { mode: 'following' }));
      if (next?.type !== misconceptionPatternType) return false;
      current = next;
    }
    return false;
  }

  async function checkExternalFact(fact: FactSnapshot): Promise<boolean> {
    const ownerRead = access.recipient === 'learner' || access.ownerExternalRead;
    try {
      await checkStudioExternalFact(
        tx, fact,
        ownerRead ? storagePurpose : sourcePurpose(access),
        ownerRead ? 'learner' : access.maySend,
        access.readExternalWitness,
      );
      return true;
    } catch {
      return false;
    }
  }

  async function visitBasis(fact: FactSnapshot, root: boolean) {
    if (fact.type === workspaceEntryType) return visitEntry(fact);
    if (fact.type === misconceptionPatternType) return visitPattern(fact);
    if (fact.type === textbookPageType || fact.type === assetType) return visitPage(fact, root);
    if (fact.type === workbookPaperType) return visitPaper(workbookPaper(fact.value));
    // Root workspace submissions verify every paper source together before projection.
    if (root && fact.type === workbookAttemptType && access.recipient === 'workspace' && !vocabulary) return true;
    if (fact.type === workbookAttemptType) return visitPaper(workbookAttempt(fact.value).paper);
    if (fact.type === passageAnnotation.type) {
      const annotation = passageAnnotation.schema.parse(fact.value);
      if (annotation.deleted) return false;
      for (const witness of annotation.basis) {
        const opened = await visit(witness.id);
        if (!opened || !await matchesBasis(opened, witness)) return false;
      }
      return true;
    }
    const extended = await verifyExtendedSourceBasis({
      tx, recipient: access.recipient, purpose: sourcePurpose(access),
      reader: {
        fact: <Value = Json>(id: FactId, opts: Parameters<typeof reader.fact>[1]) =>
          reader.fact(id, opts) as Promise<FactSnapshot<Value>>,
      },
      isHeld, heldFacts,
      visit: (sid, rev, ownerBasis) => visit(sid, rev, ownerBasis), visitConcept,
      checkExternal: checkExternalFact,
      verifyAttemptSources: async (attempt, itemId) => {
        if (access.recipient !== 'workspace') return visitPaper(workbookAttempt(attempt.value).paper);
        const opened = await openWorkbookQuestionSources(tx, attempt, {
          ...access, purpose: sourcePurpose(access),
          track: (...proof: Parameters<SourceTrack>) => questionSources.push(proof),
        }, itemId);
        return Boolean(opened);
      },
    }, fact);
    if (extended !== undefined) return extended;
    return true;
  }

  async function visit(sourceId: string, revision?: Revision, ownerBasis?: string): Promise<FactSnapshot | undefined> {
    if ((await isHeld(sourceId)) || path.size >= 32 || seen.size >= 1024 || syntheticStudyRecords.has(sourceId)) return;
    const options = revision === undefined ? ({ mode: 'following' } as const) : ({ mode: 'pinned', rev: revision } as const);
    const fact = ownerBasis === 'activity.studyTurn'
      ? await readOwnStudyTurn(tx, sourceId, options)
      : await (ownerBasis === 'activity.classroom' || ownerBasis === teachingPurpose
          ? teachingRead(tx) : reader).fact(factId(sourceId), options);
    if (access.recipient === 'workspace' && isCuriosityIsolated(fact)) return;
    const ownerRead = access.recipient === 'learner' || access.ownerExternalRead;
    try {
      await checkStudioExternalFact(
        tx, fact,
        ownerRead ? storagePurpose : sourcePurpose(access),
        ownerRead ? 'learner' : access.maySend,
        access.readExternalWitness,
      );
    } catch (error) {
      if (isFactReadDenied(error) && error.reason === 'changed') throw error;
      throw new FactReadDeniedError('recipient', '外部来源或选源对当前接收人已不可用。');
    }
    const key = `${sourceId}:${fact.ref.rev}`;
    if (path.has(key)) return;
    const visited = seen.get(key);
    if (visited) {
      if (revision === undefined) visited.pinned = false;
      return visited.fact;
    }
    const root = !path.size && sourceId === target?.id;
    if (root && !acceptsRoot(fact, access, target.reference)) return;
    if (fact.type === claimType && !(await checkMemoryClaimsCurrent(tx, [fact.ref.id]))) return;
    path.add(key);
    if (!(await visitBasis(fact, root))) return;
    path.delete(key);
    linked.add(fact.ref.id);
    seen.set(key, { fact, pinned: revision !== undefined });
    return fact;
  }

  return { visit, visitPaper, seen, questionSources, isHeld, get rootAsset() { return rootAsset; } };
}

function annotationQuote(fact: FactSnapshot, seen: ReadonlyMap<string, { readonly fact: FactSnapshot }>): string {
  const parsed = passageAnnotation.schema.parse(fact.value);
  const payload = annotationAnchor(parsed.ref);
  if (!payload || payload.id !== parsed.sourceId) return '';
  const witness = parsed.basis.find(item => item.id === parsed.sourceId);
  if (!witness) return '';
  const original = seen.get(`${parsed.sourceId}:${witness.rev}`)?.fact;
  if (!original || original.ref.id !== parsed.sourceId) return '';
  const pairedMaterial = original.type === materialType &&
    (parsed.ref.startsWith(OWN_REF) || parsed.ref.startsWith(INTAKE_REF));
  let adapted = original;
  if (pairedMaterial) {
    const intakeId = relatedIntakeId(original.ref.id);
    const intakeWitness = parsed.basis.find(item => item.id === intakeId);
    if (intakeWitness) {
      const intake = seen.get(`${intakeId}:${intakeWitness.rev}`)?.fact;
      if (!intake || !isMaterialIntakePair(original.ref.id, intake)) return '';
      adapted = { ...intake, value: { text: intakeTextOf(intake).text } };
    }
  } else if (original.type === intakeFactType) {
    adapted = { ...original, value: { text: tryOr(() => intakeTextOf(original).text) ?? '' } };
  }
  return projectionFromPayload(extractPassageBlocks(adapted), payload)?.quote.trim() ?? '';
}

async function resolveSourceInner(
  tx: ReadTransaction, id: string, reference: SourceRefV1 | undefined,
  access: SourceAccess, mode: SourceReadMode, read: SourceReader,
): Promise<ResolvedWorkspaceSource | undefined> {
  const text = reference?.textFact;
  if (text && (
    reference.fact.type !== materialType || text.type !== intakeFactType || text.id !== relatedIntakeId(factId(id))
  )) return;
  const anchor = reference?.anchor ?? whole;
  const pinned = mode === 'pinned' ? reference : undefined;
  const pinnedQuestion = pinned?.fact.type === assetType && access.recipient === 'learner' && !access.rootType;
  if (pinnedQuestion && !questionAnchor(anchor)) return;
  // 固定题面要求教学授权，不能沿用学习者的存储读取器。
  const reader = pinnedQuestion ? snapshotFactReaders(tx)(teachingPurpose, fact => sourceMaySend(access, fact)) : read;
  const traversal = sourceTraversal(tx, access, reader, { id, reference });
  const { visit, seen, questionSources, isHeld } = traversal;

  async function sourceBody(fact: FactSnapshot) {
    if (fact.type === intakeFactType) {
      const current = pinned ? await reader.fact(fact.ref.id, { mode: 'following' }) : fact;
      if (current.type !== intakeFactType) return;
      const materialId = relatedMaterialId(current);
      const rev = access.exactReadModes && pinned ? (await reader.fact(materialId, { mode: 'following' })).ref.rev : undefined;
      const material = await visit(materialId, rev);
      if (material?.type !== materialType || !isMaterialIntakePair(material.ref.id, current)) return;
      return current === fact || isMaterialIntakePair(material.ref.id, fact) ? fact : undefined;
    }
    if (fact.type !== materialType) return fact;
    const documentId = relatedIntakeId(fact.ref.id);
    if (await isHeld(documentId)) return;
    const current = await catchUnavailable(() => reader.fact(documentId, { mode: 'following' }), isFactNotFound);
    if (!current) return text ? undefined : fact;
    if (!isMaterialIntakePair(fact.ref.id, current)) return;
    const doc = pinned?.textFact ? await readPinned(reader, pinned.textFact) : current;
    if (doc !== current && !isMaterialIntakePair(fact.ref.id, doc)) return;
    seen.set(`${documentId}:${doc.ref.rev}`, { fact: doc, pinned: !!pinned?.textFact });
    return doc;
  }

  return catchUnavailable(async () => {
    if (reference && mode === 'following' && !(await validOriginal(reader, reference, access))) return;
    const fact = await visit(id, pinned?.fact.rev as Revision | undefined);
    if (!fact) return;
    const body = await sourceBody(fact);
    if (!body) return;
    const target = mode === 'following' && anchor.kind === 'text' && body.type === intakeFactType
      ? { ...anchor, end: Math.min(anchor.end, intakeTextOf(body).text.length) }
      : anchor;
    if (fact.type === workbookAttemptType && access.recipient === 'workspace' && !access[vocabularyAccess]) {
      const basis = await openWorkbookQuestionSources(tx, fact, {
        maySend: access.maySend, purpose: sourcePurpose(access), track: (...args) => questionSources.push(args),
        ...(access.ownerExternalRead && { ownerExternalRead: true }),
        ...(access.held ? { held: access.held } : {}),
      });
      if (!basis) {
        const answer = target.kind === 'answer-slot' ? project(fact, target, 'workspace') : undefined;
        if (target.kind !== 'whole' && !answer) return;
        access.track?.(fact, reference ? mode : 'following', true);
        return {
          id: fact.ref.id, rev: fact.ref.rev, title: '本人作答', sourceRef: sourceReference(fact, target),
          ...openedSubmission(fact, false), ...(answer && { content: answer.content }),
        };
      }
      access.trackWorkbookBasis?.(basis);
    }
    const { rootAsset } = traversal;
    const quote = fact.type === passageAnnotation.type ? annotationQuote(fact, seen) : '';
    if (fact.type === passageAnnotation.type && !quote) return;
    const parsedAnnotation = fact.type === passageAnnotation.type ? passageAnnotation.schema.parse(fact.value) : undefined;
    const projectionFact = quote && parsedAnnotation
      ? {
          ...fact,
          value: {
            ...(fact.value as Record<string, unknown>),
            anchor: { ...(parsedAnnotation.anchor as Record<string, unknown>), quote },
          } as FactSnapshot['value'],
        }
      : body;
    const asset = rootAsset ? await projectAsset(reader, fact, rootAsset, target, pinnedQuestion) : undefined;
    const projected = rootAsset ? asset?.projection : project(projectionFact, target, access.recipient);
    if (!projected) return;
    if (fact.type === passageAnnotation.type && typeof projected.content !== 'string') return;
    const note = parsedAnnotation?.note?.trim();
    const projection = fact.type === passageAnnotation.type && target.kind === 'whole'
      ? { ...projected, content: [quote && `摘录：${quote}`, note].filter(Boolean).join('\n\n') }
      : projected;
    // 普通资产只回报根和练习状态，固定题面需回报完整依据。
    if (asset && !pinnedQuestion) {
      if (access.trackAssetBasis) {
        for (const { fact: basis, pinned } of seen.values()) {
          if (basis !== fact) access.track?.(basis, pinned ? 'pinned' : 'following');
        }
      }
      access.track?.(fact, reference ? mode : 'following');
      if (asset.state) access.track?.(asset.state, 'following');
    } else {
      seen.forEach(({ fact: witness, pinned }) => access.track?.(witness, pinned ? 'pinned' : 'following'));
      questionSources.forEach(proof => access.track?.(...proof));
    }
    const sourceRef = body === fact ? sourceReference(fact, target) : materialIntakeReference(fact, body, target);
    return { ...projection, id: fact.ref.id, rev: fact.ref.rev, sourceRef };
  }, error => isWorkbookUnavailable(error) || error instanceof WorkspaceInputError);
}

export function resolveSource(
  tx: ReadTransaction, input: unknown, access: SourceAccess, mode: SourceReadMode = 'pinned', bound?: SourceReader,
) {
  const ref = sourceRefV1(input);
  const id = ref?.fact.id ?? input;
  if (!isSourceFactId(id) || (mode !== 'pinned' && mode !== 'following')) return Promise.resolve(undefined);
  const read = bound ?? sourceReader(snapshotFactReaders(tx), access);
  const track: SourceTrack = (fact, m, submissionOnly) =>
    access.track?.(fact, fact.type === textbookPageType ? 'pinned' : m, submissionOnly);
  const recipient = access.track ? { ...access, track } : access;
  const run = () => resolveSourceInner(tx, id, ref, recipient, mode, read);
  return resolveWithWidenedBasis(run, epochs => widenedBasis.run(epochs, run), {
    id, rev: mode === 'pinned' ? ref?.fact.rev : undefined, read,
    ...(access.recipient === 'learner' ? { readOwnTurn: (fid, opts) => readOwnStudyTurn(tx, fid, opts) } : {}),
  });
}

export function createKnowledgeGraphAccess(
  tx: ReadTransaction,
  read: Pick<ReadContext, 'fact'> & { readonly preloadFollowing?: (ids: readonly FactId[]) => Promise<void> },
  use: string,
  check?: ExternalSourceCheck,
  preloadFollowing?: (ids: readonly FactId[]) => Promise<void>,
  held?: ReadonlySet<string>,
  refused?: GraphRefusalState,
) {
  const readHolds = memoAsync(async () => held ?? listMemoryHolds(tx));
  const basisRead: Pick<ReadContext, 'fact'> = {
    async fact(id, options) {
      if ((await readHolds()).has(id)) throw new AssetBasisError('来源已暂缓。');
      return read.fact(id, options);
    },
  };
  const verifyLegacyBasis = (source: FactSnapshot) =>
    verifyWorkspaceEntryBasis(basisRead, source.ref.id, workspaceEntry(source.value).basis).then(
      () => true,
      () => false,
    );
  const boundRead = preloadFollowing && !read.preloadFollowing ? { ...read, preloadFollowing } : read;
  return {
    learner: tx.learner,
    purpose: use,
    recipient: tx.learner,
    read: boundRead,
    readHolds,
    ...(refused ? { refused } : {}),
    isUnavailable: isFactUnavailable,
    reopenLegacyQuestion: async (ref: { id: FactId; rev: Revision; accessEpoch: FactSnapshot['accessEpoch'] }) => {
      const fact = await read.fact(ref.id, { mode: 'pinned', rev: ref.rev });
      return fact.accessEpoch === ref.accessEpoch && (await verifyLegacyBasis(fact));
    },
    verifyFact: async (fact: FactSnapshot) => {
      if (fact.type === workspaceEntryType) return verifyLegacyBasis(fact);
      if (fact.type === captureSourceType) return Boolean(await readable(() => verifyExternalSourceFact(tx, fact, use, check, true)));
      return true;
    },
  };
}

async function graphSource(tx: ReadTransaction, ref: string | SourceRefV1, access: SourceAccess, reader: SourceReader) {
  const opened: Parameters<SourceTrack>[] = [];
  const source = await resolveSource(tx, ref, { ...access, track: (...w) => opened.push(w) }, 'pinned', reader);
  return { source, opened };
}

function graphReads(tx: ReadTransaction, access: SourceAccess, scoped?: ReturnType<typeof snapshotFactReaders>) {
  // 同一快照只复用事实行。重开见证和解析来源仍分别检查接收人。
  const facts = scoped ?? snapshotFactReaders(tx);
  const reader = sourceReader(facts, access);
  const source = (ref: SourceRefV1) => graphSource(tx, ref, access, reader);
  const teachingBasis = memoAsync(async () => {
    const held = access.held ?? await listMemoryHolds(tx);
    return { held, teaching: facts(teachingPurpose, fact => !held.has(fact.ref.id)) };
  });
  const boards = boardBasisReader(tx, facts(teachingPurpose, fact => sourceMaySend(access, fact)));
  return { reader, source: scoped ? memoAsync(source) : source, teachingBasis, boards, facts };
}

export async function boardSourceReader(tx: ReadTransaction, edges: readonly KnowledgeEdge[], maySend?: WorkspaceSourceRecipient) {
  const access = { recipient: 'workspace' as const, maySend: maySend ?? (() => true) };
  const reads = graphReads(tx, access, snapshotFactReaders(tx));
  if (edges.length) {
    const { held } = await reads.teachingBasis();
    await reads.boards.preload(edges.filter(edge => !hasHeldKnowledgeSource(edge, held)));
  }
  return (edge: KnowledgeEdge, pending: boolean) => readKnowledgeSources(tx, edge, access, reads, pending);
}

async function verifiedQuestionAnchor(
  reads: ReturnType<typeof graphReads>, edge: KnowledgeEdge, key: string, asset: QuestionAsset,
): Promise<SourceAnchorV1> {
  // 只为与已重开的题目见证完全匹配的端点构造题面锚点，附带依据仍不可当作题面。
  const endpoints = [edge.from, edge.to].filter(e => knowledgeUseKey(e.sourceUse) === key);
  if (!endpoints.length || endpoints.some(e => e.kind !== 'question' ||
      (e.blockId !== undefined && !asset.blocks.some(block => block.id === e.blockId)))) {
    throw new KnowledgeEdgeBasisError('题目端点或内容块不符。');
  }
  const { held, teaching } = await reads.teachingBasis();
  if (hasHeldKnowledgeSource(edge, held)) throw new KnowledgeEdgeBasisError('关系来源已暂缓。');
  try {
    await checkQuestionTeachingSources(teaching, asset);
  } catch (error) {
    if (error instanceof AssetBasisError) throw new KnowledgeEdgeBasisError(error.message);
    throw error;
  }
  return { kind: 'question', itemId: 'question' };
}

async function openTypedFact(reader: SourceReader, input: string | SourceRefV1, expectedType: string) {
  if (typeof input !== 'string' && (input.fact.type !== expectedType || input.anchor.kind !== 'whole' || input.textFact)) return;
  const fact = await (typeof input === 'string' ? reader.fact(factId(input), { mode: 'following' }) : readPinned(reader, input.fact));
  return fact.type === expectedType ? fact : undefined;
}

async function checkMisconceptionEdgeHolds(
  tx: ReadTransaction, edge: KnowledgeEdge, held: ReadonlySet<string>, reader: MisconceptionParentReader,
) {
  if (hasHeldKnowledgeSource(edge, held)) throw new KnowledgeEdgeBasisError('关系来源已暂缓。');
  const read = storageRead(tx);
  for (const endpoint of [edge.from, edge.to]) {
    if (endpoint.kind !== 'misconception') continue;
    const seen = new Set<string>();
    let currentId: string = endpoint.sourceUse.id;
    for (let depth = 0; depth < 16; depth += 1) {
      if (seen.has(currentId) || held.has(currentId)) throw new KnowledgeEdgeBasisError('错因模式端点已暂缓或形成环路。');
      seen.add(currentId);
      const fact = await readable(() => read.fact(factId(currentId), { mode: 'following' }));
      if (!fact) throw new KnowledgeEdgeBasisError('错因模式端点已失效或未授权。');
      if (fact.type !== misconceptionPatternType) throw new KnowledgeEdgeBasisError('错因模式端点类型不符。');
      let pattern: MisconceptionPattern;
      try { pattern = parseMisconceptionPattern(fact.value); } catch { throw new KnowledgeEdgeBasisError('错因模式端点无效。'); }
      if (pattern.withdrawn) throw new KnowledgeEdgeBasisError('错因模式已撤回。');
      if (held.has(pattern.conceptId) || held.has(fact.ref.id)) {
        throw new KnowledgeEdgeBasisError('错因模式端点或概念已暂缓。');
      }
      for (const entry of pattern.sourceRefs) {
        if (held.has(entry.id)) throw new KnowledgeEdgeBasisError('错因模式来源已暂缓。');
        const source = await readable(() => read.fact(factId(entry.id), { mode: 'following' }));
        if (!source) continue;
        const parent = await resolveMisconceptionParent(reader, entry.origin, source);
        if (!parent.ok) throw new KnowledgeEdgeBasisError('错因模式父作答或父回合已失效或已暂缓。');
      }
      if (pattern.mergedIntoId === null) break;
      currentId = pattern.mergedIntoId;
      if (depth === 15) throw new KnowledgeEdgeBasisError('错因模式合并链过长。');
    }
  }
}

export async function readPendingKnowledgeSources(tx: ReadTransaction, edge: KnowledgeEdge) {
  const owner = { recipient: 'learner' } as const;
  const reads = graphReads(tx, owner);
  // 暂缓不改变来源的修订或授权代次。审批先核对整条边，再分别复验工作区和本人读取。
  if (hasHeldKnowledgeSource(edge, (await reads.teachingBasis()).held)) return undefined;
  // 板书本人读取也需教学授权，复用同一快照下的板书身份核对和教学读取。
  if (!isBoardCandidate(edge)) await readKnowledgeSources(tx, edge, { recipient: 'workspace', maySend: () => true });
  return readKnowledgeSources(tx, edge, owner, reads, true);
}

export async function readKnowledgeSources(
  tx: ReadTransaction, edge: KnowledgeEdge, access: SourceAccess, reads = graphReads(tx, access), pending = false,
) {
  if (edge.from.kind === 'misconception' || edge.to.kind === 'misconception') {
    if ((edge.from.kind === 'misconception' && edge.from.blockId !== undefined) ||
        (edge.to.kind === 'misconception' && edge.to.blockId !== undefined)) {
      throw new KnowledgeEdgeBasisError('错因模式端点不能带教材块锚点。');
    }
    const held = await reads.teachingBasis();
    await checkMisconceptionEdgeHolds(
      tx, edge, access.recipient === 'learner' ? held.held : (access.held ?? await listMemoryHolds(tx)), reads.reader,
    );
    try { await verifyKnowledgeEdge({ learner: tx.learner, read: reads.reader }, edge); }
    catch (error) {
      if (error instanceof KnowledgeEdgeBasisError) throw error;
      throw new KnowledgeEdgeBasisError(error instanceof Error ? error.message : '错因模式端点依据当前不可用。');
    }
  }
  let boardLink: IntakeDocument | undefined;
  if (isBoardCandidate(edge)) {
    if (hasHeldKnowledgeSource(edge, (await reads.teachingBasis()).held)) throw new KnowledgeEdgeBasisError('关系来源已暂缓。');
    boardLink = await reads.boards.verify(edge, pending);
    if (access.recipient === 'learner') {
      access = { ...access, recipient: 'workspace', maySend: () => true };
      reads = graphReads(tx, access, reads.facts);
    }
  }
  const sources = new Map<string, ResolvedWorkspaceSource>();
  const snapshots = new Map<string, FactSnapshot>();
  const [opened, external]: [Parameters<SourceTrack>[], SourceRefV1[]] = [[], []];
  const heldSet = access.recipient === 'workspace'
    ? (access.held ?? (await reads.teachingBasis()).held)
    : undefined;
  for (const use of edge.sourceUses) {
    if (heldSet?.has(use.id)) throw new KnowledgeEdgeBasisError('关系来源已暂缓。');
    const snapshot = await reads.reader.reopen({ ...use, mode: 'pinned' });
    if (access.recipient === 'workspace') {
      const turnOnly = objRec(snapshot.value).turnOnly === true ||
        snapshot.purpose.some(p => p === 'turn-only' || p.startsWith('turn-only:'));
      if (turnOnly || isCuriosityIsolated(snapshot)) {
        throw new KnowledgeEdgeBasisError('隔离内容不可作为图谱关系依据。');
      }
    }
    const key = knowledgeUseKey(use);
    snapshots.set(key, snapshot);
    if (access.readExternalWitness && snapshot.type === captureSourceType &&
        isExternalSourceData(sourceEnvelope(snapshot.value))) {
      const auth = await access.readExternalWitness(snapshot);
      if (auth.ref.id !== use.id || auth.ref.rev !== use.rev || auth.accessEpoch !== use.accessEpoch)
        throw new KnowledgeEdgeBasisError('外部来源关系依据已变化。');
      opened.push([auth, 'pinned']);
      external.push(sourceReference(auth, whole));
      continue;
    }
    const asset = access.recipient === 'learner' && snapshot.type === assetType ? parseAssetFact(snapshot) : undefined;
    const anchor = asset?.kind === 'question' ? await verifiedQuestionAnchor(reads, edge, key, asset) : whole;
    const ref = sourceReference(snapshot, anchor);
    const resolved = asset && isNamedKnowledgeEntity(asset)
      ? await graphSource(tx, ref, { ...access, rootType: assetType }, reads.reader)
      : await reads.source(ref);
    opened.push(...resolved.opened);
    if (!resolved.source) throw new KnowledgeEdgeBasisError('来源或其依据当前不可用。');
    sources.set(key, resolved.source);
  }
  const verifyEndpoint = async (ep: KnowledgeEdge['from']) => {
    const key = knowledgeUseKey(ep.sourceUse);
    const source = sources.get(key);
    const snapshot = snapshots.get(key);
    const type = source?.sourceRef.fact.type;
    const board = boardLink &&
      ((type === intakeFactType && ep.kind === 'source') || (type === textbookPageType && ep.kind === 'chapter'));
    const chapter = type === textbookPageType && ep.kind === 'chapter';
    if (!source || !snapshot || (!board && !chapter && (!isEndpointType(type ?? '') || source.kind !== ep.kind)))
      throw new KnowledgeEdgeBasisError('概念或题目端点类型不符。');
    if (ep.blockId !== undefined) {
      try {
        await openAssetReference(reads.reader, {
          fact: snapshot.ref, type: snapshot.type, anchor: { kind: 'block', blockId: ep.blockId },
        });
      } catch (error) {
        if (error instanceof AssetBasisError) throw new KnowledgeEdgeBasisError(error.message);
        throw error;
      }
    }
    return source;
  };
  const [from, to] = await Promise.all([verifyEndpoint(edge.from), verifyEndpoint(edge.to)]);
  const refs = Array.from(sources.values(), s => s.sourceRef);
  return { from, to, sources: [...refs, ...external], opened, boardLink };
}

function edgeProjection(
  fact: FactSnapshot, edge: KnowledgeEdge, refs: Awaited<ReturnType<typeof readKnowledgeSources>>,
) {
  return {
    id: fact.ref.id, rev: fact.ref.rev, sourceRef: sourceReference(fact, whole),
    kind: edge.kind, scope: edge.scope, from: refs.from.sourceRef, to: refs.to.sourceRef,
    sources: refs.sources,
    ...(edge.from.blockId !== undefined ? { fromBlockId: edge.from.blockId } : {}),
    ...(edge.to.blockId !== undefined ? { toBlockId: edge.to.blockId } : {}),
    ...(edge.variant ? { variant: edge.variant } : {}),
    ...(edge.motifBridge ? { motifBridge: edge.motifBridge } : {}),
  };
}

export async function readMotifNote(
  reader: Pick<SourceReader, 'fact'>, edge: ReturnType<typeof parseEdgeEvidence>['edge'],
  motifNote: NonNullable<ReturnType<typeof parseEdgeEvidence>['motifNote']>,
) {
  const useOf = (fact: FactSnapshot) => ({ id: fact.ref.id, rev: fact.ref.rev, accessEpoch: fact.accessEpoch });
  const target = await reader.fact(motifNote.edgeRef.id, { mode: 'following' });
  const turn = await reader.fact(motifNote.turnRef.id, { mode: 'following' });
  if (target.type !== knowledgeEdgeType || knowledgeUseKey(useOf(target)) !== knowledgeUseKey(motifNote.edgeRef)) return;
  const { verification: _proof, ...claim } = parseKnowledgeEdge(target.value);
  if (!isDeepStrictEqual(claim, edge) || turn.type !== studyTurnType ||
      knowledgeUseKey(useOf(turn)) !== knowledgeUseKey(motifNote.turnRef)) return;
  const parsedTurn = studyTurn(turn.value);
  if (parsedTurn.caseId !== 'companion' || parsedTurn.turnOnly) return;
  const check = motifNote.checkRef && await reader.fact(motifNote.checkRef.id, { mode: 'following' });
  if (check && knowledgeUseKey(useOf(check)) !== knowledgeUseKey(motifNote.checkRef!)) return;
  const text = check ? motifCheckText(check, turn.ref.id) : parsedTurn.answer?.slice(motifNote.offset).trim();
  if (!text) return;
  return { target, turn, check, text };
}

export const openKnowledgeEdgeEvidence = (tx: ReadTransaction, input: string | SourceRefV1, access: SourceAccess) =>
  catchUnavailable(async () => {
    const reads = graphReads(tx, access);
    const proof = await openTypedFact(reads.reader, input, knowledgeEdgeEvidenceType);
    if (!proof) return;
    const { method, edge, motifNote } = parseEdgeEvidence(proof.value);
    if (motifNote) {
      const note = await readMotifNote(reads.reader, edge, motifNote);
      if (!note) return;
      const { target, turn, check, text } = note;
      const refs = await readKnowledgeSources(tx, edge, access, reads);
      refs.opened.forEach(w => access.track?.(...w));
      access.track?.(target, 'following');
      access.track?.(turn, 'following');
      if (check) access.track?.(check, 'following');
      access.track?.(proof, 'pinned');
      return {
        ...edgeProjection(proof, edge, refs), title: '跨域边界笔记', noteType: 'motif_note' as const,
        edgeId: target.ref.id, text, turn: sourceReference(turn, whole),
      };
    }
    const refs = await readKnowledgeSources(tx, edge, access, reads);
    refs.opened.forEach(w => access.track?.(...w));
    access.track?.(proof, 'pinned');
    return { ...edgeProjection(proof, edge, refs), title: '有向边核验证明', method };
  }, graphReadUnavailable);

export const openKnowledgeEdge = (tx: ReadTransaction, input: string | SourceRefV1, access: SourceAccess, reads = graphReads(tx, access)) =>
  catchUnavailable(async () => {
    const fact = await openTypedFact(reads.reader, input, knowledgeEdgeType);
    if (!fact) return;
    const edge = tryOr(() => parseKnowledgeEdge(fact.value));
    if (!edge) return;
    const refs = await readKnowledgeSources(tx, edge, access, reads);
    let verification;
    if (edge.verification) {
      const proof = await reads.reader.reopen({ ...edge.verification, mode: 'pinned', type: knowledgeEdgeEvidenceType });
      const { verification: _, ...claim } = edge;
      const evidence = tryOr(() => matchingKnowledgeEdgeEvidence(proof, claim));
      if (!evidence) return;
      verification = { method: evidence.method, sourceRef: sourceReference(proof, whole) };
      refs.opened.push([proof, 'pinned']);
    }
    const birth = await readFactOrigin(tx, fact.ref.id);
    refs.opened.push([fact, typeof input === 'string' ? 'following' : 'pinned']);
    return {
      value: {
        ...edgeProjection(fact, edge, refs),
        author: birth?.author ?? 'unknown',
        ...(verification ? { verification } : {}),
      },
      from: refs.from, to: refs.to, opened: refs.opened,
    };
  }, graphReadUnavailable);

export const scopedKnowledgeEdges = (tx: ReadTransaction, access: SourceAccess, facts: ReturnType<typeof snapshotFactReaders>) => {
  const reads = graphReads(tx, access, facts);
  return memoAsync((id: string) => openKnowledgeEdge(tx, id, access, reads));
};

function parseGraphCursor(raw: unknown): { skip: number } | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const row = raw as Record<string, unknown>;
  if (Object.keys(row).length !== 1 || typeof row.s !== 'number' || !Number.isSafeInteger(row.s) ||
      row.s < 1 || row.s > 1024) return undefined;
  return { skip: row.s };
}

export async function readKnowledgeGraph<Result>(
  tx: ReadTransaction,
  query: GraphQuery,
  access: SourceAccess,
  select: (source: ResolvedWorkspaceSource, fact: FactSnapshot, hop: number) => Result | undefined,
  fits?: (edge: EdgeHit, node: Result) => boolean,
) {
  const reads = graphReads(tx, access);
  const { source: concept, opened: rootWitnesses } = await graphSource(tx, query.conceptId, access, reads.reader);
  const root = rootWitnesses.find(([fact]) => fact.ref.id === query.conceptId)?.[0];
  if (concept?.kind !== 'concept' || !root || !isEndpointType(root.type)) return;
  const recipientKey = access.recipient === 'learner' ? 'learner' : `workspace:${access.maySend.recipientId ?? ''}`;
  const authority = await readCursorAuthority(tx, {
    entry: 'knowledge_traversal',
    purpose: sourcePurpose(access),
    recipient: recipientKey,
    root: { id: root.ref.id, rev: root.ref.rev, accessEpoch: root.accessEpoch },
    query: {
      conceptId: query.conceptId, hops: query.hops, direction: query.direction,
      edgeKinds: query.edgeKinds, conceptsOnly: query.conceptsOnly === true,
      ...(query.filterDigest !== undefined ? { filter: query.filterDigest } : {}),
    },
  });
  let skipEdges = Math.max(0, Math.floor(query.skipEdges ?? 0));
  if (query.cursor !== undefined) {
    const decoded = decodeReadCursor(query.cursor, authority, parseGraphCursor);
    if (!decoded.ok) throw new WorkspaceSearchError(decoded.message, 'cursor', decoded.code);
    skipEdges = decoded.payload.skip;
  }
  rootWitnesses.forEach(w => access.track?.(...w));
  const dir = query.direction === 'outbound' ? 'out' : query.direction === 'inbound' ? 'in' : 'both';
  const kindSet: ReadonlySet<string> | undefined = query.edgeKinds.length ? new Set(query.edgeKinds) : undefined;
  const edgeDirectoryLimit = 1025;
  let directoryCapped = false;
  const traversed = await traverseKnowledgeGraph(
    query,
    concept,
    root,
    async function* (endpoints, seen) {
      const epSet = new Set(endpoints.map(e => `${e.id}:${e.rev}`));
      const dirRows = await readEdgeDirectory(tx, {
        anchors: endpoints.map(e => e.id),
        direction: dir,
        ...(query.edgeKinds.length ? { relations: query.edgeKinds } : {}),
        state: 'explicit',
        purpose: sourcePurpose(access),
        order: 'id',
        limit: edgeDirectoryLimit,
      });
      if (dirRows.length >= edgeDirectoryLimit) directoryCapped = true;
      const candidateIds: string[] = [];
      for (const r of dirRows) {
        if (seen.has(r.id)) continue;
        const d = r.data as {
          kind?: string;
          from?: { kind?: string; sourceUse?: { id?: string; rev?: number } };
          to?: { kind?: string; sourceUse?: { id?: string; rev?: number } };
        } | null;
        if (!d || (kindSet && (!d.kind || !kindSet.has(d.kind)))) continue;
        if (query.conceptsOnly && (d.from?.kind !== 'concept' || d.to?.kind !== 'concept')) continue;
        const fromKey = `${d.from?.sourceUse?.id}:${d.from?.sourceUse?.rev}`;
        const toKey = `${d.to?.sourceUse?.id}:${d.to?.sourceUse?.rev}`;
        const matchFrom = query.direction !== 'inbound' && epSet.has(fromKey);
        const matchTo = query.direction !== 'outbound' && epSet.has(toKey);
        if (matchFrom || matchTo) candidateIds.push(r.id);
      }
      reads.boards.candidates(candidateIds.map(id => ({ id })));
      for (const id of candidateIds) {
        if (seen.has(id)) continue;
        // Rejected edges do not count toward the traversal limit. Release their endpoints after each edge.
        const opened = await openKnowledgeEdge(tx, id, access, {
          ...graphReads(tx, access), boards: reads.boards, teachingBasis: reads.teachingBasis,
        });
        if (opened) yield opened;
      }
    },
    (source, fact, hop, edge) => {
      const match = select(source, fact, hop);
      if (match === undefined) return undefined;
      if (edge && fits && !fits(edge, match)) return { kind: 'prune' as const };
      return { kind: 'accept' as const, value: match };
    },
    {
      skipEdges, pageLimit: 64,
      ...(query.maxBytes !== undefined ? { maxBytes: query.maxBytes } : fits ? {} : { maxBytes: 16 * 1024 }),
      maxScanEdges: 1024,
    },
  );
  traversed.witnesses.forEach(w => access.track?.(...w));
  const truncated = traversed.truncated || directoryCapped;
  const incomplete = traversed.incomplete || directoryCapped;
  const nextCursor = traversed.nextSkipEdges !== undefined
    ? encodeReadCursor(authority, { s: traversed.nextSkipEdges })
    : undefined;
  return {
    conceptRef: traversed.conceptRef,
    results: traversed.results,
    edges: traversed.edges,
    truncated,
    incomplete,
    ...(traversed.nextSkipEdges !== undefined ? { nextSkipEdges: traversed.nextSkipEdges } : {}),
    ...(nextCursor ? { cursor: nextCursor, nextCursor } : {}),
  };
}

export async function teachingResultAuthority(
  tx: ReadTransaction,
  turnId: string,
  turn: ReturnType<typeof studyTurn>,
  rawManifest: unknown,
  grantCurrent: (turn: ReturnType<typeof studyTurn>) => Promise<boolean>,
  check: ExternalSourceCheck,
  origin?: ReturnType<typeof studyTurn>,
  use: 'publish' | 'history' = 'publish',
) {
  const recipient = externalSourceRecipient(
    turn.providerId && turn.protocol && turn.workspaceRevision ? modelRecipientId(turn, turn.workspaceRevision) : undefined,
  );
  try {
    const manifest = parseManifest(rawManifest);
    if (
      manifest.purpose !== (turn.turnOnly ? turnOnlyPurpose(turnId) : teachingPurpose) ||
      !(await teachingTurnAllowed(tx, turn, grantCurrent, origin))
    )
      return { state: 'withdrawn' } as const;
    const memoryBasis = await teachingMemoryBasis(tx, manifest, turnId, recipient, explicitTurnFocus(turn, origin));
    if (!memoryBasis || (turn.learningToolsVersion === 1 && !await questionReceiptsCurrent(tx, turnId, use)))
      return { state: 'withdrawn' } as const;
    await externalSourceSendBasis(
      tx,
      [...(await savedExternalSourceWitnesses(tx, manifest.inputs)), ...memoryBasis.objects],
      recipient,
      check,
    );
    return { state: 'authorized', memoryBasis } as const;
  } catch (error) {
    return isExternalSourceUnconfirmed(error) ? ({ state: 'unconfirmed' } as const) : ({ state: 'withdrawn' } as const);
  }
}

export const companionReplyStartedLabel = 'local:companion-reply-started';
export const companionReplyTrackingLabel = 'local:companion-reply-tracking';

function isPhaticTeachingReply(state: string, result: unknown): boolean {
  if (state !== 'done' || result == null) return false;
  const raw = objRec(result).reply ?? result;
  return objRec(typeof raw === 'string' ? tryOr(() => JSON.parse(raw)) : raw).phaticExchangeV1 === true;
}

export async function questionNegativeCurrent(tx: ReadTransaction, id: FactId, turn: string, beforeReply: boolean) {
  const candidate = await readIndependentSealedPractice(teachingRead(tx), id);
  if (!candidate) return false;
  const { paperId, practice } = candidate;
  const [birthRev] = await readFactRevHistory(tx, { factIds: [id], rev: 1, kind: 'value', author: 'learner', limit: 1 });
  if (!birthRev) return false;
  const [[birthCmd], trackEffects] = await Promise.all([
    readCommandsLog(tx, { ids: [birthRev.commandId], types: ['content.saveQuestion'], states: ['done'], limit: 1 }),
    listEffectRows(tx, { ownerId: turn, label: companionReplyTrackingLabel }),
  ]);
  const raw = birthCmd?.input;
  const cmdInput = typeof raw === 'string' ? tryOr(() => JSON.parse(raw)) : raw;
  if (
    !birthCmd ||
    recordAt(cmdInput, 'input', 'arithmeticPractice')?.generation !== independentArithmeticV1 ||
    !trackEffects.some(e => e.result === 'tracked')
  )
    return false;
  const born = birthRev.tick;
  const bornTick = BigInt(born);
  const [replyStarted, erasures, helpRevs, teachingEffects] = await Promise.all([
    beforeReply ? listEffectRows(tx, { ownerKind: 'session', ownerId: turn, label: companionReplyStartedLabel, limit: 1 }) : [],
    listErasureRequestsRows(tx, { afterGeneration: born, limit: 1 }),
    readFactRevHistory(tx, { types: [helpExposureType], minTick: born, kind: 'value' }),
    listEffectRows(tx, { ownerKind: 'session', label: 'teaching-model' }),
  ]);
  const helpHit = helpRevs.some(r => {
    const d = objRec(r.data);
    return (d.kind === 'offered' || d.kind === 'opened' || d.kind === 'displayed') && objRec(d.mount).activityId === paperId;
  });
  if (replyStarted.length || erasures.length || helpHit) return false;
  const openOwners: string[] = [];
  for (const e of teachingEffects) {
    if (e.ownerId === turn || isPhaticTeachingReply(e.state, e.result)) continue;
    if (e.endedTick !== null) {
      if (BigInt(e.endedTick) >= bornTick) return false;
    } else openOwners.push(e.ownerId);
  }
  if (openOwners.length) {
    const slots = await listSlotStates(tx, { slotTypes: [teachingFeedbackSlot.type], slotKeys: [...new Set(openOwners)] });
    const settled = new Set(
      slots.filter(s => BigInt(s.changedTick) < bornTick && (s.lastError !== null || s.currentId !== null)).map(s => s.slotKey),
    );
    if (openOwners.some(o => !settled.has(o))) return false;
  }
  const operands = [practice.left, practice.right].map(n => new RegExp(`(^|[^0-9])0*${n}([^0-9]|$)`));
  const matchesPractice = (raw: unknown) => {
    const item = objRec(raw);
    if (objRec(item.sourceQuestionRef).id === id) return true;
    const prompt = typeof item.prompt === 'string' ? item.prompt.normalize('NFKC') : '';
    return operands.every(pattern => pattern.test(prompt));
  };
  const attemptRevs = await readFactRevHistory(tx, {
    types: [workbookAttemptType, posttestSubmissionType], kind: 'value', order: 'tick_desc',
  });
  const firstByFact = new Map(attemptRevs.filter(r => r.rev === 1).map(r => [r.factId, objRec(r.data)]));
  const rows: { data: unknown; newer: boolean }[] = [];
  for (const r of attemptRevs) {
    const d = objRec(r.data);
    if (r.rev !== 1) {
      const first = firstByFact.get(r.factId);
      if (!first || (isDeepStrictEqual(d.paper, first.paper) && isDeepStrictEqual(d.feedback, first.feedback))) continue;
    }
    const newer = BigInt(r.tick) >= bornTick;
    if (!newer && !arr(objRec(d.paper).questions).some(matchesPractice)) continue;
    rows.push({ data: r.data, newer });
    if (rows.length >= 257) break;
  }
  return preservesUnexposedPractice(id, practice, rows);
}

export async function questionReceiptsCurrent(tx: ReadTransaction, turn: string, use: 'dispatch' | 'publish' | 'history') {
  const { rows } = await listCompletedEffects(tx, { ownerKind: 'session', ownerId: turn, label: learningPythonReadLabel });
  const sources = questionNegativeRefs(rows.map(({ result }) => result as string));
  if (!sources) return false;
  if (use === 'history') return true;
  for (const id of sources) if (!(await questionNegativeCurrent(tx, id, turn, use === 'dispatch'))) return false;
  return true;
}

async function openFrozenPaper(tx: ReadTransaction, attempt: WorkbookAttempt, cutoff: Tick, access: StudioDiagnosisAccess) {
  const id = factId(attempt.paperId);
  const ref = attempt.paper.assessmentRelease?.releaseRef;
  if (ref && ref.id !== id) return;
  const version = await frozenWorkbookRevision(tx, id, cutoff, ref?.rev ?? null);
  if (!version) return;
  const read = createAuthorizedFactReader(tx, access.purpose ?? teachingPurpose, access.maySend);
  const matches = (fact: FactSnapshot) =>
    fact.type === workbookPaperType && sameWorkbookJson(workbookPaper(fact.value), attempt.paper);
  try {
    const frozen = await read.fact(id, { mode: 'pinned', rev: version.rev });
    if (!matches(frozen)) return;
    access.track(frozen, 'pinned');
  } catch (error) {
    if (!isFactReadDenied(error) || error.reason !== 'purpose') throw error;
    const current = await read.fact(id, { mode: 'following' });
    if (!matches(current) || !(await revisionsOnlyChangeGrants(tx, id, version.rev, current.ref.rev))) return;
    if (!matches(await storageRead(tx).fact(id, { mode: 'pinned', rev: version.rev }))) return;
    access.track(current, 'following');
  }
  return { id, rev: version.rev };
}

export async function openWorkbookQuestionSources(
  tx: ReadTransaction,
  submission: FactSnapshot,
  access: StudioDiagnosisAccess & { held?: ReadonlySet<string> },
  itemId?: string,
) {
  const open = await workbookQuestionReader(tx, submission, access);
  return open?.(itemId);
}

// 一份作答只挂载一次原卷。逐题复核题源，见证写入该题自己的收集器。
export async function workbookQuestionReader(
  tx: ReadTransaction,
  submission: FactSnapshot,
  access: StudioDiagnosisAccess & { held?: ReadonlySet<string> },
) {
  if (submission.type !== workbookAttemptType || submission.ref.learner !== tx.learner) return;
  const attempt = workbookAttempt(submission.value);
  const birth = await readActivitySubmissionBirth(tx, submission.ref, workbookAttemptType);
  if (!birth?.unchanged || birth.submittedAt !== attempt.submittedAt) return;
  const paper = await catchUnavailable(() => openFrozenPaper(tx, attempt, birth.tick, access), isWorkbookUnavailable);
  if (!paper) return;
  return (itemId?: string, track = access.track) => catchUnavailable(async () => {
    const sourceAccess = { ...access, track, recipient: 'workspace' as const, purpose: access.purpose ?? teachingPurpose };
    if (!await verifyPaperSources(tx, attempt.paper, sourceAccess, itemId)) return;
    return { attempt, birth, paper, sourceAccess };
  }, isWorkbookUnavailable);
}

export async function vocabularyMaterials(tx: ReadTransaction, holds?: ReadonlySet<string>, asOfMs = Date.now()) {
  const [rows, held] = await Promise.all([
    readObjectCatalog(tx, { types: [materialType, intakeFactType], purpose: teachingPurpose }),
    holds ?? listMemoryHolds(tx),
  ]);
  const permitted = await permittedMaterialIds(tx, rows, asOfMs, held);
  return { rows, permitted };
}

export async function vocabularyMaterialIds(tx: ReadTransaction) {
  return (await vocabularyMaterials(tx)).permitted;
}

export function vocabularyTexts(
  rows: Iterable<{ id: string; type: string; data: unknown; purpose?: readonly string[] }>, permitted: ReadonlySet<string>,
) {
  let texts = '';
  for (const row of rows) {
    if (texts.length >= 2000) break;
    if (row.type !== materialType || !permitted.has(row.id) || isCuriosityIsolated({ ...row, value: row.data })) continue;
    texts += tryOr(() => `\n${textMaterial(row.data).text.slice(0, 2000)}`) ?? '';
  }
  return texts.slice(0, 2000);
}

const vocabularyMaterial = (type: string) => type === materialType || type === intakeFactType;

export async function vocabularyTitleAllowed(
  read: ReadContext, row: { id: string; type: string; data: unknown }, permitted: ReadonlySet<string>,
) {
  if (vocabularyMaterial(row.type)) return permitted.has(row.id);
  const basis = objRec(row.data).basis;
  if (basis === undefined || (Array.isArray(basis) && !basis.length)) return true;
  return Boolean(await readable(() => read.fact(factId(row.id), { mode: 'following' })));
}

/** 固定版本的标词与卡词也受当前整份材料的授权约束。与题干共用工作区来源遍历和容量限制。 */
export function vocabularyReader(tx: ReadTransaction, base: ReadContext, permitted?: ReadonlySet<string>) {
  let pending: ReturnType<typeof vocabularyMaterialIds> | undefined;
  const fact: ReadContext['fact'] = async <Value>(id: FactId, options: Parameters<ReadContext['fact']>[1]) => {
    const source = await base.fact<Value>(id, options);
    if (vocabularyMaterial(source.type)) {
      const allowed = permitted ?? await (pending ??= vocabularyMaterialIds(tx));
      if (!allowed.has(id)) throw new FactReadDeniedError('purpose', '材料当前未获准学习。');
    }
    return source;
  };
  return {
    ...base,
    checksWorkspaceBasis: true as const,
    async fact<Value>(id: FactId, options: Parameters<ReadContext['fact']>[1]) {
      const source = await fact<Value>(id, options);
      if (!isEndpointType(source.type) && source.type !== textbookPageType &&
        source.type !== workbookPaperType && source.type !== workbookAttemptType) return source;
      const traversal = sourceTraversal(tx, { recipient: 'workspace', maySend: () => true, [vocabularyAccess]: true }, { fact });
      const valid = await catchUnavailable(() => traversal.visit(id, source.ref.rev),
        error => isWorkbookUnavailable(error) || error instanceof WorkspaceInputError);
      if (!valid) throw new FactReadDeniedError('purpose', '题目来源当前不可用。');
      return source;
    },
  };
}

export async function vocabularyPaperStems(
  tx: ReadTransaction, value: unknown, maySend: WorkspaceSourceRecipient, permitted: ReadonlySet<string>,
) {
  const paper = tryOr(() => workbookPaper(value));
  if (!paper || (paper.materialId !== null && !permitted.has(paper.materialId))) return '';
  // 普通资产只回报根节点，须在读取每份上游依据时核对材料用途。
  const recipient = externalSourceRecipient(maySend.recipientId, fact =>
    maySend(fact) && (!vocabularyMaterial(fact.type) || permitted.has(fact.ref.id)));
  if (!await verifyPaperSources(tx, paper, {
    recipient: 'workspace', purpose: teachingPurpose, maySend: recipient, [vocabularyAccess]: true,
  })) return '';
  let stems = '';
  for (const question of paper.questions) {
    if (stems.length >= 2000) break;
    stems += `\n${question.prompt.slice(0, 400)}`;
  }
  return stems.slice(0, 2000);
}

export function verifyPaperSources(
  tx: ReadTransaction, paper: WorkbookAttempt['paper'],
  sourceAccess: Extract<SourceAccess, { recipient: 'workspace' }> & { purpose: string }, itemId?: string,
) {
  return catchUnavailable(async () => {
    if (
      paper.materialId !== null &&
      (await resolveSource(tx, paper.materialId, { ...sourceAccess, rootType: materialType }))?.sourceRef.fact.type !== materialType
    )
      return;
    const questions = itemId === undefined ? paper.questions : paper.questions.filter(q => q.id === itemId);
    const read = createAuthorizedFactReader(tx, sourceAccess.purpose, sourceAccess.maySend);
    if (sourceAccess[vocabularyAccess]) {
      if (!await sourceTraversal(tx, sourceAccess, read).visitPaper({ ...paper, questions })) return;
    } else await readFrozenWorkbookBank(read, { ...paper, questions }, sourceAccess.track);
    for (const question of questions) {
      const { kind, sourceQuestionRef, prompt } = question;
      if (kind === 'bank') continue;
      if (question.intakeBasis && !await currentIntakeBasis(read, question.intakeBasis)) return;
      if (!sourceQuestionRef) continue;
      const readable = await licensedQuestionCopy(tx, sourceQuestionRef, sourceAccess.purpose);
      const { type } = await read.fact(factId(readable.id), { mode: 'pinned', rev: readable.rev as Revision });
      if (
        !isEndpointType(type) ||
        (await resolveSource(tx, { v: 1, fact: { ...readable, type }, anchor: { kind: 'question', itemId: 'question' } }, sourceAccess))
          ?.content !== prompt
      )
        return;
    }
    return true;
  }, error => isWorkbookUnavailable(error) || error instanceof WorkspaceInputError);
}
