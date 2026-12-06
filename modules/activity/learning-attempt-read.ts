import {
  createAuthorizedFactReader, createCommandReadContext, createPropagationHooks, derivationId,
  isJson, parseManifest, revalidateManifest, revisionsOnlyChangeGrants, stableId, storeSettledValue,
  type CanonicalEvidenceSliceV1, type DbTransaction, type FactChange, type FactId, type FactRef,
  type FactSnapshot, type ManifestInput, type ReadTransaction, type Revision, type Tick,
} from '@mangekyo/kernel';
import type { ActivityEvidenceReadScope } from './evidence-read.ts';
import {
  gatherAuthorizedExamTimeValueBundle, revalidateAuthorizedExamTimeValueBundle,
  type AuthorizedExamTimeValueBundle, type ExamTimeValueEstimate,
} from './exam-time-value.ts';
import { storagePurpose } from './library-values.ts';
import { allowsPurpose, denialReasonOf, isDenialReason, openFactOrNull, pushToMap, tryOr } from './validation.ts';
import { matchingRubricAssessment } from './workbook-assessment-values.ts';
import {
  sameWorkbookJson, workbookAttempt, workbookAttemptType, workbookPaperType,
  workbookRubricAssessment, workbookRubricAssessmentType, workbookRubricAssessmentVersion,
  type WorkbookRubricAssessment, type WorkbookRubricAssessmentView,
} from './views/workbook-values.ts';

export type { AuthorizedExamTimeValueBundle } from './exam-time-value.ts';
export { readActivityHelpEvents, readActivitySubmissionBirth } from './evidence-read.ts';

const teachingPurpose = 'teaching';
const rubricPropagation = createPropagationHooks([]);

export type SlotDerivationRow = {
  id: string; slot_key: string; value: unknown; manifest: unknown; original_id: string | null; current: boolean;
};
type SlotDerivationQuery =
  | { mode: 'archived'; slotType: string; ids: readonly string[] }
  | { mode: 'all'; slotType: string; paperId?: string; slotKey?: string }
  | { mode: 'effective'; slotType: string; attemptId: string; paperId: string }
  | { mode: 'formal'; slotType: string; submissionId: string };

const CURRENT_JOIN =
  `SELECT d.id, d.slot_key, d.value, d.manifest, d.scope_keys->>'originalAssessmentId' AS original_id, true AS current
   FROM derivations d JOIN slot_state s ON (s.learner_id,s.slot_type,s.current_id)=(d.learner_id,d.slot_type,d.id)`;
const ARCHIVED_JOIN =
  `SELECT d.id, d.slot_key, d.value, d.manifest, d.scope_keys->>'originalAssessmentId' AS original_id, false AS current
   FROM slot_state s JOIN derivations d ON (d.learner_id,d.slot_type,d.slot_key,d.id)=(s.learner_id,s.slot_type,s.slot_key,s.last_id)
   WHERE s.learner_id=$1 AND s.slot_type=$2 AND s.current_id IS NULL
     AND d.lifecycle='stale' AND NOT d.is_shadow AND d.effective_tick >= d.gather_tick
     AND d.selection_ended_tick IS NULL AND d.invalidated_tick IS NOT NULL`;
const EFFECTIVE_GUARD =
  `AND d.lifecycle='effective' AND NOT d.is_shadow AND d.invalidated_tick IS NULL AND d.selection_ended_tick IS NULL AND d.effective_tick >= d.gather_tick`;

export async function querySlotDerivations(tx: ActivityEvidenceReadScope, q: SlotDerivationQuery): Promise<readonly SlotDerivationRow[]> {
  let sql: string;
  let params: readonly (string | null | readonly string[])[];
  if (q.mode === 'archived') {
    sql = `${ARCHIVED_JOIN} AND (d.scope_keys->>'paperId'=ANY($3::text[]) OR d.scope_keys->>'attemptId'=ANY($3::text[]))`;
    params = [tx.learner, q.slotType, q.ids];
  } else if (q.mode === 'all') {
    const scope = `AND ($3::text IS NULL OR d.scope_keys->>'paperId'=$3) AND ($4::text IS NULL OR s.slot_key=$4)`;
    sql = `${CURRENT_JOIN} WHERE d.learner_id=$1 AND d.slot_type=$2 ${scope} UNION ALL ${ARCHIVED_JOIN} ${scope}`;
    params = [tx.learner, q.slotType, q.paperId ?? null, q.slotKey ?? null];
  } else if (q.mode === 'effective') {
    sql = `${CURRENT_JOIN} WHERE d.learner_id=$1 AND d.slot_type=$2 AND d.scope_keys->>'attemptId'=$3 AND d.scope_keys->>'paperId'=$4 AND s.slot_key=d.slot_key ${EFFECTIVE_GUARD} ORDER BY d.slot_key`;
    params = [tx.learner, q.slotType, q.attemptId, q.paperId];
  } else {
    sql = `${CURRENT_JOIN} WHERE d.learner_id=$1 AND d.slot_type=$2 AND (d.scope_keys->>'attemptId'=$3 OR d.scope_keys->'submissionRef'->>'id'=$3 OR d.value->'result'->'submissionRef'->>'id'=$3 OR (d.value->>'kind'='value' AND d.value->'value'->'result'->'submissionRef'->>'id'=$3)) ${EFFECTIVE_GUARD} ORDER BY d.effective_tick DESC, d.slot_key`;
    params = [tx.learner, q.slotType, q.submissionId];
  }
  return (await tx.query<SlotDerivationRow>(sql, params)).rows;
}

async function unchangedAssessmentBasis(tx: ReadTransaction, row: SlotDerivationRow) {
  const prior = parseManifest(row.manifest);
  const assessment = workbookRubricAssessment(row.value);
  if (prior.learner !== tx.learner || prior.purpose !== storagePurpose || prior.inputs.length !== 2 ||
      assessment.assessmentVersion !== workbookRubricAssessmentVersion || assessment.verdict === 'pending') return;
  const read = createCommandReadContext(tx, storagePurpose);
  const inputs: Extract<ManifestInput, { kind: 'fact' }>[] = [];
  const seen = new Set<string>();
  let teaching = true;
  let purposeChanged = false;
  for (const input of prior.inputs) {
    if (input.kind !== 'fact' || input.mode !== 'following' || seen.has(input.id)) return;
    seen.add(input.id);
    const expectedType = input.id === assessment.attemptId ? workbookAttemptType
      : input.id === assessment.paperId ? workbookPaperType : undefined;
    if (!expectedType) return;
    const current = await openFactOrNull(read, input.id);
    const historical = current ? await openFactOrNull(read, input.id, { mode: 'pinned', rev: input.rev as Revision }) : undefined;
    if (!current || !historical) return;
    const revisions = current.ref.rev - input.rev;
    if (current.type !== expectedType || revisions < 0 ||
        BigInt(current.accessEpoch) - BigInt(input.accessEpoch) !== BigInt(revisions) ||
        !sameWorkbookJson(historical.value, current.value)) return;
    if (revisions > 0) {
      const { rows: [proof] } = await tx.query<{ unchanged: boolean }>(
        `SELECT count(*) FILTER (WHERE kind='value' AND data=$5::jsonb AND corrects_rev=rev-1
           AND purpose && ARRAY['storage','all']::text[])=($4::int-$3::int) AS unchanged
         FROM fact_revs WHERE learner_id=$1 AND fact_id=$2 AND rev>$3 AND rev<=$4`,
        [tx.learner, input.id, input.rev, current.ref.rev, JSON.stringify(historical.value)],
      );
      if (!proof?.unchanged) return;
      purposeChanged = true;
    }
    if (expectedType === workbookAttemptType) {
      const attempt = workbookAttempt(current.value);
      const question = attempt.paper.questions.find(({ id }) => id === assessment.questionId);
      if (question?.kind !== 'rubric' || !matchingRubricAssessment(attempt, question, assessment, input.id)) return;
    }
    teaching &&= allowsPurpose(current.purpose, teachingPurpose);
    inputs.push({ ...input, rev: current.ref.rev, accessEpoch: current.accessEpoch });
  }
  return purposeChanged ? { assessment, inputs, teaching } : undefined;
}

export async function carryRubricAssessments(tx: DbTransaction, tick: Tick, changes: readonly FactChange[]) {
  const ids = changes
    .filter(change => change.kind === 'set_purpose' && (change.factType === workbookAttemptType || change.factType === workbookPaperType))
    .map(change => change.ref.id);
  if (!ids.length) return;
  for (const row of await querySlotDerivations(tx, { mode: 'archived', slotType: workbookRubricAssessmentType, ids })) {
    const basis = await unchangedAssessmentBasis(tx, row);
    if (!basis?.teaching || !isJson(row.value)) continue;
    const manifest = parseManifest({ version: 1, learner: tx.learner, purpose: storagePurpose, gatherTick: tick, inputs: basis.inputs });
    if ((await revalidateManifest(tx, manifest, teachingPurpose)).kind !== 'valid') continue;
    const { assessment } = basis;
    await storeSettledValue(tx, tick, {
      kind: 'carry', id: derivationId(stableId('rubric-purpose-carry', row.id, tick)),
      slotType: workbookRubricAssessmentType, key: row.slot_key, deriver: workbookRubricAssessmentVersion,
      scope: { paperId: assessment.paperId, attemptId: assessment.attemptId, originalAssessmentId: row.original_id ?? row.id },
      value: row.value, manifest,
    }, rubricPropagation);
  }
}

export async function allAssessments(tx: ReadTransaction, paperId?: string, key?: string) {
  const rows = await querySlotDerivations(tx, {
    mode: 'all', slotType: workbookRubricAssessmentType,
    ...(paperId !== undefined ? { paperId } : {}), ...(key !== undefined ? { slotKey: key } : {}),
  });
  const result = new Map<string, WorkbookRubricAssessmentView[]>();
  const append = (id: string, assessment: WorkbookRubricAssessment) => pushToMap(result, assessment.attemptId, { id, ...assessment });
  for (const row of rows) {
    if (row.current) {
      if ((await revalidateManifest(tx, parseManifest(row.manifest))).kind === 'valid') {
        append(row.original_id ?? row.id, workbookRubricAssessment(row.value));
      }
    } else {
      const basis = await unchangedAssessmentBasis(tx, row);
      if (basis) append(row.original_id ?? row.id, basis.assessment);
    }
  }
  return result;
}

export type TeachingAttemptAssessmentAuthorization = {
  readonly purpose: typeof teachingPurpose; readonly recipientEligible: boolean;
};
export type TeachingAttemptAssessment =
  Pick<WorkbookRubricAssessment, 'rubricVersion' | 'score' | 'errorStage' | 'feedback' | 'evidence'> & {
    attempt: FactRef; questionId: string; verdict: Exclude<WorkbookRubricAssessment['verdict'], 'pending'>;
    ref: Extract<ManifestInput, { kind: 'slot' }>;
  };

export async function readTeachingAttemptAssessments(
  tx: ReadTransaction, attemptSnapshot: FactSnapshot<unknown>, authorization: TeachingAttemptAssessmentAuthorization,
): Promise<TeachingAttemptAssessment[]> {
  if (authorization?.purpose !== teachingPurpose || authorization.recipientEligible !== true ||
      attemptSnapshot.type !== workbookAttemptType || attemptSnapshot.ref.learner !== tx.learner) return [];
  const attempt = tryOr(() => workbookAttempt(attemptSnapshot.value));
  if (!attempt) return [];
  const { ref, accessEpoch } = attemptSnapshot;
  const rows = await querySlotDerivations(tx, {
    mode: 'effective', slotType: workbookRubricAssessmentType, attemptId: ref.id, paperId: attempt.paperId,
  });
  const result: TeachingAttemptAssessment[] = [];
  for (const row of rows) {
    const parsed = tryOr(() => ({
      manifest: parseManifest(row.manifest), assessment: workbookRubricAssessment(row.value), id: derivationId(row.id),
    }));
    if (!parsed) continue;
    const { manifest, assessment, id } = parsed;
    const question = attempt.paper.questions.find(({ id: qid }) => qid === assessment.questionId);
    if (question?.kind !== 'rubric' || !matchingRubricAssessment(attempt, question, assessment, ref.id)) continue;
    const attemptInputs = manifest.inputs.filter(input => input.kind === 'fact' && input.id === ref.id);
    const [input] = attemptInputs;
    if (attemptInputs.length !== 1 || input?.kind !== 'fact' || input.rev !== ref.rev || input.accessEpoch !== accessEpoch ||
        !manifest.inputs.some(entry => entry.kind === 'fact' && entry.id === attempt.paperId)) continue;
    if ((await revalidateManifest(tx, manifest, authorization.purpose)).kind !== 'valid') continue;
    result.push({
      attempt: { learner: ref.learner, id: ref.id, rev: ref.rev }, questionId: question.id,
      rubricVersion: question.rubricVersion, verdict: assessment.verdict,
      ...(assessment.score ? { score: assessment.score } : {}),
      ...(assessment.errorStage ? { errorStage: assessment.errorStage } : {}),
      feedback: assessment.feedback, evidence: assessment.evidence,
      ref: { kind: 'slot', slotType: workbookRubricAssessmentType, slotKey: row.slot_key, derivationId: id, mode: 'following' },
    });
  }
  return result;
}

export type WorkbookExamTimeValueAccess = {
  readonly purpose?: string; readonly maySend?: (fact: FactSnapshot) => boolean;
  readonly asOfAt?: string; readonly estimates?: readonly ExamTimeValueEstimate[];
  readonly errorStages?: Readonly<Record<string, NonNullable<CanonicalEvidenceSliceV1['events'][number]['error_stage']>>>;
};
type WorkbookExamTimeValueFormalReader = Parameters<typeof gatherAuthorizedExamTimeValueBundle>[0]['readFormal'];
const examTimeChecks = (tx: ReadTransaction) => ({
  isUnavailable: isDenialReason,
  isPurposeDenied: (error: unknown) => denialReasonOf(error) === 'purpose',
  onlyGrantsChanged: (id: FactId, before: Revision, after: Revision) => revisionsOnlyChangeGrants(tx, id, before, after),
});

export function openWorkbookExamTimeValueBundle(
  tx: ReadTransaction, paperId: FactId, attemptId: FactId, readFormal: WorkbookExamTimeValueFormalReader,
  access: WorkbookExamTimeValueAccess = {},
): Promise<AuthorizedExamTimeValueBundle | undefined> {
  const purpose = access.purpose ?? storagePurpose;
  return gatherAuthorizedExamTimeValueBundle({
    tx, paperId, attemptId, purpose, readFormal, ...examTimeChecks(tx),
    read: createAuthorizedFactReader(tx, purpose, access.maySend ?? (() => true)),
    asOfAt: access.asOfAt ?? new Date().toISOString(),
    ...(access.estimates ? { estimates: access.estimates } : {}),
    ...(access.errorStages ? { errorStages: access.errorStages } : {}),
  });
}

export function verifyWorkbookExamTimeValueBundle(
  tx: ReadTransaction, bundle: AuthorizedExamTimeValueBundle, readFormal: WorkbookExamTimeValueFormalReader,
  maySend: (fact: FactSnapshot) => boolean = () => true,
): Promise<boolean> {
  return revalidateAuthorizedExamTimeValueBundle({
    bundle, readFormal, ...examTimeChecks(tx), read: createAuthorizedFactReader(tx, bundle.purpose, maySend),
  });
}
