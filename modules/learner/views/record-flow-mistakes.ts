import { arr, clip, formatErrorStageLabel, rec, str } from './mastery.ts';
import type { FlowGraphSnapshot, RawFlowFact, RecordFlowAttempt, RecordFlowMisconception } from './record-flow.ts';

export function recordFlowAttemptQuestions(attempt: unknown, currentPaper: unknown) {
  const byItem = new Map<string, Record<string, unknown>>();
  const focusIds = rec(attempt).focusIds;
  for (const paper of [rec(currentPaper), rec(rec(attempt).paper)]) {
    for (const raw of arr(paper.questions)) {
      const q = rec(raw);
      const id = str(q.id);
      if (id && (!Array.isArray(focusIds) || focusIds.includes(id))) byItem.set(id, q);
    }
  }
  return byItem;
}

export function* attemptItems(data: Record<string, unknown>, paper?: unknown) {
  const questions = recordFlowAttemptQuestions(data, paper);
  const focusIds = data.focusIds;
  for (const raw of arr(data.feedback)) {
    const feedback = rec(raw);
    const itemId = str(feedback.questionId);
    if (itemId && (!Array.isArray(focusIds) || focusIds.includes(itemId))) {
      yield { itemId, feedback, question: questions.get(itemId) };
    }
  }
}

export type AttemptItem = {
  attempt: RecordFlowAttempt;
  questionKey: string;
  time: number;
  unassisted: boolean;
  fullyCorrect: boolean;
};

export function unassistedForReview(
  snap: FlowGraphSnapshot, key: string, conceptId: string | undefined, rawHelp: unknown,
) {
  if (!snap.workbookEvidence) return rawHelp === 'independent';
  const witness = snap.workbookEvidence.get(key);
  if (!witness) return snap.unassistedRetries?.has(key) === true;
  return witness.helpLevel === 'independent' && (!conceptId || witness.concepts.has(conceptId));
}

export function summarizeAttempts(items: AttemptItem[]) {
  const recent = items.sort((a, b) => b.time - a.time || b.attempt.attemptId.localeCompare(a.attempt.attemptId)).slice(0, 20);
  const passedAt = new Map<string, number>();
  const unresolved: RecordFlowAttempt[] = [];
  let corrected = false;
  let stillIncorrect = false;
  for (const { attempt, questionKey, time, unassisted, fullyCorrect } of recent) {
    // Only strictly later submissions count. A later relapse stays open even after an earlier success.
    if (unassisted && fullyCorrect && time > 0 && !passedAt.has(questionKey)) passedAt.set(questionKey, time);
    if (attempt.verdict === 'correct') continue;
    const wrong = attempt.verdict === 'incorrect' || attempt.verdict === 'partial';
    if (time > 0 && (passedAt.get(questionKey) ?? 0) > time) {
      if (wrong) corrected = true;
      continue;
    }
    if (unassisted && wrong) stillIncorrect = true;
    unresolved.push(attempt);
  }
  return { attempts: recent.map(row => row.attempt), unresolved, corrected: corrected && !stillIncorrect };
}

export const attemptHref = (paperId: string, attemptId: string, itemId: string) =>
  paperId ? `/papers/${paperId}?${new URLSearchParams({ attempt: attemptId, ...(itemId && { item: itemId }) })}`
    : `/materials/records/${attemptId}`;

export function mistakeSummary(attempt: RecordFlowAttempt, snap: FlowGraphSnapshot, label?: string | null) {
  const submitted = rec(rec(snap.factsById.get(attempt.attemptId)?.data).paper);
  const questions = submitted.questions ?? rec(snap.factsById.get(attempt.paperId)?.data).questions;
  const index = arr(questions).findIndex(question => str(rec(question).id) === attempt.itemId);
  const position = index < 0 ? '' : `第 ${index + 1} 题`;
  const detail = label ? `你在${label}这一步卡住了。` : '有些地方没做对，可以再看看原题。';
  return `做「${attempt.paperTitle}」${position}时，${detail}`;
}

function assertionEvidence(evidence: unknown, snap: FlowGraphSnapshot, coveredAttemptItems: Set<string>) {
  let supportCount = 0;
  let contradictCount = 0;
  let evidenceHref: string | undefined;
  let errorStage: string | undefined;
  for (const raw of arr(evidence)) {
    const ev = rec(raw);
    const direction = str(ev.direction);
    if (direction === 'support') supportCount += 1;
    else if (direction === 'contradict') contradictCount += 1;
    const id = str(ev.id);
    const itemId = str(ev.itemId);
    if (!id || !itemId) continue;
    const key = `${id}:${itemId}`;
    coveredAttemptItems.add(key);
    errorStage ??= snap.assessmentsByKey.get(key)?.errorStage;
    evidenceHref ??= attemptHref(str(rec(snap.factsById.get(id)?.data).paperId), id, itemId);
  }
  const status = supportCount > contradictCount ? 'active' : contradictCount > 0 ? 'contested' : 'needs_review';
  return { ...(errorStage ? { errorStage } : {}), status, supportCount, contradictCount, ...(evidenceHref ? { evidenceHref } : {}) };
}

export function collectMisconceptions(
  assertions: Iterable<RawFlowFact>, attempts: readonly RecordFlowAttempt[], snap: FlowGraphSnapshot, targetId?: string,
): RecordFlowMisconception[] {
  const out: RecordFlowMisconception[] = [];
  const seenAssertions = new Set<string>();
  const coveredAttemptItems = new Set<string>();
  for (const fact of assertions) {
    if (seenAssertions.has(fact.id)) continue;
    seenAssertions.add(fact.id);
    const data = rec(fact.data);
    const summary = clip(str(data.text), 200);
    if (summary) out.push({ id: fact.id, summary, ...assertionEvidence(data.evidence, snap, coveredAttemptItems) });
  }
  for (const attempt of attempts) {
    if (out.length >= 12) break;
    const key = `${attempt.attemptId}:${attempt.itemId}`;
    const suppressed = snap.suppressedErrorKeys;
    if (!attempt.errorStage || attempt.verdict === 'correct' || coveredAttemptItems.has(key)
      || suppressed?.has(key) || (targetId && suppressed?.has(`${targetId}:${key}`))) continue;
    const label = formatErrorStageLabel(attempt.errorStage);
    if (label === null) continue;
    coveredAttemptItems.add(key);
    out.push({
      id: `error:${key}`, summary: mistakeSummary(attempt, snap, label),
      errorStage: attempt.errorStage, status: 'observed', supportCount: 1, contradictCount: 0, evidenceHref: attempt.href,
    });
  }
  return out.slice(0, 12);
}
