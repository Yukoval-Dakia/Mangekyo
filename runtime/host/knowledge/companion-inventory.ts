import { examScopeTitle } from '@mangekyo/contracts';
import {
  countStorageOnlyFacts, listLiveFactRows, readAvailable, snapshotFactReaders,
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
import { subjectFromTitle } from '@mangekyo/module-content/views/textbook-view';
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
import { resolveSource, type SourceTrack, type WorkspaceSourceRecipient } from './source-read.ts';

export const companionOriginalTypes = [materialType, organizerNoteType];

type StudyEntry = {
  id: string; rev: number; subject: string; title: string;
  concepts?: { id: string; title: string }[];
  kind: 'material' | 'note' | 'attempt'; mistakes: number; excerpt: string;
};
type Item = { value: StudyEntry; sources: Parameters<SourceTrack>[]; grades: WorkspaceAssessmentBasis[] };
export type TrackGrade = (grade: WorkspaceAssessmentBasis) => void;
const recentWindow = 45 * DAY_MS;
const discipline = (value: unknown) => {
  const label = extractDiscipline(value);
  return label && (subjectFromTitle(label) ?? label);
};

export async function readCompanionInventory(
  tx: ReadTransaction, recipient: WorkspaceSourceRecipient, nowMs: number,
  trackGrade?: TrackGrade, holds?: ReadonlySet<string>, rows?: readonly LiveFactRow[],
  check?: (fact: FactSnapshot) => Promise<boolean>,
) {
  const held = holds ?? await listMemoryHolds(tx);
  const verdicts = ['incorrect', 'partial'];
  const unauthorizedAttemptCount = await countStorageOnlyFacts(tx, {
    type: workbookAttemptType, timeField: 'submittedAt', parentField: 'paperId', excludedIds: [...held],
    since: new Date(nowMs - recentWindow).toISOString(), through: new Date(nowMs).toISOString(),
    containsAny: verdicts.map(result => ({ feedback: [{ result }] })),
    resultSlot: { type: workbookRubricAssessmentType, factField: 'attemptId', verdictField: 'verdict', verdicts },
    formalSlotType: workbookFormalAssessmentType,
  });
  const notice = unauthorizedAttemptCount
    ? { unauthorizedAttemptCount, notice: `另有${unauthorizedAttemptCount}份近期练习未开启同伴读取授权，开启后可跨科复盘` }
    : undefined;
  const candidates = rows?.filter(row => allowsPurpose(row.purpose, purpose)) ?? await listLiveFactRows(tx, {
    types: [...companionOriginalTypes, workbookAttemptType], purpose, order: 'changed_desc',
  });
  const maySend: WorkspaceSourceRecipient = Object.assign(
    (fact: FactSnapshot) => !held.has(fact.ref.id) && permitsRecallFact(fact) && recipient(fact),
    recipient.recipientId ? { recipientId: recipient.recipientId } : {},
  );
  const read = snapshotFactReaders(tx)(purpose, maySend);
  const conceptSubject = memoAsync(async (id: string) => {
    const sources: Item['sources'] = [];
    const concept = await resolveSource(tx, id, {
      recipient: 'workspace', maySend, track: (...args) => { sources.push(args); },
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
    for (const [fact] of sources) if (!maySend(fact) || (check && !await check(fact))) return;
    items.push({ value, sources, grades });
    if (value.kind === 'material') subjects.set(value.id, value.subject);
  }
  for (const row of materials) {
    const sources: Item['sources'] = [];
    const track: SourceTrack = (...args) => { sources.push(args); };
    const access = { recipient: 'workspace' as const, maySend, track };
    const note = row.type === organizerNoteType ? tryOr(() => organizerNote(row.data)) : undefined;
    if (row.type === organizerNoteType && !note) continue;
    const parent = note?.source && await resolveSource(tx, note.source.id, access, 'following', read);
    if (note?.source && parent?.sourceRef.fact.type !== materialType) continue;
    const source = await resolveSource(tx, row.id, access, 'following', read);
    if (!source) continue;
    const title = truncateCodepoints(cleanRecallExcerpt(source.title), 48);
    const subject = discipline(row.data) ?? subjectFromTitle(title) ?? subjectFromTitle(parent?.title ?? '') ?? '未分类';
    await add({
      id: row.id, rev: row.currentRev, title, subject, kind: note ? 'note' : 'material', mistakes: 0, excerpt: '已授权原件',
    }, sources);
  }
  const { items: causes } = await readMisconceptions(tx, maySend);
  for (const row of candidates) {
    if (row.type !== workbookAttemptType || held.has(row.id)) continue;
    const pending = trackGrade && arr(rec(row.data).feedback).some(f => rec(f).result === 'pending');
    if (!pending && !workbookRecallItemId(row.data)) continue;
    const at = Date.parse(str(rec(row.data).submittedAt));
    if (!(at <= nowMs && nowMs - at <= recentWindow)) continue;
    const fact = await readAvailable(() => read.fact(row.id, { mode: 'following' }));
    if (!fact) continue;
    const result = await readGradedMistakes(tx, fact, maySend, Boolean(trackGrade));
    if (!result) continue;
    const { paper, sources, grades, wrong } = result;
    const title = truncateCodepoints(cleanRecallExcerpt(paper.title), 48);
    const fallback = discipline(paper) ?? subjectFromTitle(title) ??
      (paper.materialId && subjects.get(paper.materialId)) ?? '未分类';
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
      const cause = causes.find(c => c.value.sourceRefs.some(r => r.id === fact.ref.id && r.itemId === f.questionId));
      if (cause) for (const s of misconceptionWitnesses(cause)) group.sources.push([s, 'following']);
      const stage = f.errorStage ? '·' + ERROR_STAGE_META[f.errorStage].shortLabel : '';
      const reminder = cause && cause.value.patternKey !== 'unclassified' ? '，' + cause.value.rule : '';
      group.excerpts.push(`第${index + 1}题${f.result === 'partial' ? '部分正确' : '答错'}${stage}${reminder}`);
      bySubject.set(subject, group);
    }
    for (const [subject, group] of bySubject) {
      await add({
        id: row.id, rev: row.currentRev, title, subject, kind: 'attempt',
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
  return { items: ordered, notice };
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
    const outline = originals.some(i => /大纲|考纲/u.test(i.value.title)) ? '含大纲' : '';
    const mistakes = group.reduce((n, i) => n + i.value.mistakes, 0);
    const next = text + ' ' + truncateCodepoints(subject, 8) + originals.length + '/' + mistakes + outline;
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

export async function searchCompanionSubject(
  tx: ReadTransaction, args: Record<string, unknown>, track: SourceTrack, maySend: WorkspaceSourceRecipient, trackGrade?: TrackGrade,
) {
  if (Object.keys(args).length !== 1 || typeof args.subject !== 'string' || !args.subject.trim())
    return workspaceToolError('invalid_args', 'subject', '按学科复盘时请单独传学科名或「全部」。');
  const subject = args.subject.trim();
  const { items, notice } = await readCompanionInventory(tx, maySend, Date.now(), trackGrade);
  const hits = items.filter(item => subject === '全部' || item.value.subject === subject);
  const results = hits.slice(0, 32).map(({ value, sources, grades }) => {
    for (const source of sources) track(...source);
    if (trackGrade) grades.forEach(trackGrade);
    return value;
  });
  return JSON.stringify({ ...notice, results, truncated: hits.length > results.length });
}
