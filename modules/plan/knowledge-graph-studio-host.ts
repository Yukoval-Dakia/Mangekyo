import {
  listKnowledgeEdgeCandidateIds,
  commandId,
  createAuthorizedFactReader,
  factId,
  FactReadDeniedError,
  isFactNotFound,
  isFactUnavailable,
  listFactsStatus,
  mapKernelError,
  readable,
  readFactCommandBirth,
  readFactOrigin,
  snapshotFactReaders,
  stableId,
  type CommandHandler,
  type CommandHooks,
  type CommandId,
  type FactId,
  type FactSnapshot,
  type LearnerId,
  type ReadContext,
  type ReadTransaction,
  type Revision,
} from '@mangekyo/kernel';

export type SourceReadMode = 'pinned' | 'following';
export type SourceTrack = (fact: FactSnapshot, mode?: SourceReadMode) => void;
export type SourceRecipientFn = ((fact: FactSnapshot) => boolean) & { notionRecipientId?: string };

export type SourceAccess = {
  track?: SourceTrack;
  exactReadModes?: true;
  rootType?: string;
  readNotionWitness?: (fact: FactSnapshot) => Promise<FactSnapshot>;
} & (
  | { recipient: 'learner' }
  | { recipient: 'workspace'; maySend: SourceRecipientFn; purpose?: string; ownerNotionRead?: true }
);

export type SourceRefShape = {
  readonly fact: { readonly id: string; readonly rev: number; readonly type: string };
  readonly anchor: { readonly kind: string; readonly itemId?: string; readonly start?: number; readonly end?: number };
  readonly textFact?: { readonly id: string; readonly rev: number; readonly type: string };
};

export type ResolvedWorkspaceSource<RefT extends SourceRefShape = SourceRefShape> = {
  readonly id: FactId;
  readonly rev: Revision;
  readonly sourceRef: RefT;
  readonly kind: string;
  readonly title: string;
  readonly content: string;
  readonly [key: string]: unknown;
};

export type KnowledgeGraphHostPorts<RefT extends SourceRefShape, EdgeT extends {
  readonly kind: string;
  readonly scope: string;
  readonly variant?: { spoilsNext: string };
  readonly verification?: { id: FactId; rev: Revision; accessEpoch: FactSnapshot['accessEpoch'] };
  readonly from: { kind: string; sourceUse: { id: FactId; rev: Revision; accessEpoch: FactSnapshot['accessEpoch'] } };
  readonly to: { kind: string; sourceUse: { id: FactId; rev: Revision; accessEpoch: FactSnapshot['accessEpoch'] } };
  readonly sourceUses: readonly { id: FactId; rev: Revision; accessEpoch: FactSnapshot['accessEpoch'] }[];
}> = {
  readonly storagePurpose: string;
  readonly teachingPurpose: string;
  readonly materialType: string;
  readonly intakeFactType: string;
  readonly assetType: string;
  readonly textbookPageType: string;
  readonly workspaceEntryType: string;
  readonly workbookAttemptType: string;
  readonly captureSourceType: string;
  readonly knowledgeEdgeType: string;
  readonly knowledgeEdgeEvidenceType: string;
  readonly workspaceShareableTypes: readonly string[];
  readonly syntheticStudyRecords: ReadonlySet<string>;
  readonly purposeReader: (tx: ReadTransaction, accepts: (fact: FactSnapshot) => boolean) => ReturnType<typeof createAuthorizedFactReader>;
  readonly isSourceFactId: (value: unknown) => value is string;
  readonly parseSourceRef: (input: unknown) => RefT | undefined;
  readonly sourceReference: (fact: FactSnapshot, anchor: unknown) => RefT;
  readonly materialIntakeReference: (material: FactSnapshot, document: FactSnapshot, anchor: unknown) => RefT;
  readonly relatedIntakeId: (materialId: FactId) => FactId;
  readonly relatedMaterialId: (document: FactSnapshot) => FactId;
  readonly isMaterialIntakePair: (materialId: FactId, document: FactSnapshot) => boolean;
  readonly intakeTextOf: (document: FactSnapshot) => { text: string };
  readonly textSlice: (text: string, offset: number, limit: number) => { offset: number; nextOffset: number | null; content: string };
  readonly readOwnStudyTurn: (
    tx: ReadTransaction,
    id: string,
    options?: { mode: 'following' } | { mode: 'pinned'; rev: Revision },
  ) => Promise<FactSnapshot>;
  readonly checkStudioNotionFact: (
    tx: ReadTransaction,
    fact: FactSnapshot,
    use: string,
    recipient: 'learner' | SourceRecipientFn,
    readWitness?: (fact: FactSnapshot) => Promise<FactSnapshot>,
  ) => Promise<unknown>;
  readonly readFrozenWorkbookRecord: (
    reader: ReturnType<typeof createAuthorizedFactReader>,
    fact: FactSnapshot,
    track: (source: FactSnapshot, mode: 'pinned' | 'following') => void,
  ) => Promise<unknown>;
  readonly workspaceEntry: (value: unknown) => {
    kind: string;
    basis: readonly { id: FactId; rev: Revision; epoch: FactSnapshot['accessEpoch'] }[];
    links: readonly string[];
  };
  readonly openWorkbookQuestionSources: (
    tx: ReadTransaction,
    source: FactSnapshot,
    access: Record<string, unknown>,
  ) => Promise<unknown>;
  readonly parsePageOrAsset: (fact: FactSnapshot) => {
    kind?: string;
    title: string;
    basis?: readonly { id: string; rev: Revision; epoch: FactSnapshot['accessEpoch']; type: string }[];
    blocks: readonly { body: { kind: string; text?: string; latex?: string } & Record<string, unknown> }[];
  };
  readonly assetBodyReference: (body: unknown) => { fact: { learner: string; id: string; rev: Revision } } | null;
  readonly openTextbookReference: (reader: ReturnType<typeof createAuthorizedFactReader>, ref: unknown) => Promise<unknown>;
  readonly openArithmeticPractice: (
    reader: ReturnType<typeof createAuthorizedFactReader>,
    id: FactId,
    fact: FactSnapshot,
  ) => Promise<{ title: string; prompt: string; state: FactSnapshot } | undefined>;
  readonly questionPrompt: (asset: unknown) => string;
  readonly projectSource: (fact: FactSnapshot, anchor: unknown, recipient: 'learner' | 'workspace') => Record<string, unknown> | undefined;
  readonly isSwallowedSourceError: (error: unknown) => boolean;
  readonly isNotionEnvelope: (value: unknown) => boolean;
  readonly makeEdgeBasisError: (message: string) => Error;
  readonly isEdgeBasisError: (error: unknown) => boolean;
  readonly knowledgeUseKey: (use: { id: FactId; rev: Revision; accessEpoch: FactSnapshot['accessEpoch'] }) => string;
  readonly parseKnowledgeEdge: (value: unknown) => EdgeT;
  readonly parseEdgeEvidence: (value: unknown) => { method: string; edge: EdgeT };
  readonly matchingKnowledgeEdgeEvidence: (proof: FactSnapshot, claim: Omit<EdgeT, 'verification'>) => { method: string } | undefined;
  readonly memoRead: <K, V>(fn: (key: K) => Promise<V>) => (key: K) => Promise<V>;
  readonly traverseKnowledgeGraph: <NodeT extends { sourceRef: RefT }, EdgeValT, WitnessT, ResultT>(
    query: unknown,
    concept: NodeT,
    root: FactSnapshot,
    driver: {
      candidates: (endpoints: readonly { id: string; rev: number }[]) => Promise<readonly string[]>;
      open: (id: string) => Promise<{ value: EdgeValT; from: NodeT; to: NodeT; opened: readonly WitnessT[] } | undefined>;
      select: (source: NodeT, fact: FactSnapshot, hop: number) => ResultT | undefined;
      fits?: (edge: unknown, node: ResultT) => boolean;
      track: (witness: WitnessT) => void;
    },
  ) => Promise<unknown>;
  readonly verifyWorkspaceEntryBasis: (read: Pick<ReadContext, 'fact'>, id: FactId, basis: unknown) => Promise<unknown>;
  readonly verifyNotionFact: (tx: ReadTransaction, fact: FactSnapshot, use: string, check: unknown, remoteOnly: boolean) => Promise<FactSnapshot>;
};

export function createKnowledgeGraphStudioEngine<
  RefT extends SourceRefShape,
  EdgeT extends {
    readonly kind: string;
    readonly scope: string;
    readonly variant?: { spoilsNext: string };
    readonly verification?: { id: FactId; rev: Revision; accessEpoch: FactSnapshot['accessEpoch'] };
    readonly from: { kind: string; sourceUse: { id: FactId; rev: Revision; accessEpoch: FactSnapshot['accessEpoch'] } };
    readonly to: { kind: string; sourceUse: { id: FactId; rev: Revision; accessEpoch: FactSnapshot['accessEpoch'] } };
    readonly sourceUses: readonly { id: FactId; rev: Revision; accessEpoch: FactSnapshot['accessEpoch'] }[];
  },
>(ports: KnowledgeGraphHostPorts<RefT, EdgeT>) {
  const whole = { kind: 'whole' } as const;
  const isEndpointType = (type: string) => type === ports.workspaceEntryType || type === ports.assetType;
  const graphReadUnavailable = (error: unknown) => isFactUnavailable(error) || ports.isEdgeBasisError(error);

  const sourcePurpose = (access: SourceAccess) =>
    access.recipient === 'learner' ? ports.storagePurpose : access.purpose ?? ports.teachingPurpose;
  const sourceMaySend = (access: SourceAccess, fact: FactSnapshot) =>
    access.recipient === 'learner' || access.maySend(fact);

  function conceptAsset(fact: FactSnapshot) {
    const asset = ports.parsePageOrAsset(fact);
    if (asset.kind !== 'concept' || !asset.title.trim()) return;
    const content = asset.blocks
      .map(b => (b.body.kind === 'text' ? b.body.text : b.body.kind === 'formula' ? b.body.latex : ''))
      .filter(Boolean)
      .join('\n\n');
    return { title: asset.title, content: content || asset.title };
  }

  async function resolveSource(
    tx: ReadTransaction,
    input: unknown,
    access: SourceAccess,
    mode: SourceReadMode = 'pinned',
    bound?: ReturnType<typeof createAuthorizedFactReader>,
  ): Promise<ResolvedWorkspaceSource<RefT> | undefined> {
    const reference = ports.parseSourceRef(input);
    const textReference = reference?.textFact;
    if (
      textReference &&
      (reference.fact.type !== ports.materialType ||
        textReference.type !== ports.intakeFactType ||
        textReference.id !== ports.relatedIntakeId(factId(reference.fact.id)))
    ) {
      return;
    }
    const id = reference?.fact.id ?? input;
    if (!ports.isSourceFactId(id) || (mode !== 'pinned' && mode !== 'following')) return;
    const anchor = reference?.anchor ?? whole;
    const accepts = (fact: FactSnapshot) => sourceMaySend(access, fact);
    const pinnedQuestion =
      reference?.fact.type === ports.assetType && access.recipient === 'learner' && mode === 'pinned' && !access.rootType;
    if (pinnedQuestion && (reference.anchor.kind !== 'question' || reference.anchor.itemId !== 'question' || reference.textFact)) {
      return;
    }
    const reader = pinnedQuestion ? ports.purposeReader(tx, accepts) : bound ?? createAuthorizedFactReader(tx, sourcePurpose(access), accepts);
    const seen = new Map<string, { fact: FactSnapshot; pinned: boolean }>();
    const path = new Set<string>();
    const questionSources: Parameters<SourceTrack>[] = [];
    const checkedAttempts = new Set<string>();
    const rootType = (fact: FactSnapshot) =>
      (!access.rootType || fact.type === access.rootType) &&
      (!reference || fact.type === reference.fact.type) &&
      (fact.type === ports.assetType ||
        ports.workspaceShareableTypes.includes(fact.type) ||
        fact.type === ports.intakeFactType ||
        fact.type === ports.textbookPageType);

    async function visit(sourceId: string, revision?: Revision, ownerTurnWitness = false): Promise<FactSnapshot | undefined> {
      if (path.size >= 32 || seen.size >= 1024 || ports.syntheticStudyRecords.has(sourceId)) return;
      const options = revision === undefined ? ({ mode: 'following' } as const) : ({ mode: 'pinned', rev: revision } as const);
      const fact = ownerTurnWitness ? await ports.readOwnStudyTurn(tx, sourceId, options) : await reader.fact(factId(sourceId), options);
      await ports.checkStudioNotionFact(
        tx,
        fact,
        access.recipient === 'learner' || access.ownerNotionRead ? ports.storagePurpose : sourcePurpose(access),
        access.recipient === 'learner' || access.ownerNotionRead ? 'learner' : access.maySend,
        access.readNotionWitness,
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
      await ports.readFrozenWorkbookRecord(reader, fact, (...proof) => bankSources.push(proof));
      for (const [source, m] of bankSources) {
        if (!(await visit(source.ref.id, m === 'pinned' ? source.ref.rev : undefined))) return;
      }
      if (fact.type === ports.workspaceEntryType) {
        const entry = ports.workspaceEntry(fact.value);
        for (const witness of entry.basis) {
          const source = await visit(witness.id);
          if (!source || source.ref.rev !== witness.rev || source.accessEpoch !== witness.epoch) return;
          if (
            access.recipient === 'workspace' &&
            (entry.kind === 'observation' || entry.kind === 'annotation') &&
            source.type === ports.workbookAttemptType &&
            !checkedAttempts.has(witness.id)
          ) {
            if (
              !(await ports.openWorkbookQuestionSources(tx, source, {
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
      } else if (fact.type === ports.textbookPageType || fact.type === ports.assetType) {
        const page = ports.parsePageOrAsset(fact);
        for (const source of page.basis ?? []) {
          const opened = await visit(
            source.id,
            source.rev,
            access.recipient === 'learner' && fact.type === ports.textbookPageType && source.type === 'activity.studyTurn',
          );
          if (!opened || opened.type !== source.type || opened.accessEpoch !== source.epoch) return;
        }
        for (const block of page.blocks) {
          const ref = ports.assetBodyReference(block.body);
          if (!ref) continue;
          if (ref.fact.learner !== tx.learner || !(await visit(ref.fact.id, ref.fact.rev))) return;
          await ports.openTextbookReference(reader, ref);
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
          if (original.type !== ports.materialType || !ports.isMaterialIntakePair(original.ref.id, text)) return;
          const oldText = ports.intakeTextOf(text).text;
          const slice =
            anchor.kind === 'text' && typeof anchor.start === 'number' && typeof anchor.end === 'number'
              ? ports.textSlice(oldText, anchor.start, Math.max(0, anchor.end - anchor.start))
              : undefined;
          const nextAnchor =
            anchor.kind === 'text' && slice ? { ...anchor, start: slice.offset, end: slice.nextOffset ?? oldText.length } : anchor;
          if (!ports.projectSource(text, nextAnchor, access.recipient)) return;
        } else if (original.type === ports.assetType) {
          if (!pinnedQuestion && anchor.kind === 'question' && anchor.itemId === 'question') {
            const question = ports.parsePageOrAsset(original);
            if (question.kind !== 'question' || !ports.questionPrompt(question)) return;
          } else if (
            !pinnedQuestion &&
            !(anchor.kind === 'whole' && conceptAsset(original)) &&
            !(await ports.openArithmeticPractice(reader, original.ref.id, original))
          ) {
            return;
          }
        } else if (!ports.projectSource(original, anchor, access.recipient)) {
          return;
        }
      }
      const fact = await visit(id, mode === 'pinned' ? rootRevision : undefined);
      if (!fact) return;
      if (fact.type === ports.assetType && !pinnedQuestion) {
        if (anchor.kind !== 'whole' && (anchor.kind !== 'question' || anchor.itemId !== 'question')) return;
        const concept = anchor.kind === 'whole' ? conceptAsset(fact) : undefined;
        if (concept) {
          access.track?.(fact, reference ? mode : 'following');
          return {
            id: fact.ref.id,
            rev: fact.ref.rev,
            sourceRef: ports.sourceReference(fact, anchor),
            kind: 'concept',
            ...concept,
          };
        }
        const result = await ports.openArithmeticPractice(reader, fact.ref.id, fact);
        const asset = result ? undefined : ports.parsePageOrAsset(fact);
        const question = result ?? (asset?.kind === 'question' ? { title: asset.title, prompt: ports.questionPrompt(asset) } : undefined);
        if (!question) return;
        access.track?.(fact, reference ? mode : 'following');
        if (result) access.track?.(result.state, 'following');
        return {
          id: fact.ref.id,
          rev: fact.ref.rev,
          sourceRef: ports.sourceReference(fact, anchor),
          kind: 'question',
          title: question.title,
          content: question.prompt,
        };
      }
      let body = fact;
      let linkedMaterial: FactSnapshot | undefined;
      if (fact.type === ports.materialType || fact.type === ports.intakeFactType) {
        const documentId = fact.type === ports.materialType ? ports.relatedIntakeId(fact.ref.id) : factId(id);
        const documentRevision = textReference?.rev as Revision | undefined;
        const currentDocument = await reader
          .fact(documentId, { mode: 'following' })
          .catch(e => (isFactNotFound(e) ? undefined : Promise.reject(e)));
        if (!currentDocument) {
          if (fact.type !== ports.materialType || textReference) return;
          const projection = ports.projectSource(fact, anchor, access.recipient);
          if (!projection) return;
          access.track?.(fact, reference ? mode : 'following');
          return {
            id: fact.ref.id,
            rev: fact.ref.rev,
            sourceRef: ports.sourceReference(fact, anchor),
            ...projection,
          } as ResolvedWorkspaceSource<RefT>;
        }
        if (currentDocument.type !== ports.intakeFactType) return;
        const material =
          fact.type !== ports.intakeFactType
            ? fact
            : await (async () => {
                const materialId = ports.relatedMaterialId(currentDocument);
                const pinnedPair = access.exactReadModes && reference && mode === 'pinned';
                return visit(materialId, pinnedPair ? (await reader.fact(materialId, { mode: 'following' })).ref.rev : undefined);
              })();
        if (!material || material.type !== ports.materialType || !ports.isMaterialIntakePair(material.ref.id, currentDocument)) return;
        const document =
          fact.type === ports.intakeFactType
            ? fact
            : mode === 'pinned' && documentRevision !== undefined
              ? await reader.fact(documentId, { mode: 'pinned', rev: documentRevision })
              : currentDocument;
        if (!ports.isMaterialIntakePair(material.ref.id, document)) return;
        if (fact.type === ports.materialType) {
          seen.set(`${documentId}:${document.ref.rev}`, { fact: document, pinned: mode === 'pinned' && documentRevision !== undefined });
        }
        linkedMaterial = material;
        body = document;
      }
      const projectionAnchor =
        mode === 'following' && anchor.kind === 'text' && typeof anchor.end === 'number' && body.type === ports.intakeFactType
          ? { ...anchor, end: Math.min(anchor.end, ports.intakeTextOf(body).text.length) }
          : anchor;
      const question = pinnedQuestion ? ports.parsePageOrAsset(fact) : undefined;
      if (question && question.kind !== 'question') return;
      const projection =
        question?.kind === 'question'
          ? { kind: 'question', title: question.title, content: ports.questionPrompt(question) }
          : ports.projectSource(body, projectionAnchor, access.recipient);
      if (!projection) return;
      seen.forEach(({ fact: witness, pinned }) => access.track?.(witness, pinned ? 'pinned' : 'following'));
      questionSources.forEach(proof => access.track?.(...proof));
      return {
        ...projection,
        id: fact.ref.id,
        rev: fact.ref.rev,
        sourceRef:
          body === fact
            ? ports.sourceReference(fact, projectionAnchor)
            : ports.materialIntakeReference(linkedMaterial!, body, projectionAnchor),
      } as ResolvedWorkspaceSource<RefT>;
    } catch (error) {
      if (isFactUnavailable(error) || ports.isSwallowedSourceError(error)) return;
      throw error;
    }
  }

  function createKnowledgeGraphAccess(
    tx: ReadTransaction,
    read: Pick<ReadContext, 'fact'>,
    use: string,
    check?: unknown,
    preloadFollowing?: (ids: readonly FactId[]) => Promise<void>,
  ) {
    const verifyLegacyBasis = (id: FactId, source: FactSnapshot) =>
      ports.verifyWorkspaceEntryBasis(read, id, ports.workspaceEntry(source.value).basis).then(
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
      openNotionSource: (fact: FactSnapshot) => readable(() => ports.verifyNotionFact(tx, fact, use, check, true)),
    };
  }

  function graphReads(tx: ReadTransaction, access: SourceAccess, scoped?: ReturnType<typeof snapshotFactReaders>) {
    const use = sourcePurpose(access);
    const recipient = (fact: FactSnapshot) => sourceMaySend(access, fact);
    const reader = scoped ? scoped(use, recipient) : createAuthorizedFactReader(tx, use, recipient);
    const source = async (ref: RefT) => {
      const opened: Parameters<SourceTrack>[] = [];
      return {
        source: await resolveSource(tx, ref, { ...access, track: (...w) => opened.push(w) }, 'pinned', reader),
        opened,
      };
    };
    return { reader, source: scoped ? ports.memoRead(source) : source };
  }

  async function openTypedFact(reader: ReturnType<typeof createAuthorizedFactReader>, input: string | RefT, expectedType: string) {
    if (typeof input !== 'string' && (input.fact.type !== expectedType || input.anchor.kind !== 'whole' || input.textFact)) {
      return;
    }
    const id = factId(typeof input === 'string' ? input : input.fact.id);
    const fact = await reader.fact(id, typeof input === 'string' ? { mode: 'following' } : { mode: 'pinned', rev: input.fact.rev as Revision });
    return fact.type === expectedType ? { id, fact } : undefined;
  }

  async function readKnowledgeSources(tx: ReadTransaction, edge: EdgeT, access: SourceAccess, reads = graphReads(tx, access)) {
    const sources = new Map<string, ResolvedWorkspaceSource<RefT>>();
    const opened: Parameters<SourceTrack>[] = [];
    const external: RefT[] = [];
    for (const use of edge.sourceUses) {
      const snapshot = await reads.reader.reopen({ ...use, mode: 'pinned' });
      if (access.readNotionWitness && snapshot.type === ports.captureSourceType && ports.isNotionEnvelope(snapshot.value)) {
        const authorized = await access.readNotionWitness(snapshot);
        if (authorized.ref.id !== use.id || authorized.ref.rev !== use.rev || authorized.accessEpoch !== use.accessEpoch) {
          throw ports.makeEdgeBasisError('Notion 关系依据已变化。');
        }
        opened.push([authorized, 'pinned']);
        external.push(ports.sourceReference(authorized, whole));
        continue;
      }
      const sourceReader = access.recipient === 'learner' && snapshot.type === ports.assetType && conceptAsset(snapshot)
        ? graphReads(tx, { ...access, rootType: ports.assetType })
        : reads;
      const resolved = await sourceReader.source(ports.sourceReference(snapshot, whole));
      opened.push(...resolved.opened);
      if (!resolved.source) throw ports.makeEdgeBasisError('来源或其依据当前不可用。');
      sources.set(ports.knowledgeUseKey(use), resolved.source);
    }
    const from = sources.get(ports.knowledgeUseKey(edge.from.sourceUse));
    const to = sources.get(ports.knowledgeUseKey(edge.to.sourceUse));
    if (
      !from ||
      !to ||
      !isEndpointType(from.sourceRef.fact.type) ||
      !isEndpointType(to.sourceRef.fact.type) ||
      from.kind !== edge.from.kind ||
      to.kind !== edge.to.kind
    ) {
      throw ports.makeEdgeBasisError('概念或题目端点类型不符。');
    }
    return { from, to, sources: [...[...sources.values()].map(s => s.sourceRef), ...external], opened };
  }

  async function openKnowledgeEdgeEvidence(tx: ReadTransaction, input: string | RefT, access: SourceAccess) {
    const reader = createAuthorizedFactReader(tx, sourcePurpose(access), fact => sourceMaySend(access, fact));
    try {
      const openedFact = await openTypedFact(reader, input, ports.knowledgeEdgeEvidenceType);
      if (!openedFact) return;
      const { id, fact: proof } = openedFact;
      const { method, edge } = ports.parseEdgeEvidence(proof.value);
      const { from, to, sources, opened } = await readKnowledgeSources(tx, edge, access);
      opened.forEach(w => access.track?.(...w));
      access.track?.(proof, 'pinned');
      return {
        id,
        rev: proof.ref.rev,
        sourceRef: ports.sourceReference(proof, whole),
        title: '有向边核验证明',
        method,
        kind: edge.kind,
        scope: edge.scope,
        from: from.sourceRef,
        to: to.sourceRef,
        sources,
        ...(edge.variant ? { variant: edge.variant } : {}),
      };
    } catch (error) {
      if (graphReadUnavailable(error)) return;
      throw error;
    }
  }

  async function openKnowledgeEdge(tx: ReadTransaction, input: string | RefT, access: SourceAccess, reads = graphReads(tx, access)) {
    try {
      const openedFact = await openTypedFact(reads.reader, input, ports.knowledgeEdgeType);
      if (!openedFact) return;
      const { id, fact } = openedFact;
      let edge: EdgeT;
      try {
        edge = ports.parseKnowledgeEdge(fact.value);
      } catch {
        return;
      }
      const { from, to, sources, opened } = await readKnowledgeSources(tx, edge, access, reads);
      let verification;
      if (edge.verification) {
        const proof = await reads.reader.reopen({ ...edge.verification, mode: 'pinned', type: ports.knowledgeEdgeEvidenceType });
        const { verification: _, ...claim } = edge;
        let evidence;
        try {
          evidence = ports.matchingKnowledgeEdgeEvidence(proof, claim as Omit<EdgeT, 'verification'>);
        } catch {
          return;
        }
        if (!evidence) return;
        verification = { method: evidence.method, sourceRef: ports.sourceReference(proof, whole) };
        opened.push([proof, 'pinned']);
      }
      const birth = await readFactOrigin(tx, id);
      opened.push([fact, typeof input === 'string' ? 'following' : 'pinned']);
      return {
        value: {
          id,
          rev: fact.ref.rev,
          sourceRef: ports.sourceReference(fact, whole),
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
    } catch (error) {
      if (graphReadUnavailable(error)) return;
      throw error;
    }
  }

  const scopedKnowledgeEdges = (tx: ReadTransaction, access: SourceAccess, facts: ReturnType<typeof snapshotFactReaders>) => {
    const reads = graphReads(tx, access, facts);
    return ports.memoRead((id: string) => openKnowledgeEdge(tx, id, access, reads));
  };

  async function readKnowledgeGraph<ResultT>(
    tx: ReadTransaction,
    query: {
      conceptId: string;
      hops: number;
      direction: 'inbound' | 'outbound' | 'both';
      edgeKinds: readonly string[];
      conceptsOnly?: boolean;
    },
    access: SourceAccess,
    select: (source: ResolvedWorkspaceSource<RefT>, fact: FactSnapshot, hop: number) => ResultT | undefined,
    fits?: (edge: unknown, node: ResultT) => boolean,
  ) {
    const rootWitnesses: Parameters<SourceTrack>[] = [];
    const concept = await resolveSource(tx, query.conceptId, { ...access, track: (...w) => rootWitnesses.push(w) });
    const root = rootWitnesses.find(([fact]) => fact.ref.id === query.conceptId)?.[0];
    if (concept?.kind !== 'concept' || !root || !isEndpointType(root.type)) return;
    rootWitnesses.forEach(w => access.track?.(...w));
    return ports.traverseKnowledgeGraph(query, concept, root, {
      async candidates(endpoints) {
        const { rows } = await listKnowledgeEdgeCandidateIds(tx, ports.knowledgeEdgeType, sourcePurpose(access), query.edgeKinds, JSON.stringify(endpoints), query.direction, query.conceptsOnly === true);
        return rows.map(row => row.id);
      },
      open: id => openKnowledgeEdge(tx, id, access) as never,
      select,
      ...(fits ? { fits } : {}),
      track: witness => access.track?.(...(witness as Parameters<SourceTrack>)),
    });
  }

  return {
    sourcePurpose,
    sourceMaySend,
    resolveSource,
    createKnowledgeGraphAccess,
    scopedKnowledgeEdges,
    readKnowledgeSources,
    openKnowledgeEdgeEvidence,
    openKnowledgeEdge,
    readKnowledgeGraph,
  };
}

export function createWorkspaceRelationHost<
  RefT extends SourceRefShape,
  WitnessT extends { id: string; rev: number; type: string; epoch: string },
  EdgeT extends {
    readonly kind: string;
    readonly scope: string;
    readonly variant?: { spoilsNext: string };
    readonly sourceUses: readonly { id: FactId; rev: Revision; accessEpoch: FactSnapshot['accessEpoch'] }[];
  },
  ReceiptT,
>(deps: {
  readonly purpose: string;
  readonly openLearningLimit: number;
  readonly createKnowledgeEdgeCommand: string;
  readonly createVerifiedKnowledgeEdgeCommand: string;
  readonly withdrawKnowledgeEdgeCommand: string;
  readonly knowledgeEdgeType: string;
  readonly knowledgeEdgeEvidenceType: string;
  readonly isSourceFactId: (v: unknown) => v is string;
  readonly parseLearningReference: (raw: string) => unknown;
  readonly resolveOpenedRelationInputs: (
    rawInputs: readonly { field: string; ref: unknown }[],
    opened: ReadonlyMap<string, { ref: RefT; witness: WitnessT }>,
    limit: number,
    modelBasis: readonly WitnessT[],
    hasVerification: boolean,
  ) =>
    | {
        ok: true;
        picked: readonly { witness: WitnessT }[];
        refs: string[];
        uses: readonly { id: FactId; rev: Revision; accessEpoch: FactSnapshot['accessEpoch'] }[];
        proof?: { id: FactId; rev: Revision; accessEpoch: FactSnapshot['accessEpoch'] };
      }
    | { ok: false; code: string; field: string; message: string; retryKind: 'reopen' | 'retry'; reopenRefs: string | string[] };
  readonly knowledgeEndpointKind: (fact: FactSnapshot) => string | undefined;
  readonly knowledgeUseKey: (use: { id: FactId; rev: Revision; accessEpoch: FactSnapshot['accessEpoch'] }) => string;
  readonly parseEdgeClaim: (input: Record<string, unknown>) => EdgeT;
  readonly parseEdgeWrite: (input: unknown) => { id: FactId; edge: EdgeT };
  readonly buildSavedEdgeRef: (id: FactId, rev: Revision) => RefT;
  readonly projectConfirmedRelationState: (
    status: { current_rev: number; retracted_rev: number | null } | undefined,
    edgeId: FactId,
    acceptId: string,
  ) => unknown;
  readonly readKnowledgeSources: (
    tx: ReadTransaction,
    edge: EdgeT,
    access: SourceAccess,
  ) => Promise<{ from: ResolvedWorkspaceSource<RefT>; to: ResolvedWorkspaceSource<RefT>; sources: readonly RefT[] }>;
  readonly purposeReader: (tx: ReadTransaction, maySend: SourceRecipientFn) => ReturnType<typeof createAuthorizedFactReader>;
  readonly learningToolError: (code: string, field: string, message: string, next: Record<string, unknown>) => unknown;
  readonly isEdgeEvidenceError: (error: unknown) => error is Error;
  readonly isEdgeBasisError: (error: unknown) => boolean;
  readonly makeRequestError: (status: number, message: string) => Error;
  readonly readCommandProposals: (
    tx: ReadTransaction,
    type: string,
    filter: Record<string, never>,
    id: CommandId,
  ) => Promise<readonly { id: CommandId; state: 'pending' | 'confirmed' | 'rejected' | 'conflict'; input: unknown }[]>;
}) {
  const owner: SourceAccess = { recipient: 'learner' };
  const reviewAccess: SourceAccess = { recipient: 'workspace', maySend: () => true };
  const reopen = (refs: string | string[]) => ({
    tool: 'open_learning' as const,
    args: { refs },
    why: '打开并核对这次写入所用的固定来源。',
  });
  const retry = { tool: 'save_relation' as const, args: {}, why: '使用已打开的 from、to，填写 kind 与 scope。' };
  const search = { tool: 'search_workspace' as const, args: {}, why: '选择当前获准的端点和来源。' };

  function openRelationTool(options: {
    readonly snapshot: <T>(run: (tx: ReadTransaction) => Promise<T>) => Promise<T>;
    readonly boundHandler: (hooks: {
      afterFactsChanged: CommandHooks['onFactsChanged'];
      beforeProposal: (tx: ReadTransaction) => Promise<void>;
    }) => Promise<CommandHandler>;
    readonly turn: string;
    readonly opened: ReadonlyMap<string, { ref: RefT; witness: WitnessT }>;
    readonly maySend: SourceRecipientFn;
    readonly modelBasis?: () => readonly WitnessT[];
    readonly authorize: (tx: ReadTransaction) => Promise<void>;
    readonly saved: (key: string, receipt: ReceiptT) => void;
    readonly afterFactsChanged?: CommandHooks['onFactsChanged'];
  }) {
    const access: SourceAccess = { recipient: 'workspace', maySend: options.maySend };
    const read = (tx: ReadTransaction) => deps.purposeReader(tx, options.maySend);
    return async (args: Record<string, unknown>, step: number) => {
      const { kind, from, to, scope: relationScope, sources = [], verification, variant } = args;
      if (!Array.isArray(sources) || sources.length > deps.openLearningLimit - 2) {
        return deps.learningToolError('invalid_args', 'sources', '请传至多 6 个补充来源引用。', retry);
      }
      const rawInputs: [string, unknown][] = [
        ['from', from],
        ['to', to],
        ...sources.map((ref): [string, unknown] => ['sources', ref]),
        ...(verification === undefined ? [] : [['verification', verification] as [string, unknown]]),
      ];
      const resolved = deps.resolveOpenedRelationInputs(
        rawInputs.map(([field, raw]) => ({
          field,
          ref: typeof raw === 'string' && raw.length <= 4096 ? deps.parseLearningReference(raw) : undefined,
        })),
        options.opened,
        deps.openLearningLimit,
        options.modelBasis?.() ?? [],
        verification !== undefined,
      );
      if (!resolved.ok) {
        return deps.learningToolError(
          resolved.code,
          resolved.field,
          resolved.message,
          resolved.retryKind === 'reopen' ? reopen(resolved.reopenRefs) : retry,
        );
      }
      const { picked, refs, uses, proof } = resolved;
      const id = factId(stableId('knowledge-edge', options.turn, String(step)));
      const key = commandId(stableId('save-relation-command', options.turn, String(step)));
      try {
        const endpoints = await options.snapshot(tx =>
          Promise.all(
            [0, 1].map(async i => ({
              kind: deps.knowledgeEndpointKind(await read(tx).reopen({ ...uses[i]!, mode: 'pinned', type: picked[i]!.witness.type })),
              sourceUse: uses[i]!,
            })),
          ),
        );
        let edge: EdgeT;
        try {
          edge = deps.parseEdgeClaim({
            kind,
            from: endpoints[0],
            to: endpoints[1],
            scope: relationScope,
            sourceUses: [...new Map(uses.map(use => [deps.knowledgeUseKey(use), use])).values()],
            ...(variant === undefined ? {} : { variant }),
          });
        } catch (error) {
          return deps.learningToolError('invalid_args', 'args', error instanceof Error ? error.message : '知识边参数无效。', retry);
        }
        const authorize = async (tx: ReadTransaction) => {
          await deps.readKnowledgeSources(tx, edge, access);
          await deps.readKnowledgeSources(tx, edge, owner);
          if (proof) await read(tx).reopen({ ...proof, mode: 'pinned', type: deps.knowledgeEdgeEvidenceType });
          await options.authorize(tx);
        };
        await options.snapshot(authorize);
        const handle = await options.boundHandler({
          async afterFactsChanged(tx, tick, changes) {
            await authorize(tx);
            await options.afterFactsChanged?.(tx, tick, changes);
          },
          beforeProposal: authorize,
        });
        const receipt = await handle({
          learner: '' as LearnerId,
          actor: 'companion',
          purpose: deps.purpose,
          id: key,
          type: proof ? deps.createVerifiedKnowledgeEdgeCommand : deps.createKnowledgeEdgeCommand,
          input: { id, purpose: deps.purpose, edge, ...(proof ? { verification: proof } : {}) } as never,
        });
        if (receipt.state === 'proposed') {
          options.saved(key, { id, rev: 1, title: '知识关系提议', relation: { status: 'proposed', proposalId: key } } as unknown as ReceiptT);
          return { ok: true, status: 'proposed', proposalId: key };
        }
        const written = receipt.wrote[0]!;
        options.saved(key, {
          id: written.id,
          rev: written.rev,
          title: '已核验的知识关系',
          relation: { status: 'saved', undo_token: key },
        } as unknown as ReceiptT);
        return { ok: true, status: 'saved', ref: deps.buildSavedEdgeRef(written.id, written.rev), rev: written.rev, undo_token: key };
      } catch (error) {
        if (deps.isEdgeEvidenceError(error)) {
          return deps.learningToolError('invalid_args', 'verification', error.message, {
            tool: 'open_learning',
            args: { refs: proof!.id },
            why: '核对证明对应的有向边及来源，再决定是否使用这份证明。',
          });
        }
        if (deps.isEdgeBasisError(error) || (error instanceof FactReadDeniedError && error.reason === 'changed')) {
          return deps.learningToolError('basis_stale', 'sources', '写入依据已变化，请重新打开。', reopen(refs));
        }
        if (isFactUnavailable(error)) {
          return deps.learningToolError('access_revoked', 'sources', '本轮打开的依据当前不可用。', search);
        }
        throw error;
      }
    };
  }

  function openRelationReviewHost(options: {
    readonly snapshot: <T>(run: (tx: ReadTransaction) => Promise<T>) => Promise<T>;
    readonly expiredAcceptance: (tx: ReadTransaction, key: CommandId) => Promise<boolean>;
    readonly decideProposal: (
      req: { id: CommandId; type: string; purpose: string; proposalId: CommandId; selection: 'accept' | 'reject' },
      validate: (tx: ReadTransaction, input: unknown) => Promise<unknown>,
    ) => Promise<{ wrote: readonly { id: FactId; rev: Revision }[] }>;
    readonly runCommand: (req: { id: CommandId; type: string; purpose: string; input: Record<string, unknown> }) => Promise<{
      wrote: readonly { id: FactId; rev: Revision }[];
    }>;
  }) {
    const unavailableBasis = (error: unknown) => isFactUnavailable(error) || deps.isEdgeBasisError(error) || deps.isEdgeEvidenceError(error);
    const acceptKey = (id: string) => commandId(stableId('accept-knowledge-edge', id));
    async function pendingDescription(tx: ReadTransaction, edge: EdgeT) {
      const current = await listFactsStatus(tx, edge.sourceUses.map(use => use.id));
      if (edge.sourceUses.some(use => !current.some(row => row.id === use.id && row.currentRev === use.rev &&
        row.accessEpoch === use.accessEpoch && row.retractedRev === null))) return undefined;
      try {
        await deps.readKnowledgeSources(tx, edge, reviewAccess);
        return await deps.readKnowledgeSources(tx, edge, owner);
      } catch (error) {
        if (unavailableBasis(error)) return undefined;
        throw error;
      }
    }
    const translate = (error: unknown): never => {
      if (unavailableBasis(error)) throw deps.makeRequestError(409, '知识边依据已变化或不可读。');
      throw mapKernelError(error, {
        proposal_not_found: () => deps.makeRequestError(404, '找不到知识边提议。'),
        proposal_decided: () => deps.makeRequestError(409, '知识边状态已变化。'),
        revision_conflict: () => deps.makeRequestError(409, '知识边状态已变化。'),
      });
    };
    return {
      proposal: (id: string) =>
        options
          .snapshot(async tx => {
            const [proposal] = await deps.readCommandProposals(tx, deps.createKnowledgeEdgeCommand, {}, commandId(id));
            if (!proposal) throw deps.makeRequestError(404, '找不到知识边提议。');
            if (proposal.state === 'rejected') return { proposalId: proposal.id,
              status: await options.expiredAcceptance(tx, acceptKey(id)) ? 'expired' as const : 'rejected' as const };
            const { edge, id: edgeId } = deps.parseEdgeWrite(proposal.input);
            const status = proposal.state === 'confirmed' ? (await listFactsStatus(tx, [edgeId], deps.knowledgeEdgeType))[0] : undefined;
            const result =
              proposal.state === 'confirmed'
                ? deps.projectConfirmedRelationState(
                    status && { current_rev: status.currentRev, retracted_rev: status.retractedRev },
                    edgeId,
                    stableId('accept-knowledge-edge', id),
                  )
                : undefined;
            const decision = { proposalId: proposal.id, status: proposal.state, ...(result ? { result } : {}) };
            const description = proposal.state === 'pending' ? await pendingDescription(tx, edge) :
              await deps.readKnowledgeSources(tx, edge, owner).catch((error: unknown) => {
              if (proposal.state === 'confirmed' && unavailableBasis(error)) return undefined;
              throw error;
            });
            if (!description) return proposal.state === 'pending' ? { proposalId: proposal.id, status: 'expired' as const } : decision;
            const { from, to, sources } = description;
            return {
              ...decision,
              kind: edge.kind,
              scope: edge.scope,
              from: from.sourceRef,
              to: to.sourceRef,
              fromTitle: from.title,
              toTitle: to.title,
              sources,
              ...(edge.variant ? { variant: edge.variant } : {}),
            };
          })
          .catch(translate),
      async accept(id: string) {
        const proposalId = commandId(id);
        const key = acceptKey(id);
        const receipt = await options
          .decideProposal(
            { id: key, type: deps.createKnowledgeEdgeCommand, purpose: deps.purpose, proposalId, selection: 'accept' },
            async (tx, input) => {
              const { edge } = deps.parseEdgeWrite(input);
              return await pendingDescription(tx, edge) ? input : null;
            },
          )
          .catch(translate);
        const written = receipt.wrote[0];
        if (!written) return { status: 'expired' as const, proposalId };
        return { status: 'saved', proposalId, commandId: key, ref: deps.buildSavedEdgeRef(written.id, written.rev), rev: written.rev, undo_token: key };
      },
      async reject(id: string) {
        const proposalId = commandId(id);
        await options
          .decideProposal(
            {
              id: commandId(stableId('reject-knowledge-edge', id)),
              type: deps.createKnowledgeEdgeCommand,
              purpose: deps.purpose,
              proposalId,
              selection: 'reject',
            },
            async () => null,
          )
          .catch(translate);
        return { status: 'rejected' as const, proposalId };
      },
      async undo(id: string, input: Record<string, unknown>) {
        const token = input.undo_token;
        if (!deps.isSourceFactId(token)) throw deps.makeRequestError(400, '撤回凭据无效。');
        const born = deps.isSourceFactId(id)
          ? await options.snapshot(tx => readFactCommandBirth(tx, factId(id), {
              rev: 1,
              commandId: commandId(token),
              factType: deps.knowledgeEdgeType,
              commandTypes: [deps.createVerifiedKnowledgeEdgeCommand, deps.createKnowledgeEdgeCommand],
            }))
          : undefined;
        const cmdInput = born?.commandInput as { input?: Record<string, unknown> } | undefined;
        const valid =
          born &&
          (born.commandType === deps.createVerifiedKnowledgeEdgeCommand
            ? born.author === 'companion'
            : Boolean(cmdInput?.input && 'proposalId' in cmdInput.input));
        if (!born || !valid) throw deps.makeRequestError(404, '找不到可撤回的知识边。');
        const written = (
          await options
            .runCommand({
              id: commandId(stableId('withdraw-knowledge-edge', token)),
              type: deps.withdrawKnowledgeEdgeCommand,
              purpose: 'storage',
              input: { id, expectedRev: born.rev },
            })
            .catch(translate)
        ).wrote[0]!;
        return { status: 'withdrawn', ref: { id: written.id, rev: written.rev } };
      },
    };
  }

  return { openRelationTool, openRelationReviewHost };
}
