import {
  createAuthorizedFactReader, factId, FactReadDeniedError, listLiveFactRows, listRevisionProvenance,
  manifestFactInputs, parseManifest, readEdgeDirectory, readObjectCatalog, readSlotDerivations,
  revalidateManifest, revalidateSnapshotManifest, snapshotFactReaders,
  readFlowDirectory, type FlowDirectory, type FactSnapshot, type ReadTransaction, type Revision,
} from '@mangekyo/kernel/host-api';
import { isFactUnavailable } from '@mangekyo/kernel';
import {
  readConceptAttemptEvidence, visibleConceptEvidence, type ConceptEvidenceRow,
} from '@mangekyo/module-activity/views/concept-evidence';
import { independentObservation } from '@mangekyo/module-learner/views/diagnosis-slice';
import { posttestSubmissionType } from '@mangekyo/module-activity/views/retention-posttest';
import { materialType } from '@mangekyo/module-capture/views/intake-document';
import { readWorkbookQuestionAttachments } from '@mangekyo/module-activity/views/workbook-attachments';
import { readFrozenWorkbookBank } from '@mangekyo/module-activity/views/workbook-bank';
import {
  workbookAttempt, workbookAttemptType, WorkbookSourceMismatch, type WorkbookAttempt, type WorkbookQuestion,
} from '@mangekyo/module-activity/views/workbook-values';
import {
  conceptLinksFromSnap, knowledgeEdgeType, unavailableQuestionConceptEdges,
} from '@mangekyo/module-content/views/knowledge-edge';
import { captureSourceType, isExternalSourceData, sourceEnvelope } from '@mangekyo/module-capture/views/source';
import {
  checkQuestionTeachingSources,
  checkSharedMaterialProvenance,
  textbookPageFrom,
  textbookPageType,
} from '@mangekyo/module-content/views/asset-contract';
import type { AuthoringWitnessInput } from '@mangekyo/module-content/views/textbook-authoring';
import {
  FLOW_DERIVATION_SLOT_TYPES,
  FLOW_FACT_TYPES,
  heldAttemptConceptIds,
  indexRecordFlowSnapshot,
  withAttemptMastery,
  type FlowGraphSnapshot,
  type RawFlowDerivation,
  type RawFlowFact,
} from '@mangekyo/module-learner/views/record-flow';
import { rec, str } from '@mangekyo/module-learner/views/mastery';
import { contribution, misconceptionType } from '@mangekyo/module-learner/views/misconception';
import workbookAppealGrade from '@mangekyo/module-learner/facts/workbook-appeal-grade';
import { readWorkbookAppealGrade } from '@mangekyo/module-learner/views/workbook-appeal-grade';
import { suppressedAttemptItems } from '@mangekyo/module-plan/views/metacognitive-patterns';
import type { ExternalSourceGuardPort, ExternalSourceRecipient } from './context.ts';
import { checkStudioExternalFact } from './external-source-host.ts';
import { fragmentTypes } from '@mangekyo/module-content/views/recent-fragment-homing';
import { permittedMaterialIds } from './learning-materials.ts';
import { purposeAllows, trySync } from './read-support.ts';

export const authoringWitnesses = (snapshots: ReadonlyMap<string, FactSnapshot>, ids: Iterable<string>): AuthoringWitnessInput[] =>
  [...new Set(ids)].flatMap(id => {
    const s = snapshots.get(id);
    if (!s) return [];
    const v = (s.value ?? {}) as Record<string, unknown>;
    return [{
      id: s.ref.id, rev: s.ref.rev, accessEpoch: s.accessEpoch, type: s.type,
      ...(typeof v.kind === 'string' ? { kind: v.kind } : {}),
      ...(typeof v.title === 'string' ? { title: v.title } : {}),
    }];
  });

async function checkExternalFact(
  tx: ReadTransaction,
  fact: FactSnapshot,
  use: string,
  recipient: ExternalSourceRecipient | 'learner',
  sourceGuard?: Pick<ExternalSourceGuardPort, 'checkFact'>,
) {
  if (fact.type === captureSourceType && isExternalSourceData(sourceEnvelope(fact.value))) {
    if (sourceGuard) await sourceGuard.checkFact(tx, fact, use, recipient);
    else await checkStudioExternalFact(tx, fact, use, recipient);
  }
}

export type RecordFlowOptions = {
  directory?: FlowDirectory;
  includeDerivations?: readonly string[];
  propagateHolds?: boolean;
  snapshotRevalidate?: boolean;
  learningAsOfMs?: number;
  includePosttestEvidence?: boolean;
  workbookEvidence?: boolean | 'mastery' | 'practice' | Awaited<ReturnType<typeof readConceptAttemptEvidence>>;
  purpose?: string;
  maySend?: ExternalSourceRecipient;
  excludedIds?: ReadonlySet<string>;
  questionLinkHolds?: ReadonlySet<string>;
  include?: (tx: ReadTransaction, fact: FactSnapshot, reader: ReturnType<typeof createAuthorizedFactReader>) => Promise<boolean>;
  sourceGuard?: Pick<ExternalSourceGuardPort, 'checkFact'>;
};

export type FlowDirectoryOptions = Omit<RecordFlowOptions, 'directory'> & {
  directory: FlowDirectory;
};

async function authorizedDerivations(
  tx: ReadTransaction,
  rows: Awaited<ReturnType<typeof readSlotDerivations>>,
  snapshots: ReadonlyMap<string, FactSnapshot>,
  use: string,
  revalidate: typeof revalidateManifest,
  verifyMissing?: (ids: readonly string[]) => Promise<ReadonlyMap<string, FactSnapshot>>,
  acceptedExtra?: Map<string, FactSnapshot>,
) {
  const derivations: RawFlowDerivation[] = [];
  const parsed: Array<{
    row: Awaited<ReturnType<typeof readSlotDerivations>>[number];
    inputs: Awaited<ReturnType<typeof manifestFactInputs>>;
  }> = [];
  const missingIds = new Set<string>();
  for (const row of rows) {
    try {
      const manifest = parseManifest(row.manifest);
      if ((await revalidate(tx, manifest, use)).kind !== 'valid') continue;
      if (use !== manifest.purpose && (await revalidate(tx, manifest)).kind !== 'valid') continue;
      const inputs = await manifestFactInputs(tx, manifest.inputs);
      for (const input of inputs) if (!snapshots.has(input.id)) missingIds.add(input.id);
      parsed.push({ row, inputs });
    } catch {
      continue;
    }
  }
  const extra = verifyMissing && missingIds.size ? await verifyMissing([...missingIds]) : undefined;
  for (const { row, inputs } of parsed) {
    if (inputs.some(input => {
      const fact = snapshots.get(input.id) ?? extra?.get(input.id);
      return !fact || fact.ref.rev !== input.rev || fact.accessEpoch !== input.accessEpoch;
    })) continue;
    if (extra && acceptedExtra) {
      for (const input of inputs) {
        if (!snapshots.has(input.id)) {
          const fact = extra.get(input.id);
          if (fact) acceptedExtra.set(input.id, fact);
        }
      }
    }
    const { id, slotType, slotKey, value, effectiveTick } = row;
    derivations.push({
      id, slotType, slotKey, value, manifest: row.manifest, inputFacts: inputs,
      ...(effectiveTick !== null ? { effectiveTick } : {}),
    });
  }
  return derivations;
}

// 只用本次已授权的快照，缺少固定版本时不以新版代读，也不逐题补查。
export function snapshotItemReader(snapshots: ReadonlyMap<string, FactSnapshot>, excluded: ReadonlySet<string>) {
  const open = (id: string) => excluded.has(id) ? undefined : snapshots.get(id);
  const read: Parameters<typeof readFrozenWorkbookBank>[0] = {
    async fact(id, options) {
      const fact = open(id);
      if (!fact || (options.mode === 'pinned' && fact.ref.rev !== options.rev) ||
          (options.requirePurpose && !purposeAllows(fact.purpose, options.requirePurpose))) {
        throw new WorkbookSourceMismatch('当前快照无法核验题源。');
      }
      return fact;
    },
  };
  return async (attempt: WorkbookAttempt, question: WorkbookQuestion, questionRev: number) => {
    const { materialId } = attempt.paper;
    if (materialId && open(materialId)?.type !== materialType) return false;
    if (question.sourceQuestionRef) {
      const source = open(question.sourceQuestionRef.id);
      if (!source || source.ref.rev < questionRev ||
          (question.kind === 'bank' && source.accessEpoch !== question.sourceAccessEpoch)) return false;
    }
    const attachments = attempt.questionAttachments?.[question.id];
    if (attachments?.length) {
      const photos = await readWorkbookQuestionAttachments(async id => open(id) ?? null, attempt, question.id);
      if (photos.length !== attachments.length) return false;
    }
    if (question.kind === 'bank' || question.sharedMaterials?.length) {
      try {
        await readFrozenWorkbookBank(read, { ...attempt.paper, questions: [question] });
      } catch (error) {
        if (error instanceof WorkbookSourceMismatch) return false;
        throw error;
      }
    }
    return true;
  };
}

async function practiceCounts(
  rows: readonly ConceptEvidenceRow[], snapshots: ReadonlyMap<string, FactSnapshot>, excluded: ReadonlySet<string>,
  suppressedItems: ReadonlySet<string>,
) {
  const counts = new Map<string, { correct: number; total: number; lastAtMs: number }>();
  const readable = snapshotItemReader(snapshots, excluded);
  for (const [id, group] of Map.groupBy(rows, row => row.submission.id)) {
    const attempt = trySync(() => workbookAttempt(snapshots.get(id)?.value));
    if (!attempt || excluded.has(attempt.paperId)) continue;
    const questions = new Map(attempt.paper.questions.map(q => [q.id, q]));
    const seen = new Set<string>();
    for (const row of group) {
      if (excluded.has(row.conceptId) || !row.itemId || !independentObservation(row)) continue;
      if (suppressedItems.has(`${id}:${row.itemId}`)) continue;
      const question = questions.get(row.itemId);
      if (!question || row.outcome === 'partial' || question.conceptIds?.some(cid => excluded.has(cid))) continue;
      const key = `${row.conceptId}:${row.itemId}`;
      if (seen.has(key) || !await readable(attempt, question, row.questionRev)) continue;
      seen.add(key);
      const entry = counts.get(row.conceptId) ?? { correct: 0, total: 0, lastAtMs: -Infinity };
      entry.total++;
      if (row.outcome === 'correct') entry.correct++;
      entry.lastAtMs = Math.max(entry.lastAtMs, Date.parse(row.occurredAt));
      counts.set(row.conceptId, entry);
    }
  }
  return counts;
}

async function loadRecordFlow(
  tx: ReadTransaction,
  options: RecordFlowOptions,
  revalidate: typeof revalidateManifest,
): Promise<{
  snap: FlowGraphSnapshot & { practice?: Awaited<ReturnType<typeof practiceCounts>> };
  snapshots: ReadonlyMap<string, FactSnapshot>;
  evidence?: Awaited<ReturnType<typeof readConceptAttemptEvidence>>;
  existingMastery?: FlowGraphSnapshot['masteryByConcept'];
}> {
  const use = options.purpose ?? 'storage';
  const recipient: ExternalSourceRecipient | 'learner' = options.maySend ?? 'learner';
  const { excludedIds } = options;
  const isLegacyDir = options.directory === 'names' || options.directory === 'bank'
    || (typeof options.directory === 'object' && 'questions' in options.directory);
  const excludeHeldDir = isLegacyDir ? true : Boolean(excludedIds?.size);
  const propagateHolds = Boolean(options.directory && options.propagateHolds && excludedIds?.size);
  const [baseFacts, fullDerivs] = options.directory ? [
    await readFlowDirectory(tx, options.directory, use, { excludeHeld: excludeHeldDir }), [],
  ] as const : await Promise.all([
    readObjectCatalog(tx, { types: [...FLOW_FACT_TYPES], purpose: use, order: 'changed_desc' }),
    readSlotDerivations(tx, {
      slotTypes: [...FLOW_DERIVATION_SLOT_TYPES], lifecycles: ['effective'], onlyLive: true, currentOnly: true,
    }),
  ]);
  // A held index may predate the current grant. Use it only to suppress, never as flow evidence.
  const [heldFlowRows, heldIndexes] = excludedIds?.size && (!options.directory || propagateHolds)
    ? await Promise.all([
      propagateHolds
        ? listLiveFactRows(tx, { ids: [...excludedIds], types: [...FLOW_FACT_TYPES], purpose: use })
        : Promise.resolve([]),
      listLiveFactRows(tx, { types: [misconceptionType], ids: [...excludedIds] }),
    ])
    : [[], []] as const;
  const baseIds = new Set(baseFacts.map(r => r.id));
  const liveFacts = heldFlowRows.length
    ? [...baseFacts, ...heldFlowRows.filter(r => !baseIds.has(r.id))]
    : baseFacts;
  const heldAttempts: (typeof liveFacts)[number][] = [];
  const heldAttemptIds = new Set<string>();
  const heldAppealRows: (typeof liveFacts)[number][] = [];
  const suppressedErrorKeys = new Set<string>();
  const suppressedConceptIds = new Set<string>();
  const candidates: (typeof liveFacts)[number][] = [];
  const snapshotOf = (row: typeof liveFacts[number]): FactSnapshot => ({
    ref: { learner: tx.learner, id: factId(row.id), rev: row.currentRev as Revision },
    type: row.type, value: row.data as FactSnapshot['value'], purpose: [...row.purpose], accessEpoch: row.accessEpoch,
  });
  // A denied intake document must not leave its original readable as an unpaired material.
  const materials = options.learningAsOfMs === undefined ? undefined : await permittedMaterialIds(
    tx, liveFacts.filter(row => fragmentTypes.includes(row.type) && (options.maySend?.(snapshotOf(row)) ?? true)),
    options.learningAsOfMs, excludedIds,
  );
  for (const row of [...liveFacts, ...heldIndexes]) {
    if (materials && fragmentTypes.includes(row.type) && !materials.has(row.id)) continue;
    if (row.type === misconceptionType) {
      if (!excludedIds?.has(row.id)) continue;
      const item = trySync(() => contribution(row.data));
      if (item) {
        suppressedConceptIds.add(item.conceptId);
        suppressedErrorKeys.add(`${item.conceptId}:${item.source.id}:${item.itemId}`);
      }
      continue;
    }
    if (excludedIds?.has(row.id)) {
      if (row.type === workbookAttemptType) {
        heldAttempts.push(row);
        heldAttemptIds.add(row.id);
      } else if (row.type === 'companion.memoryAssertion') {
        const data = rec(row.data);
        const scope = str(rec(data.scope).object);
        if (scope) suppressedConceptIds.add(scope);
        const prefix = scope ? `${scope}:` : '';
        const refs = data.version === 2 ? data.evidence_refs : data.evidence;
        if (Array.isArray(refs)) for (const raw of refs) {
          const ev = rec(raw);
          const itemId = str(data.version === 2 ? ev.anchor : ev.itemId);
          const id = str(ev.id);
          if (id && itemId) suppressedErrorKeys.add(`${prefix}${id}:${itemId}`);
        }
      }
      continue;
    }
    candidates.push(row);
  }
  const refs = candidates.map(r => ({ id: r.id, rev: r.currentRev as Revision }));
  const authors = new Map((await listRevisionProvenance(tx, refs)).map(p => [p.id, p.author]));
  const snapshots = new Map<string, FactSnapshot>();
  let allowed: (RawFlowFact & Pick<FactSnapshot, 'accessEpoch'>)[] = [];
  const permitted = (fact: FactSnapshot) => !excludedIds?.has(fact.ref.id) &&
    (!materials || !fragmentTypes.includes(fact.type) || materials.has(fact.ref.id)) && (options.maySend?.(fact) ?? true);
  const gradeReader = snapshotFactReaders(tx)(use, permitted);
  const authorize = async (fact: FactSnapshot) => {
    if (options.include && !(await options.include(tx, fact, gradeReader).catch(() => false)))
      throw new FactReadDeniedError('recipient', '复核依据不可用。');
    await checkExternalFact(tx, fact, use, recipient, options.sourceGuard);
    return fact;
  };
  const basis = {
    preloadFollowing: gradeReader.preloadFollowing,
    fact: async (...args: Parameters<typeof gradeReader.fact>) => authorize(await gradeReader.fact(...args)),
  };
  for (const row of candidates) {
    const snapshot = snapshotOf(row);
    if (options.maySend && !options.maySend(snapshot)) continue;
    try {
      await authorize(snapshot);
      if (snapshot.type === textbookPageType) {
        const page = textbookPageFrom(snapshot);
        if (use === 'teaching') await checkQuestionTeachingSources(basis, page);
        else await checkSharedMaterialProvenance(basis, page.basis ?? []);
      }
    } catch {
      continue;
    }
    if (row.type === workbookAppealGrade.type) {
      const { attemptId, attemptRev, paperId, itemId } = workbookAppealGrade.schema.parse(row.data);
      const attempt = { id: attemptId, rev: attemptRev };
      if (!await readWorkbookAppealGrade(basis, paperId, attempt, itemId)) {
        if (heldAttemptIds.has(attemptId)) heldAppealRows.push(row);
        continue;
      }
    }
    snapshots.set(row.id, snapshot);
    const { id, type, createdTick, data, accessEpoch } = row;
    allowed.push({
      id, type, rev: row.currentRev, author: authors.get(id) ?? '', createdTick, purpose: snapshot.purpose, accessEpoch, data,
    });
  }
  let invalidQuestionLinks: ReadonlySet<string> | undefined;
  let questionLinkRead: Parameters<typeof unavailableQuestionConceptEdges>[1] | undefined;
  if (options.questionLinkHolds) {
    const held = options.questionLinkHolds;
    const reader = snapshotFactReaders(tx)(use, fact => !held.has(fact.ref.id) && permitted(fact));
    const read = { fact: async (...args: Parameters<typeof reader.fact>) => authorize(await reader.fact(...args)) };
    questionLinkRead = read;
    const invalid = await unavailableQuestionConceptEdges(tx, read, snapshots, use, held);
    invalidQuestionLinks = invalid;
    for (const id of invalid) snapshots.delete(id);
    allowed = allowed.filter(row => !invalid.has(row.id));
  }
  let rawDerivs = fullDerivs;
  if (options.directory && options.includeDerivations?.length) {
    const wanted = new Set(options.includeDerivations);
    const queries: Promise<Awaited<ReturnType<typeof readSlotDerivations>>>[] = [];
    const base = { lifecycles: ['effective'] as const, onlyLive: true, currentOnly: true };
    if (wanted.has('activity.teachingFeedback')) {
      const turnIds = allowed.filter(r => r.type === 'activity.studyTurn').map(r => r.id);
      if (turnIds.length) {
        queries.push(readSlotDerivations(tx, {
          ...base, slotTypes: ['activity.teachingFeedback'], slotKeys: turnIds,
        }));
      }
    }
    if (wanted.has('predict.forecast')) {
      const conceptIds = allowed
        .filter(r => (r.type === 'content.asset' || r.type === 'activity.workspaceEntry')
          && str(rec(r.data).kind) === 'concept')
        .map(r => r.id);
      if (conceptIds.length) {
        queries.push(readSlotDerivations(tx, {
          ...base, slotTypes: ['predict.forecast'], slotKeys: conceptIds,
        }));
      }
    }
    if (wanted.has('learner.cognition')) {
      queries.push(readSlotDerivations(tx, { ...base, slotTypes: ['learner.cognition'] }));
    }
    const assessTypes = ['activity.workbookRubricAssessment', 'activity.workbookFormalAssessment']
      .filter(t => wanted.has(t));
    if (assessTypes.length && (allowed.some(r => r.type === workbookAttemptType) || heldAttempts.length > 0)) {
      queries.push(readSlotDerivations(tx, { ...base, slotTypes: assessTypes }));
    }
    rawDerivs = queries.length ? (await Promise.all(queries)).flat() : [];
  }
  const verifyMissing = options.directory ? async (ids: readonly string[]) => {
    const extra = new Map<string, FactSnapshot>();
    const rows = await listLiveFactRows(tx, { ids, purpose: use });
    for (const row of rows) {
      if (row.type === misconceptionType) continue;
      if (excludedIds?.has(row.id) || invalidQuestionLinks?.has(row.id)) continue;
      if (materials && fragmentTypes.includes(row.type) && !materials.has(row.id)) continue;
      const snap = snapshotOf(row);
      if (options.maySend && !options.maySend(snap)) continue;
      try {
        await authorize(snap);
        if (snap.type === textbookPageType) {
          const page = textbookPageFrom(snap);
          if (use === 'teaching') await checkQuestionTeachingSources(basis, page);
          else await checkSharedMaterialProvenance(basis, page.basis ?? []);
        }
      } catch {
        continue;
      }
      if (row.type === workbookAppealGrade.type) {
        const { attemptId, attemptRev, paperId, itemId } = workbookAppealGrade.schema.parse(row.data);
        if (!await readWorkbookAppealGrade(basis, paperId, { id: attemptId, rev: attemptRev }, itemId)) continue;
      }
      extra.set(row.id, snap);
    }
    if (options.questionLinkHolds && questionLinkRead && [...extra.values()].some(
      snap => snap.type === knowledgeEdgeType && rec(snap.value).kind === 'targets_concept',
    )) {
      const context = new Map<string, FactSnapshot>();
      for (const [id, fact] of snapshots) if (fact.type !== knowledgeEdgeType) context.set(id, fact);
      for (const [id, fact] of extra) context.set(id, fact);
      const invalid = await unavailableQuestionConceptEdges(
        tx, questionLinkRead, context, use, options.questionLinkHolds,
      );
      for (const id of invalid) extra.delete(id);
    }
    return extra;
  } : undefined;
  const acceptedExtra = new Map<string, FactSnapshot>();
  const derivations = await authorizedDerivations(
    tx, rawDerivs, snapshots, use, revalidate, verifyMissing, acceptedExtra,
  );
  const workbookEvidence = new Map<string, { helpLevel: string; concepts: Set<string> }>();
  const eligible = (type: string) => type === workbookAttemptType || (options.includePosttestEvidence && type === posttestSubmissionType);
  const legacy = derivations.some(d => d.slotType === 'learner.cognition');
  const readEvidence = () => {
    const links = conceptLinksFromSnap({ factsById: new Map(allowed.map(f => [f.id, f])) });
    const concepts = new Set(links.map(link => link.conceptId));
    for (const fact of snapshots.values()) {
      if (fact.type !== 'content.asset' && fact.type !== 'activity.workspaceEntry') continue;
      if (['concept', 'method', 'archetype'].includes(str(rec(fact.value).kind))) concepts.add(fact.ref.id);
    }
    return readConceptAttemptEvidence(tx, basis, links, isFactUnavailable, {
      purpose: use, concepts, ...(excludedIds && { held: excludedIds }),
    });
  };
  const evidence = (options.workbookEvidence || legacy) && allowed.some(fact => eligible(fact.type))
    ? typeof options.workbookEvidence === 'object' ? options.workbookEvidence
      : await readEvidence()
    : undefined;
  for (const [id, fact] of acceptedExtra) snapshots.set(id, fact);
  const cutoff = options.learningAsOfMs ?? Date.now();
  const planning = options.workbookEvidence === 'practice';
  const reopened = (legacy || planning) && evidence && !evidence.windowTruncated ? evidence.attempts.filter(row =>
    eligible(row.submission.type) && !evidence.incompleteConceptIds.has(row.conceptId) && Date.parse(row.occurredAt) <= cutoff &&
    [row.submission, ...row.basisRefs].every(ref => {
      const source = snapshots.get(ref.id);
      return source?.type === ref.type && source.ref.rev === ref.rev;
    })) : [];
  const index = indexRecordFlowSnapshot(allowed, derivations, legacy ? reopened : []);
  if (heldAttempts.length) {
    const withHeld = new Map(snapshots);
    const heldFacts: RawFlowFact[] = [];
    for (const row of heldAttempts) {
      const snapshot: FactSnapshot = {
        ref: { learner: tx.learner, id: factId(row.id), rev: row.currentRev as Revision },
        type: row.type, value: row.data as FactSnapshot['value'], purpose: [...row.purpose], accessEpoch: row.accessEpoch,
      };
      if (options.maySend && !options.maySend(snapshot)) continue;
      try { await authorize(snapshot); } catch { continue; }
      withHeld.set(row.id, snapshot);
      heldFacts.push({
        id: row.id, type: row.type, rev: row.currentRev, author: '', createdTick: row.createdTick,
        purpose: snapshot.purpose, data: row.data,
      });
    }
    if (heldFacts.length) {
      const heldIds = new Set(heldFacts.map(f => f.id));
      const extraHeldFacts: RawFlowFact[] = [];
      if (options.directory) {
        const missingPapers = new Set<string>();
        const sourceQuestions = new Set<string>();
        for (const attempt of heldFacts) {
          const data = rec(attempt.data);
          const pid = str(data.paperId);
          if (pid && !withHeld.has(pid)) missingPapers.add(pid);
          const qs = rec(data.paper).questions;
          if (Array.isArray(qs)) for (const raw of qs) {
            const qid = str(rec(rec(raw).sourceQuestionRef).id);
            if (qid) sourceQuestions.add(qid);
          }
        }
        const [paperRows, edgeRows, appealCatalog] = await Promise.all([
          missingPapers.size
            ? listLiveFactRows(tx, { ids: [...missingPapers], purpose: use }) : Promise.resolve([]),
          sourceQuestions.size
            ? readEdgeDirectory(tx, {
              anchors: [...sourceQuestions], direction: 'out', relations: ['targets_concept'], purpose: use,
            }) : Promise.resolve([]),
          heldAppealRows.length
            ? Promise.resolve([])
            : readObjectCatalog(tx, { types: [workbookAppealGrade.type], purpose: use }),
        ]);
        for (const row of [...paperRows, ...edgeRows]) {
          if (withHeld.has(row.id) || excludedIds?.has(row.id)) continue;
          const snap = snapshotOf(row);
          if (options.maySend && !options.maySend(snap)) continue;
          try { await authorize(snap); } catch { continue; }
          withHeld.set(row.id, snap);
          extraHeldFacts.push({
            id: row.id, type: row.type, rev: row.currentRev, author: '', createdTick: row.createdTick,
            purpose: snap.purpose, data: row.data,
          });
        }
        for (const row of appealCatalog) {
          if (!heldAppealRows.some(r => r.id === row.id)) heldAppealRows.push(row);
        }
      }
      const heldAppeals: RawFlowFact[] = [];
      if (heldAppealRows.length) {
        const heldReader = createAuthorizedFactReader(
          tx, use, fact => (!options.excludedIds?.has(fact.ref.id) || heldIds.has(fact.ref.id))
            && (options.maySend?.(fact) ?? true),
        );
        const heldBasis = {
          fact: async (...args: Parameters<typeof heldReader.fact>) => authorize(await heldReader.fact(...args)),
        };
        for (const row of heldAppealRows) {
          const { attemptId, attemptRev, paperId, itemId } = workbookAppealGrade.schema.parse(row.data);
          if (!heldIds.has(attemptId)) continue;
          if (!await readWorkbookAppealGrade(heldBasis, paperId, { id: attemptId, rev: attemptRev }, itemId)) continue;
          heldAppeals.push({
            id: row.id, type: row.type, rev: row.currentRev, author: '', createdTick: row.createdTick,
            purpose: [...row.purpose], data: row.data,
          });
        }
      }
      const authorizedIds = new Set(derivations.map(d => d.id));
      let assessmentDerivs = rawDerivs.filter(
        d => !authorizedIds.has(d.id) && (d.slotType === 'activity.workbookRubricAssessment'
          || d.slotType === 'activity.workbookFormalAssessment'),
      );
      if (options.directory && !options.includeDerivations?.some(
        t => t === 'activity.workbookRubricAssessment' || t === 'activity.workbookFormalAssessment',
      )) {
        const loaded = await readSlotDerivations(tx, {
          slotTypes: ['activity.workbookRubricAssessment', 'activity.workbookFormalAssessment'],
          lifecycles: ['effective'], onlyLive: true, currentOnly: true,
        });
        assessmentDerivs = loaded.filter(d => !authorizedIds.has(d.id));
      }
      const heldDerivs = assessmentDerivs.length
        ? await authorizedDerivations(tx, assessmentDerivs, withHeld, use, revalidate) : [];
      const heldSnap = indexRecordFlowSnapshot(
        [...allowed, ...extraHeldFacts, ...heldFacts, ...heldAppeals], [...derivations, ...heldDerivs],
      );
      for (const attempt of heldFacts) {
        for (const id of heldAttemptConceptIds(attempt, heldSnap)) suppressedConceptIds.add(id);
      }
    }
  }
  // 考试范围回退只有标题，没有概念 ID。仅在学习者自己的存储视角匹配，不能把标题带入教学快照。
  const suppressedConceptTitles = new Set<string>();
  if (use === 'storage' && !options.maySend && !options.include && excludedIds?.size) {
    const known = new Set<string>(liveFacts.map(r => r.id));
    const missingTitleIds = [...suppressedConceptIds].filter(id => !known.has(id));
    const extraTitles = missingTitleIds.length
      ? await listLiveFactRows(tx, {
        ids: missingTitleIds, types: ['content.asset', 'activity.workspaceEntry'], purpose: 'storage',
      }) : [];
    for (const row of [...liveFacts, ...extraTitles]) {
      if (!excludedIds.has(row.id) && !suppressedConceptIds.has(row.id)) continue;
      const data = rec(row.data);
      if (data.kind !== 'concept') continue;
      const title = str(data.title) || str(data.canonicalName);
      if (title) suppressedConceptTitles.add(title);
    }
  }
  const flow = {
    ...index,
    workbookEvidence,
    ...(suppressedErrorKeys.size ? { suppressedErrorKeys } : {}),
    ...(suppressedConceptIds.size ? { suppressedConceptIds } : {}),
    ...(suppressedConceptTitles.size ? { suppressedConceptTitles } : {}),
  };
  const snap = planning ? {
    ...flow,
    practice: await practiceCounts(
      reopened, snapshots, new Set([...(excludedIds ?? []), ...suppressedConceptIds]), suppressedAttemptItems(flow),
    ),
  } : flow;
  if (!evidence || !options.workbookEvidence) return { snap, snapshots };
  const { attempts, incompleteConceptIds, unassistedRetries, windowTruncated } = evidence;
  for (const { submission, itemId, conceptId, helpLevel } of attempts) {
    if (!eligible(submission.type) || !itemId || incompleteConceptIds.has(conceptId)) continue;
    const key = `${submission.id}:${submission.rev}:${itemId}`;
    const group = workbookEvidence.get(key) ?? { helpLevel, concepts: new Set<string>() };
    group.concepts.add(conceptId);
    workbookEvidence.set(key, group);
  }
  const visible = options.workbookEvidence === 'mastery' && options.questionLinkHolds?.size
    ? visibleConceptEvidence(attempts, options.questionLinkHolds, suppressedConceptIds) : attempts;
  const observed = options.workbookEvidence === 'mastery' && options.learningAsOfMs !== undefined && !windowTruncated
    ? withAttemptMastery(snap, visible, incompleteConceptIds, new Date(options.learningAsOfMs).toISOString())
    : snap;
  return {
    snap: { ...observed, ...(unassistedRetries && { unassistedRetries }) }, snapshots,
    evidence: { ...evidence, attempts: visible }, existingMastery: snap.masteryByConcept,
  };
}

export const loadFlowDirectorySnapshot = (tx: ReadTransaction, options: FlowDirectoryOptions) =>
  loadRecordFlow(tx, options, options.snapshotRevalidate ? revalidateSnapshotManifest : revalidateManifest);

export const loadAuthorizedRecordFlowSnapshot = (tx: ReadTransaction, options: RecordFlowOptions = {}) =>
  loadRecordFlow(tx, options, revalidateManifest);
