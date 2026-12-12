import {
  createAuthorizedFactReader, factId, FactReadDeniedError, listLiveFactRows, listRevisionProvenance,
  manifestFactInputs, parseManifest, readSlotDerivations, revalidateManifest, revalidateSnapshotManifest,
  type FactSnapshot, type ReadTransaction, type Revision, type Tick,
} from '@mangekyo/kernel/host-api';
import { isFactUnavailable } from '@mangekyo/kernel';
import { readConceptAttemptEvidence } from '@mangekyo/module-activity/views/concept-evidence';
import { workbookAttemptType } from '@mangekyo/module-activity/views/workbook-values';
import { conceptLinksFromSnap } from '@mangekyo/module-content/views/knowledge-edge';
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
  indexRecordFlowSnapshot,
  projectRecordFlow,
  type FlowGraphSnapshot,
  type RawFlowDerivation,
  type RawFlowFact,
} from '@mangekyo/module-learner/views/record-flow';
import {
  readWorkbookAppealGrade,
  workbookAppealGrade,
  workbookAppealGradeType,
} from '@mangekyo/module-learner/views/workbook-appeal-grade';
import type { ExternalSourceGuardPort, ExternalSourceRecipient } from './context.ts';
import { checkStudioExternalFact } from './external-source-host.ts';

export const authoringWitnesses = (snapshots: ReadonlyMap<string, FactSnapshot>, ids: Iterable<string>): AuthoringWitnessInput[] =>
  [...new Set(ids)].flatMap(id => {
    const s = snapshots.get(id);
    const v = (s?.value ?? {}) as Record<string, unknown>;
    return s
      ? [
          {
            id: s.ref.id,
            rev: s.ref.rev,
            accessEpoch: s.accessEpoch,
            type: s.type,
            ...(typeof v.kind === 'string' ? { kind: v.kind } : {}),
            ...(typeof v.title === 'string' ? { title: v.title } : {}),
          },
        ]
      : [];
  });

type FactRow = RawFlowFact & { purpose: string[]; accessEpoch: string };
const toSnapshot = (tx: ReadTransaction, r: FactRow): FactSnapshot => ({
  ref: { learner: tx.learner, id: factId(r.id), rev: r.rev as Revision },
  type: r.type,
  value: r.data as FactSnapshot['value'],
  purpose: r.purpose,
  accessEpoch: r.accessEpoch as Tick,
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

type RecordFlowOptions = {
  workbookEvidence?: boolean;
  purpose?: string;
  maySend?: ExternalSourceRecipient;
  excludedIds?: ReadonlySet<string>;
  include?: (tx: ReadTransaction, fact: FactSnapshot) => Promise<boolean>;
  sourceGuard?: Pick<ExternalSourceGuardPort, 'checkFact'>;
};

async function loadRecordFlow(
  tx: ReadTransaction,
  options: RecordFlowOptions,
  revalidate: typeof revalidateManifest,
): Promise<{ snap: FlowGraphSnapshot; snapshots: ReadonlyMap<string, FactSnapshot> }> {
  const use = options.purpose ?? 'storage';
  const recipient: ExternalSourceRecipient | 'learner' = options.maySend ?? 'learner';
  const [liveFacts, rawDerivs] = await Promise.all([
    listLiveFactRows(tx, { types: [...FLOW_FACT_TYPES], purpose: use }),
    readSlotDerivations(tx, { slotTypes: [...FLOW_DERIVATION_SLOT_TYPES], lifecycles: ['effective'], onlyLive: true, currentOnly: true }),
  ]);
  const authors = new Map(
    (
      await listRevisionProvenance(
        tx,
        liveFacts.map(r => ({ id: r.id, rev: r.currentRev as Revision })),
      )
    ).map(p => [p.id, p.author]),
  );
  const factRows: FactRow[] = liveFacts.map(r => ({
    id: r.id,
    type: r.type,
    rev: r.currentRev,
    author: authors.get(r.id) ?? '',
    createdTick: r.createdTick,
    purpose: [...r.purpose],
    accessEpoch: r.accessEpoch,
    data: r.data,
  }));
  const snapshots = new Map<string, FactSnapshot>();
  const allowed: RawFlowFact[] = [];
  const gradeReader = createAuthorizedFactReader(
    tx,
    use,
    fact => !options.excludedIds?.has(fact.ref.id) && (options.maySend?.(fact) ?? true),
  );
  const readGradeBasis = async (...args: Parameters<typeof gradeReader.fact>) => {
    const fact = await gradeReader.fact(...args);
    if (options.include && !(await options.include(tx, fact).catch(() => false)))
      throw new FactReadDeniedError('recipient', '复核依据不可用。');
    await checkExternalFact(tx, fact, use, recipient, options.sourceGuard);
    return fact;
  };
  for (const row of factRows) {
    if (options.excludedIds?.has(row.id)) continue;
    const snapshot = toSnapshot(tx, row);
    if (options.maySend && !options.maySend(snapshot)) continue;
    if (options.include && !(await options.include(tx, snapshot).catch(() => false))) continue;
    try {
      await checkExternalFact(tx, snapshot, use, recipient, options.sourceGuard);
      if (snapshot.type === textbookPageType) {
        const page = textbookPageFrom(snapshot);
        if (use === 'teaching') await checkQuestionTeachingSources({ fact: readGradeBasis }, page);
        else await checkSharedMaterialProvenance({ fact: readGradeBasis }, page.basis ?? []);
      }
    } catch {
      continue;
    }
    if (row.type === workbookAppealGradeType) {
      const grade = workbookAppealGrade(row.data);
      if (
        !(await readWorkbookAppealGrade(
          { fact: readGradeBasis },
          grade.paperId,
          { id: grade.attemptId, rev: grade.attemptRev },
          grade.itemId,
        ))
      )
        continue;
    }
    snapshots.set(row.id, snapshot);
    allowed.push(row);
  }
  const derivations: RawFlowDerivation[] = [];
  for (const derivation of rawDerivs) {
    try {
      const manifest = parseManifest(derivation.manifest);
      if ((await revalidate(tx, manifest, use)).kind !== 'valid') continue;
      if (use !== manifest.purpose && (await revalidate(tx, manifest)).kind !== 'valid') continue;
      if (!(await manifestFactInputs(tx, manifest.inputs)).every(input => snapshots.has(input.id))) continue;
      derivations.push({
        id: derivation.id, slotType: derivation.slotType, slotKey: derivation.slotKey,
        value: derivation.value, manifest: derivation.manifest,
        ...(derivation.effectiveTick !== null ? { effectiveTick: derivation.effectiveTick } : {}),
      });
    } catch {
      continue;
    }
  }
  const workbookEvidence = new Map<string, { helpLevel: string; concepts: Set<string> }>();
  const snap = { ...indexRecordFlowSnapshot(allowed, derivations), workbookEvidence };
  if (!options.workbookEvidence || !allowed.some(fact => fact.type === workbookAttemptType)) return { snap, snapshots };
  const { attempts, incompleteConceptIds } = await readConceptAttemptEvidence(
    tx, { fact: readGradeBasis }, conceptLinksFromSnap(snap), isFactUnavailable,
  );
  for (const { submission, itemId, conceptId, helpLevel } of attempts) {
    if (submission.type !== workbookAttemptType || !itemId || incompleteConceptIds.has(conceptId)) continue;
    const key = `${submission.id}:${submission.rev}:${itemId}`;
    const group = workbookEvidence.get(key) ?? { helpLevel, concepts: new Set<string>() };
    group.concepts.add(conceptId);
    workbookEvidence.set(key, group);
  }
  return { snap, snapshots };
}

export const loadAuthorizedRecordFlowSnapshot = (tx: ReadTransaction, options: RecordFlowOptions = {}) =>
  loadRecordFlow(tx, options, revalidateManifest);

export const loadRecordFlowSnapshot = async (tx: ReadTransaction, excludedIds: ReadonlySet<string> = new Set()) =>
  (await loadAuthorizedRecordFlowSnapshot(tx, { purpose: 'storage', excludedIds })).snap;

export const readWorkspaceRecordFlow = async (tx: ReadTransaction, id: string, excludedIds: ReadonlySet<string> = new Set()) => {
  const { snap } = await loadRecordFlow(tx, { excludedIds }, revalidateSnapshotManifest);
  return projectRecordFlow(id, snap);
};
