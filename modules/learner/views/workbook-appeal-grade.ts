import { factId, isFactUnavailable, parseManifest, stableId, type FactId, type FactSnapshot, type Manifest, type ReadContext, type Revision } from '@mangekyo/kernel';
import { reviewObject, reviewRevision, workbookReviewTarget, type WorkbookReviewTarget } from './workbook-review-values.ts';
import { workbookAppealScoring } from './workbook-appeal-evaluation.ts';

export const alignWorkbookAppealGradePurpose = 'learner.alignWorkbookAppealGradePurpose';
export const workbookAppealGradePurposes = (basis: Manifest) => basis.purpose === 'teaching' ? ['storage', 'teaching'] : ['storage'];
export const workbookAppealGradeType = 'learner.workbookAppealGrade';
export const workbookAppealGradeId = ({ paperId, attemptId, itemId }: WorkbookReviewTarget, rev: Revision) =>
  factId(stableId(workbookAppealGradeType, paperId, attemptId, itemId, String(rev)));

export function workbookAppealGrade(value: unknown) {
  const row = reviewObject(value);
  const target = workbookReviewTarget(row);
  const resolution = workbookAppealScoring(row);
  const basis = parseManifest(row.basis);
  if (resolution.verdict === 'pending' || !['storage', 'teaching'].includes(basis.purpose) ||
      !basis.inputs.length || basis.inputs.some(witness => witness.kind !== 'fact'))
    throw new Error('改判依据无效。');
  return { ...target, attemptRev: reviewRevision(row.attemptRev), verdict: resolution.verdict,
    resolvedAt: resolution.resolvedAt, ...(resolution.score ? { score: resolution.score } : {}), basis };
}
export type WorkbookAppealGrade = ReturnType<typeof workbookAppealGrade>;
type GradeBasisRef = Pick<FactSnapshot, 'type'> & Pick<FactSnapshot['ref'], 'id' | 'rev'>;
export type WorkbookAppealGrades = ReadonlyMap<string, WorkbookAppealGrade & { ref: FactSnapshot['ref']; basisRefs: readonly GradeBasisRef[] }>;
type FactRead = { fact(...args: Parameters<ReadContext['fact']>): Promise<FactSnapshot> };

export async function readWorkbookAppealGrade(read: FactRead, paperId: string, attempt: { id: FactId; rev: Revision }, itemId: string, includes?: (ref: FactSnapshot['ref']) => boolean | Promise<boolean>) {
  const target = { paperId: factId(paperId), attemptId: attempt.id, itemId };
  try {
    const fact = await read.fact(workbookAppealGradeId(target, attempt.rev), { mode: 'following' });
    if (fact.type !== workbookAppealGradeType || (includes && !await includes(fact.ref))) return;
    const grade = workbookAppealGrade(fact.value);
    if (grade.paperId !== target.paperId || grade.attemptId !== attempt.id || grade.attemptRev !== attempt.rev ||
        grade.itemId !== itemId || grade.basis.learner !== fact.ref.learner) return;
    const basisRefs: GradeBasisRef[] = [];
    for (const witness of grade.basis.inputs) {
      if (witness.kind !== 'fact') return;
      const source = await read.fact(witness.id, witness.mode === 'pinned'
        ? { mode: 'pinned', rev: witness.rev as Revision, requirePurpose: grade.basis.purpose } : { mode: 'following' });
      if (source.ref.rev !== witness.rev || source.accessEpoch !== witness.accessEpoch ||
          (!source.purpose.includes(grade.basis.purpose) && !source.purpose.includes('all'))) return;
      basisRefs.push({ id: source.ref.id, rev: source.ref.rev, type: source.type });
    }
    return { ...grade, ref: fact.ref, basisRefs };
  } catch (error) {
    if (isFactUnavailable(error) || (error instanceof Error &&
        ['purpose', 'recipient', 'retracted', 'changed'].includes(String(Reflect.get(error, 'reason'))))) return;
    throw error;
  }
}

export async function readWorkbookAppealGrades(read: FactRead, paperId: string, attempt: { id: FactId; rev: Revision }, items: readonly { id: string }[],
  includes?: (ref: FactSnapshot['ref']) => boolean | Promise<boolean>) {
  const grades = new Map<string, NonNullable<Awaited<ReturnType<typeof readWorkbookAppealGrade>>>>();
  for (const { id } of items) {
    const grade = await readWorkbookAppealGrade(read, paperId, attempt, id, includes);
    if (grade) grades.set(id, grade);
  }
  return grades;
}
