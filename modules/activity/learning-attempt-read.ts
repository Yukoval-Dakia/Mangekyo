import {
  createAuthorizedFactReader, createCommandReadContext, createPropagationHooks, derivationId,
  isJson, parseManifest, readSlotDerivations, revalidateManifest, revisionsOnlyChangeGrants, stableId, storeSettledValue,
  type CanonicalEvidenceSliceV1, type DbTransaction, type FactChange, type FactId, type FactRef,
  type FactSnapshot, type ManifestInput, type ReadTransaction, type Revision, type Tick,
} from '@mangekyo/kernel';
import type { ActivityEvidenceReadScope } from './evidence-read.ts';
import {
  gatherAuthorizedExamTimeValueBundle, revalidateAuthorizedExamTimeValueBundle,
  type AuthorizedExamTimeValueBundle, type ExamTimeValueEstimate,
} from './exam-time-value.ts';
import { storagePurpose } from './library-values.ts';
import { allowsPurpose, asReadTx, compareAscii, openFactOrNull, optionalRecord, pushToMap, recordAt, tryOr } from './validation.ts';
import { matchingRubricAssessment } from './workbook-assessment-values.ts';
import {
  sameWorkbookJson, workbookAttempt, workbookAttemptType, workbookPaperType,
  workbookRubricAssessment, workbookRubricAssessmentType, workbookRubricAssessmentVersion, type WorkbookRubricAssessment, type WorkbookRubricAssessmentView,
} from './views/workbook-values.ts';

export type { AuthorizedExamTimeValueBundle } from './exam-time-value.ts';
export { readActivityHelpEvents, readActivitySubmissionBirth } from './evidence-read.ts';

const teachingPurpose = 'teaching';
const rubricPropagation = createPropagationHooks([]);
export type SlotDerivationRow = { id: string; slot_key: string; value: unknown; manifest: unknown; original_id: string | null; current: boolean };
type SlotDerivationQuery =
  | { mode: 'archived'; slotType: string; ids: readonly string[] }
  | { mode: 'all'; slotType: string; paperId?: string; slotKey?: string }
  | { mode: 'effective'; slotType: string; attemptId: string; paperId: string }
  | { mode: 'formal'; slotType: string; submissionId: string };

type SlotDeriv = Awaited<ReturnType<typeof readSlotDerivations>>[number];
const textOf = (v: unknown) => (v == null ? null : String(v));
const scopeText = (r: SlotDeriv, key: string) => textOf(optionalRecord(r.scopeKeys)?.[key]);
const toSlotRow = (r: SlotDeriv, current: boolean): SlotDerivationRow => ({
  id: r.id, slot_key: r.slotKey, value: r.value, manifest: r.manifest, original_id: scopeText(r, 'originalAssessmentId'), current,
});
const isSettled = (r: SlotDeriv) =>
  !r.isShadow && r.selectionEndedTick === null && r.effectiveTick !== null && BigInt(r.effectiveTick) >= BigInt(r.gatherTick);
const isArchived = (r: SlotDeriv) => isSettled(r) && r.slotCurrentId === null && r.lifecycle === 'stale' && r.invalidatedTick !== null;
const isEffective = (r: SlotDeriv) => isSettled(r) && r.lifecycle === 'effective' && r.invalidatedTick === null;

export async function querySlotDerivations(tx: ActivityEvidenceReadScope, q: SlotDerivationQuery): Promise<readonly SlotDerivationRow[]> {
  const readTx = asReadTx(tx);
  if (q.mode === 'archived') {
    const idSet = new Set(q.ids);
    const rows = idSet.size
      ? await readSlotDerivations(readTx, { slotTypes: [q.slotType], lastOnly: true, lifecycles: ['stale'], isShadow: false })
      : [];
    return rows.filter(r => {
      if (!isArchived(r)) return false;
      const [paperId, attemptId] = [scopeText(r, 'paperId'), scopeText(r, 'attemptId')];
      return (paperId !== null && idSet.has(paperId)) || (attemptId !== null && idSet.has(attemptId));
    }).map(r => toSlotRow(r, false));
  }
  if (q.mode === 'all') {
    const base = { slotTypes: [q.slotType], ...(q.slotKey !== undefined ? { slotKey: q.slotKey } : {}) };
    const [cur, last] = await Promise.all([
      readSlotDerivations(readTx, { ...base, currentOnly: true }),
      readSlotDerivations(readTx, { ...base, lastOnly: true, lifecycles: ['stale'], isShadow: false }),
    ]);
    const matchPaper = (r: SlotDeriv) => q.paperId === undefined || scopeText(r, 'paperId') === q.paperId;
    return [
      ...cur.filter(matchPaper).map(r => toSlotRow(r, true)),
      ...last.filter(r => isArchived(r) && matchPaper(r)).map(r => toSlotRow(r, false)),
    ];
  }
  const rows = await readSlotDerivations(readTx, {
    slotTypes: [q.slotType], currentOnly: true, lifecycles: ['effective'], isShadow: false,
    order: q.mode === 'effective' ? 'slot_key' : 'effective_desc',
  });
  if (q.mode === 'effective') {
    return rows
      .filter(r => isEffective(r) && scopeText(r, 'attemptId') === q.attemptId && scopeText(r, 'paperId') === q.paperId)
      .map(r => toSlotRow(r, true));
  }
  return rows.filter(r => {
    if (!isEffective(r)) return false;
    const val = optionalRecord(r.value);
    return scopeText(r, 'attemptId') === q.submissionId || textOf(recordAt(r.scopeKeys, 'submissionRef')?.id) === q.submissionId
      || textOf(recordAt(val, 'result', 'submissionRef')?.id) === q.submissionId
      || (val?.kind === 'value' && textOf(recordAt(val, 'value', 'result', 'submissionRef')?.id) === q.submissionId);
  }).sort((a, b) => {
    const diff = BigInt(b.effectiveTick!) - BigInt(a.effectiveTick!);
    return diff < 0n ? -1 : diff > 0n ? 1 : compareAscii(a.slotKey, b.slotKey);
  }).map(r => toSlotRow(r, true));
}

async function unchangedAssessmentBasis(tx: ReadTransaction, row: SlotDerivationRow) {
  const [prior, assessment] = [parseManifest(row.manifest), workbookRubricAssessment(row.value)];
  if (prior.learner !== tx.learner || prior.purpose !== storagePurpose || prior.inputs.length !== 2 ||
      assessment.assessmentVersion !== workbookRubricAssessmentVersion || assessment.verdict === 'pending') return;
  const read = createCommandReadContext(tx, storagePurpose);
  const inputs: Extract<ManifestInput, { kind: 'fact' }>[] = [];
  const seen = new Set<string>();
  let [teaching, purposeChanged] = [true, false];
  for (const input of prior.inputs) {
    if (input.kind !== 'fact' || input.mode !== 'following' || seen.has(input.id)) return;
    seen.add(input.id);
    const expectedType = input.id === assessment.attemptId ? workbookAttemptType : input.id === assessment.paperId ? workbookPaperType : undefined;
    if (!expectedType) return;
    const current = await openFactOrNull(read, input.id);
    const historical = current ? await openFactOrNull(read, input.id, { mode: 'pinned', rev: input.rev as Revision }) : undefined;
    if (!current || !historical) return;
    const revisions = current.ref.rev - input.rev;
    if (current.type !== expectedType || revisions < 0 || BigInt(current.accessEpoch) - BigInt(input.accessEpoch) !== BigInt(revisions) || !sameWorkbookJson(historical.value, current.value)) return;
    if (revisions > 0) {
      if (!await revisionsOnlyChangeGrants(tx, input.id, input.rev as Revision, current.ref.rev)) return;
      for (let rev = input.rev + 1; rev <= current.ref.rev; rev++) {
        if (!await openFactOrNull(read, input.id, { mode: 'pinned', rev: rev as Revision })) return;
      }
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
  const ids = changes.filter(c => c.kind === 'set_purpose' && (c.factType === workbookAttemptType || c.factType === workbookPaperType)).map(c => c.ref.id);
  if (!ids.length) return;
  for (const row of await querySlotDerivations(tx, { mode: 'archived', slotType: workbookRubricAssessmentType, ids })) {
    const basis = await unchangedAssessmentBasis(tx, row);
    if (!basis?.teaching || !isJson(row.value)) continue;
    const manifest = parseManifest({ version: 1, learner: tx.learner, purpose: storagePurpose, gatherTick: tick, inputs: basis.inputs });
    if ((await revalidateManifest(tx, manifest, teachingPurpose)).kind !== 'valid') continue;
    await storeSettledValue(tx, tick, {
      kind: 'carry', id: derivationId(stableId('rubric-purpose-carry', row.id, tick)),
      slotType: workbookRubricAssessmentType, key: row.slot_key, deriver: workbookRubricAssessmentVersion,
      scope: { paperId: basis.assessment.paperId, attemptId: basis.assessment.attemptId, originalAssessmentId: row.original_id ?? row.id },
      value: row.value, manifest,
    }, rubricPropagation);
  }
}

export async function allAssessments(tx: ReadTransaction, paperId?: string, key?: string) {
  const rows = await querySlotDerivations(tx, { mode: 'all', slotType: workbookRubricAssessmentType, ...(paperId !== undefined ? { paperId } : {}), ...(key !== undefined ? { slotKey: key } : {}) });
  const result = new Map<string, WorkbookRubricAssessmentView[]>();
  const append = (id: string, assessment: WorkbookRubricAssessment) => pushToMap(result, assessment.attemptId, { id, ...assessment });
  for (const row of rows) {
    if (row.current) {
      if ((await revalidateManifest(tx, parseManifest(row.manifest))).kind === 'valid') append(row.original_id ?? row.id, workbookRubricAssessment(row.value));
    } else {
      const basis = await unchangedAssessmentBasis(tx, row);
      if (basis) append(row.original_id ?? row.id, basis.assessment);
    }
  }
  return result;
}

export type TeachingAttemptAssessmentAuthorization = { readonly purpose: typeof teachingPurpose; readonly recipientEligible: boolean };
export type TeachingAttemptAssessment = Pick<WorkbookRubricAssessment, 'rubricVersion' | 'score' | 'errorStage' | 'feedback' | 'evidence'> & {
  attempt: FactRef; questionId: string; verdict: Exclude<WorkbookRubricAssessment['verdict'], 'pending'>; ref: Extract<ManifestInput, { kind: 'slot' }>;
};

export async function readTeachingAttemptAssessments(
  tx: ReadTransaction, attemptSnapshot: FactSnapshot<unknown>, authorization: TeachingAttemptAssessmentAuthorization,
): Promise<TeachingAttemptAssessment[]> {
  if (authorization?.purpose !== teachingPurpose || authorization.recipientEligible !== true || attemptSnapshot.type !== workbookAttemptType || attemptSnapshot.ref.learner !== tx.learner) return [];
  const attempt = tryOr(() => workbookAttempt(attemptSnapshot.value));
  if (!attempt) return [];
  const { ref, accessEpoch } = attemptSnapshot;
  const result: TeachingAttemptAssessment[] = [];
  for (const row of await querySlotDerivations(tx, { mode: 'effective', slotType: workbookRubricAssessmentType, attemptId: ref.id, paperId: attempt.paperId })) {
    const parsed = tryOr(() => ({ manifest: parseManifest(row.manifest), assessment: workbookRubricAssessment(row.value), id: derivationId(row.id) }));
    if (!parsed) continue;
    const { manifest, assessment, id } = parsed;
    const question = attempt.paper.questions.find(({ id: qid }) => qid === assessment.questionId);
    if (question?.kind !== 'rubric' || !matchingRubricAssessment(attempt, question, assessment, ref.id)) continue;
    const attemptInputs = manifest.inputs.filter(input => input.kind === 'fact' && input.id === ref.id);
    const [input] = attemptInputs;
    if (attemptInputs.length !== 1 || input?.kind !== 'fact' || input.rev !== ref.rev || input.accessEpoch !== accessEpoch ||
        !manifest.inputs.some(entry => entry.kind === 'fact' && entry.id === attempt.paperId) || (await revalidateManifest(tx, manifest, authorization.purpose)).kind !== 'valid') continue;
    result.push({
      attempt: { learner: ref.learner, id: ref.id, rev: ref.rev }, questionId: question.id, rubricVersion: question.rubricVersion, verdict: assessment.verdict,
      ...(assessment.score ? { score: assessment.score } : {}), ...(assessment.errorStage ? { errorStage: assessment.errorStage } : {}),
      feedback: assessment.feedback, evidence: assessment.evidence,
      ref: { kind: 'slot', slotType: workbookRubricAssessmentType, slotKey: row.slot_key, derivationId: id, mode: 'following' },
    });
  }
  return result;
}

export type WorkbookExamTimeValueAccess = {
  readonly purpose?: string; readonly maySend?: (fact: FactSnapshot) => boolean; readonly asOfAt?: string;
  readonly estimates?: readonly ExamTimeValueEstimate[];
  readonly errorStages?: Readonly<Record<string, NonNullable<CanonicalEvidenceSliceV1['events'][number]['error_stage']>>>;
};
type WorkbookExamTimeValueFormalReader = Parameters<typeof gatherAuthorizedExamTimeValueBundle>[0]['readFormal'];

export function openWorkbookExamTimeValueBundle(
  tx: ReadTransaction, paperId: FactId, attemptId: FactId, readFormal: WorkbookExamTimeValueFormalReader, access: WorkbookExamTimeValueAccess = {},
): Promise<AuthorizedExamTimeValueBundle | undefined> {
  const purpose = access.purpose ?? storagePurpose;
  return gatherAuthorizedExamTimeValueBundle({
    tx, paperId, attemptId, purpose, readFormal, read: createAuthorizedFactReader(tx, purpose, access.maySend ?? (() => true)),
    asOfAt: access.asOfAt ?? new Date().toISOString(), ...(access.estimates ? { estimates: access.estimates } : {}), ...(access.errorStages ? { errorStages: access.errorStages } : {}),
  });
}

export const verifyWorkbookExamTimeValueBundle = (
  tx: ReadTransaction, bundle: AuthorizedExamTimeValueBundle, readFormal: WorkbookExamTimeValueFormalReader, maySend: (fact: FactSnapshot) => boolean = () => true,
): Promise<boolean> => revalidateAuthorizedExamTimeValueBundle({ tx, bundle, readFormal, read: createAuthorizedFactReader(tx, bundle.purpose, maySend) });
