import {
  createCommandReadContext, factId, isFactUnavailable, listFactIds, listFactsStatus, listLiveFactRows,
  listRevisionProvenance, readCurrentFactValues, readFactCommandBirth, readFactOrigin, revisionsOnlyChangeGrants,
  snapshotFactReaders, type FactId, type FactRef, type FactSnapshot, type LiveFactRow, type ReadContext, type Revision, type Tick,
} from '@mangekyo/kernel';
import { activityHelpProcess, controlledWorkbookHelp, projectMountedHelpProcess } from './evidence.ts';
import type { AdmittedHelpEvent } from './help-exposure.ts';
import { helpAppliesTo, helpExposure, helpExposureType, recordHelpExposureCommand, type HelpPresentation, type HelpRef, type HelpTarget } from './help-exposure-values.ts';
import { issuePosttestCommand, posttestIssuanceType, posttestSubmissionType, retentionPaperType } from './retention-posttest.ts';
import { releasePracticeFeedbackCommand } from './practice-custody-values.ts';
import {
  allowsPurpose, asReadTx, asRecords, asText, catchUnavailable, denialReasonOf, isPositiveRevision, memoAsync,
  openFactOrNull, optionalRecord, pushToMap, recordAt, sameJsonValue, tryFactId,
} from './validation.ts';
import { recordWorkbookPresentationCommand, workbookPresentationType } from './workbook-presentation-values.ts';
import {
  saveWorkbookPaperCommand, submitWorkbookAttemptCommand, workbookAttemptType, workbookPaperType,
  type WorkbookQuestion, type WorkbookSourceQuestionRef,
} from './workbook-values.ts';
import { birthOf, readBirths, readRevisionData } from './revision-data.ts';
import { readActivitySubmissionBirth, type ActivityEvidenceReadScope } from './submission-birth.ts';

export { readActivitySubmissionBirth, type ActivityEvidenceReadScope };
export { readRevisionData } from './revision-data.ts';

type SnapshotReader = ReturnType<ReturnType<typeof snapshotFactReaders>>;
export type ActivityFactReader = Pick<SnapshotReader, 'fact'> & Partial<Pick<SnapshotReader, 'preloadFollowing'>>;
export type WorkbookHistoryTarget = { paper: HelpRef; itemId: string };
export type WorkbookItemHelpProcess = ReturnType<typeof activityHelpProcess>;
export type Rev1FactRow = {
  readonly id: FactId; readonly type: string; readonly tick: Tick; readonly author: string;
  readonly data: unknown; readonly currentData: unknown; readonly currentRev: number;
};

const rev1 = 1 as Revision;
const hasItem = (list: unknown, item: string) => Array.isArray(list) && list.includes(item);
const hasFeedbackFor = (data: Record<string, unknown>, itemId: string) =>
  asRecords(data.feedback).some(b => b.questionId === itemId && b.result !== 'unanswered');

export function jsonContains(target: unknown, needle: unknown): boolean {
  if (needle === null || typeof needle !== 'object') return target === needle;
  if (Array.isArray(needle)) return Array.isArray(target) && needle.every(item => target.some(t => jsonContains(t, item)));
  if (target === null || typeof target !== 'object' || Array.isArray(target)) return false;
  return Object.entries(needle).every(([k, v]) => Object.hasOwn(target, k) && jsonContains((target as Record<string, unknown>)[k], v));
}

// 状态与当前值分开取。缺失当前值的事实仍参与封闭检查与历史版本核对。
export async function readActivityFactHeads(tx: ActivityEvidenceReadScope, ids: readonly FactId[]) {
  const read = asReadTx(tx);
  const [statuses, values] = await Promise.all([listFactsStatus(read, ids), readCurrentFactValues(read, ids)]);
  const byId = new Map(values.map(row => [row.id, row.value]));
  return new Map(statuses.map(row => [row.id, { ...row, currentData: byId.get(row.id) }]));
}

export async function readRev1Facts(tx: ActivityEvidenceReadScope, types: readonly string[]): Promise<Rev1FactRow[]> {
  return readOrigins(tx, await listFactIds(asReadTx(tx), { types, includeRetracted: true }));
}

async function readOrigins(tx: ActivityEvidenceReadScope, ids: readonly FactId[]): Promise<Rev1FactRow[]> {
  const readTx = asReadTx(tx);
  if (!ids.length) return [];
  const [heads, origins] = await Promise.all([
    readActivityFactHeads(tx, ids), listRevisionProvenance(readTx, ids.map(id => ({ id, rev: rev1 }))),
  ]);
  const originById = new Map(origins.map(o => [o.id, o]));
  const rows: Rev1FactRow[] = [];
  for (const id of ids) {
    const head = heads.get(id);
    const origin = originById.get(id);
    if (!head || !origin) continue;
    const { type, currentRev, retractedRev, currentData } = head;
    const data = await readRevisionData(readTx, id, rev1, currentRev, retractedRev, currentData);
    if (data != null) rows.push({ id, author: origin.author, tick: origin.tick, type, data, currentData, currentRev });
  }
  return rows;
}

export const throughTick = (tick: Tick) => String(BigInt(tick) + 1n) as Tick;
export const factBirthTick = async (tx: ActivityEvidenceReadScope, id: FactId) => (await readFactOrigin(asReadTx(tx), id))?.tick;

export async function verifiedWorkbookBirth(tx: ActivityEvidenceReadScope, submission: FactSnapshot, submittedAt: string) {
  if (submission.type !== workbookAttemptType && submission.type !== posttestSubmissionType) return;
  const birth = await readActivitySubmissionBirth(tx, submission.ref, submission.type);
  return birth?.unchanged && birth.submittedAt === submittedAt ? birth : undefined;
}

export async function licensedQuestionCopy(tx: ActivityEvidenceReadScope, source: WorkbookSourceQuestionRef, purpose: string) {
  const readTx = asReadTx(tx);
  const read = createCommandReadContext(readTx, purpose);
  const id = factId(source.id);
  const current = await openFactOrNull(read, id, { mode: 'following' });
  if (!current || !current.purpose.includes(purpose) || current.ref.rev <= source.rev) return source;
  try {
    await read.fact(id, { mode: 'pinned', rev: source.rev });
    return source;
  } catch (error) {
    if (denialReasonOf(error) !== 'purpose') return source;
  }
  return await revisionsOnlyChangeGrants(readTx, id, source.rev, current.ref.rev) ? { ...source, rev: current.ref.rev } : source;
}

export async function frozenWorkbookRevision(tx: ActivityEvidenceReadScope, id: FactId, cutoff: Tick, releaseRevision: Revision | null) {
  const readTx = asReadTx(tx);
  const [status] = await listFactsStatus(readTx, [id]);
  if (!status) return undefined;
  const limit = BigInt(cutoff);
  for (let rev = releaseRevision ?? status.currentRev; rev >= (releaseRevision ?? 1); rev--) {
    const r = rev as Revision;
    const origin = await readFactOrigin(readTx, id, r);
    if (!origin || BigInt(origin.tick) >= limit) continue;
    if (rev === 1 || await readRevisionData(readTx, id, r, status.currentRev, status.retractedRev) != null) return { rev: r };
  }
  return undefined;
}

type HelpQuery = {
  activities: readonly FactId[]; cutoff: Tick; mode: 'pinned' | 'following'; issuance?: HelpRef; includeOpens?: boolean;
};
type AdmitHelp = (fact: FactSnapshot, event: HelpPresentation) => Promise<boolean>;

export async function readActivityHelpEvents(
  tx: ActivityEvidenceReadScope, read: ActivityFactReader, query: HelpQuery, admit?: AdmitHelp,
  unavailable: (error: unknown) => boolean = isFactUnavailable,
) {
  return collectHelpEvents(tx, await readRev1Facts(tx, [helpExposureType]), read, query, admit, unavailable);
}

async function collectHelpEvents(
  tx: ActivityEvidenceReadScope, rows: readonly Rev1FactRow[], read: ActivityFactReader, query: HelpQuery,
  admit: AdmitHelp | undefined, unavailable: (error: unknown) => boolean,
  births = historyBirths(tx),
) {
  const cutoff = BigInt(query.cutoff);
  const kinds = query.includeOpens ? ['opened', 'displayed'] : ['displayed'];
  const activitySet = new Set<string>(query.activities);
  const applies = (row: Rev1FactRow) => {
    if (row.type !== helpExposureType || BigInt(row.tick) >= cutoff) return false;
    const data = optionalRecord(row.data);
    const mount = optionalRecord(data?.mount);
    const issuance = optionalRecord(mount?.issuance);
    return typeof data?.kind === 'string' && kinds.includes(data.kind) &&
      (activitySet.has(String(mount?.activityId ?? '')) || activitySet.has(String(issuance?.id ?? ''))) &&
      (!query.issuance || jsonContains(issuance, query.issuance));
  };
  const events: (AdmittedHelpEvent & { value: HelpPresentation })[] = [];
  let omitted = false;
  for (const row of rows) {
    if (!applies(row) || await births.author(row) === undefined) continue;
    if (query.mode === 'following' && !(row.currentData !== null && sameJsonValue(row.currentData, row.data))) {
      omitted = true;
      continue;
    }
    const opened = await catchUnavailable(async () => {
      const fact = await read.fact(row.id, query.mode === 'pinned' ? { mode: 'pinned', rev: rev1 } : { mode: 'following' });
      const value = helpExposure(fact.value);
      return (value.kind === 'displayed' || value.kind === 'opened') && (!admit || await admit(fact, value))
        ? { ref: fact.ref, value, admittedAt: row.tick } : null;
    }, unavailable);
    if (opened === undefined) omitted = true;
    else if (opened) events.push(opened);
  }
  return { events, omitted };
}

export async function readPosttestIssuanceBirth(tx: ActivityEvidenceReadScope, id: FactId) {
  const readTx = asReadTx(tx);
  const birth = await readFactCommandBirth(readTx, id, { rev: 1, commandTypes: [issuePosttestCommand], author: 'learner' });
  const cmdData = recordAt(birth?.commandInput, 'input')?.data;
  if (!birth || cmdData === undefined || !sameJsonValue(birth.data, cmdData)) return undefined;
  const origin = await readFactOrigin(readTx, id);
  return origin ? { tick: origin.tick } : undefined;
}

export async function workbookAnswerDisplayCandidates(
  tx: ActivityEvidenceReadScope, source: WorkbookSourceQuestionRef, through: Tick, purpose: string, limit: number,
) {
  const readTx = asReadTx(tx);
  const limitTick = BigInt(through);
  const sourceId = factId(source.id);
  const [sourceStatus] = await listFactsStatus(readTx, [sourceId]);
  if (!sourceStatus) return [];
  const questionAt = (rev: Revision) => readRevisionData(readTx, sourceId, rev, sourceStatus.currentRev, sourceStatus.retractedRev);
  const questionData = await questionAt(source.rev);
  if (questionData == null) return [];
  const [displays, papers, attempts] = await Promise.all([
    listLiveFactRows(readTx, { types: [workbookPresentationType], purposes: [purpose], order: 'created_desc' }),
    listLiveFactRows(readTx, { types: [workbookPaperType], purposes: [purpose] }),
    listLiveFactRows(readTx, { types: [workbookAttemptType], purposes: [purpose] }),
  ]);
  const paperById = new Map(papers.map(row => [row.id, row]));
  const attemptById = new Map(attempts.map(row => [row.id, row]));
  const matchesPinned = memoAsync(async (rev: number) => {
    const data = rev === source.rev ? questionData : await questionAt(rev as Revision);
    return data != null && sameJsonValue(data, questionData);
  });
  const frozenQuestions = async (display: LiveFactRow, paper: LiveFactRow, attempt: LiveFactRow, paperRev: number, attemptRev: number) => {
    const [dBirth, pBirth, aBirth] = await Promise.all([
      birthOf(readTx, display.id, workbookPresentationType, [recordWorkbookPresentationCommand], 'learner'),
      birthOf(readTx, paper.id, workbookPaperType, [saveWorkbookPaperCommand, releasePracticeFeedbackCommand]),
      birthOf(readTx, attempt.id, workbookAttemptType, [submitWorkbookAttemptCommand], 'learner'),
    ]);
    if (!dBirth || !pBirth || !aBirth || !sameJsonValue(dBirth.data, display.data)) return [];
    const [frozen, submitted] = await Promise.all([
      readRevisionData(readTx, paper.id, paperRev as Revision, paper.currentRev, null, paper.data),
      readRevisionData(readTx, attempt.id, attemptRev as Revision, attempt.currentRev, null, attempt.data),
    ]);
    const data = optionalRecord(aBirth.data);
    if (frozen === undefined || submitted === undefined || data?.paperId !== paper.id ||
        !sameJsonValue(pBirth.data, frozen) || !sameJsonValue(frozen, paper.data) ||
        !sameJsonValue(aBirth.data, submitted) || !sameJsonValue(submitted, attempt.data) || !sameJsonValue(data.paper, frozen)) return [];
    return asRecords(optionalRecord(frozen)?.questions);
  };
  const out: { display_id: FactId; paper_id: FactId; attempt_id: FactId }[] = [];
  for (const display of displays) {
    if (out.length >= limit) break;
    const data = optionalRecord(display.data);
    if (BigInt(display.createdTick) > limitTick || data?.kind !== 'solution' || data.phase !== 'displayed') continue;
    const p = optionalRecord(data.paper);
    const a = optionalRecord(data.submission);
    if (typeof p?.id !== 'string' || typeof p.rev !== 'number' || typeof a?.id !== 'string' || typeof a.rev !== 'number') continue;
    const paper = paperById.get(p.id as FactId);
    const attempt = attemptById.get(a.id as FactId);
    if (!paper || !attempt || BigInt(attempt.createdTick) >= BigInt(display.createdTick)) continue;
    for (const q of await frozenQuestions(display, paper, attempt, p.rev, a.rev)) {
      const ref = optionalRecord(q.sourceQuestionRef);
      if (ref?.id !== source.id || typeof ref.rev !== 'number' || typeof q.id !== 'string' || !hasItem(data.items, q.id)) continue;
      if (!await matchesPinned(ref.rev)) continue;
      out.push({ display_id: display.id, paper_id: paper.id, attempt_id: attempt.id });
      break;
    }
  }
  return out;
}

export async function workbookLinkCandidates(
  tx: ActivityEvidenceReadScope, type: string, source: WorkbookSourceQuestionRef, through: Tick,
  kinds: readonly ('targets_concept' | 'variant_of')[], eligibility?: 'unspoiled-variant',
) {
  const limit = BigInt(through);
  return (await listLiveFactRows(asReadTx(tx), { types: [type], order: 'id' })).flatMap(row => {
    const data = optionalRecord(row.data);
    if (BigInt(row.changedTick) > limit || !data || typeof data.kind !== 'string' || !kinds.includes(data.kind as 'targets_concept' | 'variant_of')) return [];
    if (eligibility && optionalRecord(data.variant)?.spoilsNext !== 'none') return [];
    return jsonContains(optionalRecord(data.from)?.sourceUse, source) ||
      (data.kind === 'variant_of' && jsonContains(optionalRecord(data.to)?.sourceUse, source)) ? [{ id: row.id }] : [];
  });
}

export async function workbookWitnessesBy(tx: ActivityEvidenceReadScope, refs: readonly { id: FactId; rev: Revision }[], through: Tick) {
  const unique = [...new Map(refs.map(ref => [`${ref.id}:${ref.rev}`, ref])).values()];
  if (!unique.length) return true;
  const rows = await listRevisionProvenance(tx, unique);
  const limit = BigInt(through);
  return rows.length === unique.length && rows.every(row => BigInt(row.tick) <= limit);
}

const controlledHistory = [posttestIssuanceType, posttestSubmissionType, helpExposureType];
const regularHistory = [workbookAttemptType, workbookPresentationType];
const readWorkbookHistory = (tx: ActivityEvidenceReadScope) => readRev1Facts(tx, [...controlledHistory, ...regularHistory]);

const historyCommands = new Map<string, { command: string; author?: string }>([
  [workbookAttemptType, { command: submitWorkbookAttemptCommand, author: 'learner' }],
  [posttestSubmissionType, { command: submitWorkbookAttemptCommand, author: 'learner' }],
  [posttestIssuanceType, { command: issuePosttestCommand, author: 'learner' }],
  [workbookPresentationType, { command: recordWorkbookPresentationCommand }],
  [helpExposureType, { command: recordHelpExposureCommand }],
]);

// 同一读快照内共享首版见证。展示与帮助的作者限制由各使用点判断，缺失的见证也记入批读结果。
function historyBirths(tx: ActivityEvidenceReadScope) {
  const read = asReadTx(tx);
  const authors = new Map<FactId, string | undefined>();
  const single = memoAsync(async (id: FactId, type: string) => {
    const rule = historyCommands.get(type);
    return rule && (await birthOf(read, id, type, [rule.command], rule.author))?.author;
  });
  const preload = async (rows: readonly Rev1FactRow[]) => {
    for (const [type, group] of Map.groupBy(rows, row => row.type)) {
      const rule = historyCommands.get(type);
      if (!rule) continue;
      const ids = group.map(row => row.id).filter(id => !authors.has(id));
      if (!ids.length) continue;
      const born = await readBirths(read, ids, type, rule.command, rule.author);
      for (const id of ids) authors.set(id, born.get(id)?.author);
    }
  };
  const author = (row: Rev1FactRow) => authors.has(row.id) ? authors.get(row.id) : single(row.id, row.type);
  return { preload, author };
}

export async function workbookItemHistory(
  tx: ActivityEvidenceReadScope, target: WorkbookHistoryTarget, before: Tick, ownIssuance?: FactId, windowStart?: Tick,
) {
  const { seen, cross_help } = await itemHistory(tx, target, before, ownIssuance, windowStart);
  return { seen, cross_help };
}

const openPaperHistory = (tx: ActivityEvidenceReadScope, births = historyBirths(tx)) => memoAsync(async () => {
  const readTx = asReadTx(tx);
  const paperIds = await listFactIds(readTx, { types: [workbookPaperType, retentionPaperType], includeRetracted: true });
  const paperHeads = await readActivityFactHeads(tx, paperIds);
  const refs = [...paperHeads.values()].flatMap(({ id, currentRev }) =>
    Array.from({ length: currentRev }, (_, i) => ({ id, rev: (i + 1) as Revision })));
  const revTicks = new Map((await listRevisionProvenance(readTx, refs)).map(row => [`${row.id}:${row.rev}`, row.tick]));
  const getPaperRevData = memoAsync(async (id: FactId, rev: Revision) => {
    const head = paperHeads.get(id);
    const status = head ?? (await listFactsStatus(readTx, [id]))[0];
    return status ? readRevisionData(readTx, id, rev, status.currentRev, status.retractedRev, head?.currentData) : undefined;
  });
  const submissionFence = async (rows: readonly Rev1FactRow[], before: Tick, ownIssuance?: FactId) => {
    let fence = BigInt(before);
    if (!ownIssuance) return fence;
    for (const row of rows) {
      if (row.type === posttestSubmissionType && row.author === 'learner' && optionalRecord(row.data)?.paperId === ownIssuance &&
          BigInt(row.tick) < fence && await births.author(row) === 'learner') fence = BigInt(row.tick);
    }
    return fence;
  };
  return { refs, revTicks, getPaperRevData, births, submissionFence };
});

async function itemHistory(
  tx: ActivityEvidenceReadScope, target: WorkbookHistoryTarget, before: Tick,
  ownIssuance?: FactId, windowStart?: Tick, history?: readonly Rev1FactRow[], papers = openPaperHistory(tx),
) {
  const { refs, revTicks, getPaperRevData, births, submissionFence } = await papers();
  const targetData = await getPaperRevData(target.paper.id, target.paper.rev);
  const targetQuestion = asRecords(optionalRecord(targetData)?.questions).find(q => q.id === target.itemId);
  if (!targetQuestion) return { seen: false, cross_help: false, cross_exposure: false, cross_feedback: false };
  const sourceId = asText(optionalRecord(targetQuestion.sourceQuestionRef)?.id);
  const rev1Rows = history ?? await readWorkbookHistory(tx);
  const fence = await submissionFence(rev1Rows, before, ownIssuance);
  type ReleaseMatch = { paperId: string; mountId: string; mountRev: number; controlled: boolean; itemId: string };
  const matches: ReleaseMatch[] = [];
  const matchesTarget = (id: string, q: Record<string, unknown>) =>
    (id === target.paper.id && q.id === target.itemId) || (sourceId !== null && asText(recordAt(q, 'sourceQuestionRef')?.id) === sourceId);
  const collectMatches = (paperId: string, mountId: string, mountRev: number, controlled: boolean, data: unknown) => {
    for (const q of asRecords(optionalRecord(data)?.questions)) {
      if (typeof q.id === 'string' && matchesTarget(paperId, q)) matches.push({ paperId, mountId, mountRev, controlled, itemId: q.id });
    }
  };
  for (const { id, rev } of refs) {
    if (sourceId === null && id !== target.paper.id) continue;
    const tick = revTicks.get(`${id}:${rev}`);
    if (tick && BigInt(tick) < fence) collectMatches(id, id, rev, false, await getPaperRevData(id, rev));
  }
  for (const row of rev1Rows) {
    if (row.type !== posttestIssuanceType || row.author !== 'learner' || row.id === ownIssuance || BigInt(row.tick) >= fence) continue;
    const pRef = recordAt(row.data, 'paper');
    if (typeof pRef?.id !== 'string' || typeof pRef.rev !== 'number' || await births.author(row) !== 'learner') continue;
    collectMatches(pRef.id, row.id, 1, true, await getPaperRevData(pRef.id as FactId, pRef.rev as Revision));
  }
  let seen = matches.some(m => m.controlled);
  let crossExposure = false;
  let crossFeedback = false;
  const winStart = windowStart === undefined ? undefined : BigInt(windowStart);
  const matchesByMount = Map.groupBy(matches, m => m.mountId);
  const matchesByMountRev = Map.groupBy(matches, m => `${m.mountId}:${m.mountRev}`);
  for (const row of rev1Rows) {
    const data = BigInt(row.tick) < fence ? optionalRecord(row.data) : undefined;
    if (!data) continue;
    const exposure = row.type === helpExposureType;
    if (exposure ? data.kind !== 'opened' && data.kind !== 'displayed' : row.author !== 'learner') continue;
    if (row.type === workbookAttemptType || row.type === posttestSubmissionType) {
      const mounted = typeof data.paperId === 'string' ? matchesByMount.get(data.paperId) : undefined;
      if (!mounted) continue;
      const questions = asRecords(recordAt(data, 'paper')?.questions);
      if (!questions.length || await births.author(row) !== 'learner') continue;
      const hit = mounted.filter(m => questions.some(q => q.id === m.itemId && matchesTarget(m.paperId, q)));
      seen ||= hit.length > 0;
      crossFeedback ||= (winStart === undefined || BigInt(row.tick) >= winStart) &&
        hit.some(m => m.paperId !== target.paper.id && hasFeedbackFor(data, m.itemId));
      continue;
    }
    if (!exposure && row.type !== workbookPresentationType) continue;
    const ref = exposure ? recordAt(data, 'mount', 'issuance') : optionalRecord(data.paper);
    if (!ref) continue;
    const items = exposure ? [recordAt(data, 'mount', 'item')?.itemId, ...asRecords(data.alsoAppliesTo).map(h => h.itemId)] : data.items;
    const hit = matchesByMountRev.get(`${ref.id}:${ref.rev}`)?.filter(m => hasItem(items, m.itemId));
    if (!hit?.length) continue;
    const author = await births.author(row);
    if (exposure ? author === undefined : author !== 'learner') continue;
    seen = true;
    crossExposure ||= (exposure || data.kind === 'solution') && hit.some(m => m.paperId !== target.paper.id);
  }
  return { seen, cross_help: crossExposure || crossFeedback, cross_exposure: crossExposure, cross_feedback: crossFeedback };
}

export async function validatesWorkbookHistory(
  tx: ActivityEvidenceReadScope, target: WorkbookHistoryTarget & { condition: string },
  before: Tick, ownIssuance?: FactId, independent = false, windowStart?: Tick,
) {
  if (target.condition !== 'variant' && !independent) return true;
  const { seen, cross_help } = await workbookItemHistory(tx, target, before, ownIssuance, windowStart);
  return !(target.condition === 'variant' && seen) && !(independent && cross_help);
}

export async function readControlledWorkbookHelp(
  tx: ActivityEvidenceReadScope, read: ActivityFactReader,
  input: { readonly target: WorkbookHistoryTarget; readonly submission: FactRef; readonly issuanceId: FactId; readonly started: Tick; readonly cutoff: Tick },
  openRelease: (id: FactId) => Promise<HelpRef | undefined>,
  admit: (fact: FactSnapshot, event: HelpPresentation) => Promise<boolean>,
  unavailable: (error: unknown) => boolean = isFactUnavailable,
): Promise<WorkbookItemHelpProcess> {
  const { target, submission, issuanceId, started, cutoff } = input;
  const rows = await readRev1Facts(tx, controlledHistory);
  const [startTick, cutoffTick] = [BigInt(started), BigInt(cutoff)];
  const competing = new Set(rows.flatMap(row => {
    const pid = row.type === posttestSubmissionType && BigInt(row.tick) > startTick && BigInt(row.tick) < cutoffTick ? optionalRecord(row.data)?.paperId : undefined;
    return typeof pid === 'string' ? [pid] : [];
  }));
  const releases = rows.filter(row => row.type === posttestIssuanceType && BigInt(row.tick) < cutoffTick && recordAt(row.data, 'paper')?.id === target.paper.id);
  const visible = (await Promise.all(releases.map(row => openRelease(row.id)))).filter((ref): ref is HelpRef => ref !== undefined);
  const mounts: HelpTarget[] = [target.paper, ...visible].map(({ id, rev }) => ({ activityId: id, issuance: { id, rev }, item: { itemId: target.itemId } }));
  const { events, omitted } = await collectHelpEvents(
    tx, rows, read, { activities: mounts.map(m => m.activityId), cutoff, mode: 'pinned', includeOpens: true }, admit, unavailable,
  );
  const process = controlledWorkbookHelp(submission, cutoff, mounts, events, omitted || visible.length !== releases.length, releases.some(r => competing.has(r.id)));
  if (process.helpLevel !== 'independent') return process;
  const history = rows.concat(await readRev1Facts(tx, regularHistory));
  const { cross_help } = await itemHistory(tx, target, cutoff, issuanceId, started, history);
  return cross_help ? activityHelpProcess({ kind: 'unknown', reason: 'incomplete-observation', evidenceRefs: [] }, []) : process;
}

// An inline item without a sourceQuestionRef has no identity on another paper.
// Include old and retracted help mounts just as the full history does. A truncated
// history cannot establish independence, even if a display is already visible.
async function inlineHistory(tx: ActivityEvidenceReadScope, paperIds: readonly FactId[]) {
  const readTx = asReadTx(tx);
  const limit = 128;
  const history = (type: string, key: string | [string, ...string[]]) => listFactIds(readTx, {
    types: [type], includeRetracted: true, matchHistoricalRevisions: true, jsonField: [key, paperIds], limit: limit + 1,
  });
  const groups = await Promise.all([
    history(workbookPresentationType, ['paper', 'id']), history(workbookAttemptType, 'paperId'),
    history(helpExposureType, ['mount', 'activityId']), history(helpExposureType, ['mount', 'issuance', 'id']),
  ]);
  if (groups.some(group => group.length > limit)) return;
  const [live, rows] = await Promise.all([
    listLiveFactRows(readTx, { ids: groups[0], types: [workbookPresentationType], purpose: 'storage' }),
    readOrigins(tx, [...new Set(groups.flat())]),
  ]);
  return { livePresById: new Map(live.map(row => [row.id, row])), rev1Rows: rows };
}

// 按首版挂载位置索引本卷展示和帮助。跨卷同源与后测判定仍核对完整历史。
function historyByPaper(rows: readonly Rev1FactRow[]) {
  const byPaper = new Map<string, Rev1FactRow[]>();
  for (const row of rows) {
    const data = optionalRecord(row.data);
    const mount = optionalRecord(data?.mount);
    const keys = row.type === helpExposureType ? [mount?.activityId, optionalRecord(mount?.issuance)?.id]
      : [row.type === workbookPresentationType ? optionalRecord(data?.paper)?.id : data?.paperId];
    for (const key of new Set(keys)) if (typeof key === 'string') pushToMap(byPaper, key, row);
  }
  return byPaper;
}

export function openMountedWorkbookItems(
  tx: ActivityEvidenceReadScope, read: ActivityFactReader, unavailable: (error: unknown) => boolean = isFactUnavailable,
  fullHistoryOnOverflow = false,
) {
  const readTx = asReadTx(tx);
  const grantsOnly = memoAsync((id: FactId, from: Revision, to: Revision) => revisionsOnlyChangeGrants(readTx, id, from, to));
  const births = historyBirths(tx);
  const papers = openPaperHistory(tx, births);
  const inline = new Map<FactId, Awaited<ReturnType<typeof inlineHistory>>>();
  const storageRead: ActivityFactReader = snapshotFactReaders(readTx)('storage', () => true);
  const permitFor = memoAsync((id: FactId) => openFactOrNull(storageRead, id));
  const preload = async (rows: readonly Rev1FactRow[], live: Iterable<LiveFactRow>) => {
    if (!storageRead.preloadFollowing) return;
    await births.preload(rows);
    await storageRead.preloadFollowing([...live].flatMap(row => {
      const permit = tryFactId(optionalRecord(row.data)?.permit);
      return permit ? [permit] : [];
    }));
  };
  const loadInline = async (ids: readonly FactId[]): Promise<void> => {
    if (!ids.length) return;
    const history = await inlineHistory(tx, ids);
    if (!history && ids.length > 1) {
      // 观察上限按单卷判定。一批中某卷溢出时不能连带隐藏别卷的展示或帮助。
      const mid = Math.floor(ids.length / 2);
      await loadInline(ids.slice(0, mid));
      await loadInline(ids.slice(mid));
      return;
    }
    if (!history) {
      inline.set(ids[0]!, undefined);
      return;
    }
    const byPaper = historyByPaper(history.rev1Rows);
    for (const id of ids) inline.set(id, { livePresById: history.livePresById, rev1Rows: byPaper.get(id) ?? [] });
    await preload(history.rev1Rows.filter(row => row.type === workbookPresentationType), history.livePresById.values());
  };
  const snapshot = memoAsync(async () => {
    const [live, history] = await Promise.all([
      listLiveFactRows(readTx, { types: [workbookPresentationType], purpose: 'storage' }), readWorkbookHistory(tx),
    ]);
    await preload(history, live);
    return {
      livePresById: new Map(live.map(row => [row.id, row])), rev1Rows: history,
      byPaper: historyByPaper(history), help: history.filter(row => row.type === helpExposureType),
    };
  });
  const open = async (
    submission: FactRef, paper: HelpRef, itemId: string, cutoff: Tick, windowStart?: Tick, inlineQuestion?: WorkbookQuestion,
  ) => {
    const localOnly = inlineQuestion?.id === itemId && !inlineQuestion.sourceQuestionRef;
    const cutoffTick = BigInt(cutoff);
    if (localOnly && !inline.has(paper.id)) await loadInline([paper.id]);
    const local = localOnly ? inline.get(paper.id) : undefined;
    const full = !localOnly || (!local && fullHistoryOnOverflow) ? await snapshot() : undefined;
    const observed = local ?? full;
    if (!observed) {
      const process = activityHelpProcess({ kind: 'unknown', reason: 'incomplete-observation', evidenceRefs: [] }, []);
      return { process, relevant: [], unassistedRetry: false };
    }
    const { livePresById, rev1Rows } = observed;
    const localRows = full ? full.byPaper.get(paper.id) ?? [] : rev1Rows;
    const coverage = { displayed: false, revealed: false, priorFeedback: false };
    const revs = new Set([paper.rev, rev1]);
    const observePresentation = async (row: Rev1FactRow, data: Record<string, unknown>) => {
      const ref = optionalRecord(data.paper);
      if (ref?.id !== paper.id) return;
      const containsItem = hasItem(data.items, itemId);
      if ('issuanceId' in data || (data.kind === 'solution' && containsItem)) {
        coverage.revealed ||= await births.author(row) !== undefined;
        return;
      }
      const live = livePresById.get(row.id);
      if (!live || row.author !== 'learner' || data.kind !== 'question' || data.phase !== 'displayed' ||
          'attemptRef' in data || !containsItem || typeof data.permit !== 'string' || !isPositiveRevision(ref.rev)) return;
      // An earlier display can witness the same questions only across an uninterrupted chain of grant changes.
      if (ref.rev !== paper.rev && (ref.rev > paper.rev || !await grantsOnly(paper.id, ref.rev, paper.rev))) return;
      revs.add(ref.rev);
      if (coverage.displayed || !sameJsonValue(row.data, live.data) || await births.author(row) !== 'learner') return;
      const permitId = tryFactId(data.permit);
      const permit = permitId && await permitFor(permitId);
      coverage.displayed = !!permit && allowsPurpose(permit.purpose, 'storage');
    };
    for (const row of localRows) {
      const data = BigInt(row.tick) < cutoffTick ? optionalRecord(row.data) : undefined;
      if (!data) continue;
      if (row.type === workbookPresentationType) await observePresentation(row, data);
      else if (!coverage.priorFeedback && row.type === workbookAttemptType && row.author === 'learner' &&
          data.paperId === paper.id && hasFeedbackFor(data, itemId)) {
        coverage.priorFeedback = await births.author(row) === 'learner';
      }
    }
    const { events, omitted } = await collectHelpEvents(
      tx, full?.help ?? localRows, read, { activities: [paper.id], cutoff, mode: 'pinned', includeOpens: true },
      undefined, unavailable, births,
    );
    // Help on any recorded mount remains disqualifying, even without an eligible question display.
    events.forEach(({ value: { mount } }) => {
      if (mount.issuance.id === paper.id) revs.add(mount.issuance.rev);
    });
    const mounts: HelpTarget[] = [...revs].map(rev => ({ activityId: paper.id, issuance: { id: paper.id, rev }, item: { itemId } }));
    const relevant = events.filter(({ value }) => mounts.some(mount => helpAppliesTo(value, mount)));
    const localClean = coverage.displayed && !coverage.revealed && !omitted && !relevant.length;
    const history = localClean && !localOnly
      ? await itemHistory(tx, { paper, itemId }, cutoff, undefined, windowStart, rev1Rows, papers)
      : undefined;
    const noExposure = localClean && !history?.cross_exposure;
    const priorFeedback = coverage.priorFeedback || Boolean(history?.cross_feedback);
    // A retry after grading can resolve a mistake, but cannot count as fresh mastery evidence.
    const process = projectMountedHelpProcess(submission, cutoff, mounts, relevant, noExposure && !priorFeedback);
    return { process, relevant, unassistedRetry: noExposure && priorFeedback };
  };
  return Object.assign(open, {
    preload: (ids: readonly FactId[]) => loadInline([...new Set(ids)].filter(id => !inline.has(id))),
  });
}

export const workbookReadAtWatermark = (
  tx: ActivityEvidenceReadScope, base: ReadContext, tracked: ReadContext, cutoff: Tick, unavailable: () => Error,
): ReadContext => ({
  ...tracked,
  async fact(id, options) {
    const snapshot = await base.fact(id, options);
    if (!await workbookWitnessesBy(tx, [snapshot.ref], cutoff)) throw unavailable();
    return tracked.fact(id, options);
  },
});
