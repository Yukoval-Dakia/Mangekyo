import type { FactId, ReadContext, ReadTransaction } from '@mangekyo/kernel';
import { catalogRead, prepareMemorizeCompletion, prepareStudyMark, prepareStudyWithdraw, readMemorizeOccurrence } from '../../../modules/learner/memorize-read.ts';
import { collectSingleConceptFaultWitnesses, type FlowGraphSnapshot, type SingleConceptFaultWitness } from '../../../modules/learner/views/record-flow.ts';
import type { AnswerReader } from '../../../modules/learner/study-mark-read.ts';
import { openStudyMarkForWrite, StudyMarkUnavailable, type StudyReaders } from '../../../modules/learner/study-mark.ts';
import { recordVocabEncounterCommand, vocabEncounterId, vocabEncounterInput } from '../../../modules/learner/views/vocab-encounter.ts';
import { arr, rec, str, ULID_RE } from '../../../modules/learner/views/mastery.ts';

export type MemorizeFail = (status: number, message: string) => Error;

export const memorizeUlid = (value: unknown, fail: MemorizeFail, message: string): string => {
  if (typeof value !== 'string' || !ULID_RE.test(value)) throw fail(400, message);
  return value;
};

function requestId(value: unknown, fail: MemorizeFail): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 64 || /[\u0000-\u001f\u007f]/.test(value)) throw fail(400, '请求编号无效。');
  return value;
}

export function memorizeWriteError(error: unknown, fail: MemorizeFail): never {
  if (error instanceof StudyMarkUnavailable) throw fail(error.status, error.message);
  throw error;
}

export function prepareMarkPlan(input: Record<string, unknown>, fail: MemorizeFail) {
  const key = requestId(input.requestId, fail);
  if ('withdrawn' in input) throw fail(400, '标词记录无效。');
  try { return { ...prepareStudyMark(input), requestId: key }; }
  catch (error) { throw fail(400, error instanceof Error ? error.message : '标词记录无效。'); }
}

export function prepareWithdrawPlan(input: Record<string, unknown>, fail: MemorizeFail) {
  return { ...prepareStudyWithdraw(memorizeUlid(input.id, fail, '标词记录无效。')), requestId: requestId(input.requestId, fail) };
}

export async function prepareCompletePlan(tx: ReadTransaction, readers: StudyReaders, progressRead: ReadContext, answer: AnswerReader, input: Record<string, unknown>, fail: MemorizeFail) {
  const key = requestId(input.requestId, fail);
  const { kind, day } = input;
  if ((kind !== 'personal' && kind !== 'catalog') || typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
      !Number.isFinite(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day) {
    throw fail(400, '回看记录无效。');
  }
  let completion: { readonly kind: 'catalog' | 'personal'; readonly id: string; readonly day: string; readonly entryId?: string };
  if (kind === 'catalog') {
    try {
      const entry = catalogRead({ catalogId: input.id, entryId: input.entryId, day });
      completion = { kind, id: entry.catalogId, entryId: entry.entryId, day };
    } catch { throw fail(404, '这个词条不在内置词书里。'); }
  } else {
    completion = { kind, id: memorizeUlid(input.id, fail, '标词记录无效。'), day };
  }
  const plan = await prepareMemorizeCompletion(tx, readers, progressRead, answer, completion);
  if (plan === null) throw fail(404, '这条原句当前无法回看。');
  return plan && { ...plan, requestId: key };
}

export async function memorizeMarkReceipt(receipt: { wrote: readonly { id: FactId; rev: number }[] }, read: ReadContext, planId: FactId) {
  const written = receipt.wrote[0];
  if (written) return { id: written.id, rev: written.rev };
  const { current } = await openStudyMarkForWrite(read, planId);
  if (!current) throw new Error('找不到标词回执。');
  return { id: current.ref.id, rev: current.ref.rev };
}

export async function memorizeCard(tx: ReadTransaction, readers: StudyReaders, answer: AnswerReader, id: string, fail: MemorizeFail) {
  const found = await readMemorizeOccurrence(tx, readers, answer, id);
  if (!found) throw fail(404, '这处原句当前无法回看。');
  return found;
}

export function memorizeDay(todaySettings: (p: URLSearchParams, now: string) => { dayOf: (now: string) => string }, params: URLSearchParams, fail: MemorizeFail): string {
  const now = new Date().toISOString();
  try { return todaySettings(params, now).dayOf(now); }
  catch (error) { if (error instanceof RangeError) throw fail(400, '时区无效。'); throw error; }
}

export function memorizeLimit(value: string | null, fallback: number, fail: MemorizeFail) {
  if (value === null) return fallback;
  const limit = Number(value);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw fail(400, '队列数量无效。');
  return limit;
}

export function prepareVocabEncounterPlan(input: Record<string, unknown>, fail: MemorizeFail) {
  const requestIdValue = requestId(input.requestId, fail);
  try {
    const encounter = vocabEncounterInput({ ...input, requestKey: requestIdValue, createdAt: new Date().toISOString() });
    return { type: recordVocabEncounterCommand, id: vocabEncounterId(encounter.requestKey), input: encounter, requestId: requestIdValue };
  } catch (error) {
    throw fail(400, error instanceof Error ? error.message : '记忆记录无效。');
  }
}

/** Extract uncorrected single-KC mistake witnesses, concept titles and attempt->paper map for memorize drip. */
export function extractMemorizeFlowContext(snap: FlowGraphSnapshot): {
  readonly faultWitnesses: readonly SingleConceptFaultWitness[];
  readonly conceptTitles: ReadonlyMap<string, string>;
  readonly attemptPaperIds: ReadonlyMap<string, string>;
} {
  const conceptTitles = new Map<string, string>();
  const attemptPaperIds = new Map<string, string>();
  const latestByPaperItem = new Map<string, { attemptId: string; itemId: string; submittedAt: string; pending: boolean }>();
  for (const [id, fact] of snap.factsById) {
    const data = rec(fact.data);
    const title = str(data.title) || str(data.name);
    if (title) conceptTitles.set(id, title);
    if (fact.type !== 'activity.workbookAttempt') continue;
    const paperId = str(data.paperId);
    if (paperId) attemptPaperIds.set(id, paperId);
    const submittedAt = typeof data.submittedAt === 'string' ? data.submittedAt : '';
    for (const raw of arr(data.feedback)) {
      const fb = rec(raw);
      const itemId = typeof fb.questionId === 'string' ? fb.questionId : '';
      const result = typeof fb.result === 'string' ? fb.result : '';
      if (!itemId || !result) continue;
      const slotKey = `${paperId || id}:${itemId}`;
      const prev = latestByPaperItem.get(slotKey);
      if (!prev || submittedAt >= prev.submittedAt) {
        latestByPaperItem.set(slotKey, { attemptId: id, itemId, submittedAt, pending: result === 'incorrect' || result === 'partial' });
      }
    }
  }
  const pendingByAttempt = new Map<string, Set<string>>();
  for (const entry of latestByPaperItem.values()) {
    if (!entry.pending) continue;
    const set = pendingByAttempt.get(entry.attemptId) ?? new Set<string>();
    set.add(entry.itemId);
    pendingByAttempt.set(entry.attemptId, set);
  }
  const faultWitnesses = [...collectSingleConceptFaultWitnesses(snap, pendingByAttempt)].sort((a, b) => b.occurredAt.localeCompare(a.occurredAt));
  return { faultWitnesses, conceptTitles, attemptPaperIds };
}
