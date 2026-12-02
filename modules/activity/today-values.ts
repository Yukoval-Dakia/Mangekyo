import { readWorkbookAppealGrades } from '@mangekyo/module-learner/facts/workbook-appeal-grade';
import { readable, type FactSnapshot, type ReadContext } from '@mangekyo/kernel';
import { studyRecordFact, studyTurn, studyTurnType } from './values.ts';
import { materialType, textMaterial } from './library-values.ts';
import { intakeDocument, intakeFactType } from '@mangekyo/module-capture/facts/intake-document';
import { extractIntakeFreshMaterialHints, projectIntakeQuestionCards } from '@mangekyo/module-capture/facts/intake-question-cards';
import { workbookCorrection, workbookCorrectionType } from './workbook-correction.ts';
import { readFrozenWorkbookBank } from './workbook-bank.ts';
import { readCapturedPaperGrades, type CapturedPaperGrades } from './captured-paper-grade.ts';
import {
  workbookAttempt,
  workbookPaper,
  workbookAttemptType,
  workbookPaperType,
  workbookRubricAssessment,
  workbookRubricAssessmentType,
  WorkbookSourceMismatch,
  type WorkbookRubricAssessmentView,
} from './workbook-values.ts';

function todayMode(mode: string): 'any' | 'one-hand' | 'voice' {
  if (mode !== 'any' && mode !== 'one-hand' && mode !== 'voice') throw new Error('学习模式无效。');
  return mode;
}

export function todaySettings(params: URLSearchParams, now: string) {
  const mode = todayMode(params.get('mode') ?? 'any');
  const timeZone = params.get('timeZone') ?? 'Asia/Tokyo';
  const clock = new Intl.DateTimeFormat('en-CA', { timeZone, dateStyle: 'short' });
  const previous = params.get('lastOpenedAt');
  const lastOpenedAt = previous === null ? undefined : new Date(previous).toISOString();
  if (lastOpenedAt && lastOpenedAt > now) throw new Error('上次打开时间无效。');
  return { mode, timeZone, now, ...(lastOpenedAt ? { lastOpenedAt } : {}), dayOf: (at: string) => clock.format(new Date(at)) };
}

/** Best-effort ISO submittedAt shared by workbook attempts and study records. */
export function factSubmittedAt(value: unknown): string | undefined {
  const raw = value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>).submittedAt : undefined;
  if (typeof raw !== 'string') return undefined;
  try { return new Date(raw).toISOString(); } catch { return undefined; }
}

export function todayCompletion(fact: FactSnapshot, today: string, dayOf: (at: string) => string) {
  if (fact.type === workbookAttemptType) {
    const attempt = workbookAttempt(fact.value);
    return dayOf(attempt.submittedAt) === today ? attempt.paperId + '/' + attempt.paper.savedAt : null;
  }
  const record = studyRecordFact(fact.value);
  return record.offlinePack && record.submittedAt && dayOf(record.submittedAt) === today
    ? record.offlinePack.id + '@' + record.offlinePack.rev : null;
}

export function todayPaper(fact: FactSnapshot, completed: ReadonlySet<string | null>, day: string,
  visibleIntakePapers?: ReadonlySet<string>) {
  const paper = workbookPaper(fact.value);
  // The ordinary workbook route can reopen a learner-authored fixed paper. It
  // does not attest that an external question release still meets its policy.
  if (paper.assessmentRelease || paper.questions.some(q => q.sourceQuestionRef)) return;
  if (paper.materialId && !visibleIntakePapers?.has(fact.ref.id)) return;
  const { id, rev } = fact.ref;
  return {
    id: id + '@' + rev, title: paper.title, topic: paper.title, kind: 'review' as const,
    minutes: Math.min(1440, paper.questions.length * 3), durationBasis: '按每题约 3 分钟估算。',
    input: 'write' as const, open: { kind: 'activity' as const, id, rev }, reason: paper.materialId
      ? '这份拍卷回练已经保存，可以直接作答。' : '这份自编练习已经保存，可以直接作答。',
    evidence: [id + '@' + rev], delayImpact: '推迟后，这份练习的本次作答结果仍未知。',
    ...(completed.has(id + '/' + paper.savedAt) ? { state: 'completed' as const, date: day } : {}),
  };
}

export async function visibleIntakeRepractice(facts: readonly FactSnapshot[], read: ReadContext) {
  const materials = new Set<string>(), intakes = new Set<string>(), papers = new Set<string>();
  for (const fact of facts) {
    if (!fact.purpose.includes('teaching') && !fact.purpose.includes('all')) continue;
    if (fact.type === materialType) materials.add(fact.ref.id);
    if (fact.type === intakeFactType) {
      const document = intakeDocument(fact.value);
      if (document.extraction.drafts?.questions.length) intakes.add(document.materialId);
    }
  }
  for (const fact of facts) {
    if (fact.type !== workbookPaperType) continue;
    const paper = workbookPaper(fact.value);
    if (!paper.materialId || !materials.has(paper.materialId) || !intakes.has(paper.materialId) ||
        paper.assessmentRelease || paper.questions.some(question => question.sourceQuestionRef)) continue;
    const available = await readable(async () => {
      await readFrozenWorkbookBank(read, paper);
      return true;
    }).catch(error => {
      if (error instanceof WorkbookSourceMismatch) return false;
      throw error;
    });
    if (available) papers.add(fact.ref.id);
  }
  return papers;
}

// One host-side projection row for plan/pending-corrections. The structural
// contract is enforced by `projectPendingCorrectionCandidates` at the call
// site; modules must not import non-facts/slots exports across packages.
type PendingCorrectionRow = {
  paperId: string; paperRev: number; attemptId: string; attemptRev: number; title: string; submittedAt: string;
  items: readonly {
    itemId: string; outcome: 'incorrect' | 'partial'; source: 'attempt' | 'rubric'; corrected: boolean;
    evidenceRef: string;
  }[];
};

// Collects unretired wrong or partially-correct items from every visible
// submitted attempt on a visible workbook paper. Read authorization already
// filters revoked or retracted facts, so this only sees permitted snapshots.
// Corrections are matched per (paper, attempt ref + access epoch, item).
export async function collectPendingCorrectionSources(
  facts: readonly FactSnapshot[], settledRubrics: ReadonlyMap<string, readonly WorkbookRubricAssessmentView[]>,
  read: Parameters<typeof readWorkbookAppealGrades>[0],
): Promise<PendingCorrectionRow[]> {
  const papers = new Map<string, FactSnapshot>();
  const attempts: FactSnapshot[] = [];
  const rubrics: FactSnapshot[] = [];
  const corrections: ReturnType<typeof workbookCorrection>[] = [];
  for (const fact of facts) {
    if (fact.type === workbookPaperType) papers.set(fact.ref.id, fact);
    else if (fact.type === workbookAttemptType) attempts.push(fact);
    else if (fact.type === workbookRubricAssessmentType) rubrics.push(fact);
    else if (fact.type === workbookCorrectionType) corrections.push(workbookCorrection(fact.value));
  }
  const rows: PendingCorrectionRow[] = [];
  for (const attemptFact of attempts) {
    const attempt = workbookAttempt(attemptFact.value);
    const paper = papers.get(attempt.paperId);
    if (!paper) continue;
    const corrected = (itemId: string) =>
      corrections.some(record =>
        record.paperId === attempt.paperId && record.itemId === itemId &&
        record.attempt.id === attemptFact.ref.id && record.attempt.rev === attemptFact.ref.rev &&
        record.accessEpoch === attemptFact.accessEpoch);
    const items: PendingCorrectionRow['items'][number][] = [];
    const evidenceRefs = new Set<string>();
    const addItem = (item: PendingCorrectionRow['items'][number]) => {
      if (evidenceRefs.has(item.evidenceRef)) return;
      evidenceRefs.add(item.evidenceRef);
      items.push(item);
    };
    const appeals = await readWorkbookAppealGrades(read, attempt.paperId, attemptFact.ref, attempt.paper.questions);
    for (const [itemId, grade] of appeals) if (grade.verdict !== 'correct')
      addItem({ itemId, outcome: grade.verdict, source: 'rubric', corrected: corrected(itemId), evidenceRef: `${grade.ref.id}@${grade.ref.rev}` });
    for (const feedback of attempt.feedback) {
      if (appeals.has(feedback.questionId) || feedback.answer === null || (feedback.result !== 'incorrect' && feedback.result !== 'partial')) continue;
      addItem({
        itemId: feedback.questionId, outcome: feedback.result, source: 'attempt',
        corrected: corrected(feedback.questionId),
        evidenceRef: `${attemptFact.ref.id}@${attemptFact.ref.rev}`,
      });
    }
    for (const rubricFact of rubrics) {
      const assessment = workbookRubricAssessment(rubricFact.value);
      if (appeals.has(assessment.questionId) || assessment.attemptId !== attemptFact.ref.id || assessment.paperId !== attempt.paperId) continue;
      if (assessment.verdict !== 'incorrect' && assessment.verdict !== 'partial') continue;
      addItem({
        itemId: assessment.questionId, outcome: assessment.verdict, source: 'rubric',
        corrected: corrected(assessment.questionId),
        evidenceRef: `${rubricFact.ref.id}@${rubricFact.ref.rev}`,
      });
    }
    for (const assessment of settledRubrics?.get(attemptFact.ref.id) ?? []) {
      if (appeals.has(assessment.questionId) || assessment.paperId !== attempt.paperId || (assessment.verdict !== 'incorrect' && assessment.verdict !== 'partial')) continue;
      addItem({
        itemId: assessment.questionId, outcome: assessment.verdict, source: 'rubric', corrected: corrected(assessment.questionId),
        evidenceRef: `${assessment.id}@1`,
      });
    }
    if (!items.length) continue;
    rows.push({
      paperId: paper.ref.id, paperRev: paper.ref.rev, attemptId: attemptFact.ref.id,
      attemptRev: attemptFact.ref.rev, title: workbookPaper(paper.value).title,
      submittedAt: attempt.submittedAt,
      items,
    });
  }
  return rows;
}

export type FreshMaterialSource = {
  readonly id: string; readonly rev: number; readonly title: string; readonly savedAt: string;
  readonly hasDerivedActivity: boolean;
} & {readonly questionCount?: number; readonly redPenErrorCount?: number};

export function collectFreshMaterialSources(facts: readonly FactSnapshot[], confirmedCorrectDrafts?: ReadonlyMap<string, ReadonlySet<string>>): FreshMaterialSource[] {
  const sources = new Map<string, Omit<FreshMaterialSource, 'hasDerivedActivity'>>();
  const derived = new Set<string>(), blocked = new Set<string>();
  const intakes = new Map<string, ReturnType<typeof extractIntakeFreshMaterialHints>>();
  for (const fact of facts) {
    if (fact.type === materialType) {
      const material = textMaterial(fact.value);
      if (material.savedAt !== undefined)
        sources.set(fact.ref.id, { id: fact.ref.id, rev: fact.ref.rev, title: material.title, savedAt: material.savedAt });
    } else if (fact.type === intakeFactType) {
      const document = intakeDocument(fact.value);
      if (!fact.purpose.includes('teaching') && !fact.purpose.includes('all')) blocked.add(document.materialId);
      intakes.set(document.materialId, extractIntakeFreshMaterialHints(document, confirmedCorrectDrafts?.get(document.materialId)));
    } else if (fact.type === workbookPaperType) {
      const paper = workbookPaper(fact.value);
      if (paper.materialId !== null) derived.add(paper.materialId);
      for (const question of paper.questions)
        if (question.sourceQuestionRef?.id !== undefined) derived.add(question.sourceQuestionRef.id);
    } else if (fact.type === studyTurnType) {
      const turn = studyTurn(fact.value);
      if (turn.attachment !== undefined) derived.add(turn.attachment.id);
      if (turn.currentObject !== undefined) derived.add(turn.currentObject.id);
    }
  }
  return [...sources].filter(([id]) => !blocked.has(id)).map(([id, source]) => ({ ...source, ...intakes.get(id), hasDerivedActivity: derived.has(id) }));
}

export async function capturedPaperPlanning(facts: readonly FactSnapshot[], read: ReadContext) {
  const materials = new Map(facts.filter(fact => fact.type === materialType).map(fact => [fact.ref.id, fact]));
  const confirmedCorrectDrafts = new Map<string, Set<string>>();
  const pending: ReturnType<typeof capturedReviewCandidate>[] = [];
  const pendingMaterials = new Set<string>();
  for (const fact of facts) {
    if (fact.type !== intakeFactType || (!fact.purpose.includes('teaching') && !fact.purpose.includes('all'))) continue;
    const source = intakeDocument(fact.value);
    const material = materials.get(source.materialId);
    if (!material || !source.extraction.drafts?.questions.length) continue;
    const grades = await readCapturedPaperGrades(read, fact.ref.id);
    if (!grades.items.length) continue;
    const checked = new Set(grades.items.map(item => item.draftId));
    confirmedCorrectDrafts.set(source.materialId, new Set(grades.items.filter(item => item.verdict === 'correct').map(item => item.draftId)));
    const wrong = grades.items.filter(item => item.verdict === 'incorrect');
    const unchecked = projectIntakeQuestionCards(source).filter(card => card.isRedPenError && !checked.has(card.draftId));
    if (wrong.length || unchecked.length) {
      pending.push(capturedReviewCandidate(material, grades.intake, wrong, unchecked));
      pendingMaterials.add(material.ref.id);
    }
  }
  return { pending, freshSources: collectFreshMaterialSources(facts, confirmedCorrectDrafts).filter(source => !pendingMaterials.has(source.id)) };
}

function reviewNumbers(items: readonly { number: string }[]) {
  return '第 ' + items.slice(0, 5).map(item => item.number).join('、') + (items.length > 5 ? ' 等题' : ' 题');
}

function capturedReviewCandidate(
  material: FactSnapshot, intake: CapturedPaperGrades['intake'], wrong: CapturedPaperGrades['items'],
  unchecked: readonly { number: string }[],
) {
  const title = textMaterial(material.value).title;
  const count = wrong.length + unchecked.length;
  const minutes = Math.min(15, 3 * count);
  const reason = [
    wrong.length ? reviewNumbers(wrong) + '核验判错。' : '',
    unchecked.length ? reviewNumbers(unchecked) + '有原卷红笔标记，待核对。' : '',
  ].join('');
  return {
    id: 'captured-review:' + material.ref.id + '@' + intake.rev,
    title: '回练《' + title + '》的 ' + count + ' 道' + (unchecked.length ? '待复盘题' : '核验错题'), topic: title,
    kind: 'review' as const, input: 'write' as const, minutes,
    open: { kind: 'material' as const, id: material.ref.id, rev: material.ref.rev },
    durationBasis: '按每题约 3 分钟估算。',
    reason,
    evidence: [intake.id + '@' + intake.rev, ...new Set(wrong.map(item => item.question.id + '@' + item.question.rev))],
    delayImpact: '回练后可以核对这类题是否已经做会。',
  };
}
