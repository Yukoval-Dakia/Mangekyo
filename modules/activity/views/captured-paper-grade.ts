import { isFactUnavailable, readable, type FactId, type ReadContext } from '@mangekyo/kernel';
import { intakeDocument, intakeFactType, materialType } from '@mangekyo/module-capture/views/intake-document';
import { assessPaperProcess, wisePaperFeedback, type PaperProcessAssessment } from '@mangekyo/module-capture/views/paper-process-assessment';
import { AssetBasisError, assetType, checkQuestionTeachingSources, questionAsset, questionPrompt, type QuestionAsset } from '@mangekyo/module-content/views/asset-contract';
import { intakeAnswerReference, intakeAnswerReferenceId, intakeAnswerReferenceType } from '@mangekyo/module-content/views/intake-answer-reference';
import { intakeQuestionFullPrompt, intakeQuestionId } from '@mangekyo/module-content/views/intake-question-bank';
import { openQuestionForRelease, readQuestionState } from '@mangekyo/module-content/views/question-release';
import { assessmentSubmission, type AssessmentRelease, type AssessmentRevisionRef as Ref } from './assessment-values.ts';
import { evaluateBankCriterion, isCodeTestSuiteCriterion, isLocalQuestionCriterion, validateBankItem } from './question-assessment.ts';
import { allowsPurpose, catchUnavailable } from './validation.ts';

type Target = { draftId: string; number: string; question: Ref };
type Question = NonNullable<ReturnType<typeof intakeDocument>['extraction']['drafts']>['questions'][number];
export type CapturedPaperGrades = {
  intake: Ref; references: readonly { draftId: string; rev: number }[];
  process?: readonly { readonly page: number; readonly assessment: PaperProcessAssessment; readonly feedback?: string }[];
  items: readonly (Target & { verdict: 'correct' | 'incorrect'; basis: Evidence['basis'] })[];
};
type Evidence = Target & (
  | { basis: 'confirmed-reference'; choice: boolean; answer: string | null; reference: string; referenceRev: number }
  | { basis: 'verified-question'; release: AssessmentRelease; submission: ReturnType<typeof assessmentSubmission> }
);
type CapturedPaperGradeInput = { intake: CapturedPaperGrades['intake']; evidence: Evidence[]; process?: NonNullable<CapturedPaperGrades['process']> };

const forLearning = (fact: { purpose: readonly string[] }) => allowsPurpose(fact.purpose, 'teaching');

function choice(question: Question, text: string) {
  const normalized = text.normalize('NFKC').trim();
  if (question.questionType !== 'single_choice') return normalized || null;
  const matches = question.options.filter(o => o.label.normalize('NFKC').trim().toUpperCase() === normalized.toUpperCase() || o.text.normalize('NFKC').trim() === normalized);
  return matches.length === 1 && matches[0]!.label ? matches[0]!.label.normalize('NFKC').trim().toUpperCase() : null;
}

function decimalValue(raw: string) {
  if (raw.length > 32 || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(raw) || raw.replace(/\D/g, '').replace(/^0+|0+$/g, '').length > 15) return;
  const value = Number(raw);
  return Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value)) ? value : undefined;
}

function paperSubmission(release: AssessmentRelease, submissionRef: Ref, raw: string) {
  const { releaseRef, items: [item] } = release;
  if (!item || release.items.length !== 1 || item.slots.length !== 1) return;
  const [slot] = item.slots;
  const field = slot?.fields[0];
  if (slot?.fields.length !== 1 || field?.path !== '' || !item.criteria.length ||
      item.criteria.some(c => c.maximum === null || !isLocalQuestionCriterion(c) || isCodeTestSuiteCriterion(c))) return;
  const numeric = field.kind === 'numeric' ? decimalValue(raw) : undefined;
  if (field.kind !== 'text' && numeric === undefined) return;
  const value = numeric === undefined ? { kind: 'text' as const, value: raw } : { kind: 'numeric' as const, value: numeric, unit: null };
  validateBankItem(item, releaseRef);
  const answer = { itemId: item.itemId, slotId: slot.slotId, schemaVersion: slot.schemaVersion, path: '', value };
  return assessmentSubmission({ releaseRef, submissionRef, answers: [answer] }, release);
}

async function confirmedAnswer(read: ReadContext, materialId: FactId, { id, rev }: Ref, asset: QuestionAsset, row: Question) {
  if (!['single_choice', 'fill_blank', 'short_answer', 'calculation'].includes(row.questionType)) return;
  const reference = await readable(() => read.fact(intakeAnswerReferenceId(id), { mode: 'following' }));
  if (reference?.type !== intakeAnswerReferenceType) return;
  const pinned = intakeAnswerReference(reference.value);
  const expected = choice(row, pinned.answer);
  if (pinned.materialId !== materialId || pinned.questionId !== id || pinned.questionRev !== rev || expected === null) return;
  return catchUnavailable(async () => {
    const { state } = await readQuestionState(read, id);
    if (state.arithmeticPractice || state.restrictions.some(i => i.scope === 'all' || i.scope === 'assessment')) return;
    await checkQuestionTeachingSources(read, asset);
    return { reference: expected, referenceRev: reference.ref.rev };
  }, error => isFactUnavailable(error) || error instanceof AssetBasisError);
}

async function gradeInput(
  read: ReadContext, intake: Ref, materialId: FactId, row: Question, questionIds?: ReadonlySet<FactId>,
): Promise<Evidence | undefined> {
  if (row.parts?.length || row.sharedMaterial) return;
  const answer = row.studentAnswer.status === 'present' && row.studentAnswer.text !== null && !row.unclearSegments.length &&
    (!row.needsClarification || row.redInk.verdict === 'unclear') ? choice(row, row.studentAnswer.text) : null;
  const questionId = await intakeQuestionId(materialId, row.draftId);
  if (questionIds && !questionIds.has(questionId)) return;
  const question = await readable(() => read.fact(questionId, { mode: 'following' }));
  if (question?.type !== assetType || !forLearning(question)) return;
  const asset = questionAsset(question.value);
  if (!asset.basis?.some(s => s.id === materialId && s.type === materialType) || asset.blocks.some(({ body }) => body.kind === 'sharedMaterial') ||
      questionPrompt(asset) !== intakeQuestionFullPrompt({ draftId: row.draftId, title: '', stem: row.stem, options: row.options })) return;
  const target = { draftId: row.draftId, number: row.questionNumber, question: { id: questionId, rev: question.ref.rev } };
  if (!asset.response_schema || !asset.assessment_contract) {
    const confirmed = await confirmedAnswer(read, materialId, target.question, asset, row);
    return confirmed && { ...target, basis: 'confirmed-reference', choice: row.questionType === 'single_choice', answer, ...confirmed };
  }
  if (answer === null) return;
  const approved = await openQuestionForRelease(read, questionId, 'assessment').catch(() => undefined);
  if (!approved || approved.ref.rev !== question.ref.rev) return;
  const release = approved.contract;
  const submission = paperSubmission(release, intake, answer);
  return submission && { ...target, basis: 'verified-question', release, submission };
}

export async function gatherCapturedPaperGrades(read: ReadContext, documentId: FactId, questionIds?: ReadonlySet<FactId>): Promise<CapturedPaperGradeInput> {
  const document = await read.fact(documentId, { mode: 'following' });
  const intake = { id: document.ref.id, rev: document.ref.rev };
  const evidence: Evidence[] = [];
  if (document.type !== intakeFactType || !forLearning(document)) return { intake, evidence };
  const source = intakeDocument(document.value);
  if (!source.extraction.drafts?.questions.length || source.extraction.status === 'pending') return { intake, evidence };
  const material = await read.fact(source.materialId, { mode: 'following' });
  if (material.type !== materialType || !forLearning(material)) return { intake, evidence };
  const process = source.extraction.paperProcess?.map(page => {
    const assessment = assessPaperProcess(page);
    const feedback = wisePaperFeedback(assessment);
    return { page: page.page, assessment, ...(feedback ? { feedback } : {}) };
  });
  for (const row of source.extraction.drafts.questions) {
    const page = source.extraction.paperProcess?.find(p => p.page === (row.pageNumber ?? 1));
    if (!row.studentAnswer.learnerCorrected && page && (page.state === 'blurred' || page.questions.find(i => i.number === row.questionNumber)?.steps.some(s => s.ink !== 'student' || s.trace !== 'clear'))) continue;
    const input = await gradeInput(read, intake, material.ref.id, row, questionIds);
    if (input) evidence.push(input);
  }
  return { intake, evidence, ...(process?.length ? { process } : {}) };
}

export function deriveCapturedPaperGrade(input: CapturedPaperGradeInput) {
  const items: CapturedPaperGrades['items'][number][] = [];
  const references: CapturedPaperGrades['references'][number][] = [];
  for (const ev of input.evidence) {
    const { draftId, number, question, basis } = ev;
    let correct: boolean;
    if (basis === 'confirmed-reference') {
      references.push({ draftId, rev: ev.referenceRev });
      if (ev.answer === null) continue;
      const exact = ev.choice || ev.answer === ev.reference;
      const answer = exact ? ev.answer : decimalValue(ev.answer);
      const reference = exact ? ev.reference : decimalValue(ev.reference);
      if (answer === undefined || reference === undefined) continue;
      correct = answer === reference;
    } else {
      const item = ev.release.items[0]!;
      const values = item.criteria.map(c => evaluateBankCriterion(item, c, ev.submission));
      if (values.some(v => v.state !== 'scored')) continue;
      correct = values.every((v, i) => v.state === 'scored' && v.earned === item.criteria[i]!.maximum);
    }
    items.push({ draftId, number, question, basis, verdict: correct ? 'correct' : 'incorrect' });
  }
  return { kind: 'value' as const, value: { intake: input.intake, references, items, ...(input.process === undefined ? {} : { process: input.process }) } satisfies CapturedPaperGrades };
}

export const readCapturedPaperGrades = async (read: ReadContext, documentId: FactId, questionIds?: ReadonlySet<FactId>): Promise<CapturedPaperGrades> =>
  deriveCapturedPaperGrade(await gatherCapturedPaperGrades(read, documentId, questionIds)).value;
