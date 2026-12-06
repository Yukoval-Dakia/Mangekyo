import { isFactUnavailable, readable, type FactId, type FactRef, type ReadContext } from '@mangekyo/kernel';
import { intakeDocument, intakeFactType, materialType } from '@mangekyo/module-capture/views/intake-document';
import { assessPaperProcess, wisePaperFeedback, type PaperProcessAssessment } from '@mangekyo/module-capture/views/paper-process-assessment';
import { AssetBasisError, assetType, checkQuestionTeachingSources, questionAsset, questionPrompt, type QuestionAsset } from '@mangekyo/module-content/views/asset-contract';
import { intakeAnswerReference, intakeAnswerReferenceId, intakeAnswerReferenceType } from '@mangekyo/module-content/views/intake-answer-reference';
import { intakeQuestionFullPrompt, intakeQuestionId } from '@mangekyo/module-content/views/intake-question-bank';
import { openQuestionForRelease, readQuestionState } from '@mangekyo/module-content/views/question-release';
import { assessmentSubmission, type AssessmentAnswerValue, type AssessmentRelease } from './views/assessment-values.ts';
import { evaluateBankCriterion, isCodeTestSuiteCriterion, isLocalQuestionCriterion, validateBankItem } from './question-assessment.ts';
import { allowsPurpose } from './validation.ts';

type Question = NonNullable<ReturnType<typeof intakeDocument>['extraction']['drafts']>['questions'][number];
type Item = AssessmentRelease['items'][number];
export type CapturedPaperGrades = {
  intake: Pick<FactRef, 'id' | 'rev'>; references: readonly { draftId: string; rev: number }[];
  process?: readonly { readonly page: number; readonly assessment: PaperProcessAssessment; readonly feedback?: string }[];
  items: readonly { draftId: string; number: string; question: Pick<FactRef, 'id' | 'rev'>; verdict: 'correct' | 'incorrect'; basis: 'confirmed-reference' | 'verified-question' }[];
};
type Evidence = { draftId: string; number: string; question: Pick<FactRef, 'id' | 'rev'> } & (
  | { basis: 'confirmed-reference'; choice: boolean; answer: string | null; reference: string; referenceRev: number }
  | { basis: 'verified-question'; release: AssessmentRelease; submission: ReturnType<typeof assessmentSubmission> }
);
type CapturedPaperGradeInput = { intake: CapturedPaperGrades['intake']; evidence: Evidence[]; process?: NonNullable<CapturedPaperGrades['process']> };

const forLearning = (fact: { purpose: readonly string[] }) => allowsPurpose(fact.purpose, 'teaching');

function choice(question: Question, text: string) {
  const normalized = text.normalize('NFKC').trim();
  if (question.questionType !== 'single_choice') return normalized || null;
  const matches = question.options.filter(o =>
    o.label.normalize('NFKC').trim().toUpperCase() === normalized.toUpperCase() || o.text.normalize('NFKC').trim() === normalized);
  return matches.length === 1 && matches[0]!.label ? matches[0]!.label.normalize('NFKC').trim().toUpperCase() : null;
}

function decimalValue(raw: string) {
  if (raw.length > 32 || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(raw) || raw.replace(/\D/g, '').replace(/^0+|0+$/g, '').length > 15) return;
  const value = Number(raw);
  return Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value)) ? value : undefined;
}

function assessmentAnswer(item: Item, raw: string): AssessmentAnswerValue | undefined {
  const [slot] = item.slots;
  const [field] = slot?.fields ?? [];
  if (item.slots.length !== 1 || slot?.fields.length !== 1 || field?.path !== '' || !item.criteria.length ||
      item.criteria.some(c => c.maximum === null || !isLocalQuestionCriterion(c) || isCodeTestSuiteCriterion(c))) return;
  if (field.kind === 'text') return { kind: 'text', value: raw };
  if (field.kind === 'numeric') {
    const value = decimalValue(raw);
    return value === undefined ? undefined : { kind: 'numeric', value, unit: null };
  }
  return undefined;
}

async function gradeInput(
  read: ReadContext, intake: CapturedPaperGrades['intake'], materialId: FactId, row: Question, questionIds?: ReadonlySet<FactId>,
): Promise<Evidence | undefined> {
  if (row.parts?.length || row.sharedMaterial) return;
  const answer = row.studentAnswer.status === 'present' && row.studentAnswer.text !== null &&
    !row.unclearSegments.length && (!row.needsClarification || row.redInk.verdict === 'unclear') ? choice(row, row.studentAnswer.text) : null;
  const questionId = await intakeQuestionId(materialId, row.draftId);
  if (questionIds && !questionIds.has(questionId)) return;
  const question = await readable(() => read.fact(questionId, { mode: 'following' }));
  if (question?.type !== assetType || !forLearning(question)) return;
  const asset: QuestionAsset = questionAsset(question.value);
  if (!asset.basis?.some(s => s.id === materialId && s.type === materialType) ||
      asset.blocks.some(({ body }) => body.kind === 'sharedMaterial') ||
      questionPrompt(asset) !== intakeQuestionFullPrompt({ draftId: row.draftId, title: '', stem: row.stem, options: row.options })) return;
  const target = { draftId: row.draftId, number: row.questionNumber, question: { id: questionId, rev: question.ref.rev } };
  if (!asset.response_schema || !asset.assessment_contract) {
    if (!['single_choice', 'fill_blank', 'short_answer', 'calculation'].includes(row.questionType)) return;
    const reference = await readable(() => read.fact(intakeAnswerReferenceId(questionId), { mode: 'following' }));
    if (reference?.type !== intakeAnswerReferenceType) return;
    const pinned = intakeAnswerReference(reference.value);
    const expected = choice(row, pinned.answer);
    if (pinned.materialId !== materialId || pinned.questionId !== questionId || pinned.questionRev !== question.ref.rev || expected === null) return;
    try {
      const { state } = await readQuestionState(read, questionId);
      if (state.arithmeticPractice || state.restrictions.some(i => i.scope === 'all' || i.scope === 'assessment')) return;
      await checkQuestionTeachingSources(read, asset);
    } catch (error) {
      if (isFactUnavailable(error) || error instanceof AssetBasisError) return;
      throw error;
    }
    return { ...target, basis: 'confirmed-reference', choice: row.questionType === 'single_choice', answer, reference: expected, referenceRev: reference.ref.rev };
  }
  if (answer === null) return;
  const approved = await openQuestionForRelease(read, questionId, 'assessment').catch(() => undefined);
  if (!approved || approved.ref.rev !== question.ref.rev) return;
  const release = approved.contract;
  const [item] = release.items;
  const value = release.items.length === 1 && item ? assessmentAnswer(item, answer) : undefined;
  if (!item || !value) return;
  validateBankItem(item, release.releaseRef);
  const submission = assessmentSubmission({
    releaseRef: release.releaseRef, submissionRef: intake,
    answers: [{ itemId: item.itemId, slotId: item.slots[0]!.slotId, schemaVersion: item.slots[0]!.schemaVersion, path: '', value }],
  }, release);
  return { ...target, basis: 'verified-question', release, submission };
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
    if (!row.studentAnswer.learnerCorrected && page) {
      const q = page.questions.find(item => item.number === row.questionNumber);
      if (page.state === 'blurred' || q?.steps.some(s => s.ink !== 'student' || s.trace !== 'clear')) continue;
    }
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
      if (ev.choice || ev.answer === ev.reference) correct = ev.answer === ev.reference;
      else {
        const answer = decimalValue(ev.answer);
        const reference = decimalValue(ev.reference);
        if (answer === undefined || reference === undefined) continue;
        correct = answer === reference;
      }
    } else {
      const item = ev.release.items[0]!;
      const values = item.criteria.map(c => evaluateBankCriterion(item, c, ev.submission));
      if (values.some(v => v.state !== 'scored')) continue;
      correct = values.every((v, i) => v.state === 'scored' && v.earned === item.criteria[i]!.maximum);
    }
    items.push({ draftId, number, question, basis, verdict: correct ? 'correct' : 'incorrect' });
  }
  return {
    kind: 'value' as const,
    value: { intake: input.intake, references, items, ...(input.process === undefined ? {} : { process: input.process }) } satisfies CapturedPaperGrades,
  };
}

export const readCapturedPaperGrades = async (read: ReadContext, documentId: FactId, questionIds?: ReadonlySet<FactId>): Promise<CapturedPaperGrades> =>
  deriveCapturedPaperGrade(await gatherCapturedPaperGrades(read, documentId, questionIds)).value;
