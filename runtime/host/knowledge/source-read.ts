import { AsyncLocalStorage } from 'node:async_hooks';
import { learningPythonReadLabel, questionNegativeRefs } from '../../../executors/teaching/question-read-receipts.ts';
import {
  createAuthorizedFactReader,
  factId,
  isExternalSourceUnconfirmed,
  isFactNotFound,
  isFactUnavailable,
  listCompletedEffects,
  parseManifest,
  readable,
  readFactOrigin,
  snapshotFactReaders,
  turnOnlyPurpose,
  type ExternalSourceCheck,
  type ExternalSourceRecipient,
  type FactId,
  type FactSnapshot,
  type ReadContext,
  type ReadTransaction,
  type Revision,
} from '../../../kernel/src/host-api.ts';
import { preservesUnexposedPractice } from '../../../modules/activity/arithmetic-practice-history.ts';
import { helpExposureType } from '../../../modules/activity/help-exposure-values.ts';
import { materialType, storagePurpose } from '../../../modules/activity/library-values.ts';
import { readIndependentSealedPractice } from '../../../modules/activity/sealed-practice.ts';
import teachingFeedbackSlot from '../../../modules/activity/slots/feedback.ts';
import {
  isSourceFactId,
  sourceReference,
  sourceRefV1,
  type SourceAnchorV1,
  type SourceRefV1,
} from '../../../modules/activity/source-values.ts';
import type { studyTurn } from '../../../modules/activity/values.ts';
import { posttestSubmissionType } from '../../../modules/activity/views/retention-posttest.ts';
import { workbookAttemptType, WorkbookSourceMismatch } from '../../../modules/activity/views/workbook-values.ts';
import { readFrozenWorkbookRecord } from '../../../modules/activity/workbook-bank.ts';
import { memoWorkbookRead } from '../../../modules/activity/workbook-context-read.ts';
import { projectSource as project } from '../../../modules/activity/workspace-source-projection.ts';
import {
  verifyWorkspaceEntryBasis,
  workspaceEntry,
  workspaceEntryType,
  WorkspaceInputError,
  workspaceShareableTypes,
} from '../../../modules/activity/workspace-values.ts';
import { captureSourceType, isExternalSourceData, sourceEnvelope } from '../../../modules/capture/source.ts';
import { intakeFactType } from '../../../modules/capture/views/intake-document.ts';
import { applyWidenedBasisEpochs, resolveWithWidenedBasis } from '../../../modules/content/textbook-view.ts';
import { independentArithmeticV1, openArithmeticPractice } from '../../../modules/content/views/arithmetic-practice.ts';
import { assetBodyReference, assetType, parseAsset, questionPrompt } from '../../../modules/content/views/asset-contract.ts';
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
} from '../../../modules/content/views/knowledge-edge.ts';
import { openTextbookReference, textbookPageFrom, textbookPageType } from '../../../modules/content/views/textbook-page.ts';
import { traverseKnowledgeGraph, type Traversed } from '../../../modules/plan/knowledge-traversal.ts';
import { openWorkbookQuestionSources } from '../classroom-workbook/workbook-diagnosis.ts';
import { teachingMemoryBasis } from '../companion/memory-overview.ts';
import { externalSourceRecipient } from '../core/endpoint-kit.ts';
import {
  checkStudioExternalFact,
  externalSourceSendBasis,
  savedExternalSourceWitnesses,
  verifyExternalSourceFact,
} from '../core/external-source-host.ts';
import { modelRecipientId, purpose as teachingPurpose, purposeReader, syntheticStudyRecords, teachingRead } from '../core/identity.ts';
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
import { listKnowledgeEdgeCandidateIds } from '../core/studio-reads.ts';

export { sourceQuestions, sourceSearchExcerpt, textbookText } from '../../../modules/activity/workspace-source-projection.ts';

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

function conceptAsset(fact: FactSnapshot) {
  const asset = parseAssetFact(fact);
  if (asset.kind !== 'concept' || !asset.title.trim()) return;
  const content = asset.blocks
    .map(b => (b.body.kind === 'text' ? b.body.text : b.body.kind === 'formula' ? b.body.latex : ''))
    .filter(Boolean)
    .join('\n\n');
  return { title: asset.title, content: content || asset.title };
}

async function resolveSourceInner(
  tx: ReadTransaction,
  input: unknown,
  access: SourceAccess,
  mode: SourceReadMode = 'pinned',
  bound?: ReturnType<typeof createAuthorizedFactReader>,
): Promise<ResolvedWorkspaceSource | undefined> {
  const reference = sourceRefV1(input);
  const textReference = reference?.textFact;
  if (
    textReference &&
    (reference.fact.type !== materialType ||
      textReference.type !== intakeFactType ||
      textReference.id !== relatedIntakeId(factId(reference.fact.id)))
  )
    return;
  const id = reference?.fact.id ?? input;
  if (!isSourceFactId(id) || (mode !== 'pinned' && mode !== 'following')) return;
  const anchor: SourceAnchorV1 = reference?.anchor ?? whole;
  const accepts = (fact: FactSnapshot) => sourceMaySend(access, fact);
  const pinnedQuestion = reference?.fact.type === assetType && access.recipient === 'learner' && mode === 'pinned' && !access.rootType;
  if (pinnedQuestion && (reference.anchor.kind !== 'question' || reference.anchor.itemId !== 'question' || reference.textFact)) return;
  const reader = pinnedQuestion ? purposeReader(tx, accepts) : (bound ?? createAuthorizedFactReader(tx, sourcePurpose(access), accepts));
  const seen = new Map<string, { fact: FactSnapshot; pinned: boolean }>();
  const [path, checkedAttempts] = [new Set<string>(), new Set<string>()];
  const questionSources: Parameters<SourceTrack>[] = [];
  const rootType = (fact: FactSnapshot) =>
    (!access.rootType || fact.type === access.rootType) &&
    (!reference || fact.type === reference.fact.type) &&
    (fact.type === assetType ||
      workspaceShareableTypes.includes(fact.type) ||
      fact.type === intakeFactType ||
      fact.type === textbookPageType);

  async function visit(sourceId: string, revision?: Revision, ownerTurnWitness = false): Promise<FactSnapshot | undefined> {
    if (path.size >= 32 || seen.size >= 1024 || syntheticStudyRecords.has(sourceId)) return;
    const options = revision === undefined ? ({ mode: 'following' } as const) : ({ mode: 'pinned', rev: revision } as const);
    const fact = ownerTurnWitness ? await readOwnStudyTurn(tx, sourceId, options) : await reader.fact(factId(sourceId), options);
    const ownerRead = access.recipient === 'learner' || access.ownerExternalRead;
    await checkStudioExternalFact(
      tx,
      fact,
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
    if (sourceId === id && !path.size && !rootType(fact)) return;
    path.add(key);
    const bankSources: [FactSnapshot, 'pinned' | 'following'][] = [];
    await readFrozenWorkbookRecord(reader, fact, (...proof) => bankSources.push(proof));
    for (const [src, m] of bankSources) {
      if (!(await visit(src.ref.id, m === 'pinned' ? src.ref.rev : undefined))) return;
    }
    if (fact.type === workspaceEntryType) {
      const entry = workspaceEntry(fact.value);
      for (const witness of entry.basis) {
        const src = await visit(witness.id);
        if (!src || src.ref.rev !== witness.rev || src.accessEpoch !== witness.epoch) return;
        if (
          access.recipient === 'workspace' &&
          (entry.kind === 'observation' || entry.kind === 'annotation') &&
          src.type === workbookAttemptType &&
          !checkedAttempts.has(witness.id)
        ) {
          if (
            !(await openWorkbookQuestionSources(tx, src, {
              ...access,
              purpose: sourcePurpose(access),
              track: (...p: Parameters<SourceTrack>) => questionSources.push(p),
            }))
          )
            return;
          checkedAttempts.add(witness.id);
        }
      }
      const sources = new Set([...seen.values()].map(w => w.fact.ref.id));
      if (!entry.links.every(link => sources.has(factId(link)))) return;
    } else if (fact.type === textbookPageType || fact.type === assetType) {
      const page = fact.type === textbookPageType ? withWidened(textbookPageFrom(fact)) : parseAssetFact(fact);
      for (const src of page.basis ?? []) {
        const opened = await visit(
          src.id,
          src.rev,
          access.recipient === 'learner' && fact.type === textbookPageType && src.type === 'activity.studyTurn',
        );
        if (!opened || opened.type !== src.type || opened.accessEpoch !== src.epoch) return;
      }
      for (const block of page.blocks) {
        const ref = assetBodyReference(block.body);
        if (!ref) continue;
        if (ref.fact.learner !== tx.learner || !(await visit(ref.fact.id, ref.fact.rev))) return;
        await openTextbookReference(reader, ref);
      }
    }
    path.delete(key);
    seen.set(key, { fact, pinned: revision !== undefined });
    return fact;
  }

  try {
    const rootRevision = reference?.fact.rev as Revision | undefined;
    if (reference && mode === 'following') {
      const original = await reader.fact(factId(id), { mode: 'pinned', rev: rootRevision as Revision });
      if (!rootType(original)) return;
      if (textReference) {
        const text = await reader.fact(factId(textReference.id), { mode: 'pinned', rev: textReference.rev as Revision });
        if (original.type !== materialType || !isMaterialIntakePair(original.ref.id, text)) return;
        const oldText = intakeTextOf(text).text;
        const slice =
          anchor.kind === 'text' && typeof anchor.start === 'number' && typeof anchor.end === 'number'
            ? textSlice(oldText, anchor.start, Math.max(0, anchor.end - anchor.start))
            : undefined;
        if (
          !project(
            text,
            anchor.kind === 'text' && slice ? { ...anchor, start: slice.offset, end: slice.nextOffset ?? oldText.length } : anchor,
            access.recipient,
          )
        )
          return;
      } else if (original.type === assetType) {
        if (!pinnedQuestion && anchor.kind === 'question' && anchor.itemId === 'question') {
          const q = parseAssetFact(original);
          if (q.kind !== 'question' || !questionPrompt(q)) return;
        } else if (
          !pinnedQuestion &&
          !(anchor.kind === 'whole' && conceptAsset(original)) &&
          !(await openArithmeticPractice(reader, original.ref.id, original))
        )
          return;
      } else if (!project(original, anchor, access.recipient)) return;
    }

    const fact = await visit(id, mode === 'pinned' ? rootRevision : undefined);
    if (!fact) return;
    const trackDirect = (extra: Record<string, unknown>, extraFact?: FactSnapshot): ResolvedWorkspaceSource => {
      access.track?.(fact, reference ? mode : 'following');
      if (extraFact) access.track?.(extraFact, 'following');
      return { ...extra, id: fact.ref.id, rev: fact.ref.rev, sourceRef: sourceReference(fact, anchor) } as ResolvedWorkspaceSource;
    };
    if (fact.type === assetType && !pinnedQuestion) {
      if (anchor.kind !== 'whole' && (anchor.kind !== 'question' || anchor.itemId !== 'question')) return;
      const concept = anchor.kind === 'whole' ? conceptAsset(fact) : undefined;
      if (concept) return trackDirect({ kind: 'concept', ...concept });
      const result = await openArithmeticPractice(reader, fact.ref.id, fact);
      const asset = result ? undefined : parseAssetFact(fact);
      const question = result ?? (asset?.kind === 'question' ? { title: asset.title, prompt: questionPrompt(asset) } : undefined);
      return question ? trackDirect({ kind: 'question', title: question.title, content: question.prompt }, result?.state) : undefined;
    }

    let body = fact;
    let linkedMaterial: FactSnapshot | undefined;
    if (fact.type === materialType || fact.type === intakeFactType) {
      const documentId = fact.type === materialType ? relatedIntakeId(fact.ref.id) : factId(id);
      const documentRev = textReference?.rev as Revision | undefined;
      const currentDoc = await reader
        .fact(documentId, { mode: 'following' })
        .catch(e => (isFactNotFound(e) ? undefined : Promise.reject(e)));
      if (!currentDoc) {
        if (fact.type !== materialType || textReference) return;
        const projection = project(fact, anchor, access.recipient);
        return projection ? trackDirect(projection) : undefined;
      }
      if (currentDoc.type !== intakeFactType) return;
      const material =
        fact.type !== intakeFactType
          ? fact
          : await (async () => {
              const materialId = relatedMaterialId(currentDoc);
              return visit(
                materialId,
                access.exactReadModes && reference && mode === 'pinned'
                  ? (await reader.fact(materialId, { mode: 'following' })).ref.rev
                  : undefined,
              );
            })();
      if (!material || material.type !== materialType || !isMaterialIntakePair(material.ref.id, currentDoc)) return;
      const doc =
        fact.type === intakeFactType
          ? fact
          : mode === 'pinned' && documentRev !== undefined
            ? await reader.fact(documentId, { mode: 'pinned', rev: documentRev })
            : currentDoc;
      if (!isMaterialIntakePair(material.ref.id, doc)) return;
      if (fact.type === materialType)
        seen.set(`${documentId}:${doc.ref.rev}`, { fact: doc, pinned: mode === 'pinned' && documentRev !== undefined });
      linkedMaterial = material;
      body = doc;
    }

    const projectionAnchor: SourceAnchorV1 =
      mode === 'following' && anchor.kind === 'text' && typeof anchor.end === 'number' && body.type === intakeFactType
        ? { ...anchor, end: Math.min(anchor.end, intakeTextOf(body).text.length) }
        : anchor;
    const question = pinnedQuestion ? parseAssetFact(fact) : undefined;
    if (question && question.kind !== 'question') return;
    const projection =
      question?.kind === 'question'
        ? { kind: 'question', title: question.title, content: questionPrompt(question) }
        : project(body, projectionAnchor, access.recipient);
    if (!projection) return;
    seen.forEach(({ fact: witness, pinned }) => access.track?.(witness, pinned ? 'pinned' : 'following'));
    questionSources.forEach(proof => access.track?.(...proof));
    return {
      ...projection,
      id: fact.ref.id,
      rev: fact.ref.rev,
      sourceRef: body === fact ? sourceReference(fact, projectionAnchor) : materialIntakeReference(linkedMaterial!, body, projectionAnchor),
    };
  } catch (error) {
    if (isFactUnavailable(error) || error instanceof WorkspaceInputError || error instanceof WorkbookSourceMismatch) return;
    throw error;
  }
}

export function resolveSource(
  tx: ReadTransaction,
  input: unknown,
  access: SourceAccess,
  mode: SourceReadMode = 'pinned',
  bound?: ReturnType<typeof createAuthorizedFactReader>,
) {
  const pinned = access.track
    ? { ...access, track: (fact: FactSnapshot, m?: SourceReadMode) => access.track!(fact, fact.type === textbookPageType ? 'pinned' : m) }
    : access;
  const run = () => resolveSourceInner(tx, input, pinned, mode, bound);
  const ref = sourceRefV1(input);
  return resolveWithWidenedBasis(run, epochs => widenedBasis.run(epochs, run), {
    id: ref?.fact.id ?? (isSourceFactId(input) ? input : undefined),
    rev: mode === 'pinned' ? ref?.fact.rev : undefined,
    read: bound ?? createAuthorizedFactReader(tx, sourcePurpose(access), fact => sourceMaySend(access, fact)),
    ...(access.recipient === 'learner' ? { readOwnTurn: (fid, opts) => readOwnStudyTurn(tx, fid, opts) } : {}),
  });
}

export function createKnowledgeGraphAccess(
  tx: ReadTransaction,
  read: Pick<ReadContext, 'fact'>,
  use: string,
  check?: ExternalSourceCheck,
  preloadFollowing?: (ids: readonly FactId[]) => Promise<void>,
) {
  const verifyLegacyBasis = (id: FactId, source: FactSnapshot) =>
    verifyWorkspaceEntryBasis(read, id, workspaceEntry(source.value).basis).then(
      () => true,
      () => false,
    );
  return {
    learner: tx.learner,
    purpose: use,
    recipient: tx.learner,
    read,
    isUnavailable: isFactUnavailable,
    ...(preloadFollowing ? { preloadFollowing } : {}),
    verifyLegacyBasis,
    reopenLegacyQuestion: async (ref: { id: FactId; rev: Revision; accessEpoch: FactSnapshot['accessEpoch'] }) => {
      const fact = await read.fact(ref.id, { mode: 'pinned', rev: ref.rev });
      return fact.accessEpoch === ref.accessEpoch && (await verifyLegacyBasis(fact.ref.id, fact));
    },
    openExternalSource: (fact: FactSnapshot) => readable(() => verifyExternalSourceFact(tx, fact, use, check, true)),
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

async function openTypedFact(reader: ReturnType<typeof createAuthorizedFactReader>, input: string | SourceRefV1, expectedType: string) {
  if (typeof input !== 'string' && (input.fact.type !== expectedType || input.anchor.kind !== 'whole' || input.textFact)) return;
  const id = factId(typeof input === 'string' ? input : input.fact.id);
  const fact = await reader.fact(
    id,
    typeof input === 'string' ? { mode: 'following' } : { mode: 'pinned', rev: input.fact.rev as Revision },
  );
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
      access.recipient === 'learner' && snapshot.type === assetType && conceptAsset(snapshot)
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
  return traverseKnowledgeGraph(query, concept, root, {
    candidates: async endpoints =>
      (
        await listKnowledgeEdgeCandidateIds(
          tx,
          knowledgeEdgeType,
          sourcePurpose(access),
          query.edgeKinds,
          JSON.stringify(endpoints),
          query.direction,
          query.conceptsOnly === true,
        )
      ).rows.map(r => r.id),
    open: id => openKnowledgeEdge(tx, id, access),
    select,
    ...(fits ? { fits } : {}),
    track: w => access.track?.(...w),
  });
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

export async function questionNegativeCurrent(tx: ReadTransaction, id: FactId, turn: string, beforeReply: boolean) {
  const candidate = await readIndependentSealedPractice(teachingRead(tx), id);
  if (!candidate) return false;
  const { paperId, practice } = candidate;
  const {
    rows: [window],
  } = await tx.query<{ born: string; ambiguous: boolean }>(
    `
    SELECT b.tick::text AS born, (
      EXISTS (SELECT 1 FROM effects e
        WHERE e.learner_id=b.learner_id AND e.owner_kind='session' AND (
          (e.label='teaching-model' AND e.owner_id<>$4 AND (e.ended_tick>=b.tick OR (e.ended_tick IS NULL AND NOT EXISTS (
            SELECT 1 FROM slot_state s WHERE (s.learner_id,s.slot_key)=(e.learner_id,e.owner_id)
              AND s.slot_type=$11 AND s.changed_tick<b.tick AND (s.last_error IS NOT NULL OR s.current_id IS NOT NULL)
          )))
            AND CASE WHEN e.state='done' AND COALESCE(e.result->>'reply',e.result#>>'{}') IS JSON OBJECT
              THEN (COALESCE(e.result->>'reply',e.result#>>'{}')::jsonb->'phaticExchangeV1') IS DISTINCT FROM 'true'::jsonb
              ELSE true END)
          OR ($5::boolean AND e.label=$6 AND e.owner_id=$4)))
      OR EXISTS (SELECT 1 FROM erasure_requests er WHERE er.learner_id=b.learner_id AND er.generation>b.tick)
      OR EXISTS (SELECT 1 FROM fact_revs r JOIN facts f ON (f.learner_id,f.id)=(r.learner_id,r.fact_id)
        WHERE r.learner_id=b.learner_id AND f.type=$7 AND r.tick>=b.tick AND r.kind='value'
          AND (r.data->>'kind' IN ('offered','opened','displayed')) AND r.data#>>'{mount,activityId}'=$8)
    ) AS ambiguous
    FROM fact_revs b JOIN commands c ON (c.learner_id,c.id)=(b.learner_id,b.command_id)
    WHERE b.learner_id=$1 AND b.fact_id=$2 AND b.rev=1 AND b.kind='value' AND b.author='learner' AND c.type=$3 AND c.state='done'
      AND c.input#>>'{input,arithmeticPractice,generation}'=$9
      AND EXISTS (SELECT 1 FROM effects e WHERE e.learner_id=b.learner_id AND e.owner_id=$4 AND e.label=$10 AND e.result='"tracked"'::jsonb)`,
    [
      tx.learner,
      id,
      'content.saveQuestion',
      turn,
      beforeReply,
      companionReplyStartedLabel,
      helpExposureType,
      paperId,
      independentArithmeticV1,
      companionReplyTrackingLabel,
      teachingFeedbackSlot.type,
    ],
  );
  if (!window || window.ambiguous) return false;
  const token = (n: number) => '(^|[^0-9])0*' + n + '([^0-9]|$)';
  const { rows } = await tx.query<{ data: unknown; newer: boolean }>(
    `
    SELECT r.data, r.tick >= $3::bigint AS newer FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id)=(f.learner_id,f.id)
    WHERE f.learner_id=$1 AND f.type=ANY($2::text[]) AND r.kind='value'
      AND (r.rev=1 OR EXISTS (SELECT 1 FROM fact_revs first
        WHERE (first.learner_id,first.fact_id,first.rev)=(r.learner_id,r.fact_id,1)
          AND ROW(r.data->'paper',r.data->'feedback') IS DISTINCT FROM ROW(first.data->'paper',first.data->'feedback')))
      AND (r.tick >= $3::bigint OR EXISTS (
        SELECT 1 FROM jsonb_array_elements(r.data#>'{paper,questions}') q
        WHERE q#>>'{sourceQuestionRef,id}'=$4 OR (normalize(q->>'prompt', NFKC) ~ $5 AND normalize(q->>'prompt', NFKC) ~ $6)))
    ORDER BY r.tick DESC LIMIT 257`,
    [tx.learner, [workbookAttemptType, posttestSubmissionType], window.born, id, token(practice.left), token(practice.right)],
  );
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
