import {
  createAuthorizedFactReader, factId, FactReadDeniedError, listLiveFactRows, listRevisionProvenance,
  manifestFactInputs, parseManifest, readSlotDerivations, revalidateManifest, revalidateSnapshotManifest, snapshotFactReaders,
  type FactSnapshot, type ReadTransaction, type Revision,
} from '@mangekyo/kernel/host-api';
import { isFactUnavailable } from '@mangekyo/kernel';
import { readConceptAttemptEvidence } from '@mangekyo/module-activity/views/concept-evidence';
import { posttestSubmissionType } from '@mangekyo/module-activity/views/retention-posttest';
import { workbookAttemptType } from '@mangekyo/module-activity/views/workbook-values';
import { conceptLinksFromSnap, unavailableQuestionConceptEdges } from '@mangekyo/module-content/views/knowledge-edge';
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
import type { ExternalSourceGuardPort, ExternalSourceRecipient } from './context.ts';
import { checkStudioExternalFact } from './external-source-host.ts';
import { fragmentTypes } from '@mangekyo/module-content/views/recent-fragment-homing';
import { permittedMaterialIds } from './learning-materials.ts';
import { trySync } from './read-support.ts';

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
  learningAsOfMs?: number;
  includePosttestEvidence?: boolean;
  workbookEvidence?: boolean | 'mastery' | Awaited<ReturnType<typeof readConceptAttemptEvidence>>;
  purpose?: string;
  maySend?: ExternalSourceRecipient;
  excludedIds?: ReadonlySet<string>;
  questionLinkHolds?: ReadonlySet<string>;
  include?: (tx: ReadTransaction, fact: FactSnapshot, reader: ReturnType<typeof createAuthorizedFactReader>) => Promise<boolean>;
  sourceGuard?: Pick<ExternalSourceGuardPort, 'checkFact'>;
};

async function authorizedDerivations(
  tx: ReadTransaction,
  rows: Awaited<ReturnType<typeof readSlotDerivations>>,
  snapshots: ReadonlyMap<string, FactSnapshot>,
  use: string,
  revalidate: typeof revalidateManifest,
) {
  const derivations: RawFlowDerivation[] = [];
  for (const row of rows) {
    try {
      const manifest = parseManifest(row.manifest);
      if ((await revalidate(tx, manifest, use)).kind !== 'valid') continue;
      if (use !== manifest.purpose && (await revalidate(tx, manifest)).kind !== 'valid') continue;
      const inputs = await manifestFactInputs(tx, manifest.inputs);
      if (inputs.some(input => {
        const fact = snapshots.get(input.id);
        return !fact || fact.ref.rev !== input.rev || fact.accessEpoch !== input.accessEpoch;
      })) continue;
      const { id, slotType, slotKey, value, effectiveTick } = row;
      derivations.push({
        id, slotType, slotKey, value, manifest: row.manifest, inputFacts: inputs,
        ...(effectiveTick !== null ? { effectiveTick } : {}),
      });
    } catch {
      continue;
    }
  }
  return derivations;
}

async function loadRecordFlow(
  tx: ReadTransaction,
  options: RecordFlowOptions,
  revalidate: typeof revalidateManifest,
): Promise<{ snap: FlowGraphSnapshot; snapshots: ReadonlyMap<string, FactSnapshot> }> {
  const use = options.purpose ?? 'storage';
  const recipient: ExternalSourceRecipient | 'learner' = options.maySend ?? 'learner';
  const { excludedIds } = options;
  const [liveFacts, rawDerivs] = await Promise.all([
    listLiveFactRows(tx, { types: [...FLOW_FACT_TYPES], purpose: use }),
    readSlotDerivations(tx, { slotTypes: [...FLOW_DERIVATION_SLOT_TYPES], lifecycles: ['effective'], onlyLive: true, currentOnly: true }),
  ]);
  // A held index may predate the current grant. Use it only to suppress, never as flow evidence.
  const heldIndexes = excludedIds?.size
    ? await listLiveFactRows(tx, { types: [misconceptionType], ids: [...excludedIds] }) : [];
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
  if (options.questionLinkHolds) {
    const held = options.questionLinkHolds;
    const reader = snapshotFactReaders(tx)(use, fact => !held.has(fact.ref.id) && permitted(fact));
    const read = { fact: async (...args: Parameters<typeof reader.fact>) => authorize(await reader.fact(...args)) };
    const invalid = await unavailableQuestionConceptEdges(tx, read, snapshots, use, held);
    for (const id of invalid) snapshots.delete(id);
    allowed = allowed.filter(row => !invalid.has(row.id));
  }
  const derivations = await authorizedDerivations(tx, rawDerivs, snapshots, use, revalidate);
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
  const cutoff = options.learningAsOfMs ?? Date.now();
  const reopened = legacy && evidence && !evidence.windowTruncated ? evidence.attempts.filter(row =>
    eligible(row.submission.type) && !evidence.incompleteConceptIds.has(row.conceptId) && Date.parse(row.occurredAt) <= cutoff &&
    [row.submission, ...row.basisRefs].every(ref => {
      const source = snapshots.get(ref.id);
      return source?.type === ref.type && source.ref.rev === ref.rev;
    })) : [];
  const index = indexRecordFlowSnapshot(allowed, derivations, reopened);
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
      const heldAppeals: RawFlowFact[] = [];
      if (heldAppealRows.length) {
        const heldReader = createAuthorizedFactReader(
          tx, use, fact => (!options.excludedIds?.has(fact.ref.id) || heldIds.has(fact.ref.id)) && (options.maySend?.(fact) ?? true),
        );
        const heldBasis = { fact: async (...args: Parameters<typeof heldReader.fact>) => authorize(await heldReader.fact(...args)) };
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
      const assessmentDerivs = rawDerivs.filter(
        d => !authorizedIds.has(d.id) && (d.slotType === 'activity.workbookRubricAssessment'
          || d.slotType === 'activity.workbookFormalAssessment'),
      );
      const heldDerivs = assessmentDerivs.length ? await authorizedDerivations(tx, assessmentDerivs, withHeld, use, revalidate) : [];
      const heldSnap = indexRecordFlowSnapshot([...allowed, ...heldFacts, ...heldAppeals], [...derivations, ...heldDerivs]);
      for (const attempt of heldFacts) {
        for (const id of heldAttemptConceptIds(attempt, heldSnap)) suppressedConceptIds.add(id);
      }
    }
  }
  // 考试范围回退只有标题，没有概念 ID。仅在学习者自己的存储视角匹配，不能把标题带入教学快照。
  const suppressedConceptTitles = new Set<string>();
  if (use === 'storage' && !options.maySend && !options.include && excludedIds?.size) {
    for (const row of liveFacts) {
      if (!excludedIds.has(row.id) && !suppressedConceptIds.has(row.id)) continue;
      const data = rec(row.data);
      if (data.kind !== 'concept') continue;
      const title = str(data.title) || str(data.canonicalName);
      if (title) suppressedConceptTitles.add(title);
    }
  }
  const snap = {
    ...index,
    workbookEvidence,
    ...(suppressedErrorKeys.size ? { suppressedErrorKeys } : {}),
    ...(suppressedConceptIds.size ? { suppressedConceptIds } : {}),
    ...(suppressedConceptTitles.size ? { suppressedConceptTitles } : {}),
  };
  if (!evidence || !options.workbookEvidence) return { snap, snapshots };
  const { attempts, incompleteConceptIds, unassistedRetries, windowTruncated } = evidence;
  for (const { submission, itemId, conceptId, helpLevel } of attempts) {
    if (!eligible(submission.type) || !itemId || incompleteConceptIds.has(conceptId)) continue;
    const key = `${submission.id}:${submission.rev}:${itemId}`;
    const group = workbookEvidence.get(key) ?? { helpLevel, concepts: new Set<string>() };
    group.concepts.add(conceptId);
    workbookEvidence.set(key, group);
  }
  const observed = options.workbookEvidence === 'mastery' && options.learningAsOfMs !== undefined && !windowTruncated
    ? withAttemptMastery(snap, attempts, incompleteConceptIds, new Date(options.learningAsOfMs).toISOString())
    : snap;
  return { snap: { ...observed, ...(unassistedRetries && { unassistedRetries }) }, snapshots };
}

export const loadAuthorizedRecordFlowSnapshot = (tx: ReadTransaction, options: RecordFlowOptions = {}) =>
  loadRecordFlow(tx, options, revalidateManifest);

export const loadRecordFlowSnapshot = async (tx: ReadTransaction, excludedIds: ReadonlySet<string> = new Set()) =>
  (await loadAuthorizedRecordFlowSnapshot(tx, { purpose: 'storage', excludedIds, workbookEvidence: true })).snap;

export const loadWorkspaceRecordFlowSnapshot = async (
  tx: ReadTransaction, excludedIds: ReadonlySet<string>, questionLinkHolds: ReadonlySet<string>,
) => (await loadRecordFlow(tx, { excludedIds, questionLinkHolds, workbookEvidence: true }, revalidateSnapshotManifest)).snap;
