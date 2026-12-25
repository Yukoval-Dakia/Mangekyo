import { readWorkbookAppealGrades, type WorkbookAppealGrades } from '@mangekyo/module-learner/views/workbook-appeal-grade';
import type { FlowGraphSnapshot } from '@mangekyo/module-learner/views/record-flow';
import { intakeQuestionId } from '@mangekyo/module-content/views/intake-question-bank';
import { readable, revisionsOnlyChangeGrants, type FactSnapshot, type ReadContext, type ReadTransaction } from '@mangekyo/kernel';
import { intakeDocument, intakeFactType } from '@mangekyo/module-capture/views/intake-document';
import { extractIntakeFreshMaterialHints, projectIntakeQuestionCards } from '@mangekyo/module-capture/views/intake-question-cards';
import { readCapturedPaperGrades, type CapturedPaperGrades } from './captured-paper-grade.ts';
import { materialType, textMaterial } from './library-values.ts';
import { allowsPurpose, catchUnavailable, optionalRecord, parseEnum, scoreReleaseItem, tryOr } from './validation.ts';
import type { AssessmentResult } from './assessment-values.ts';
import { studyRecordFact, studyTurn, studyTurnType } from './turn-values.ts';
import { readFrozenWorkbookBank } from './workbook-bank.ts';
import { historicalWorkbookMount, withWorkbookWorkspaceBasis } from './workbook-context-read.ts';
import { workbookCorrection, workbookCorrectionType, type SavedCorrection } from './workbook-correction-values.ts';
import {
  correctionCompleted, groupWorkbookCorrections, personalWorkbookCorrections, readableCorrectionItems,
} from './workbook-correction.ts';
import { isWorkbookUnavailable } from './workbook-read-helpers.ts';
import {
  workbookAttempt, workbookAttemptType, workbookPaper, workbookPaperType, workbookRubricAssessment,
  workbookRubricAssessmentType, WorkbookSourceMismatch, type WorkbookPaper, type WorkbookRubricAssessmentView,
} from './workbook-values.ts';

const todayModes = ['any', 'one-hand', 'voice'] as const;
const isInlineStandalonePaper = (paper: WorkbookPaper) =>
  !paper.assessmentRelease && !paper.questions.some(q => q.sourceQuestionRef);

export function todayCalendar(settings: {
  mode?: string | null; timeZone?: string | null; lastOpenedAt?: string | null;
}, now: string) {
  const mode = parseEnum(settings.mode ?? 'any', todayModes, () => new Error('学习模式无效。'));
  const timeZone = settings.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'Asia/Shanghai';
  const clock = new Intl.DateTimeFormat('en-CA', { timeZone, dateStyle: 'short' });
  const previous = settings.lastOpenedAt;
  const parsed = previous ? tryOr(() => new Date(previous).toISOString()) : undefined;
  const lastOpenedAt = parsed && Date.parse(parsed) > Date.parse(now) ? now : parsed;
  return { mode, timeZone, now, ...(lastOpenedAt ? { lastOpenedAt } : {}), dayOf: (at: string) => clock.format(new Date(at)) };
}

export const factSubmittedAt = (value: unknown): string | undefined => {
  const raw = optionalRecord(value)?.submittedAt;
  return typeof raw === 'string' ? tryOr(() => new Date(raw).toISOString()) : undefined;
};

export function todayCompletion(fact: FactSnapshot, today: string, dayOf: (at: string) => string) {
  if (fact.type === workbookAttemptType) {
    const attempt = workbookAttempt(fact.value);
    return dayOf(attempt.submittedAt) === today ? `${attempt.paperId}/${attempt.paper.savedAt}` : null;
  }
  const record = studyRecordFact(fact.value);
  return record.offlinePack && record.submittedAt && dayOf(record.submittedAt) === today
    ? `${record.offlinePack.id}@${record.offlinePack.rev}`
    : null;
}

export function todayPaper(
  fact: FactSnapshot, completed: ReadonlySet<string | null>, day: string, visibleIntakePapers?: ReadonlySet<string>,
) {
  const paper = workbookPaper(fact.value);
  if (!isInlineStandalonePaper(paper) || (paper.materialId && !visibleIntakePapers?.has(fact.ref.id))) return;
  const { id, rev } = fact.ref;
  return {
    id: `${id}@${rev}`,
    title: paper.title,
    topic: paper.title,
    kind: 'review' as const,
    minutes: Math.min(1440, paper.questions.length * 3),
    durationBasis: '按每题约 3 分钟估算。',
    input: 'write' as const,
    open: { kind: 'activity' as const, id, rev },
    reason: paper.materialId ? '这份拍卷回练已经保存，可以直接作答。' : '这份自编练习已经保存，可以直接作答。',
    evidence: [`${id}@${rev}`],
    delayImpact: '推迟后，这份练习的本次作答结果仍未知。',
    ...(completed.has(`${id}/${paper.savedAt}`) ? { state: 'completed' as const, date: day } : {}),
  };
}

export async function visibleIntakeRepractice(facts: readonly FactSnapshot[], read: ReadContext) {
  const [materials, intakes, papers] = [new Set<string>(), new Set<string>(), new Set<string>()];
  for (const fact of facts) {
    if (!allowsPurpose(fact.purpose, 'teaching')) continue;
    if (fact.type === materialType) materials.add(fact.ref.id);
    else if (fact.type === intakeFactType && intakeDocument(fact.value).extraction.drafts?.questions.length) {
      intakes.add(intakeDocument(fact.value).materialId);
    }
  }
  for (const fact of facts) {
    if (fact.type !== workbookPaperType) continue;
    const paper = workbookPaper(fact.value);
    if (!paper.materialId || !materials.has(paper.materialId) || !intakes.has(paper.materialId) || !isInlineStandalonePaper(paper)) continue;
    const available = await readable(() => readFrozenWorkbookBank(read, paper).then(() => true)).catch(error => {
      if (error instanceof WorkbookSourceMismatch) return false;
      throw error;
    });
    if (available) papers.add(fact.ref.id);
  }
  return papers;
}

type PendingCorrectionItem = {
  itemId: string; outcome: 'correct' | 'incorrect' | 'partial'; source: 'attempt' | 'rubric' | 'formal';
  corrected: boolean; evidenceRef: string;
  unavailable?: true;
};
export type FreshMaterialSource = {
  readonly id: string; readonly rev: number; readonly title: string; readonly savedAt: string;
  readonly hasDerivedActivity: boolean; readonly questionCount?: number; readonly redPenErrorCount?: number;
  readonly correction?: { numbers: string; intakeRef: string };
};

export async function collectPendingCorrectionSources(
  tx: ReadTransaction,
  facts: readonly FactSnapshot[],
  settledRubrics: ReadonlyMap<string, readonly WorkbookRubricAssessmentView[]>,
  read: ReadContext,
  held?: ReadonlySet<string>,
  suppressedErrorKeys?: ReadonlySet<string>,
  suppressedConceptIds?: ReadonlySet<string>,
  appealsByAttempt?: ReadonlyMap<FactSnapshot, WorkbookAppealGrades>,
  refusedConcepts?: ReadonlySet<string>,
  formalResults?: ReadonlyMap<FactSnapshot, AssessmentResult>,
) {
  const papers = new Map<string, FactSnapshot>();
  const [attempts, rubrics] = [[] as FactSnapshot[], [] as FactSnapshot[]];
  const corrections: SavedCorrection[] = [];
  for (const fact of facts) {
    if (held?.has(fact.ref.id)) continue;
    if (fact.type === workbookPaperType) papers.set(fact.ref.id, fact);
    else if (fact.type === workbookAttemptType) attempts.push(fact);
    else if (fact.type === workbookRubricAssessmentType) rubrics.push(fact);
    else if (fact.type === workbookCorrectionType) corrections.push({ ...workbookCorrection(fact.value), id: fact.ref.id });
  }
  const byAttempt = groupWorkbookCorrections(corrections);
  const sources = withWorkbookWorkspaceBasis(read);
  const rows: {
    paperId: string; paperRev: number; attemptId: string; attemptRev: number;
    title: string; submittedAt: string; items: readonly PendingCorrectionItem[]; sourceIds: readonly string[];
  }[] = [];
  for (const attemptFact of attempts) {
    const attempt = workbookAttempt(attemptFact.value);
    const paper = papers.get(attempt.paperId);
    if (!paper) continue;
    const current = workbookPaper(paper.value);
    const concepts = new Map<string, string[]>();
    if (held?.size || suppressedErrorKeys?.size || suppressedConceptIds?.size) {
      for (const question of [...attempt.paper.questions, ...current.questions]) {
        if (!question.conceptIds?.length) continue;
        const ids = concepts.get(question.id) ?? [];
        concepts.set(question.id, [...new Set([...ids, ...question.conceptIds])]);
      }
    }
    const sourceIds = new Set<string>([paper.ref.id, attemptFact.ref.id]);
    const answered = new Set(attempt.feedback.filter(f => f.answer !== null || f.result !== 'unanswered').map(f => f.questionId));
    const available = new Set<string>();
    const corrected = new Set<string>();
    const saved = byAttempt.get(attemptFact.ref.id);
    const mount = await historicalWorkbookMount(tx, paper.ref.id, attemptFact, read, isWorkbookUnavailable);
    if (mount) {
      const prior = saved ? await personalWorkbookCorrections(tx, attemptFact, paper.ref.id, [...answered], saved) : [];
      const latest = new Map(prior.map(row => [row.itemId, row]));
      const release = attempt.paper.assessmentRelease;
      // Only a binding on the verified frozen revision can exclude an item. Never restore an appealed grade.
      const verified = release?.releaseRef.id === mount.paper.id && (release.releaseRef.rev === mount.paper.rev ||
        (release.releaseRef.rev < mount.paper.rev &&
          await revisionsOnlyChangeGrants(tx, mount.paper.id, release.releaseRef.rev, mount.paper.rev)));
      const exclusions = new Set(verified
        ? release.items.filter(item => item.criteria.some(c => c.kcLinks?.some(k => refusedConcepts?.has(k.kcId))))
          .map(item => item.itemId) : []);
      for (const id of await readableCorrectionItems(sources, attempt, answered)) {
        const question = attempt.paper.questions.find(q => q.id === id)!;
        const source = question.sourceQuestionRef;
        const photos = attempt.questionAttachments?.[id] ?? [];
        if (exclusions.has(id) || (source && held?.has(source.id)) || photos.some(p => held?.has(p.originalId)) ||
            (attempt.paper.materialId && held?.has(attempt.paper.materialId))) continue;
        const verify = () => readFrozenWorkbookBank(read, { ...attempt.paper, questions: [question] }, undefined, tx);
        if (!await catchUnavailable(() => verify().then(() => true), isWorkbookUnavailable)) continue;
        available.add(id);
        const row = latest.get(id);
        if (row) sourceIds.add(row.id);
        if (row && correctionCompleted(row)) corrected.add(id);
        if (source) sourceIds.add(source.id);
        for (const photo of photos) sourceIds.add(photo.originalId);
      }
    }
    const items: PendingCorrectionItem[] = [];
    const seen = new Set<string>();
    const recordItem = (itemId: string, outcome: string, source: PendingCorrectionItem['source'], ref: { id: string; rev: number }) => {
      if (!answered.has(itemId)) return;
      const evidenceRef = `${ref.id}@${ref.rev}`;
      const key = JSON.stringify([itemId, evidenceRef]);
      if ((outcome !== 'correct' && outcome !== 'incorrect' && outcome !== 'partial') || seen.has(key)) return;
      seen.add(key);
      const ids = concepts.get(itemId);
      if (held?.size && ids?.some(id => held.has(id))) available.delete(itemId);
      if (suppressedErrorKeys?.size || suppressedConceptIds?.size) {
        const error = `${attemptFact.ref.id}:${itemId}`;
        // 暂缓某个概念的错因贡献时，同题其他概念仍可参与订正。
        if (suppressedErrorKeys?.has(error) ||
            (ids?.length && ids.every(id => suppressedConceptIds?.has(id) || suppressedErrorKeys?.has(`${id}:${error}`))))
          available.delete(itemId);
      }
      if (available.has(itemId)) sourceIds.add(ref.id);
      // Keep the latest attempt in ordering even if it cannot be opened for correction.
      items.push({ itemId, outcome, source, evidenceRef, corrected: corrected.has(itemId),
        ...(!available.has(itemId) && { unavailable: true as const }) });
    };
    const appeals = appealsByAttempt?.get(attemptFact)
      ?? await readWorkbookAppealGrades(read, attempt.paperId, attemptFact.ref, attempt.paper.questions);
    for (const [itemId, grade] of appeals) recordItem(itemId, grade.verdict, 'rubric', grade.ref);
    const formal = formalResults?.get(attemptFact);
    for (const item of attempt.paper.assessmentRelease?.items ?? []) {
      if (appeals.has(item.itemId) || !formal) continue;
      const score = scoreReleaseItem(item.criteria, formal.outcomes, item.itemId);
      if (score) recordItem(item.itemId, score.earned === score.maximum ? 'correct' : score.earned > 0 ? 'partial' : 'incorrect',
        'formal', attemptFact.ref);
    }
    for (const fb of attempt.feedback) {
      if (!appeals.has(fb.questionId) && fb.answer !== null) {
        recordItem(fb.questionId, fb.result, 'attempt', attemptFact.ref);
      }
    }
    for (const rubricFact of rubrics) {
      const grade = workbookRubricAssessment(rubricFact.value);
      if (!appeals.has(grade.questionId) && grade.attemptId === attemptFact.ref.id && grade.paperId === attempt.paperId) {
        recordItem(grade.questionId, grade.verdict, 'rubric', rubricFact.ref);
      }
    }
    for (const grade of settledRubrics?.get(attemptFact.ref.id) ?? []) {
      if (!appeals.has(grade.questionId) && grade.paperId === attempt.paperId) {
        recordItem(grade.questionId, grade.verdict, 'rubric', { id: grade.id, rev: 1 });
      }
    }
    if (!items.length) continue;
    rows.push({
      paperId: paper.ref.id, paperRev: paper.ref.rev, attemptId: attemptFact.ref.id, attemptRev: attemptFact.ref.rev,
      title: current.title, submittedAt: attempt.submittedAt, items, sourceIds: [...sourceIds],
    });
  }
  return rows;
}

export function collectFreshMaterialSources(
  facts: readonly FactSnapshot[], confirmedCorrectDrafts?: ReadonlyMap<string, ReadonlySet<string>>,
): FreshMaterialSource[] {
  const sources = new Map<string, Omit<FreshMaterialSource, 'hasDerivedActivity'>>();
  const [derived, blocked] = [new Set<string>(), new Set<string>()];
  const intakes = new Map<string, ReturnType<typeof extractIntakeFreshMaterialHints>>();
  for (const fact of facts) {
    if (fact.type === materialType) {
      const material = textMaterial(fact.value);
      if (material.savedAt !== undefined) {
        sources.set(fact.ref.id, { id: fact.ref.id, rev: fact.ref.rev, title: material.title, savedAt: material.savedAt });
      }
    } else if (fact.type === intakeFactType) {
      const doc = intakeDocument(fact.value);
      if (!allowsPurpose(fact.purpose, 'teaching')) blocked.add(doc.materialId);
      const ref = `${fact.ref.id}@${fact.ref.rev}`;
      intakes.set(doc.materialId, extractIntakeFreshMaterialHints(doc, confirmedCorrectDrafts?.get(ref), ref));
    } else if (fact.type === workbookPaperType) {
      const paper = workbookPaper(fact.value);
      if (paper.materialId !== null) derived.add(paper.materialId);
      paper.questions.forEach(q => { if (q.sourceQuestionRef?.id !== undefined) derived.add(q.sourceQuestionRef.id); });
    } else if (fact.type === studyTurnType) {
      const turn = studyTurn(fact.value);
      if (turn.attachment !== undefined) derived.add(turn.attachment.id);
      if (turn.currentObject !== undefined) derived.add(turn.currentObject.id);
    }
  }
  return [...sources]
    .filter(([id]) => !blocked.has(id))
    .map(([id, source]) => ({ ...source, ...intakes.get(id), hasDerivedActivity: derived.has(id) }));
}

const reviewNumbers = (items: readonly { number: string }[]) =>
  `第 ${items.slice(0, 5).map(i => i.number).join('、')}${items.length > 5 ? ' 等题' : ' 题'}`;

function capturedReviewCandidate(
  material: FactSnapshot, intake: CapturedPaperGrades['intake'],
  wrong: CapturedPaperGrades['items'], unchecked: readonly { number: string }[],
) {
  const { title } = textMaterial(material.value);
  const count = wrong.length + unchecked.length;
  return {
    id: `captured-review:${material.ref.id}@${intake.rev}`,
    title: `回练《${title}》的 ${count} 道${unchecked.length ? '待复盘题' : '核验错题'}`,
    topic: title,
    kind: 'review' as const,
    input: 'write' as const,
    minutes: Math.min(15, 3 * count),
    open: { kind: 'material' as const, id: material.ref.id, rev: material.ref.rev },
    durationBasis: '按每题约 3 分钟估算。',
    reason: `${wrong.length ? `${reviewNumbers(wrong)}核验判错。` : ''}${unchecked.length ? `${reviewNumbers(unchecked)}有原卷红笔标记，待核对。` : ''}`,
    evidence: [`${intake.id}@${intake.rev}`, ...new Set(wrong.map(item => `${item.question.id}@${item.question.rev}`))],
    delayImpact: '回练后可以核对这类题是否已经做会。',
  };
}

export async function capturedPaperPlanning(
  facts: readonly FactSnapshot[], read: ReadContext, held?: ReadonlySet<string>, neighbors?: FlowGraphSnapshot['neighborsById'],
) {
  const materials = new Map(facts.filter(f => f.type === materialType).map(f => [f.ref.id, f]));
  const confirmedCorrectDrafts = new Map<string, Set<string>>();
  const pending: ReturnType<typeof capturedReviewCandidate>[] = [];
  const excludedFromFresh = new Set<string>();
  const isHeld = (id: string) => {
    if (!held?.size) return false;
    if (held.has(id)) return true;
    const links = neighbors?.get(id)?.filter(e => e.direction === 'out' && e.relation === 'targets_concept');
    return !!links?.length && links.every(e => held.has(e.targetId));
  };
  for (const fact of facts) {
    if (fact.type !== intakeFactType || !allowsPurpose(fact.purpose, 'teaching')) continue;
    const source = intakeDocument(fact.value);
    const material = materials.get(source.materialId);
    if (!material) continue;
    if (isHeld(fact.ref.id) || isHeld(material.ref.id)) {
      excludedFromFresh.add(material.ref.id);
      continue;
    }
    const questions = source.extraction.drafts?.questions;
    if (!questions?.length) continue;
    const hidden = new Set<string>();
    if (held?.size) {
      for (const { draftId } of questions) {
        if (isHeld(await intakeQuestionId(material.ref.id, draftId))) hidden.add(draftId);
      }
      if (hidden.size === questions.length) {
        excludedFromFresh.add(material.ref.id);
        continue;
      }
    }
    const grades = await readCapturedPaperGrades(read, fact.ref.id);
    if (!grades.items.length || grades.intake.rev !== fact.ref.rev || grades.intake.id !== fact.ref.id) continue;
    const checked = new Set(grades.items.map(i => i.draftId));
    const correct = grades.items.filter(i => i.verdict === 'correct').map(i => i.draftId);
    confirmedCorrectDrafts.set(`${fact.ref.id}@${fact.ref.rev}`, new Set(correct));
    const wrong = grades.items.filter(i => i.verdict === 'incorrect');
    const unchecked = projectIntakeQuestionCards(source).filter(card => card.isRedPenError && !checked.has(card.draftId));
    if (!wrong.length && !unchecked.length) continue;
    excludedFromFresh.add(material.ref.id);
    const visible = (item: { draftId: string }) => !hidden.has(item.draftId);
    const errors = wrong.filter(visible), marks = unchecked.filter(visible);
    if (errors.length || marks.length) {
      pending.push(capturedReviewCandidate(material, grades.intake, errors, marks));
    }
  }
  const freshSources = collectFreshMaterialSources(facts, confirmedCorrectDrafts)
    .filter(s => !excludedFromFresh.has(s.id) && !isHeld(s.id));
  return { pending, freshSources };
}
