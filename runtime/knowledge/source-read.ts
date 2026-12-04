import { listKnowledgeEdgeCandidateIds } from '../host-core/studio-reads.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  createAuthorizedFactReader, factId, isFactNotFound, isFactUnavailable, readable, readFactOrigin, snapshotFactReaders,
  type FactId, type FactSnapshot, type ReadContext, type ReadTransaction, type Revision,
} from '../../kernel/src/index.ts';
import { materialType, storagePurpose } from '../../modules/activity/library-values.ts';
import { isSourceFactId, sourceReference, sourceRefV1, type SourceAnchorV1, type SourceRefV1 } from '../../modules/activity/source-values.ts';
import { readFrozenWorkbookRecord } from '../../modules/activity/workbook-bank.ts';
import { memoWorkbookRead } from '../../modules/activity/workbook-context-read.ts';
import { workbookAttemptType, WorkbookSourceMismatch } from '../../modules/activity/workbook-values.ts';
import { projectSource as project } from '../../modules/activity/workspace-source-projection.ts';
import {
  verifyWorkspaceEntryBasis, workspaceEntry, workspaceEntryType, WorkspaceInputError, workspaceShareableTypes,
} from '../../modules/activity/workspace-values.ts';
import { intakeFactType } from '../../modules/capture/intake-values.ts';
import { captureSourceType, sourceEnvelope } from '../../modules/capture/source.ts';
import { openArithmeticPractice } from '../../modules/content/arithmetic-practice.ts';
import { assetBodyReference, assetType, parseAsset, questionPrompt } from '../../modules/content/asset.ts';
import {
  KnowledgeEdgeBasisError, knowledgeEdgeEvidenceType, knowledgeEdgeType, knowledgeUseKey,
  matchingKnowledgeEdgeEvidence, parseEdgeEvidence, parseKnowledgeEdge,
  type KnowledgeEdge, type KnowledgeEdgeKind,
} from '../../modules/content/knowledge-edge.ts';
import { openTextbookReference, textbookPageFrom, textbookPageType } from '../../modules/content/textbook-page.ts';
import { applyWidenedBasisEpochs, resolveWithWidenedBasis } from '../../modules/content/textbook-view.ts';
import { traverseKnowledgeGraph, type Traversed } from '../../modules/plan/knowledge-traversal.ts';
import { requireService, type StudioCrossDomainServices } from '../host-core/context.ts';
import { purpose as teachingPurpose, purposeReader, syntheticStudyRecords } from '../host-core/identity.ts';
import {
  intakeTextOf, isMaterialIntakePair, materialIntakeReference, readOwnStudyTurn,
  relatedIntakeId, relatedMaterialId, textSlice,
} from '../host-core/reading.ts';
import {
  isExternalSourceUnconfirmed, parseManifest, turnOnlyPurpose,
  type ExternalSourceCheck, type ExternalSourceRecipient,
} from '../../kernel/src/host-api.ts';
import type { studyTurn } from '../../modules/activity/values.ts';
import { isExternalSourceData } from '../../modules/capture/source.ts';
import { externalSourceRecipient } from '../host-core/endpoint-kit.ts';
import {
  checkStudioExternalFact, externalSourceSendBasis, savedExternalSourceWitnesses, verifyExternalSourceFact,
} from '../host-core/external-source-host.ts';
import { modelRecipientId, purpose as teaching } from '../host-core/identity.ts';
import { teachingTurnAllowed } from '../host-core/reading.ts';
import { questionReceiptsCurrent } from './question-exposure.ts';

export { sourceQuestions, sourceSearchExcerpt, textbookText } from '../../modules/activity/workspace-source-projection.ts';

export type SourceReadMode = 'pinned' | 'following';
export type SourceTrack = (fact: FactSnapshot, mode?: SourceReadMode) => void;
export type WorkspaceSourceRecipient = ExternalSourceRecipient;

export type SourceAccess = {
  track?: SourceTrack;
  exactReadModes?: true;
  rootType?: string;
  readExternalWitness?: (fact: FactSnapshot) => Promise<FactSnapshot>;
  services?: StudioCrossDomainServices;
} & (
  | { recipient: 'learner' }
  | { recipient: 'workspace'; maySend: WorkspaceSourceRecipient; purpose?: string; ownerExternalRead?: true }
);

export type ResolvedWorkspaceSource = {
  readonly id: FactId;
  readonly rev: Revision;
  readonly sourceRef: SourceRefV1;
  readonly kind?: string;
  readonly title: string;
  readonly content: string | number | null;
  readonly [key: string]: unknown;
};

const whole: SourceAnchorV1 = { kind: 'whole' };
const widenedBasis = new AsyncLocalStorage<ReadonlyMap<string, string>>();
const isEndpointType = (type: string) => type === workspaceEntryType || type === assetType;
const graphReadUnavailable = (error: unknown) => isFactUnavailable(error) || error instanceof KnowledgeEdgeBasisError;

export const sourcePurpose = (access: SourceAccess) =>
  access.recipient === 'learner' ? storagePurpose : access.purpose ?? teachingPurpose;

export const sourceMaySend = (access: SourceAccess, fact: FactSnapshot) =>
  access.recipient === 'learner' || access.maySend(fact);

function parsePageOrAsset(fact: FactSnapshot) {
  const raw = fact.type === textbookPageType ? textbookPageFrom(fact) : parseAsset(fact.value);
  return applyWidenedBasisEpochs(raw, widenedBasis.getStore() ?? new Map());
}

function parseAssetFact(fact: FactSnapshot) {
  return applyWidenedBasisEpochs(parseAsset(fact.value), widenedBasis.getStore() ?? new Map());
}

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
  ) {
    return;
  }
  const id = reference?.fact.id ?? input;
  if (!isSourceFactId(id) || (mode !== 'pinned' && mode !== 'following')) return;
  const anchor: SourceAnchorV1 = reference?.anchor ?? whole;
  const accepts = (fact: FactSnapshot) => sourceMaySend(access, fact);
  const pinnedQuestion =
    reference?.fact.type === assetType && access.recipient === 'learner' && mode === 'pinned' && !access.rootType;
  if (pinnedQuestion && (reference.anchor.kind !== 'question' || reference.anchor.itemId !== 'question' || reference.textFact)) {
    return;
  }
  const reader = pinnedQuestion ? purposeReader(tx, accepts) : bound ?? createAuthorizedFactReader(tx, sourcePurpose(access), accepts);
  const seen = new Map<string, { fact: FactSnapshot; pinned: boolean }>();
  const path = new Set<string>();
  const questionSources: Parameters<SourceTrack>[] = [];
  const checkedAttempts = new Set<string>();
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
    await checkStudioExternalFact(
      tx,
      fact,
      access.recipient === 'learner' || access.ownerExternalRead ? storagePurpose : sourcePurpose(access),
      access.recipient === 'learner' || access.ownerExternalRead ? 'learner' : access.maySend,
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
    for (const [source, m] of bankSources) {
      if (!(await visit(source.ref.id, m === 'pinned' ? source.ref.rev : undefined))) return;
    }
    if (fact.type === workspaceEntryType) {
      const entry = workspaceEntry(fact.value);
      for (const witness of entry.basis) {
        const source = await visit(witness.id);
        if (!source || source.ref.rev !== witness.rev || source.accessEpoch !== witness.epoch) return;
        if (
          access.recipient === 'workspace' &&
          (entry.kind === 'observation' || entry.kind === 'annotation') &&
          source.type === workbookAttemptType &&
          !checkedAttempts.has(witness.id)
        ) {
          const openQuestions = requireService(access.services, 'openWorkbookQuestionSources');
          if (
            !(await openQuestions(tx, source, {
              ...access,
              purpose: sourcePurpose(access),
              track: (...p: Parameters<SourceTrack>) => questionSources.push(p),
            }))
          ) {
            return;
          }
          checkedAttempts.add(witness.id);
        }
      }
      const sources = new Set([...seen.values()].map(w => w.fact.ref.id));
      if (!entry.links.every(link => sources.has(factId(link)))) return;
    } else if (fact.type === textbookPageType || fact.type === assetType) {
      const page = parsePageOrAsset(fact);
      for (const source of page.basis ?? []) {
        const opened = await visit(
          source.id,
          source.rev,
          access.recipient === 'learner' && fact.type === textbookPageType && source.type === 'activity.studyTurn',
        );
        if (!opened || opened.type !== source.type || opened.accessEpoch !== source.epoch) return;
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
        const nextAnchor: SourceAnchorV1 =
          anchor.kind === 'text' && slice ? { ...anchor, start: slice.offset, end: slice.nextOffset ?? oldText.length } : anchor;
        if (!project(text, nextAnchor, access.recipient)) return;
      } else if (original.type === assetType) {
        if (!pinnedQuestion && anchor.kind === 'question' && anchor.itemId === 'question') {
          const question = parseAssetFact(original);
          if (question.kind !== 'question' || !questionPrompt(question)) return;
        } else if (
          !pinnedQuestion &&
          !(anchor.kind === 'whole' && conceptAsset(original)) &&
          !(await openArithmeticPractice(reader, original.ref.id, original))
        ) {
          return;
        }
      } else if (!project(original, anchor, access.recipient)) {
        return;
      }
    }
    const fact = await visit(id, mode === 'pinned' ? rootRevision : undefined);
    if (!fact) return;
    if (fact.type === assetType && !pinnedQuestion) {
      if (anchor.kind !== 'whole' && (anchor.kind !== 'question' || anchor.itemId !== 'question')) return;
      const concept = anchor.kind === 'whole' ? conceptAsset(fact) : undefined;
      if (concept) {
        access.track?.(fact, reference ? mode : 'following');
        return { id: fact.ref.id, rev: fact.ref.rev, sourceRef: sourceReference(fact, anchor), kind: 'concept', ...concept };
      }
      const result = await openArithmeticPractice(reader, fact.ref.id, fact);
      const asset = result ? undefined : parseAssetFact(fact);
      const question = result ?? (asset?.kind === 'question' ? { title: asset.title, prompt: questionPrompt(asset) } : undefined);
      if (!question) return;
      access.track?.(fact, reference ? mode : 'following');
      if (result) access.track?.(result.state, 'following');
      return { id: fact.ref.id, rev: fact.ref.rev, sourceRef: sourceReference(fact, anchor), kind: 'question', title: question.title, content: question.prompt };
    }
    let body = fact;
    let linkedMaterial: FactSnapshot | undefined;
    if (fact.type === materialType || fact.type === intakeFactType) {
      const documentId = fact.type === materialType ? relatedIntakeId(fact.ref.id) : factId(id);
      const documentRevision = textReference?.rev as Revision | undefined;
      const currentDocument = await reader
        .fact(documentId, { mode: 'following' })
        .catch(e => (isFactNotFound(e) ? undefined : Promise.reject(e)));
      if (!currentDocument) {
        if (fact.type !== materialType || textReference) return;
        const projection = project(fact, anchor, access.recipient);
        if (!projection) return;
        access.track?.(fact, reference ? mode : 'following');
        return { ...projection, id: fact.ref.id, rev: fact.ref.rev, sourceRef: sourceReference(fact, anchor) };
      }
      if (currentDocument.type !== intakeFactType) return;
      const material =
        fact.type !== intakeFactType
          ? fact
          : await (async () => {
              const materialId = relatedMaterialId(currentDocument);
              const pinnedPair = access.exactReadModes && reference && mode === 'pinned';
              return visit(materialId, pinnedPair ? (await reader.fact(materialId, { mode: 'following' })).ref.rev : undefined);
            })();
      if (!material || material.type !== materialType || !isMaterialIntakePair(material.ref.id, currentDocument)) return;
      const document =
        fact.type === intakeFactType
          ? fact
          : mode === 'pinned' && documentRevision !== undefined
            ? await reader.fact(documentId, { mode: 'pinned', rev: documentRevision })
            : currentDocument;
      if (!isMaterialIntakePair(material.ref.id, document)) return;
      if (fact.type === materialType) {
        seen.set(`${documentId}:${document.ref.rev}`, { fact: document, pinned: mode === 'pinned' && documentRevision !== undefined });
      }
      linkedMaterial = material;
      body = document;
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
      sourceRef:
        body === fact
          ? sourceReference(fact, projectionAnchor)
          : materialIntakeReference(linkedMaterial!, body, projectionAnchor),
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
    verifyWorkspaceEntryBasis(read, id, workspaceEntry(source.value).basis).then(() => true, () => false);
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
  const use = sourcePurpose(access);
  const recipient = (fact: FactSnapshot) => sourceMaySend(access, fact);
  const reader = scoped ? scoped(use, recipient) : createAuthorizedFactReader(tx, use, recipient);
  const source = async (ref: SourceRefV1) => {
    const opened: Parameters<SourceTrack>[] = [];
    return {
      source: await resolveSource(tx, ref, { ...access, track: (...w) => opened.push(w) }, 'pinned', reader),
      opened,
    };
  };
  return { reader, source: scoped ? memoWorkbookRead(source) : source };
}

async function openTypedFact(reader: ReturnType<typeof createAuthorizedFactReader>, input: string | SourceRefV1, expectedType: string) {
  if (typeof input !== 'string' && (input.fact.type !== expectedType || input.anchor.kind !== 'whole' || input.textFact)) {
    return;
  }
  const id = factId(typeof input === 'string' ? input : input.fact.id);
  const fact = await reader.fact(id, typeof input === 'string' ? { mode: 'following' } : { mode: 'pinned', rev: input.fact.rev as Revision });
  return fact.type === expectedType ? { id, fact } : undefined;
}

export async function readKnowledgeSources(tx: ReadTransaction, edge: KnowledgeEdge, access: SourceAccess, reads = graphReads(tx, access)) {
  const sources = new Map<string, ResolvedWorkspaceSource>();
  const opened: Parameters<SourceTrack>[] = [];
  const external: SourceRefV1[] = [];
  for (const use of edge.sourceUses) {
    const snapshot = await reads.reader.reopen({ ...use, mode: 'pinned' });
    if (access.readExternalWitness && snapshot.type === captureSourceType && isExternalSourceData(sourceEnvelope(snapshot.value))) {
      const authorized = await access.readExternalWitness(snapshot);
      if (authorized.ref.id !== use.id || authorized.ref.rev !== use.rev || authorized.accessEpoch !== use.accessEpoch) {
        throw new KnowledgeEdgeBasisError('外部来源关系依据已变化。');
      }
      opened.push([authorized, 'pinned']);
      external.push(sourceReference(authorized, whole));
      continue;
    }
    const sourceReader = access.recipient === 'learner' && snapshot.type === assetType && conceptAsset(snapshot)
      ? graphReads(tx, { ...access, rootType: assetType })
      : reads;
    const resolved = await sourceReader.source(sourceReference(snapshot, whole));
    opened.push(...resolved.opened);
    if (!resolved.source) throw new KnowledgeEdgeBasisError('来源或其依据当前不可用。');
    sources.set(knowledgeUseKey(use), resolved.source);
  }
  const from = sources.get(knowledgeUseKey(edge.from.sourceUse));
  const to = sources.get(knowledgeUseKey(edge.to.sourceUse));
  if (
    !from || !to ||
    !isEndpointType(from.sourceRef.fact.type) ||
    !isEndpointType(to.sourceRef.fact.type) ||
    from.kind !== edge.from.kind ||
    to.kind !== edge.to.kind
  ) {
    throw new KnowledgeEdgeBasisError('概念或题目端点类型不符。');
  }
  return { from, to, sources: [...[...sources.values()].map(s => s.sourceRef), ...external], opened };
}

export async function openKnowledgeEdgeEvidence(tx: ReadTransaction, input: string | SourceRefV1, access: SourceAccess) {
  const reader = createAuthorizedFactReader(tx, sourcePurpose(access), fact => sourceMaySend(access, fact));
  try {
    const openedFact = await openTypedFact(reader, input, knowledgeEdgeEvidenceType);
    if (!openedFact) return;
    const { id, fact: proof } = openedFact;
    const { method, edge } = parseEdgeEvidence(proof.value);
    const { from, to, sources, opened } = await readKnowledgeSources(tx, edge, access);
    opened.forEach(w => access.track?.(...w));
    access.track?.(proof, 'pinned');
    return {
      id, rev: proof.ref.rev, sourceRef: sourceReference(proof, whole), title: '有向边核验证明',
      method, kind: edge.kind, scope: edge.scope, from: from.sourceRef, to: to.sourceRef, sources,
      ...(edge.variant ? { variant: edge.variant } : {}),
    };
  } catch (error) {
    if (graphReadUnavailable(error)) return;
    throw error;
  }
}

export async function openKnowledgeEdge(tx: ReadTransaction, input: string | SourceRefV1, access: SourceAccess, reads = graphReads(tx, access)) {
  try {
    const openedFact = await openTypedFact(reads.reader, input, knowledgeEdgeType);
    if (!openedFact) return;
    const { id, fact } = openedFact;
    let edge: KnowledgeEdge;
    try { edge = parseKnowledgeEdge(fact.value); }
    catch { return; }
    const { from, to, sources, opened } = await readKnowledgeSources(tx, edge, access, reads);
    let verification;
    if (edge.verification) {
      const proof = await reads.reader.reopen({ ...edge.verification, mode: 'pinned', type: knowledgeEdgeEvidenceType });
      const { verification: _, ...claim } = edge;
      let evidence;
      try { evidence = matchingKnowledgeEdgeEvidence(proof, claim); }
      catch { return; }
      if (!evidence) return;
      verification = { method: evidence.method, sourceRef: sourceReference(proof, whole) };
      opened.push([proof, 'pinned']);
    }
    const birth = await readFactOrigin(tx, id);
    opened.push([fact, typeof input === 'string' ? 'following' : 'pinned']);
    return {
      value: {
        id, rev: fact.ref.rev, sourceRef: sourceReference(fact, whole),
        kind: edge.kind, scope: edge.scope, author: birth?.author ?? 'unknown',
        from: from.sourceRef, to: to.sourceRef, sources,
        ...(edge.variant ? { variant: edge.variant } : {}),
        ...(verification ? { verification } : {}),
      },
      from, to, opened,
    };
  } catch (error) {
    if (graphReadUnavailable(error)) return;
    throw error;
  }
}

export const scopedKnowledgeEdges = (tx: ReadTransaction, access: SourceAccess, facts: ReturnType<typeof snapshotFactReaders>) => {
  const reads = graphReads(tx, access, facts);
  return memoWorkbookRead((id: string) => openKnowledgeEdge(tx, id, access, reads));
};

export type GraphQuery = {
  conceptId: string;
  hops: number;
  direction: 'inbound' | 'outbound' | 'both';
  edgeKinds: readonly KnowledgeEdgeKind[];
  conceptsOnly?: boolean;
};

type OpenedEdgeValue = NonNullable<Awaited<ReturnType<typeof openKnowledgeEdge>>>['value'];
export type EdgeHit = Traversed<OpenedEdgeValue>;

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
    async candidates(endpoints) {
      const { rows } = await listKnowledgeEdgeCandidateIds(
        tx, knowledgeEdgeType, sourcePurpose(access), query.edgeKinds, JSON.stringify(endpoints), query.direction, query.conceptsOnly === true,
      );
      return rows.map(row => row.id);
    },
    open: id => openKnowledgeEdge(tx, id, access),
    select,
    ...(fits ? { fits } : {}),
    track: witness => access.track?.(...witness),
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
  services?: StudioCrossDomainServices,
) {
  const recipient = externalSourceRecipient(turn.providerId && turn.protocol && turn.workspaceRevision ? modelRecipientId(turn, turn.workspaceRevision) : undefined);
  const teachingPurpose = turn.turnOnly ? turnOnlyPurpose(turnId) : teaching;
  const resolveMemoryBasis = requireService(services, 'teachingMemoryBasis');
  try {
    const manifest = parseManifest(rawManifest);
    if (manifest.purpose !== teachingPurpose || !(await teachingTurnAllowed(tx, turn, grantCurrent, origin))) {
      return { state: 'withdrawn' } as const;
    }
    const memoryBasis = await resolveMemoryBasis(tx, manifest, turnId, recipient);
    if (!memoryBasis || !(turn.learningToolsVersion !== 1 || (await questionReceiptsCurrent(tx, turnId, use)))) {
      return { state: 'withdrawn' } as const;
    }
    await externalSourceSendBasis(tx, [...(await savedExternalSourceWitnesses(tx, manifest.inputs)), ...memoryBasis.objects], recipient, check);
    return { state: 'authorized', memoryBasis } as const;
  } catch (error) {
    return isExternalSourceUnconfirmed(error) ? ({ state: 'unconfirmed' } as const) : ({ state: 'withdrawn' } as const);
  }
}
