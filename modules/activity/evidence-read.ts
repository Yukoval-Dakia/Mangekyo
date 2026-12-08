import {
  createCommandReadContext, factId, isFactUnavailable, listFactIds, listFactsStatus, listLiveFactRows,
  listRevisionProvenance, readCurrentFactValues, readFactCommandBirth, readFactOrigin, revisionsOnlyChangeGrants,
  type FactId, type FactRef, type FactSnapshot, type LearnerId, type ReadContext, type ReadTransaction, type Revision, type Tick,
} from '@mangekyo/kernel';
import { activityHelpProcess, controlledWorkbookHelp, projectMountedHelpProcess } from './views/evidence.ts';
import type { AdmittedHelpEvent } from './views/help-exposure.ts';
import { helpAppliesTo, helpExposure, helpExposureType, recordHelpExposureCommand, type HelpPresentation, type HelpRef, type HelpTarget } from './help-exposure-values.ts';
import { recallSubmissionType, submitRecallCommand } from './recall-values.ts';
import { closedPosttest, issuePosttestCommand, posttestIssuanceType, posttestSubmissionType, retentionPaperType } from './views/retention-posttest.ts';
import { releasePracticeFeedbackCommand } from './sealed-practice.ts';
import {
  allowsPurpose, asReadTx, asRecords, asText, catchUnavailable, denialReasonOf, openFactOrNull,
  optionalRecord, pushToMap, recordAt, sameJsonValue, tryFactId,
} from './validation.ts';
import { recordWorkbookPresentationCommand, workbookPresentationType } from './workbook-presentation.ts';
import { saveWorkbookPaperCommand, submitWorkbookAttemptCommand, workbookAttemptType, workbookPaperType, type WorkbookSourceQuestionRef } from './views/workbook-values.ts';

export type ActivityEvidenceReadScope = {
  learner: LearnerId;
  query<Row>(sql: string, params: readonly (string | number | null | readonly string[])[]): Promise<{ rows: readonly Row[] }>;
};
export type ActivityFactReader = { fact(...args: Parameters<ReadContext['fact']>): Promise<FactSnapshot> };
export type WorkbookHistoryTarget = { paper: HelpRef; itemId: string };
export type WorkbookItemHelpProcess = ReturnType<typeof activityHelpProcess>;
export type Rev1FactRow = {
  readonly id: FactId; readonly type: string; readonly tick: Tick; readonly author: string;
  readonly data: unknown; readonly currentData: unknown; readonly currentRev: number;
};

const submissionCommands = {
  [workbookAttemptType]: submitWorkbookAttemptCommand,
  [posttestSubmissionType]: submitWorkbookAttemptCommand,
  [recallSubmissionType]: submitRecallCommand,
} as const;
const rev1 = 1 as Revision;
const hasItem = (list: unknown, item: string) => Array.isArray(list) && list.includes(item);
const hasFeedbackFor = (data: Record<string, unknown>, itemId: string) =>
  asRecords(data.feedback).some(b => b.questionId === itemId && b.result !== 'unanswered');
const birthOf = (tx: ReadTransaction, id: FactId, factType: string, commandTypes: readonly string[], author?: string) =>
  readFactCommandBirth(tx, id, { rev: 1, factType, commandTypes, ...(author ? { author } : {}) });

export function jsonContains(target: unknown, needle: unknown): boolean {
  if (needle === null || typeof needle !== 'object') return target === needle;
  if (Array.isArray(needle)) return Array.isArray(target) && needle.every(item => target.some(t => jsonContains(t, item)));
  if (target === null || typeof target !== 'object' || Array.isArray(target)) return false;
  return Object.entries(needle).every(([k, v]) => Object.hasOwn(target, k) && jsonContains((target as Record<string, unknown>)[k], v));
}

export async function readRevisionData(
  tx: ReadTransaction, id: FactId, rev: Revision, currentRev: number, retractedRev: number | null, currentData?: unknown,
): Promise<unknown> {
  const current = async () => (currentData !== undefined ? currentData : (await readCurrentFactValues(tx, [id]))[0]?.value);
  if (rev === currentRev) return current();
  const fromCmd = (await readFactCommandBirth(tx, id, { rev }))?.data;
  if (fromCmd !== undefined) return fromCmd;
  return retractedRev === null && await revisionsOnlyChangeGrants(tx, id, rev, currentRev as Revision) ? current() : undefined;
}

export async function readRev1Facts(tx: ActivityEvidenceReadScope, types: readonly string[]): Promise<Rev1FactRow[]> {
  const readTx = asReadTx(tx);
  const ids = await listFactIds(readTx, { types, includeRetracted: true });
  if (!ids.length) return [];
  const [statuses, currents, origins] = await Promise.all([
    listFactsStatus(readTx, ids), readCurrentFactValues(readTx, ids),
    listRevisionProvenance(readTx, ids.map(id => ({ id, rev: rev1 }))),
  ]);
  const statusById = new Map(statuses.map(s => [s.id, s]));
  const currentById = new Map(currents.map(c => [c.id, c.value]));
  const originById = new Map(origins.map(o => [o.id, o]));
  const rows: Rev1FactRow[] = [];
  for (const id of ids) {
    const status = statusById.get(id);
    const origin = originById.get(id);
    if (!status || !origin) continue;
    const currentData = currentById.get(id);
    const data = await readRevisionData(readTx, id, rev1, status.currentRev, status.retractedRev, currentData);
    if (data != null) rows.push({ id, type: status.type, tick: origin.tick, author: origin.author, data, currentData, currentRev: status.currentRev });
  }
  return rows;
}

export const throughTick = (tick: Tick) => String(BigInt(tick) + 1n) as Tick;
export const factBirthTick = async (tx: ActivityEvidenceReadScope, id: FactId) => (await readFactOrigin(asReadTx(tx), id))?.tick;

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

export async function readActivitySubmissionBirth(tx: ActivityEvidenceReadScope, ref: FactRef, type: keyof typeof submissionCommands) {
  if (ref.learner !== tx.learner) return;
  const readTx = asReadTx(tx);
  const birth = await birthOf(readTx, ref.id, type, [submissionCommands[type]], 'learner');
  const cmdInput = recordAt(birth?.commandInput, 'input');
  if (!birth || birth.data === null || asText(cmdInput?.condition) !== (type === posttestSubmissionType ? closedPosttest : null)) return;
  const [[status], birthOrigin] = await Promise.all([listFactsStatus(readTx, [ref.id], type), readFactOrigin(readTx, ref.id, rev1)]);
  if (!status || !birthOrigin) return;
  let recordedAt = birthOrigin.tick;
  let unchanged = true;
  if (ref.rev !== 1) {
    const selectedOrigin = await readFactOrigin(readTx, ref.id, ref.rev);
    const selectedData = selectedOrigin ? await readRevisionData(readTx, ref.id, ref.rev, status.currentRev, status.retractedRev) : undefined;
    if (!selectedOrigin || selectedData == null) return;
    recordedAt = selectedOrigin.tick;
    unchanged = sameJsonValue(selectedData, birth.data);
  }
  return { tick: birthOrigin.tick, recordedAt, unchanged, submittedAt: asText(recordAt(cmdInput, 'data')?.submittedAt) };
}

export async function readActivityHelpEvents(
  tx: ActivityEvidenceReadScope, read: ActivityFactReader,
  query: { activities: readonly FactId[]; cutoff: Tick; mode: 'pinned' | 'following'; issuance?: HelpRef; includeOpens?: boolean },
  admit?: (fact: FactSnapshot, event: HelpPresentation) => Promise<boolean>,
  unavailable: (error: unknown) => boolean = isFactUnavailable,
) {
  const readTx = asReadTx(tx);
  const cutoff = BigInt(query.cutoff);
  const kinds = query.includeOpens ? ['opened', 'displayed'] : ['displayed'];
  const activitySet = new Set<string>(query.activities);
  const events: AdmittedHelpEvent[] = [];
  let omitted = false;
  for (const row of await readRev1Facts(readTx, [helpExposureType])) {
    if (BigInt(row.tick) >= cutoff) continue;
    const data = optionalRecord(row.data);
    const mount = optionalRecord(data?.mount);
    const issuance = optionalRecord(mount?.issuance);
    if (!data || typeof data.kind !== 'string' || !kinds.includes(data.kind) ||
        (!activitySet.has(String(mount?.activityId ?? '')) && !activitySet.has(String(issuance?.id ?? ''))) ||
        (query.issuance && !jsonContains(issuance, query.issuance)) || !await birthOf(readTx, row.id, helpExposureType, [recordHelpExposureCommand])) continue;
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
  const questionData = sourceStatus ? await readRevisionData(readTx, sourceId, source.rev, sourceStatus.currentRev, sourceStatus.retractedRev) : undefined;
  if (!sourceStatus || questionData == null) return [];
  const [displays, papers, attempts] = await Promise.all([
    listLiveFactRows(readTx, { types: [workbookPresentationType], purposes: [purpose], order: 'created_desc' }),
    listLiveFactRows(readTx, { types: [workbookPaperType], purposes: [purpose] }),
    listLiveFactRows(readTx, { types: [workbookAttemptType], purposes: [purpose] }),
  ]);
  const paperById = new Map(papers.map(row => [row.id, row]));
  const attemptById = new Map(attempts.map(row => [row.id, row]));
  const pinnedCache = new Map<number, boolean>();
  const matchesPinned = async (rev: number) => {
    if (pinnedCache.has(rev)) return pinnedCache.get(rev)!;
    const data = rev === source.rev ? questionData : await readRevisionData(readTx, sourceId, rev as Revision, sourceStatus.currentRev, sourceStatus.retractedRev);
    const ok = data != null && sameJsonValue(data, questionData);
    pinnedCache.set(rev, ok);
    return ok;
  };
  const out: { display_id: FactId; paper_id: FactId; attempt_id: FactId }[] = [];
  for (const d of displays) {
    if (out.length >= limit) break;
    const dData = optionalRecord(d.data);
    const [pRef, sRef] = [optionalRecord(dData?.paper), optionalRecord(dData?.submission)];
    const pRow = typeof pRef?.id === 'string' ? paperById.get(pRef.id as FactId) : undefined;
    const aRow = typeof sRef?.id === 'string' ? attemptById.get(sRef.id as FactId) : undefined;
    if (BigInt(d.createdTick) > limitTick || dData?.kind !== 'solution' || dData.phase !== 'displayed' ||
        !pRow || !aRow || typeof pRef?.rev !== 'number' || typeof sRef?.rev !== 'number' || BigInt(aRow.createdTick) >= BigInt(d.createdTick)) continue;
    const [dBirth, pBirth, aBirth] = await Promise.all([
      birthOf(readTx, d.id, workbookPresentationType, [recordWorkbookPresentationCommand], 'learner'),
      birthOf(readTx, pRow.id, workbookPaperType, [saveWorkbookPaperCommand, releasePracticeFeedbackCommand]),
      birthOf(readTx, aRow.id, workbookAttemptType, [submitWorkbookAttemptCommand], 'learner'),
    ]);
    if (!dBirth || !pBirth || !aBirth || !sameJsonValue(dBirth.data, d.data)) continue;
    const [frozenPaper, submittedAttempt] = await Promise.all([
      readRevisionData(readTx, pRow.id, pRef.rev as Revision, pRow.currentRev, null, pRow.data),
      readRevisionData(readTx, aRow.id, sRef.rev as Revision, aRow.currentRev, null, aRow.data),
    ]);
    const aData = optionalRecord(aBirth.data);
    if (frozenPaper === undefined || submittedAttempt === undefined || !aData || aData.paperId !== pRow.id ||
        !sameJsonValue(pBirth.data, frozenPaper) || !sameJsonValue(frozenPaper, pRow.data) ||
        !sameJsonValue(aBirth.data, submittedAttempt) || !sameJsonValue(submittedAttempt, aRow.data) || !sameJsonValue(aData.paper, frozenPaper)) continue;
    for (const q of asRecords(optionalRecord(frozenPaper)?.questions)) {
      const qRef = optionalRecord(q.sourceQuestionRef);
      if (qRef?.id === source.id && typeof qRef.rev === 'number' && typeof q.id === 'string' && hasItem(dData.items, q.id) && await matchesPinned(qRef.rev)) {
        out.push({ display_id: d.id, paper_id: pRow.id, attempt_id: aRow.id });
        break;
      }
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

export async function workbookItemHistory(
  tx: ActivityEvidenceReadScope, target: WorkbookHistoryTarget, before: Tick, ownIssuance?: FactId, windowStart?: Tick,
) {
  const readTx = asReadTx(tx);
  const [targetStatus] = await listFactsStatus(readTx, [target.paper.id]);
  const targetData = targetStatus ? await readRevisionData(readTx, target.paper.id, target.paper.rev, targetStatus.currentRev, targetStatus.retractedRev) : undefined;
  const targetQuestion = asRecords(optionalRecord(targetData)?.questions).find(q => q.id === target.itemId);
  if (!targetQuestion) return { seen: false, cross_help: false };
  const sourceId = asText(optionalRecord(targetQuestion.sourceQuestionRef)?.id);
  const [paperIds, rev1Rows] = await Promise.all([
    listFactIds(readTx, { types: [workbookPaperType, retentionPaperType], includeRetracted: true }),
    readRev1Facts(readTx, [posttestIssuanceType, workbookAttemptType, posttestSubmissionType, helpExposureType, workbookPresentationType]),
  ]);

  let fence = BigInt(before);
  if (ownIssuance) {
    for (const row of rev1Rows) {
      if (row.type === posttestSubmissionType && row.author === 'learner' && optionalRecord(row.data)?.paperId === ownIssuance &&
          BigInt(row.tick) < fence && await birthOf(readTx, row.id, posttestSubmissionType, [submitWorkbookAttemptCommand], 'learner')) {
        fence = BigInt(row.tick);
      }
    }
  }
  const [paperStatuses, paperCurrents] = paperIds.length
    ? await Promise.all([listFactsStatus(readTx, paperIds), readCurrentFactValues(readTx, paperIds)]) : [[], []];
  const paperCurrentById = new Map(paperCurrents.map(c => [c.id, c.value]));
  const paperStatusById = new Map(paperStatuses.map(s => [s.id, s]));
  const revTicks = new Map<string, Tick>();
  for (let rev = 1; rev <= paperStatuses.reduce((m, s) => Math.max(m, s.currentRev), 0); rev++) {
    const batch = paperStatuses.filter(s => s.currentRev >= rev).map(s => ({ id: s.id, rev: rev as Revision }));
    for (const row of await listRevisionProvenance(readTx, batch)) revTicks.set(`${row.id}:${rev}`, row.tick);
  }
  const paperRevCache = new Map<string, unknown>();
  const getPaperRevData = async (id: FactId, rev: Revision) => {
    const key = `${id}:${rev}`;
    if (paperRevCache.has(key)) return paperRevCache.get(key);
    const status = paperStatusById.get(id) ?? (await listFactsStatus(readTx, [id]))[0];
    const data = status ? await readRevisionData(readTx, id, rev, status.currentRev, status.retractedRev, paperCurrentById.get(id)) : undefined;
    paperRevCache.set(key, data);
    return data;
  };
  type ReleaseMatch = { paperId: string; mountId: string; mountRev: number; controlled: boolean; itemId: string };
  const matches: ReleaseMatch[] = [];
  const matchesTarget = (paperId: string, itemId: string, qSource: string | null) =>
    (paperId === target.paper.id && itemId === target.itemId) || (sourceId !== null && qSource === sourceId);
  const collectMatches = (paperId: string, mountId: string, mountRev: number, controlled: boolean, data: unknown) => {
    for (const q of asRecords(optionalRecord(data)?.questions)) {
      if (typeof q.id === 'string' && matchesTarget(paperId, q.id, asText(optionalRecord(q.sourceQuestionRef)?.id))) {
        matches.push({ paperId, mountId, mountRev, controlled, itemId: q.id });
      }
    }
  };
  for (const status of paperStatuses) {
    for (let rev = 1; rev <= status.currentRev; rev++) {
      const tick = revTicks.get(`${status.id}:${rev}`);
      if (!tick || BigInt(tick) >= fence) continue;
      const data = await getPaperRevData(status.id, rev as Revision);
      if (data != null) collectMatches(status.id, status.id, rev, false, data);
    }
  }
  for (const row of rev1Rows) {
    if (row.type !== posttestIssuanceType || row.author !== 'learner' || row.id === ownIssuance || BigInt(row.tick) >= fence) continue;
    const pRef = recordAt(row.data, 'paper');
    if (typeof pRef?.id !== 'string' || typeof pRef.rev !== 'number' || !await birthOf(readTx, row.id, posttestIssuanceType, [issuePosttestCommand], 'learner')) continue;
    const paperData = await getPaperRevData(pRef.id as FactId, pRef.rev as Revision);
    if (paperData !== undefined) collectMatches(pRef.id, row.id, 1, true, paperData);
  }
  let seen = matches.some(m => m.controlled);
  let crossHelp = false;
  const winStart = windowStart === undefined ? undefined : BigInt(windowStart);
  const matchesByMount = new Map<string, ReleaseMatch[]>();
  const matchesByMountRev = new Map<string, ReleaseMatch[]>();
  for (const m of matches) {
    pushToMap(matchesByMount, m.mountId, m);
    pushToMap(matchesByMountRev, `${m.mountId}:${m.mountRev}`, m);
  }
  for (const row of rev1Rows) {
    const data = BigInt(row.tick) < fence ? optionalRecord(row.data) : undefined;
    if (!data) continue;
    if ((row.type === workbookAttemptType || row.type === posttestSubmissionType) && row.author === 'learner') {
      const mountMatches = typeof data.paperId === 'string' ? matchesByMount.get(data.paperId) : undefined;
      const questions = asRecords(optionalRecord(data.paper)?.questions);
      if (!mountMatches?.length || !questions.length || !await birthOf(readTx, row.id, row.type, [submitWorkbookAttemptCommand], 'learner')) continue;
      for (const q of questions) {
        if (typeof q.id !== 'string') continue;
        const qSource = asText(optionalRecord(q.sourceQuestionRef)?.id);
        for (const m of mountMatches) {
          if (m.itemId !== q.id || !matchesTarget(m.paperId, m.itemId, qSource)) continue;
          seen = true;
          if (m.paperId !== target.paper.id && hasFeedbackFor(data, m.itemId) && (winStart === undefined || BigInt(row.tick) >= winStart)) crossHelp = true;
        }
      }
    } else if (row.type === helpExposureType && (data.kind === 'opened' || data.kind === 'displayed')) {
      const iss = recordAt(data, 'mount', 'issuance');
      const mountItemId = recordAt(data, 'mount', 'item')?.itemId;
      const extras = asRecords(data.alsoAppliesTo).map(h => h.itemId);
      const hit = (iss ? matchesByMountRev.get(`${iss.id}:${iss.rev}`) : undefined)?.filter(m => mountItemId === m.itemId || extras.includes(m.itemId));
      if (!hit?.length || !await birthOf(readTx, row.id, helpExposureType, [recordHelpExposureCommand])) continue;
      seen = true;
      if (hit.some(m => m.paperId !== target.paper.id)) crossHelp = true;
    } else if (row.type === workbookPresentationType && row.author === 'learner') {
      const pRef = optionalRecord(data.paper);
      const hit = (pRef ? matchesByMountRev.get(`${pRef.id}:${pRef.rev}`) : undefined)?.filter(m => hasItem(data.items, m.itemId));
      if (!hit?.length || !await birthOf(readTx, row.id, workbookPresentationType, [recordWorkbookPresentationCommand], 'learner')) continue;
      seen = true;
      if (data.kind === 'solution' && hit.some(m => m.paperId !== target.paper.id)) crossHelp = true;
    }
  }
  return { seen, cross_help: crossHelp };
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
  const rows = await readRev1Facts(tx, [posttestIssuanceType, posttestSubmissionType]);
  const [startTick, cutoffTick] = [BigInt(started), BigInt(cutoff)];
  const competing = new Set(rows.flatMap(row => {
    const pid = row.type === posttestSubmissionType && BigInt(row.tick) > startTick && BigInt(row.tick) < cutoffTick ? optionalRecord(row.data)?.paperId : undefined;
    return typeof pid === 'string' ? [pid] : [];
  }));
  const releases = rows.filter(row => row.type === posttestIssuanceType && BigInt(row.tick) < cutoffTick && recordAt(row.data, 'paper')?.id === target.paper.id);
  const visible = (await Promise.all(releases.map(row => openRelease(row.id)))).filter((ref): ref is HelpRef => ref !== undefined);
  const mounts: HelpTarget[] = [target.paper, ...visible].map(({ id, rev }) => ({ activityId: id, issuance: { id, rev }, item: { itemId: target.itemId } }));
  const { events, omitted } = await readActivityHelpEvents(tx, read, { activities: mounts.map(m => m.activityId), cutoff, mode: 'pinned', includeOpens: true }, admit, unavailable);
  const process = controlledWorkbookHelp(submission, cutoff, mounts, events, omitted || visible.length !== releases.length, releases.some(r => competing.has(r.id)));
  return process.helpLevel === 'independent' && (await workbookItemHistory(tx, target, cutoff, issuanceId, started)).cross_help
    ? activityHelpProcess({ kind: 'unknown', reason: 'incomplete-observation', evidenceRefs: [] }, []) : process;
}

export async function mountedWorkbookItemProcess(
  tx: ActivityEvidenceReadScope, read: ActivityFactReader, submission: FactRef, paper: HelpRef,
  itemId: string, cutoff: Tick, unavailable: (error: unknown) => boolean = isFactUnavailable, windowStart?: Tick,
): Promise<{ process: WorkbookItemHelpProcess; relevant: AdmittedHelpEvent[] }> {
  const readTx = asReadTx(tx);
  const cutoffTick = BigInt(cutoff);
  const [livePresentations, rev1Rows] = await Promise.all([
    listLiveFactRows(readTx, { types: [workbookPresentationType], purposes: ['storage'] }),
    readRev1Facts(readTx, [workbookPresentationType, workbookAttemptType]),
  ]);
  const livePresById = new Map(livePresentations.map(row => [row.id, row]));
  const storageRead = createCommandReadContext(readTx, 'storage');
  let [questionDisplayed, printed, solutionPresented, priorAttemptFeedback] = [false, false, false, false];
  for (const row of rev1Rows) {
    const data = BigInt(row.tick) < cutoffTick ? optionalRecord(row.data) : undefined;
    if (!data) continue;
    if (row.type === workbookPresentationType) {
      const pRef = optionalRecord(data.paper);
      if (pRef?.id !== paper.id) continue;
      const isPrint = 'issuanceId' in data;
      const isSolution = data.kind === 'solution' && hasItem(data.items, itemId);
      const live = livePresById.get(row.id);
      const isDisplay = !questionDisplayed && live !== undefined && row.author === 'learner' &&
        data.kind === 'question' && data.phase === 'displayed' && pRef.rev === paper.rev &&
        !isPrint && !('attemptRef' in data) && hasItem(data.items, itemId) && typeof data.permit === 'string' && sameJsonValue(row.data, live.data);
      if (!isPrint && !isSolution && !isDisplay) continue;
      const birth = await birthOf(readTx, row.id, workbookPresentationType, [recordWorkbookPresentationCommand]);
      if (!birth) continue;
      printed ||= isPrint;
      solutionPresented ||= isSolution;
      if (isDisplay && birth.author === 'learner') {
        const permitId = tryFactId(data.permit);
        const permit = permitId ? await openFactOrNull(storageRead, permitId, { mode: 'following' }) : undefined;
        if (permit && allowsPurpose(permit.purpose, 'storage')) questionDisplayed = true;
      }
    } else if (!priorAttemptFeedback && row.type === workbookAttemptType && row.author === 'learner' &&
        data.paperId === paper.id && hasFeedbackFor(data, itemId) &&
        await birthOf(readTx, row.id, workbookAttemptType, [submitWorkbookAttemptCommand], 'learner')) {
      priorAttemptFeedback = true;
    }
  }
  const { events, omitted } = await readActivityHelpEvents(tx, read, { activities: [paper.id], cutoff, mode: 'pinned', includeOpens: true }, undefined, unavailable);
  const revs = new Set<Revision>([paper.rev, rev1]);
  for (const { value } of events) {
    if ((value.kind === 'opened' || value.kind === 'displayed') && value.mount.issuance.id === paper.id) revs.add(value.mount.issuance.rev);
  }
  const mounts: HelpTarget[] = [...revs].map(rev => ({ activityId: paper.id, issuance: { id: paper.id, rev }, item: { itemId } }));
  const relevant = events.filter(({ value }) => (value.kind === 'opened' || value.kind === 'displayed') && mounts.some(mount => helpAppliesTo(value, mount)));
  const history = await workbookItemHistory(tx, { paper, itemId }, cutoff, undefined, windowStart);
  const complete = questionDisplayed && !printed && !solutionPresented && !priorAttemptFeedback && !omitted &&
    !relevant.some(({ value }) => value.kind === 'opened') && !history.cross_help;
  return { process: projectMountedHelpProcess(submission, cutoff, mounts, relevant, complete), relevant };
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
