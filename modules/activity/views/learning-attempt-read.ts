import {
  createAuthorizedFactReader, createCommandReadContext, derivationId, factId, stableId,
  parseManifest, readSlotDerivations, revalidateManifest,
  type CanonicalEvidenceSliceV1, type FactId, type FactRef,
  type FactSnapshot, type ManifestInput, type ReadTransaction,
} from '@mangekyo/kernel';
import type { ActivityEvidenceReadScope } from './evidence-read.ts';
import {
  gatherAuthorizedExamTimeValueBundle, revalidateAuthorizedExamTimeValueBundle,
  type AuthorizedExamTimeValueBundle, type ExamTimeValueEstimate,
} from './exam-time-value.ts';
import { storagePurpose } from './library-values.ts';
import {
  allowsPurpose, asReadTx, asText, compareAscii, compareTicksDesc,
  optionalRecord, pushToMap, recordAt, tryOr,
} from './validation.ts';
import { matchingRubricAssessment, rubricAssessmentIdentity } from './workbook-assessment-values.ts';
import { memoWorkbookFacts } from './workbook-context-read.ts';
import { workbookGrantHistory } from './workbook-bank.ts';
import { workbookRubricBasis } from './workbook-rubric-basis.ts';
import { questionOf } from './workbook-read-helpers.ts';
import {
  workbookAssessmentPurpose, workbookAttempt, workbookAttemptType,
  workbookRubricAssessment, workbookRubricAssessmentType, type WorkbookRubricAssessment, type WorkbookRubricAssessmentView,
} from './workbook-values.ts';

export type { AuthorizedExamTimeValueBundle } from './exam-time-value.ts';
export { readActivityHelpEvents } from './evidence-read.ts';
export { readActivitySubmissionBirth } from './submission-birth.ts';

const teachingPurpose = 'teaching';
export type SlotDerivationRow = {
  id: string; slot_key: string; value: unknown; manifest: unknown; original_id: string | null; current: boolean;
  effectiveScope?: { attemptId: string; paperId: string };
};
type SlotDerivationQuery =
  | { mode: 'archived'; slotType: string; ids: readonly string[] }
  | { mode: 'all'; slotType: string; paperId?: string; slotKey?: string }
  | { mode: 'effective'; slotType: string; attemptId: string; paperId: string; slotKeys?: readonly string[] }
  | { mode: 'formal'; slotType: string; submissionId: string };

type SlotDeriv = Awaited<ReturnType<typeof readSlotDerivations>>[number];
const scopeText = (r: SlotDeriv, key: string) => asText(optionalRecord(r.scopeKeys)?.[key]);
const toSlotRow = (r: SlotDeriv, current: boolean): SlotDerivationRow => ({
  ...(current && isEffective(r) && { effectiveScope: {
    attemptId: scopeText(r, 'attemptId') ?? '', paperId: scopeText(r, 'paperId') ?? '',
  } }),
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
      // 共享材料单独授权也可能使原评定重新满足教学用途，候选仍须按冻结题位完整复验。
      const manifest = tryOr(() => parseManifest(r.manifest));
      return manifest?.inputs.some(input => input.kind === 'fact' && idSet.has(input.id));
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
    ...(q.mode === 'effective' && q.slotKeys && { slotKeys: q.slotKeys }),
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
    return scopeText(r, 'attemptId') === q.submissionId || asText(recordAt(r.scopeKeys, 'submissionRef')?.id) === q.submissionId
      || asText(recordAt(val, 'result', 'submissionRef')?.id) === q.submissionId
      || (val?.kind === 'value' && asText(recordAt(val, 'value', 'result', 'submissionRef')?.id) === q.submissionId);
  }).sort((a, b) => compareTicksDesc(a.effectiveTick!, b.effectiveTick!) || compareAscii(a.slotKey, b.slotKey))
    .map(r => toSlotRow(r, true));
}

const rubricReader = (tx: ReadTransaction) => memoWorkbookFacts(createCommandReadContext(tx, storagePurpose).fact);

// Only attachments bound to the assessed question are local inputs. Their bytes never enter the target use.
export async function gradeManifestValid(
  tx: ReadTransaction, manifest: ReturnType<typeof parseManifest>, use: string, attachmentIds: ReadonlySet<string>,
) {
  if (!attachmentIds.size) return (await revalidateManifest(tx, manifest, use)).kind === 'valid';
  const pending = new Set(attachmentIds);
  const inputs = [];
  const photos = [];
  for (const input of manifest.inputs) {
    if (input.kind === 'fact' && attachmentIds.has(input.id)) {
      if (input.mode !== 'following' || !pending.delete(input.id)) return false;
      photos.push(input);
    } else inputs.push(input);
  }
  if (pending.size || !inputs.length) return false;
  return (await revalidateManifest(tx, { ...manifest, inputs: photos }, workbookAssessmentPurpose)).kind === 'valid' &&
    (await revalidateManifest(tx, { ...manifest, inputs }, use)).kind === 'valid';
}

async function verifiedAssessmentBasis(
  tx: ReadTransaction, row: SlotDerivationRow, read: ReturnType<typeof rubricReader>,
) {
  const prior = tryOr(() => parseManifest(row.manifest));
  const assessment = tryOr(() => workbookRubricAssessment(row.value));
  if (!assessment || prior?.learner !== tx.learner || prior.purpose !== storagePurpose) return;
  const { paperId, attemptId, questionId } = assessment;
  const basis = await workbookRubricBasis(read, factId(paperId), factId(attemptId), questionId, tx);
  if (!basis || prior.inputs.length !== basis.inputs.length) return;
  const { attempt, question, inputs, facts, attachmentIds } = basis;
  if (row.slot_key !== stableId(...rubricAssessmentIdentity(factId(attemptId), question)) ||
      assessment.rubric !== question.rubric || assessment.rubricVersion !== question.rubricVersion) return;
  if (row.current) {
    if ((await revalidateManifest(tx, prior)).kind !== 'valid') return;
  } else if (!matchingRubricAssessment(attempt, question, assessment, attemptId)) return;

  let purposeChanged = false;
  let teaching = true;
  let research = true;
  for (const input of prior.inputs) {
    if (input.kind !== 'fact' || (!row.current && input.mode !== 'following')) return;
    const current = facts.get(input.id);
    if (!current) return;
    facts.delete(input.id);
    const local = attachmentIds.has(input.id);
    teaching &&= allowsPurpose(current.purpose, local ? workbookAssessmentPurpose : teachingPurpose);
    research &&= allowsPurpose(current.purpose, local ? workbookAssessmentPurpose : 'background-research');
    if (!await workbookGrantHistory(tx, read, current, input.rev, input.accessEpoch)) return;
    purposeChanged ||= current.ref.rev !== input.rev;
  }
  if (!row.current && !purposeChanged) return;
  return { assessment, inputs, teaching, research, prior, attempt, question, attachmentIds };
}

export async function unchangedAssessmentBasis(tx: ReadTransaction, row: SlotDerivationRow) {
  return row.current ? undefined : verifiedAssessmentBasis(tx, row, rubricReader(tx));
}

export async function allAssessments(tx: ReadTransaction, paperId?: string, key?: string) {
  return (await assessmentViews(tx, paperId, key)).personal;
}

export function planningAssessments(tx: ReadTransaction, held: ReadonlySet<string>) {
  return assessmentViews(tx, undefined, undefined, held);
}

async function assessmentViews(tx: ReadTransaction, paperId?: string, key?: string, held?: ReadonlySet<string>) {
  const rows = await querySlotDerivations(tx, {
    mode: 'all', slotType: workbookRubricAssessmentType,
    ...(paperId !== undefined ? { paperId } : {}), ...(key !== undefined ? { slotKey: key } : {}),
  });
  const personal = new Map<string, WorkbookRubricAssessmentView[]>();
  const teaching = new Map<string, WorkbookRubricAssessmentView[]>();
  const read = rubricReader(tx);
  for (const row of rows) {
    const basis = await verifiedAssessmentBasis(tx, row, read);
    if (!basis) continue;
    const { assessment, prior, attempt, question } = basis;
    const view = { id: row.original_id ?? row.id, ...assessment };
    pushToMap(personal, assessment.attemptId, view);
    // 本人订正可以看历史原判。教学规划只用当前生效、整份清单获准的评定。
    if (!held || !basis.teaching || row.effectiveScope?.attemptId !== assessment.attemptId ||
        row.effectiveScope.paperId !== assessment.paperId || basis.inputs.some(input => held.has(input.id)) ||
        !matchingRubricAssessment(attempt, question, assessment, assessment.attemptId)) continue;
    if (await gradeManifestValid(tx, prior, teachingPurpose, basis.attachmentIds)) {
      pushToMap(teaching, assessment.attemptId, view);
    }
  }
  return { personal, teaching };
}

export type TeachingAttemptAssessmentAuthorization = {
  readonly purpose: typeof teachingPurpose | 'background-research';
  readonly recipientEligible: boolean;
  readonly held: ReadonlySet<string>;
};
export type TeachingAttemptAssessment = Pick<WorkbookRubricAssessment, 'rubricVersion' | 'score' | 'errorStage' | 'feedback' | 'evidence'> & {
  attempt: FactRef; questionId: string; verdict: Exclude<WorkbookRubricAssessment['verdict'], 'pending'>; ref: Extract<ManifestInput, { kind: 'slot' }>;
};

export async function readTeachingAttemptAssessments(
  tx: ReadTransaction, attemptSnapshot: FactSnapshot<unknown>, authorization: TeachingAttemptAssessmentAuthorization,
): Promise<TeachingAttemptAssessment[]> {
  if (authorization?.purpose !== teachingPurpose && authorization?.purpose !== 'background-research') return [];
  if (authorization.recipientEligible !== true || attemptSnapshot.type !== workbookAttemptType ||
      attemptSnapshot.ref.learner !== tx.learner) return [];
  const attempt = tryOr(() => workbookAttempt(attemptSnapshot.value));
  if (!attempt) return [];
  const { ref, accessEpoch } = attemptSnapshot;
  const result: TeachingAttemptAssessment[] = [];
  const read = rubricReader(tx);
  for (const row of await querySlotDerivations(tx, { mode: 'effective', slotType: workbookRubricAssessmentType, attemptId: ref.id, paperId: attempt.paperId })) {
    const basis = await verifiedAssessmentBasis(tx, row, read);
    if (!basis || !(authorization.purpose === teachingPurpose ? basis.teaching : basis.research)) continue;
    const { assessment, prior } = basis;
    const question = questionOf(attempt.paper, assessment.questionId);
    if (question?.kind !== 'rubric' || !matchingRubricAssessment(attempt, question, assessment, ref.id)) continue;
    const input = prior.inputs.find(entry => entry.kind === 'fact' && entry.id === ref.id);
    if (input?.kind !== 'fact' || input.rev !== ref.rev || input.accessEpoch !== accessEpoch ||
        basis.inputs.some(entry => authorization.held.has(entry.id)) ||
        !await gradeManifestValid(tx, prior, authorization.purpose, basis.attachmentIds)) continue;
    result.push({
      attempt: { learner: ref.learner, id: ref.id, rev: ref.rev }, questionId: question.id, rubricVersion: question.rubricVersion, verdict: assessment.verdict,
      ...(assessment.score ? { score: assessment.score } : {}), ...(assessment.errorStage ? { errorStage: assessment.errorStage } : {}),
      feedback: assessment.feedback, evidence: assessment.evidence,
      ref: { kind: 'slot', slotType: workbookRubricAssessmentType, slotKey: row.slot_key, derivationId: derivationId(row.id), mode: 'following' },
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
