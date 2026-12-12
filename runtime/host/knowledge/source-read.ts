import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import { learningPythonReadLabel, questionNegativeRefs } from '@mangekyo/teaching/question-read-receipts';
import {
  createAuthorizedFactReader,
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
  readFactOrigin,
  readFactRevHistory,
  revisionsOnlyChangeGrants,
  snapshotFactReaders,
  turnOnlyPurpose,
  type ExternalSourceCheck,
  type ExternalSourceRecipient,
  type FactId,
  type FactSnapshot,
  type ReadContext,
  type ReadTransaction,
  type Revision,
  type Tick,
} from '@mangekyo/kernel/host-api';
import { preservesUnexposedPractice } from '@mangekyo/module-activity/views/arithmetic-practice-history';
import { helpExposureType } from '@mangekyo/module-activity/views/help-exposure-values';
import { materialType, storagePurpose } from '@mangekyo/module-activity/views/library-values';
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
import type { studyTurn } from '@mangekyo/module-activity/views/turn-values';
import { posttestSubmissionType } from '@mangekyo/module-activity/views/retention-posttest';
import {
  sameWorkbookJson, workbookAttempt, workbookAttemptType, workbookPaper, workbookPaperType, WorkbookSourceMismatch,
  type WorkbookAttempt,
} from '@mangekyo/module-activity/views/workbook-values';
import { readFrozenWorkbookRecord, readFrozenWorkbookBank } from '@mangekyo/module-activity/views/workbook-bank';
import { frozenWorkbookRevision, licensedQuestionCopy } from '@mangekyo/module-activity/views/evidence-read';
import { readActivitySubmissionBirth } from '@mangekyo/module-activity/views/learning-attempt-read';
import type { StudioDiagnosisAccess } from '@mangekyo/module-activity/views/diagnosis-contracts';
import { memoWorkbookRead } from '@mangekyo/module-activity/views/workbook-context-read';
import { projectSource as project } from '@mangekyo/module-activity/views/workspace';
import {
  workspaceEntry, workspaceEntryType, WorkspaceInputError, workspaceShareableTypes,
} from '@mangekyo/module-activity/views/workspace-entry-values';
import { verifyWorkspaceEntryBasis } from '@mangekyo/module-activity/views/workspace-values';
import { captureSourceType, isExternalSourceData, sourceEnvelope } from '@mangekyo/module-capture/views/source';
import { intakeFactType } from '@mangekyo/module-capture/views/intake-document';
import { applyWidenedBasisEpochs, resolveWithWidenedBasis } from '@mangekyo/module-content/views/textbook-view';
import { independentArithmeticV1, openArithmeticPractice } from '@mangekyo/module-content/views/arithmetic-practice';
import { assetBodyReference, assetType, parseAsset, questionPrompt, type Asset } from '@mangekyo/module-content/views/asset-contract';
import {
  KnowledgeEdgeBasisError,
  knowledgeEdgeEvidenceType,
  knowledgeEdgeType,
  knowledgeUseKey,
  matchingKnowledgeEdgeEvidence,
  parseEdgeEvidence,
  parseKnowledgeEdge,
  type KnowledgeEdge,
  type KnowledgeEdgeKind,
} from '@mangekyo/module-content/views/knowledge-edge';
import { openTextbookReference, textbookPageFrom, textbookPageType } from '@mangekyo/module-content/views/textbook-page';
import { traverseKnowledgeGraph, type Traversed } from '@mangekyo/module-plan/views/knowledge-traversal';
import { teachingMemoryBasis } from './teaching-memory-basis.ts';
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
import { listKnowledgeEdgeCandidateIds } from '@mangekyo/module-content/views/knowledge-edge-candidates';

export { sourceQuestions, sourceSearchExcerpt, textbookText } from '@mangekyo/module-activity/views/workspace';

export type SourceReadMode = 'pinned' | 'following';
export type SourceTrack = (fact: FactSnapshot, mode?: SourceReadMode) => void;
export type WorkspaceSourceRecipient = ExternalSourceRecipient;
export type SourceAccess = {
  track?: SourceTrack;
  exactReadModes?: true;
  rootType?: string;
  readExternalWitness?: (fact: FactSnapshot) => Promise<FactSnapshot>;
} & ({ recipient: 'learner' } | { recipient: 'workspace'; maySend: WorkspaceSourceRecipient; purpose?: string; ownerExternalRead?: true });
export type ResolvedWorkspaceSource = {
  readonly id: FactId;
  readonly rev: Revision;
  readonly sourceRef: SourceRefV1;
  readonly kind?: string;
  readonly title: string;
  readonly content: string | number | null;
  readonly [key: string]: unknown;
};
export type WorkspaceSource = ResolvedWorkspaceSource;
export type GraphQuery = {
  conceptId: string;
  hops: number;
  direction: 'inbound' | 'outbound' | 'both';
  edgeKinds: readonly KnowledgeEdgeKind[];
  conceptsOnly?: boolean;
};
export type EdgeHit = Traversed<NonNullable<Awaited<ReturnType<typeof openKnowledgeEdge>>>['value']>;

const whole: SourceAnchorV1 = { kind: 'whole' };
const widenedBasis = new AsyncLocalStorage<ReadonlyMap<string, string>>();
const isEndpointType = (type: string) => type === workspaceEntryType || type === assetType;
const graphReadUnavailable = (error: unknown) => isFactUnavailable(error) || error instanceof KnowledgeEdgeBasisError;
const tryGraphRead = async <T>(fn: () => Promise<T>): Promise<T | undefined> => {
  try {
    return await fn();
  } catch (error) {
    if (graphReadUnavailable(error)) return undefined;
    throw error;
  }
};

export const sourcePurpose = (access: SourceAccess) =>
  access.recipient === 'learner' ? storagePurpose : (access.purpose ?? teachingPurpose);
export const sourceMaySend = (access: SourceAccess, fact: FactSnapshot) => access.recipient === 'learner' || access.maySend(fact);

const withWidened = <T extends Parameters<typeof applyWidenedBasisEpochs>[0]>(raw: T) =>
  applyWidenedBasisEpochs(raw, widenedBasis.getStore() ?? new Map()) as T;
const parseAssetFact = (fact: FactSnapshot) => withWidened(parseAsset(fact.value));

function conceptAsset(asset: Asset) {
  if (asset.kind !== 'concept' || !asset.title.trim()) return;
  const content = asset.blocks
    .map(b => (b.body.kind === 'text' ? b.body.text : b.body.kind === 'formula' ? b.body.latex : ''))
    .filter(Boolean)
    .join('\n\n');
  return { title: asset.title, content: content || asset.title };
}

type SourceReader = ReturnType<typeof createAuthorizedFactReader>;
const readPinned = (reader: SourceReader, ref: SourceFactRef) =>
  reader.fact(factId(ref.id), { mode: 'pinned', rev: ref.rev as Revision });
const questionAnchor = (anchor: SourceAnchorV1) => anchor.kind === 'question' && anchor.itemId === 'question';
const acceptsRoot = (type: string, access: SourceAccess, ref?: SourceRefV1) =>
  (!access.rootType || type === access.rootType) && (!ref || type === ref.fact.type) &&
  (type === assetType || type === intakeFactType || type === textbookPageType || workspaceShareableTypes.includes(type));

async function validOriginal(reader: SourceReader, ref: SourceRefV1, access: SourceAccess): Promise<boolean> {
  const original = await readPinned(reader, ref.fact);
  if (!acceptsRoot(original.type, access, ref)) return false;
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
  if (anchor.kind === 'whole' && conceptAsset(parseAssetFact(original))) return true;
  return !!(await openArithmeticPractice(reader, original.ref.id, original));
}

async function projectAsset(
  reader: SourceReader, fact: FactSnapshot, asset: Asset, anchor: SourceAnchorV1, pinnedQuestion: boolean,
) {
  if (anchor.kind !== 'whole' && !questionAnchor(anchor)) return;
  const concept = anchor.kind === 'whole' && conceptAsset(asset);
  if (concept) return { projection: { kind: 'concept', ...concept } };
  const practice = pinnedQuestion ? undefined : await openArithmeticPractice(reader, fact.ref.id, fact);
  const question = practice ?? (asset.kind === 'question' ? { title: asset.title, prompt: questionPrompt(asset) } : undefined);
  if (!question) return;
  return { projection: { kind: 'question', title: question.title, content: question.prompt }, state: practice?.state };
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
  const seen = new Map<string, { fact: FactSnapshot; pinned: boolean }>();
  const linked = new Set<FactId>();
  const [path, checkedAttempts] = [new Set<string>(), new Set<string>()];
  const questionSources: Parameters<SourceTrack>[] = [];
  let rootAsset: Asset | undefined;

  async function visitEntry(fact: FactSnapshot) {
    const entry = workspaceEntry(fact.value);
    const checkQuestions = access.recipient === 'workspace' && (entry.kind === 'observation' || entry.kind === 'annotation');
    for (const witness of entry.basis) {
      const src = await visit(witness.id);
      if (!src || src.ref.rev !== witness.rev || src.accessEpoch !== witness.epoch) return false;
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
    for (const src of page.basis ?? []) {
      const opened = await visit(src.id, src.rev, ownerPage && src.type === 'activity.studyTurn');
      if (!opened || opened.type !== src.type || opened.accessEpoch !== src.epoch) return false;
    }
    for (const block of page.blocks) {
      const ref = assetBodyReference(block.body);
      if (!ref) continue;
      if (ref.fact.learner !== tx.learner || !(await visit(ref.fact.id, ref.fact.rev))) return false;
      await openTextbookReference(reader, ref);
    }
    return true;
  }

  async function visit(sourceId: string, revision?: Revision, ownerTurnWitness = false): Promise<FactSnapshot | undefined> {
    if (path.size >= 32 || seen.size >= 1024 || syntheticStudyRecords.has(sourceId)) return;
    const options = revision === undefined ? ({ mode: 'following' } as const) : ({ mode: 'pinned', rev: revision } as const);
    const fact = ownerTurnWitness ? await readOwnStudyTurn(tx, sourceId, options) : await reader.fact(factId(sourceId), options);
    const ownerRead = access.recipient === 'learner' || access.ownerExternalRead;
    await checkStudioExternalFact(
      tx, fact,
      ownerRead ? storagePurpose : sourcePurpose(access),
      ownerRead ? 'learner' : access.maySend,
      access.readExternalWitness,
    );
    const key = `${sourceId}:${fact.ref.rev}`;
    if (path.has(key)) return;
    const visited = seen.get(key);
    if (visited) {
      if (revision === undefined) visited.pinned = false;
      return visited.fact;
    }
    const root = !path.size && sourceId === id;
    if (root && !acceptsRoot(fact.type, access, reference)) return;
    path.add(key);
    if (fact.type === workspaceEntryType) {
      if (!(await visitEntry(fact))) return;
    } else if (fact.type === textbookPageType || fact.type === assetType) {
      if (!(await visitPage(fact, root))) return;
    } else {
      const bankSources: [FactSnapshot, SourceReadMode][] = [];
      await readFrozenWorkbookRecord(reader, fact, (...proof) => bankSources.push(proof));
      for (const [src, m] of bankSources) {
        if (!(await visit(src.ref.id, m === 'pinned' ? src.ref.rev : undefined))) return;
      }
    }
    path.delete(key);
    linked.add(fact.ref.id);
    seen.set(key, { fact, pinned: revision !== undefined });
    return fact;
  }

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
    const current = await reader.fact(documentId, { mode: 'following' })
      .catch(e => isFactNotFound(e) ? undefined : Promise.reject(e));
    if (!current) return text ? undefined : fact;
    if (!isMaterialIntakePair(fact.ref.id, current)) return;
    const doc = pinned?.textFact ? await readPinned(reader, pinned.textFact) : current;
    if (doc !== current && !isMaterialIntakePair(fact.ref.id, doc)) return;
    seen.set(`${documentId}:${doc.ref.rev}`, { fact: doc, pinned: !!pinned?.textFact });
    return doc;
  }

  try {
    if (reference && mode === 'following' && !(await validOriginal(reader, reference, access))) return;
    const fact = await visit(id, pinned?.fact.rev as Revision | undefined);
    if (!fact) return;
    const body = await sourceBody(fact);
    if (!body) return;
    const target = mode === 'following' && anchor.kind === 'text' && body.type === intakeFactType
      ? { ...anchor, end: Math.min(anchor.end, intakeTextOf(body).text.length) }
      : anchor;
    const asset = rootAsset ? await projectAsset(reader, fact, rootAsset, target, pinnedQuestion) : undefined;
    const projection = rootAsset ? asset?.projection : project(body, target, access.recipient);
    if (!projection) return;
    // 普通资产只回报根和练习状态，固定题面需回报完整依据。
    if (asset && !pinnedQuestion) {
      access.track?.(fact, reference ? mode : 'following');
      if (asset.state) access.track?.(asset.state, 'following');
    } else {
      seen.forEach(({ fact: witness, pinned }) => access.track?.(witness, pinned ? 'pinned' : 'following'));
      questionSources.forEach(proof => access.track?.(...proof));
    }
    const sourceRef = body === fact ? sourceReference(fact, target) : materialIntakeReference(fact, body, target);
    return { ...projection, id: fact.ref.id, rev: fact.ref.rev, sourceRef };
  } catch (error) {
    if (workbookSourceUnavailable(error) || error instanceof WorkspaceInputError) return;
    throw error;
  }
}

export function resolveSource(
  tx: ReadTransaction, input: unknown, access: SourceAccess, mode: SourceReadMode = 'pinned', bound?: SourceReader,
) {
  const ref = sourceRefV1(input);
  const id = ref?.fact.id ?? input;
  if (!isSourceFactId(id) || (mode !== 'pinned' && mode !== 'following')) return Promise.resolve(undefined);
  const read = bound ?? snapshotFactReaders(tx)(sourcePurpose(access), fact => sourceMaySend(access, fact));
  const track: SourceTrack = (fact, m) => access.track?.(fact, fact.type === textbookPageType ? 'pinned' : m);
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
) {
  const verifyLegacyBasis = (id: FactId, source: FactSnapshot) =>
    verifyWorkspaceEntryBasis(read, id, workspaceEntry(source.value).basis).then(
      () => true,
      () => false,
    );
  const boundRead = preloadFollowing && !read.preloadFollowing ? { ...read, preloadFollowing } : read;
  return {
    learner: tx.learner,
    purpose: use,
    recipient: tx.learner,
    read: boundRead,
    isUnavailable: isFactUnavailable,
    reopenLegacyQuestion: async (ref: { id: FactId; rev: Revision; accessEpoch: FactSnapshot['accessEpoch'] }) => {
      const fact = await read.fact(ref.id, { mode: 'pinned', rev: ref.rev });
      return fact.accessEpoch === ref.accessEpoch && (await verifyLegacyBasis(fact.ref.id, fact));
    },
    verifyFact: async (fact: FactSnapshot) => {
      if (fact.type === workspaceEntryType) return verifyLegacyBasis(fact.ref.id, fact);
      if (fact.type === captureSourceType) return Boolean(await readable(() => verifyExternalSourceFact(tx, fact, use, check, true)));
      return true;
    },
  };
}

function graphReads(tx: ReadTransaction, access: SourceAccess, scoped?: ReturnType<typeof snapshotFactReaders>) {
  const [use, recipient] = [sourcePurpose(access), (fact: FactSnapshot) => sourceMaySend(access, fact)];
  const reader = scoped ? scoped(use, recipient) : createAuthorizedFactReader(tx, use, recipient);
  const source = async (ref: SourceRefV1) => {
    const opened: Parameters<SourceTrack>[] = [];
    return { source: await resolveSource(tx, ref, { ...access, track: (...w) => opened.push(w) }, 'pinned', reader), opened };
  };
  return { reader, source: scoped ? memoWorkbookRead(source) : source };
}

async function openTypedFact(reader: SourceReader, input: string | SourceRefV1, expectedType: string) {
  if (typeof input !== 'string' && (input.fact.type !== expectedType || input.anchor.kind !== 'whole' || input.textFact)) return;
  const id = factId(typeof input === 'string' ? input : input.fact.id);
  const fact = await (typeof input === 'string' ? reader.fact(id, { mode: 'following' }) : readPinned(reader, input.fact));
  return fact.type === expectedType ? { id, fact } : undefined;
}

export async function readKnowledgeSources(tx: ReadTransaction, edge: KnowledgeEdge, access: SourceAccess, reads = graphReads(tx, access)) {
  const sources = new Map<string, ResolvedWorkspaceSource>();
  const [opened, external]: [Parameters<SourceTrack>[], SourceRefV1[]] = [[], []];
  for (const use of edge.sourceUses) {
    const snapshot = await reads.reader.reopen({ ...use, mode: 'pinned' });
    if (access.readExternalWitness && snapshot.type === captureSourceType && isExternalSourceData(sourceEnvelope(snapshot.value))) {
      const auth = await access.readExternalWitness(snapshot);
      if (auth.ref.id !== use.id || auth.ref.rev !== use.rev || auth.accessEpoch !== use.accessEpoch)
        throw new KnowledgeEdgeBasisError('外部来源关系依据已变化。');
      opened.push([auth, 'pinned']);
      external.push(sourceReference(auth, whole));
      continue;
    }
    const sourceReader =
      access.recipient === 'learner' && snapshot.type === assetType && conceptAsset(parseAssetFact(snapshot))
        ? graphReads(tx, { ...access, rootType: assetType })
        : reads;
    const resolved = await sourceReader.source(sourceReference(snapshot, whole));
    opened.push(...resolved.opened);
    if (!resolved.source) throw new KnowledgeEdgeBasisError('来源或其依据当前不可用。');
    sources.set(knowledgeUseKey(use), resolved.source);
  }
  const [from, to] = [sources.get(knowledgeUseKey(edge.from.sourceUse)), sources.get(knowledgeUseKey(edge.to.sourceUse))];
  if (
    !from ||
    !to ||
    !isEndpointType(from.sourceRef.fact.type) ||
    !isEndpointType(to.sourceRef.fact.type) ||
    from.kind !== edge.from.kind ||
    to.kind !== edge.to.kind
  ) {
    throw new KnowledgeEdgeBasisError('概念或题目端点类型不符。');
  }
  return { from, to, sources: [...[...sources.values()].map(s => s.sourceRef), ...external], opened };
}

export const openKnowledgeEdgeEvidence = (tx: ReadTransaction, input: string | SourceRefV1, access: SourceAccess) =>
  tryGraphRead(async () => {
    const openedFact = await openTypedFact(
      createAuthorizedFactReader(tx, sourcePurpose(access), f => sourceMaySend(access, f)),
      input,
      knowledgeEdgeEvidenceType,
    );
    if (!openedFact) return;
    const { id, fact: proof } = openedFact;
    const { method, edge } = parseEdgeEvidence(proof.value);
    const { from, to, sources, opened } = await readKnowledgeSources(tx, edge, access);
    opened.forEach(w => access.track?.(...w));
    access.track?.(proof, 'pinned');
    return {
      id,
      rev: proof.ref.rev,
      sourceRef: sourceReference(proof, whole),
      title: '有向边核验证明',
      method,
      kind: edge.kind,
      scope: edge.scope,
      from: from.sourceRef,
      to: to.sourceRef,
      sources,
      ...(edge.variant ? { variant: edge.variant } : {}),
    };
  });

const tryParse = <T>(fn: () => T): T | undefined => {
  try {
    return fn();
  } catch {
    return undefined;
  }
};

export const openKnowledgeEdge = (tx: ReadTransaction, input: string | SourceRefV1, access: SourceAccess, reads = graphReads(tx, access)) =>
  tryGraphRead(async () => {
    const openedFact = await openTypedFact(reads.reader, input, knowledgeEdgeType);
    if (!openedFact) return;
    const { id, fact } = openedFact;
    const edge = tryParse(() => parseKnowledgeEdge(fact.value));
    if (!edge) return;
    const { from, to, sources, opened } = await readKnowledgeSources(tx, edge, access, reads);
    let verification;
    if (edge.verification) {
      const proof = await reads.reader.reopen({ ...edge.verification, mode: 'pinned', type: knowledgeEdgeEvidenceType });
      const { verification: _, ...claim } = edge;
      const evidence = tryParse(() => matchingKnowledgeEdgeEvidence(proof, claim));
      if (!evidence) return;
      verification = { method: evidence.method, sourceRef: sourceReference(proof, whole) };
      opened.push([proof, 'pinned']);
    }
    const birth = await readFactOrigin(tx, id);
    opened.push([fact, typeof input === 'string' ? 'following' : 'pinned']);
    return {
      value: {
        id,
        rev: fact.ref.rev,
        sourceRef: sourceReference(fact, whole),
        kind: edge.kind,
        scope: edge.scope,
        author: birth?.author ?? 'unknown',
        from: from.sourceRef,
        to: to.sourceRef,
        sources,
        ...(edge.variant ? { variant: edge.variant } : {}),
        ...(verification ? { verification } : {}),
      },
      from,
      to,
      opened,
    };
  });

export const scopedKnowledgeEdges = (tx: ReadTransaction, access: SourceAccess, facts: ReturnType<typeof snapshotFactReaders>) => {
  const reads = graphReads(tx, access, facts);
  return memoWorkbookRead((id: string) => openKnowledgeEdge(tx, id, access, reads));
};

export async function readKnowledgeGraph<Result>(
  tx: ReadTransaction,
  query: GraphQuery,
  access: SourceAccess,
  select: (source: ResolvedWorkspaceSource, fact: FactSnapshot, hop: number) => Result | undefined,
  fits?: (edge: EdgeHit, node: Result) => boolean,
) {
  const rootWitnesses: Parameters<SourceTrack>[] = [];
  const concept = await resolveSource(tx, query.conceptId, { ...access, track: (...w) => rootWitnesses.push(w) });
  const root = rootWitnesses.find(([fact]) => fact.ref.id === query.conceptId)?.[0];
  if (concept?.kind !== 'concept' || !root || !isEndpointType(root.type)) return;
  rootWitnesses.forEach(w => access.track?.(...w));
  const traversed = await traverseKnowledgeGraph(
    query,
    concept,
    root,
    async function* (endpoints, seen) {
      const { rows } = await listKnowledgeEdgeCandidateIds(
        tx, knowledgeEdgeType, sourcePurpose(access), query.edgeKinds,
        JSON.stringify(endpoints), query.direction, query.conceptsOnly === true,
      );
      for (const { id } of rows) {
        if (seen.has(id)) continue;
        const opened = await openKnowledgeEdge(tx, id, access);
        if (opened) yield opened;
      }
    },
    (source, fact, hop, edge) => {
      const match = select(source, fact, hop);
      if (match === undefined) return undefined;
      if (edge && fits && !fits(edge, match)) return { kind: 'prune' as const };
      return { kind: 'accept' as const, value: match };
    },
  );
  traversed.witnesses.forEach(w => access.track?.(...w));
  return { conceptRef: traversed.conceptRef, results: traversed.results, edges: traversed.edges, truncated: traversed.truncated };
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
    const memoryBasis = await teachingMemoryBasis(tx, manifest, turnId, recipient);
    if (!memoryBasis || !(turn.learningToolsVersion !== 1 || (await questionReceiptsCurrent(tx, turnId, use))))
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

const objRec = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

function isPhaticTeachingReply(state: string, result: unknown): boolean {
  if (state !== 'done' || result == null) return false;
  const raw = objRec(result).reply ?? result;
  return objRec(typeof raw === 'string' ? tryParse(() => JSON.parse(raw)) : raw).phaticExchangeV1 === true;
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
  const cmdInput = birthCmd && (typeof birthCmd.input === 'string' ? tryParse(() => JSON.parse(birthCmd.input as string)) : birthCmd.input);
  if (
    !birthCmd ||
    objRec(objRec(objRec(cmdInput).input).arithmeticPractice).generation !== independentArithmeticV1 ||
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
  const [leftRe, rightRe] = [practice.left, practice.right].map(n => new RegExp(`(^|[^0-9])0*${n}([^0-9]|$)`));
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
    if (!newer) {
      const qs = objRec(d.paper).questions;
      const hit = Array.isArray(qs) && qs.some(q => {
        const item = objRec(q);
        const prompt = typeof item.prompt === 'string' ? item.prompt.normalize('NFKC') : '';
        return objRec(item.sourceQuestionRef).id === id || Boolean(prompt && leftRe!.test(prompt) && rightRe!.test(prompt));
      });
      if (!hit) continue;
    }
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

const workbookSourceUnavailable = (error: unknown) => isFactUnavailable(error) || error instanceof WorkbookSourceMismatch;
const ifWorkbookAvailable = <T>(run: () => Promise<T>) =>
  run().catch(error => (workbookSourceUnavailable(error) ? undefined : Promise.reject(error)));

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
  access: StudioDiagnosisAccess,
  itemId?: string,
) {
  if (submission.type !== workbookAttemptType || submission.ref.learner !== tx.learner) return;
  const attempt = workbookAttempt(submission.value);
  const birth = await readActivitySubmissionBirth(tx, submission.ref, workbookAttemptType);
  if (!birth?.unchanged || birth.submittedAt !== attempt.submittedAt) return;
  return ifWorkbookAvailable(async () => {
    const paper = await openFrozenPaper(tx, attempt, birth.tick, access);
    if (!paper) return;
    const sourceAccess = { ...access, recipient: 'workspace' as const, purpose: access.purpose ?? teachingPurpose };
    if (
      attempt.paper.materialId !== null &&
      (await resolveSource(tx, attempt.paper.materialId, sourceAccess))?.sourceRef.fact.type !== materialType
    )
      return;
    const questions = itemId === undefined ? attempt.paper.questions : attempt.paper.questions.filter(q => q.id === itemId);
    const read = createAuthorizedFactReader(tx, sourceAccess.purpose, access.maySend);
    await readFrozenWorkbookBank(read, { ...attempt.paper, questions }, access.track);
    for (const { kind, sourceQuestionRef, prompt } of questions) {
      if (kind === 'bank' || !sourceQuestionRef) continue;
      const readable = await licensedQuestionCopy(tx, sourceQuestionRef, sourceAccess.purpose);
      const { type } = await read.fact(factId(readable.id), { mode: 'pinned', rev: readable.rev as Revision });
      if (
        (type !== assetType && type !== workspaceEntryType) ||
        (await resolveSource(tx, { v: 1, fact: { ...readable, type }, anchor: { kind: 'question', itemId: 'question' } }, sourceAccess))
          ?.content !== prompt
      )
        return;
    }
    return { attempt, birth, paper, sourceAccess };
  });
}
