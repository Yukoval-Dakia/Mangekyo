import {
  createAuthorizedFactReader, factId, FactReadDeniedError, manifestFactInputs, revalidateManifest,
  type FactSnapshot, type ReadTransaction, type Revision, type Tick,
} from '../../kernel/src/index.ts';
import { parseManifest } from '../../kernel/src/derivations/manifest.ts';
import { captureSourceType, isExternalSourceData, sourceEnvelope } from '../../modules/capture/source.ts';
import { checkQuestionTeachingSources, checkSharedMaterialProvenance, textbookPageFrom, textbookPageType } from '../../modules/content/asset.ts';
import type { AuthoringWitnessInput } from '../../modules/content/textbook-authoring.ts';
import {
  FLOW_DERIVATION_SLOT_TYPES, FLOW_FACT_TYPES, indexRecordFlowSnapshot, projectRecordFlow,
  type FlowGraphSnapshot, type RawFlowDerivation, type RawFlowFact,
} from '../../modules/learner/record-flow.ts';
import { readWorkbookAppealGrade, workbookAppealGrade, workbookAppealGradeType } from '../../modules/learner/workbook-appeal-grade.ts';
import {
  requireExternalSourceGuardProvider,
  type ExternalSourceGuardPort,
  type ExternalSourceRecipient,
} from './context.ts';

export const authoringWitnesses = (snapshots: ReadonlyMap<string, FactSnapshot>, ids: Iterable<string>): AuthoringWitnessInput[] =>
  [...new Set(ids)].flatMap(id => {
    const s = snapshots.get(id), v = (s?.value ?? {}) as Record<string, unknown>;
    return s ? [{
      id: s.ref.id, rev: s.ref.rev, accessEpoch: s.accessEpoch, type: s.type,
      ...(typeof v.kind === 'string' ? { kind: v.kind } : {}),
      ...(typeof v.title === 'string' ? { title: v.title } : {}),
    }] : [];
  });

type FactRow = RawFlowFact & { purpose: string[]; accessEpoch: string };
const toSnapshot = (tx: ReadTransaction, r: FactRow): FactSnapshot => ({
  ref: { learner: tx.learner, id: factId(r.id), rev: r.rev as Revision },
  type: r.type, value: r.data as FactSnapshot['value'], purpose: r.purpose, accessEpoch: r.accessEpoch as Tick,
});

async function checkExternalFact(
  tx: ReadTransaction,
  fact: FactSnapshot,
  use: string,
  recipient: ExternalSourceRecipient | 'learner',
  sourceGuard?: Pick<ExternalSourceGuardPort, 'checkFact'>,
) {
  if (fact.type !== captureSourceType || !isExternalSourceData(sourceEnvelope(fact.value))) return;
  const guard = sourceGuard ?? requireExternalSourceGuardProvider();
  await guard.checkFact(tx, fact, use, recipient);
}

export async function loadAuthorizedRecordFlowSnapshot(
  tx: ReadTransaction, options: {
    purpose?: string;
    maySend?: ExternalSourceRecipient;
    excludedIds?: ReadonlySet<string>;
    include?: (tx: ReadTransaction, fact: FactSnapshot) => Promise<boolean>;
    sourceGuard?: Pick<ExternalSourceGuardPort, 'checkFact'>;
  } = {},
): Promise<{ snap: FlowGraphSnapshot; snapshots: ReadonlyMap<string, FactSnapshot> }> {
  const use = options.purpose ?? 'storage';
  const recipient: ExternalSourceRecipient | 'learner' = options.maySend ?? 'learner';
  const [factsRes, derivRes] = await Promise.all([
    tx.query<FactRow>(
      `SELECT f.id, f.type, f.current_rev AS rev, born.author, f.created_tick::text AS "createdTick", f.purpose, f.access_epoch::text AS "accessEpoch", r.data FROM facts f
       JOIN fact_revs r ON r.learner_id=f.learner_id AND r.fact_id=f.id AND r.rev=f.current_rev
       JOIN fact_revs born ON born.learner_id=f.learner_id AND born.fact_id=f.id AND born.rev=1
       WHERE f.learner_id=$1 AND f.retracted_rev IS NULL AND f.type = ANY($2::text[]) AND f.purpose && ARRAY[$3::text, 'all']
       AND r.purpose && ARRAY[$3::text, 'all'] AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.learner_id=f.learner_id AND t.kind='fact' AND t.id=f.id)`,
      [tx.learner, [...FLOW_FACT_TYPES], use]),
    tx.query<RawFlowDerivation>(
      `SELECT d.id, s.slot_type AS "slotType", s.slot_key AS "slotKey", d.value, d.manifest, d.effective_tick::text AS "effectiveTick" FROM slot_state s
       JOIN derivations d ON (d.learner_id, d.slot_type, d.slot_key, d.id)=(s.learner_id, s.slot_type, s.slot_key, s.current_id)
       WHERE s.learner_id=$1 AND s.slot_type = ANY($2::text[]) AND d.lifecycle='effective' AND NOT d.is_shadow AND d.invalidated_tick IS NULL`,
      [tx.learner, [...FLOW_DERIVATION_SLOT_TYPES]]),
  ]);
  const snapshots = new Map<string, FactSnapshot>(), allowed: RawFlowFact[] = [];
  const gradeReader = createAuthorizedFactReader(tx, use, fact => !options.excludedIds?.has(fact.ref.id) && (options.maySend?.(fact) ?? true));
  async function readGradeBasis(...args: Parameters<typeof gradeReader.fact>) {
    const fact = await gradeReader.fact(...args);
    if (options.include && !await options.include(tx, fact).catch(() => false)) throw new FactReadDeniedError('recipient', '复核依据不可用。');
    await checkExternalFact(tx, fact, use, recipient, options.sourceGuard);
    return fact;
  }
  for (const row of factsRes.rows) {
    if (options.excludedIds?.has(row.id)) continue;
    const snapshot = toSnapshot(tx, row);
    if (options.maySend && !options.maySend(snapshot)) continue;
    if (options.include && !await options.include(tx, snapshot).catch(() => false)) continue;
    try {
      await checkExternalFact(tx, snapshot, use, recipient, options.sourceGuard);
      if (snapshot.type === textbookPageType) {
        const page = textbookPageFrom(snapshot);
        if (use === 'teaching') await checkQuestionTeachingSources({ fact: readGradeBasis }, page);
        else await checkSharedMaterialProvenance({ fact: readGradeBasis }, page.basis ?? []);
      }
    } catch { continue; }
    if (row.type === workbookAppealGradeType) {
      const grade = workbookAppealGrade(row.data);
      if (!await readWorkbookAppealGrade({ fact: readGradeBasis }, grade.paperId, { id: grade.attemptId, rev: grade.attemptRev }, grade.itemId)) continue;
    }
    snapshots.set(row.id, snapshot);
    allowed.push(row);
  }
  const derivations: RawFlowDerivation[] = [];
  for (const derivation of derivRes.rows) {
    try {
      const manifest = parseManifest(derivation.manifest);
      if ((await revalidateManifest(tx, manifest, use)).kind !== 'valid') continue;
      if (use !== manifest.purpose && (await revalidateManifest(tx, manifest)).kind !== 'valid') continue;
      if (!(await manifestFactInputs(tx, manifest.inputs)).every(input => snapshots.has(input.id))) continue;
      derivations.push(derivation);
    } catch { continue; }
  }
  return { snap: indexRecordFlowSnapshot(allowed, derivations), snapshots };
}

export async function loadRecordFlowSnapshot(tx: ReadTransaction, excludedIds: ReadonlySet<string> = new Set()) {
  return (await loadAuthorizedRecordFlowSnapshot(tx, { purpose: 'storage', excludedIds })).snap;
}

export async function readWorkspaceRecordFlow(tx: ReadTransaction, id: string, excludedIds: ReadonlySet<string> = new Set()) {
  return projectRecordFlow(id, await loadRecordFlowSnapshot(tx, excludedIds));
}
