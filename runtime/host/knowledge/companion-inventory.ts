import { examScopeTitle } from '@mangekyo/contracts';
import {
  countStorageOnlyFacts, iterateObjectCatalog, readAvailable, snapshotFactReaders,
  type FactSnapshot, type LiveFactRow, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { materialType } from '@mangekyo/module-activity/views/library-values';
import { organizerNote, organizerNoteType } from '@mangekyo/module-activity/views/organizer-note';
import { allowsPurpose, memoAsync, tryOr } from '@mangekyo/module-activity/views/validation';
import { misconceptionWitnesses, readGradedMistakes, readMisconceptions } from './misconceptions.ts';
import {
  workbookAttemptType, workbookFormalAssessmentType, workbookRubricAssessmentType,
} from '@mangekyo/module-activity/views/workbook-values';
import { extractDiscipline } from '@mangekyo/module-content/views/knowledge-graph-overview';
import { arr, DAY_MS, ERROR_STAGE_META, rec, str } from '@mangekyo/module-learner/views/mastery';
import { estimateBlockTokens, type ContextCandidateItem } from '@mangekyo/module-companion/views/learner-context-assembler';
import { truncateCodepoints } from '@mangekyo/module-companion/views/recall-budget';
import { intakeIdFor, purpose, toWitness } from '../core/identity.ts';
import { cleanRecallExcerpt, permitsRecallFact, workbookRecallItemId } from './companion-recall.ts';
import {
  workspaceToolError,
  type WorkspaceAssessmentBasis,
} from './workspace-read.ts';
import { listMemoryHolds } from './memory-holds.ts';
import { decodeReadCursor, encodeReadCursor, readCursorAuthority } from './read-cursor.ts';
import { resolveSource, type SourceTrack, type WorkspaceSourceRecipient } from './source-read.ts';

export const companionOriginalTypes = [materialType, organizerNoteType];

type StudyEntry = {
  id: string; rev: number; subject: string; title: string;
  concepts?: { id: string; title: string }[];
  kind: 'material' | 'note' | 'attempt'; mistakes: number; excerpt: string;
  submittedAt?: string;
};
type Item = { value: StudyEntry; sources: Parameters<SourceTrack>[]; grades: WorkspaceAssessmentBasis[] };
export type TrackGrade = (grade: WorkspaceAssessmentBasis) => void;
const recentWindow = 45 * DAY_MS;
const inventoryScanLimit = 1024;
const inventoryScanPageSize = 128;
const inventoryPageSize = 32;
const inventoryMaxPageBytes = 12 * 1024;
const allowedInventoryKeys = new Set(['subject', 'cursor', 'since']);
const discipline = (value: unknown) => extractDiscipline(value);

export type InventoryWindowOptions = Readonly<{
  sinceMs?: number;
  untilMs?: number;
  olderOnly?: boolean;
}>;

export async function readCompanionInventory(
  tx: ReadTransaction, recipient: WorkspaceSourceRecipient, nowMs: number,
  trackGrade?: TrackGrade, holds?: ReadonlySet<string>, rows?: readonly LiveFactRow[],
  check?: (fact: FactSnapshot) => Promise<boolean>,
  windowOpts?: InventoryWindowOptions,
) {
  const held = holds ?? await listMemoryHolds(tx);
  const olderOnly = windowOpts?.olderOnly === true;
  const untilMs = windowOpts?.untilMs ?? nowMs;
  const sinceMs = olderOnly ? -Infinity : (windowOpts?.sinceMs ?? (nowMs - recentWindow));
  const verdicts = ['incorrect', 'partial'];
  const unauthorizedAttemptCount = olderOnly ? 0 : await countStorageOnlyFacts(tx, {
    type: workbookAttemptType, timeField: 'submittedAt', parentField: 'paperId', excludedIds: [...held],
    since: new Date(Math.max(0, sinceMs)).toISOString(), through: new Date(untilMs).toISOString(),
    containsAny: verdicts.map(result => ({ feedback: [{ result }] })),
    resultSlot: { type: workbookRubricAssessmentType, factField: 'attemptId', verdictField: 'verdict', verdicts },
    formalSlotType: workbookFormalAssessmentType,
  });
  const notice = unauthorizedAttemptCount
    ? { unauthorizedAttemptCount, notice: `另有${unauthorizedAttemptCount}份近期练习未开启同伴读取授权，开启后可跨科复盘` }
    : undefined;
  let candidates: LiveFactRow[];
  let scanTruncated = false;
  if (rows) {
    candidates = rows.filter(row => allowsPurpose(row.purpose, purpose));
  } else {
    candidates = [];
    for await (const row of iterateObjectCatalog(tx, {
      types: [...companionOriginalTypes, workbookAttemptType],
      purpose,
      order: 'changed_desc',
      pageSize: inventoryScanPageSize,
    })) {
      if (candidates.length >= inventoryScanLimit) {
        scanTruncated = true;
        break;
      }
      candidates.push(row);
    }
  }
  const maySend: WorkspaceSourceRecipient = Object.assign(
    (fact: FactSnapshot) => !held.has(fact.ref.id) && permitsRecallFact(fact) && recipient(fact),
    recipient.recipientId ? { recipientId: recipient.recipientId } : {},
  );
  const read = snapshotFactReaders(tx)(purpose, maySend);
  const conceptSubject = memoAsync(async (id: string) => {
    const sources: Item['sources'] = [];
    const concept = await resolveSource(tx, id, {
      recipient: 'workspace', maySend, held, track: (...args) => { sources.push(args); },
    }, 'following', read);
    if (concept?.kind !== 'concept') return;
    const root = sources.find(([fact]) => fact.ref.id === id)?.[0];
    const subject = discipline(root?.value);
    if (!root || (check && !await check(root))) return;
    return { subject, sources, title: truncateCodepoints(cleanRecallExcerpt(concept.title), 48) };
  });
  const items: Item[] = [];
  const materials = candidates.filter(row => companionOriginalTypes.includes(row.type) && !held.has(row.id));
  await read.preloadFollowing(materials.flatMap(({ id, type }) => type === materialType ? [id, intakeIdFor(id)] : [id]));
  const subjects = new Map<string, string>();
  async function add(value: StudyEntry, sources: Item['sources'], grades: Item['grades'] = []) {
    for (const [fact] of sources) if (!maySend(fact) || (check && !await check(fact))) return false;
    items.push({ value, sources, grades });
    if (value.kind === 'material') subjects.set(value.id, value.subject);
    return true;
  }
  for (const row of materials) {
    const sources: Item['sources'] = [];
    const track: SourceTrack = (...args) => { sources.push(args); };
    const access = { recipient: 'workspace' as const, maySend, held, track };
    const note = row.type === organizerNoteType ? tryOr(() => organizerNote(row.data)) : undefined;
    if (row.type === organizerNoteType && !note) continue;
    const parent = note?.source && await resolveSource(tx, note.source.id, access, 'following', read);
    if (note?.source && parent?.sourceRef.fact.type !== materialType) continue;
    const source = await resolveSource(tx, row.id, access, 'following', read);
    if (!source) continue;
    const title = truncateCodepoints(cleanRecallExcerpt(source.title), 48);
    const parentRoot = parent && sources.find(([fact]) => fact.ref.id === parent.id)?.[0];
    const subject = discipline(row.data) ?? (parentRoot ? discipline(parentRoot.value) : undefined) ?? '未分类';
    if (olderOnly) {
      if (!note) subjects.set(row.id, subject);
      continue;
    }
    await add({
      id: row.id, rev: row.currentRev, title, subject, kind: note ? 'note' : 'material', mistakes: 0, excerpt: '已授权原件',
    }, sources);
  }
  // Only a verified wrong answer can use a misconception as part of its inventory entry.
  const loadCauses = memoAsync(async () => (await readMisconceptions(tx, maySend)).items);
  const olderSubjects = new Set<string>();
  for (const row of candidates) {
    if (row.type !== workbookAttemptType || held.has(row.id)) continue;
    const pending = trackGrade && arr(rec(row.data).feedback).some(f => rec(f).result === 'pending');
    if (!pending && !workbookRecallItemId(row.data)) continue;
    const submittedAt = str(rec(row.data).submittedAt);
    const at = Date.parse(submittedAt);
    if (!Number.isFinite(at)) continue;
    const isOlder = olderOnly ? at < untilMs : at < sinceMs;
    const inWindow = olderOnly ? at < untilMs : (at <= untilMs && at >= sinceMs);
    if (!inWindow && !isOlder) continue;
    const fact = await readAvailable(() => read.fact(row.id, { mode: 'following' }));
    if (!fact) continue;
    const result = await readGradedMistakes(tx, fact, maySend, Boolean(trackGrade));
    if (!result) continue;
    const { paper, sources, grades, wrong } = result;
    const title = truncateCodepoints(cleanRecallExcerpt(paper.title), 48);
    const fallback = discipline(paper) ?? (paper.materialId && subjects.get(paper.materialId)) ?? '未分类';
    const bySubject = new Map<string, { excerpts: string[]; concepts: Map<string, string>; sources: Item['sources'] }>();
    for (const f of wrong) {
      const index = paper.questions.findIndex(q => q.id === f.questionId);
      const question = paper.questions[index];
      if (!question) continue;
      const concepts = [];
      for (const id of question.conceptIds ?? []) {
        const match = await conceptSubject(id);
        if (match) concepts.push({ id, ...match });
      }
      const bank = question.kind === 'bank' && sources.find(([fact]) =>
        fact.ref.id === question.sourceQuestionRef.id && fact.ref.rev === question.sourceQuestionRef.rev);
      const subject = concepts.find(c => c.subject)?.subject ?? (bank ? discipline(bank[0].value) : undefined) ?? fallback;
      const group = bySubject.get(subject) ?? { excerpts: [], concepts: new Map<string, string>(), sources: [...sources] };
      for (const linked of concepts) {
        if (group.concepts.has(linked.id) || group.concepts.size >= 8) continue;
        group.sources.push(...linked.sources);
        group.concepts.set(linked.id, linked.title);
      }
      const cause = (await loadCauses()).find(c =>
        c.value.sourceRefs.some(r => r.id === fact.ref.id && r.itemId === f.questionId));
      if (cause) for (const s of misconceptionWitnesses(cause)) group.sources.push([s, 'following']);
      const stage = f.errorStage ? '·' + ERROR_STAGE_META[f.errorStage].shortLabel : '';
      const reminder = cause && cause.value.patternKey !== 'unclassified' ? '，' + cause.value.rule : '';
      group.excerpts.push(`第${index + 1}题${f.result === 'partial' ? '部分正确' : '答错'}${stage}${reminder}`);
      bySubject.set(subject, group);
    }
    for (const [subject, group] of bySubject) {
      if (!inWindow) {
        let allowed = true;
        for (const [f] of group.sources) if (!maySend(f) || (check && !await check(f))) { allowed = false; break; }
        if (allowed) olderSubjects.add(subject);
        continue;
      }
      await add({
        id: row.id, rev: row.currentRev, title, subject, kind: 'attempt', submittedAt,
        ...(group.concepts.size && { concepts: [...group.concepts].map(([id, title]) => ({ id, title })) }),
        mistakes: group.excerpts.length, excerpt: group.excerpts.slice(0, 4).join('、'),
      }, group.sources, grades);
    }
  }
  // Alternate subjects and record kinds before applying any page or byte limit.
  const groups = Map.groupBy(items, i => JSON.stringify([i.value.subject, i.value.kind]));
  const ordered: Item[] = [];
  for (let i = 0; ordered.length < items.length; i++) {
    for (const group of groups.values()) if (group[i]) ordered.push(group[i]!);
  }
  return { items: ordered, notice, olderSubjects, truncated: scanTruncated, incomplete: scanTruncated };
}

export function inventoryWitnesses(item: Item) {
  return item.sources.map(([fact, mode]) => toWitness(fact, mode ?? 'following'));
}

export function companionProfile(
  { items, notice }: Awaited<ReturnType<typeof readCompanionInventory>>,
  goal?: FactSnapshot, exam?: FactSnapshot, trackGrade?: TrackGrade,
): ContextCandidateItem {
  const basis: ReturnType<typeof inventoryWitnesses> = [goal, exam].flatMap(f => f ? [toWitness(f, 'following')] : []);
  const label = '复习索引';
  const g = rec(goal?.value), e = rec(exam?.value);
  const target = truncateCodepoints(str(g.text) || str(g.title) || str(g.goal), 16);
  const scope = [...new Set(arr(e.scope).map(str).map(examScopeTitle))];
  const examTitle = truncateCodepoints(str(e.title) || scope.join('、'), 10);
  let text = [
    notice?.notice, target && '目标' + target, exam && '考试' + truncateCodepoints(str(e.date), 10) + examTitle,
    items.length ? '获准原件/近45天错题' : '未列出不代表没有资料',
  ].filter(Boolean).join(' ');
  for (const [subject, group] of Map.groupBy(items, i => i.value.subject)) {
    const originals = group.filter(i => i.value.kind !== 'attempt');
    const mistakes = group.reduce((n, i) => n + i.value.mistakes, 0);
    const next = text + ' ' + truncateCodepoints(subject, 8) + originals.length + '/' + mistakes;
    if (estimateBlockTokens(`- (${label}) ${next}…`) > 150) {
      text += '…';
      break;
    }
    text = next;
    basis.push(...group.flatMap(inventoryWitnesses));
    if (trackGrade) for (const item of group) item.grades.forEach(trackGrade);
  }
  return {
    blockId: 'B3', sourceLabel: label, provenance: 'system_guard', text, basis, priority: 1, regionMaxTokens: 150,
  };
}

type InventoryCursorState = Readonly<{ a: number; w: 'recent' | 'older' | 'explicit'; o: number }>;

function parseInventoryCursor(raw: unknown): InventoryCursorState | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const row = raw as Record<string, unknown>;
  if (Object.keys(row).some(k => k !== 'a' && k !== 'w' && k !== 'o')) return undefined;
  const { a, w, o } = row;
  if (typeof a !== 'number' || !Number.isFinite(a) || a < 0) return undefined;
  if (w !== 'recent' && w !== 'older' && w !== 'explicit') return undefined;
  if (typeof o !== 'number' || !Number.isSafeInteger(o) || o < 0 || o > 100_000) return undefined;
  return { a, w, o };
}

function parseInventorySince(value: unknown): string | null | undefined {
  if (value === undefined) return null;
  if (typeof value !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value)) {
    return undefined;
  }
  const time = new Date(value);
  const day = new Date(value.slice(0, 10));
  if (
    Number.isNaN(time.valueOf()) || Number.isNaN(day.valueOf()) ||
    day.toISOString().slice(0, 10) !== value.slice(0, 10)
  ) {
    return undefined;
  }
  return time.toISOString();
}

export async function searchCompanionSubject(
  tx: ReadTransaction, args: Record<string, unknown>, track: SourceTrack, maySend: WorkspaceSourceRecipient, trackGrade?: TrackGrade,
) {
  const keys = Object.keys(args);
  if (keys.some(k => !allowedInventoryKeys.has(k)) || typeof args.subject !== 'string' || !args.subject.trim()) {
    return workspaceToolError('invalid_args', 'subject', '按学科复盘时请传学科名或「全部」，可选 cursor 或 since。');
  }
  const subject = args.subject.trim();
  const parsedSince = parseInventorySince(args.since);
  if (parsedSince === undefined) {
    return workspaceToolError('invalid_args', 'since', 'since 需为有效的 ISO 日期或带时区的 ISO 时间。');
  }
  const authority = await readCursorAuthority(tx, {
    entry: 'companion_inventory',
    purpose,
    recipient: `workspace:${maySend.recipientId ?? ''}`,
    query: { subject, since: parsedSince },
  });
  let state: InventoryCursorState = {
    a: Date.now(), w: parsedSince ? 'explicit' : 'recent', o: 0,
  };
  if (args.cursor !== undefined) {
    const decoded = decodeReadCursor(args.cursor, authority, parseInventoryCursor);
    if (!decoded.ok) {
      const { cursor: _c, ...retry } = args;
      return workspaceToolError(
        decoded.code, 'cursor', decoded.message,
        decoded.code === 'basis_stale' ? { tool: 'search_learning', args: retry, why: '去掉旧分页位置，重新盘点。' } : undefined,
      );
    }
    state = decoded.payload;
  }
  const anchorNowMs = state.a;
  const recentStartMs = anchorNowMs - recentWindow;
  const windowOpts: InventoryWindowOptions = state.w === 'older'
    ? { untilMs: recentStartMs, olderOnly: true }
    : state.w === 'explicit' && parsedSince
      ? { sinceMs: Date.parse(parsedSince), untilMs: anchorNowMs }
      : { sinceMs: recentStartMs, untilMs: anchorNowMs };
  const { items, notice, olderSubjects, truncated: scanTruncated } = await readCompanionInventory(
    tx, maySend, anchorNowMs, trackGrade, undefined, undefined, undefined, windowOpts,
  );
  const hits = items.filter(item => subject === '全部' || item.value.subject === subject);
  const results: StudyEntry[] = [];
  let usedBytes = 0;
  let nextOffset = state.o;
  for (let i = state.o; i < hits.length; i += 1) {
    const entry = hits[i]!;
    const bytes = Buffer.byteLength(JSON.stringify(entry.value)) + 2;
    if (results.length >= inventoryPageSize || (results.length > 0 && usedBytes + bytes > inventoryMaxPageBytes)) break;
    for (const source of entry.sources) track(...source);
    if (trackGrade) entry.grades.forEach(trackGrade);
    results.push(entry.value);
    usedBytes += bytes;
    nextOffset = i + 1;
  }
  const hasMoreInWindow = nextOffset < hits.length;
  const hasOlderForSubject = state.w === 'recent' && (
    subject === '全部' ? olderSubjects.size > 0 : olderSubjects.has(subject)
  );
  const nextState: InventoryCursorState | undefined = hasMoreInWindow
    ? { a: anchorNowMs, w: state.w, o: nextOffset }
    : hasOlderForSubject
      ? { a: anchorNowMs, w: 'older', o: 0 }
      : undefined;
  const nextCursor = nextState ? encodeReadCursor(authority, nextState) : undefined;
  const truncated = Boolean(nextCursor) || scanTruncated;
  return JSON.stringify({
    ...notice,
    results,
    truncated,
    incomplete: truncated,
    hasOlderWindow: hasOlderForSubject,
    window: {
      kind: state.w,
      since: state.w === 'older' ? null : new Date(windowOpts.sinceMs ?? recentStartMs).toISOString(),
      until: new Date(windowOpts.untilMs ?? anchorNowMs).toISOString(),
    },
    ...(nextCursor ? { cursor: nextCursor, nextCursor } : {}),
  });
}
