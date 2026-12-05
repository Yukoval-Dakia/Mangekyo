import { isFactUnavailable, type FactId, type FactRef, type ReadContext } from '@mangekyo/kernel';
import { intakeDocument, intakeFactType, materialType } from '@mangekyo/module-capture/facts/intake-document';
import { AssetBasisError, assetType, checkQuestionTeachingSources, questionAsset, questionPrompt, type QuestionAsset } from '@mangekyo/module-content/facts/asset-contract';
import { intakeQuestionFullPrompt, intakeQuestionId } from '@mangekyo/module-content/facts/intake-question-bank';
import { intakeAnswerReference, intakeAnswerReferenceId, intakeAnswerReferenceType } from '@mangekyo/module-content/facts/intake-answer-reference';
import { openQuestionForRelease, readQuestionState } from '@mangekyo/module-content/facts/question-release';
import { evaluateBankCriterion, isCodeTestSuiteCriterion, isLocalQuestionCriterion, validateBankItem } from './question-assessment.ts';
import { assessmentSubmission, type AssessmentAnswerValue, type AssessmentRelease } from './assessment-values.ts';
import { assessPaperProcess, wisePaperFeedback, type PaperProcessAssessment } from '@mangekyo/module-capture/facts/paper-process-assessment';

type Question = NonNullable<ReturnType<typeof intakeDocument>['extraction']['drafts']>['questions'][number];
type Item = AssessmentRelease['items'][number];
type Grades = {
  intake: Pick<FactRef, 'id' | 'rev'>;
  references: readonly { draftId: string; rev: number }[];
  process?: readonly { readonly page: number; readonly assessment: PaperProcessAssessment; readonly feedback?: string }[];
  items: readonly {
    draftId: string; number: string; question: Pick<FactRef, 'id' | 'rev'>;
    verdict: 'correct' | 'incorrect'; basis: 'confirmed-reference' | 'verified-question';
  }[];
};
type Evidence = {
  draftId: string;
  number: string;
  question: Pick<FactRef, 'id' | 'rev'>;
} & (
  | { basis: 'confirmed-reference'; choice: boolean; answer: string | null; reference: string; referenceRev: number }
  | { basis: 'verified-question'; release: AssessmentRelease; submission: ReturnType<typeof assessmentSubmission> }
);
export type CapturedPaperGradeInput = { intake: Grades['intake']; evidence: Evidence[]; process?: NonNullable<Grades['process']> };

const forLearning = (fact: { purpose: readonly string[] }) => fact.purpose.includes('teaching') || fact.purpose.includes('all');

async function factOrMissing(read: ReadContext, id: FactId) {
  try { return await read.fact(id, { mode: 'following' }); }
  catch (error) { if (!isFactUnavailable(error)) throw error; return undefined; }
}

function choice(question: Question, text: string) {
  const normalized = text.normalize('NFKC').trim();
  if (question.questionType !== 'single_choice') return normalized || null;
  const matches = question.options.filter(option =>
    option.label.normalize('NFKC').trim().toUpperCase() === normalized.toUpperCase() ||
    option.text.normalize('NFKC').trim() === normalized);
  return matches.length === 1 && matches[0]!.label ? matches[0]!.label.normalize('NFKC').trim().toUpperCase() : null;
}

function decimalValue(raw: string) {
  if (raw.length > 32 || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(raw) ||
      raw.replace(/\D/g, '').replace(/^0+|0+$/g, '').length > 15) return;
  const value = Number(raw);
  return Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value)) ? value : undefined;
}

function assessmentAnswer(item: Item, raw: string): AssessmentAnswerValue | undefined {
  const [slot] = item.slots;
  const [field] = slot?.fields ?? [];
  if (item.slots.length !== 1 || slot?.fields.length !== 1 || field?.path !== '' ||
      item.criteria.length === 0 || item.criteria.some(criterion =>
        criterion.maximum === null || !isLocalQuestionCriterion(criterion) || isCodeTestSuiteCriterion(criterion))) return;
  if (field.kind === 'text') return { kind: 'text', value: raw };
  if (field.kind === 'numeric') {
    const value = decimalValue(raw);
    if (value !== undefined) return { kind: 'numeric', value, unit: null };
  }
  return undefined;
}

async function authorizedContract(read: ReadContext, id: FactId) {
  try { return await openQuestionForRelease(read, id, 'assessment'); }
  catch { return undefined; } // No approved release means no grade, including unavailable or stale verification.
}

async function gradeInput(read: ReadContext, intake: Grades['intake'], materialId: FactId, row: Question,
  questionIds?: ReadonlySet<FactId>,
): Promise<Evidence | undefined> {
  if (row.parts?.length || row.sharedMaterial) return;
  const answer = row.studentAnswer.status === 'present' && row.studentAnswer.text !== null &&
    !row.unclearSegments.length && (!row.needsClarification || row.redInk.verdict === 'unclear')
    ? choice(row, row.studentAnswer.text) : null;
  const questionId = await intakeQuestionId(materialId, row.draftId);
  if (questionIds && !questionIds.has(questionId)) return;
  const question = await factOrMissing(read, questionId);
  if (question?.type !== assetType || !forLearning(question)) return;
  const asset: QuestionAsset = questionAsset(question.value);
  if (!asset.basis?.some(source => source.id === materialId && source.type === materialType) ||
      asset.blocks.some(({ body }) => body.kind === 'sharedMaterial') ||
      questionPrompt(asset) !== intakeQuestionFullPrompt({ draftId: row.draftId, title: '', stem: row.stem, options: row.options })) return;
  const target = { draftId: row.draftId, number: row.questionNumber, question: { id: questionId, rev: question.ref.rev } };
  if (!asset.response_schema || !asset.assessment_contract) {
    if (!['single_choice', 'fill_blank', 'short_answer', 'calculation'].includes(row.questionType)) return;
    const reference = await factOrMissing(read, await intakeAnswerReferenceId(questionId));
    if (reference?.type !== intakeAnswerReferenceType) return;
    const pinned = intakeAnswerReference(reference.value);
    const expected = choice(row, pinned.answer);
    if (pinned.materialId !== materialId || pinned.questionId !== questionId || pinned.questionRev !== question.ref.rev || expected === null) return;
    try {
      const { state } = await readQuestionState(read, questionId);
      if (state.arithmeticPractice || state.restrictions.some(item => item.scope === 'all' || item.scope === 'assessment')) return;
      await checkQuestionTeachingSources(read, asset);
    } catch (error) {
      if (isFactUnavailable(error) || error instanceof AssetBasisError) return;
      throw error;
    }
    return { ...target, basis: 'confirmed-reference', choice: row.questionType === 'single_choice',
      answer, reference: expected, referenceRev: reference.ref.rev };
  }
  if (answer === null) return;
  const approved = await authorizedContract(read, questionId);
  if (!approved || approved.ref.rev !== question.ref.rev) return;
  const release = approved.contract;
  const [item] = release.items;
  if (release.items.length !== 1 || !item) return;
  const value = assessmentAnswer(item, answer);
  if (!value) return;
  validateBankItem(item, release.releaseRef);
  const submission = assessmentSubmission({ releaseRef: release.releaseRef, submissionRef: intake, answers: [{
    itemId: item.itemId, slotId: item.slots[0]!.slotId, schemaVersion: item.slots[0]!.schemaVersion, path: '', value,
  }] }, release);
  return { ...target, basis: 'verified-question', release, submission };
}

export async function gatherCapturedPaperGrades(read: ReadContext, documentId: FactId,
  questionIds?: ReadonlySet<FactId>,
): Promise<CapturedPaperGradeInput> {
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
    const page = source.extraction.paperProcess?.find(page => page.page === (row.pageNumber ?? 1));
    if (!row.studentAnswer.learnerCorrected && page) {
      const question = page.questions.find(question => question.number === row.questionNumber);
      if (page.state === 'blurred' || question?.steps.some(step =>
        step.ink !== 'student' || step.trace !== 'clear')) continue;
    }
    const input = await gradeInput(read, intake, material.ref.id, row, questionIds);
    if (input) evidence.push(input);
  }
  return { intake, evidence, ...(process?.length ? { process } : {}) };
}

export function deriveCapturedPaperGrade(input: CapturedPaperGradeInput) {
  const items: Grades['items'][number][] = [];
  const references: Grades['references'][number][] = [];
  for (const evidence of input.evidence) {
    const { draftId, number, question, basis } = evidence;
    let correct: boolean;
    if (basis === 'confirmed-reference') {
      references.push({ draftId, rev: evidence.referenceRev });
      if (evidence.answer === null) continue;
      if (evidence.choice || evidence.answer === evidence.reference) correct = evidence.answer === evidence.reference;
      else {
        const answer = decimalValue(evidence.answer), reference = decimalValue(evidence.reference);
        if (answer === undefined || reference === undefined) continue;
        correct = answer === reference;
      }
    } else {
      const item = evidence.release.items[0]!;
      const values = item.criteria.map(criterion => evaluateBankCriterion(item, criterion, evidence.submission));
      if (values.some(value => value.state !== 'scored')) continue;
      correct = values.every((value, index) => value.state === 'scored' && value.earned === item.criteria[index]!.maximum);
    }
    items.push({ draftId, number, question, basis, verdict: correct ? 'correct' : 'incorrect' });
  }
  return { kind: 'value' as const, value: { intake: input.intake, references, items,
    ...(input.process === undefined ? {} : { process: input.process }),
  } satisfies Grades };
}

export type CapturedPaperGrades = Grades;

export async function readCapturedPaperGrades(read: ReadContext, documentId: FactId, questionIds?: ReadonlySet<FactId>): Promise<Grades> {
  return deriveCapturedPaperGrade(await gatherCapturedPaperGrades(read, documentId, questionIds)).value;
}
