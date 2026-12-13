import {
  countStorageOnlyFacts, derivationId, listLiveFactRows, readAvailable, snapshotFactReaders,
  type FactSnapshot, type LiveFactRow, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { materialType } from '@mangekyo/module-activity/views/library-values';
import { organizerNote, organizerNoteType } from '@mangekyo/module-activity/views/organizer-note';
import { allowsPurpose, memoAsync, tryOr } from '@mangekyo/module-activity/views/validation';
import { formalItemOutcome } from '@mangekyo/module-activity/views/workbook';
import {
  workbookAttempt, workbookAttemptType, workbookFormalAssessmentType, workbookRubricAssessmentType,
} from '@mangekyo/module-activity/views/workbook-values';
import { extractDiscipline } from '@mangekyo/module-content/views/knowledge-graph-overview';
import { subjectFromTitle } from '@mangekyo/module-content/views/textbook-view';
import { arr, canonicalErrorStage, DAY_MS, ERROR_STAGE_META, rec, str } from '@mangekyo/module-learner/views/mastery';
import { estimateBlockTokens, type ContextCandidateItem } from '@mangekyo/module-companion/views/learner-context-assembler';
import { truncateCodepoints } from '@mangekyo/module-companion/views/recall-budget';
import { intakeIdFor, purpose, toWitness } from '../core/identity.ts';
import { cleanRecallExcerpt, permitsRecallFact, workbookRecallItemId } from './companion-recall.ts';
import { formalAssessmentSlotKey, readWorkbookAssessment } from '../core/workbook-assessment-read.ts';
import {
  readWorkspaceAppealGrades, readWorkspaceAttemptAssessments, workspaceAssessmentBasis, workspaceToolError,
  type WorkspaceAssessmentBasis,
} from './workspace-read.ts';
import { listMemoryHolds } from './memory-holds.ts';
import { openWorkbookQuestionSources, resolveSource, type SourceTrack, type WorkspaceSourceRecipient } from './source-read.ts';

export const companionOriginalTypes = [materialType, organizerNoteType];

type StudyEntry = {
  id: string; rev: number; subject: string; title: string;
  kind: 'material' | 'note' | 'attempt'; mistakes: number; excerpt: string;
};
type Item = { value: StudyEntry; sources: Parameters<SourceTrack>[]; grades: WorkspaceAssessmentBasis[] };
export type TrackGrade = (grade: WorkspaceAssessmentBasis) => void;
const recentWindow = 45 * DAY_MS;
const discipline = (value: unknown) => {
  const label = extractDiscipline(value);
  return label && (subjectFromTitle(label) ?? label);
};

async function formalGrade(
  tx: ReadTransaction, attempt: ReturnType<typeof workbookAttempt>, fact: FactSnapshot, maySend: WorkspaceSourceRecipient,
  grades: Item['grades'],
) {
  const release = attempt.paper.assessmentRelease;
  if (!release) return;
  const grade = await readWorkbookAssessment(tx, release, fact.ref, { purpose, maySend });
  if (grade.state !== 'complete' || !('derivationId' in grade) || !grade.derivationId) return;
  const slotType = workbookFormalAssessmentType;
  const slotKey = formalAssessmentSlotKey(slotType, grade.releaseRef, grade.submissionRef);
  const basis = await workspaceAssessmentBasis(tx, {
    kind: 'slot', mode: 'following', slotType, slotKey, derivationId: derivationId(grade.derivationId),
  }, maySend);
  if (!basis) return;
  grades.push(basis);
  return grade;
}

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
    if (!subject || !root || (check && !await check(root))) return;
    return { subject, sources };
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
  for (const row of candidates) {
    if (row.type !== workbookAttemptType || held.has(row.id)) continue;
    const pending = trackGrade && arr(rec(row.data).feedback).some(f => rec(f).result === 'pending');
    if (!pending && !workbookRecallItemId(row.data)) continue;
    const at = Date.parse(str(rec(row.data).submittedAt));
    if (!(at <= nowMs && nowMs - at <= recentWindow)) continue;
    const fact = await readAvailable(() => read.fact(row.id, { mode: 'following' }));
    if (!fact || !tryOr(() => workbookAttempt(fact.value))) continue;
    const sources: Item['sources'] = [[fact, 'following']];
    const opened = await openWorkbookQuestionSources(tx, fact, {
      purpose, maySend, track: (...args) => { sources.push(args); },
    });
    if (!opened) continue;
    const { paper, feedback } = opened.attempt;
    const title = truncateCodepoints(cleanRecallExcerpt(paper.title), 48);
    const fallback = discipline(paper) ?? subjectFromTitle(title) ??
      (paper.materialId && subjects.get(paper.materialId)) ?? '未分类';
    const grades: Item['grades'] = [];
    const assessed = trackGrade
      ? await readWorkspaceAttemptAssessments(tx, fact, maySend, b => grades.push(b), (...args) => { sources.push(args); })
      : undefined;
    const appeals = !trackGrade
      ? await readWorkspaceAppealGrades(tx, fact, maySend, (...args) => { sources.push(args); })
      : undefined;
    const formal = trackGrade ? await formalGrade(tx, opened.attempt, fact, maySend, grades) : undefined;
    const wrong = feedback.flatMap(f => {
      const grade = assessed?.assessments.find(a => a.questionId === f.questionId);
      const appeal = appeals?.get(f.questionId);
      const projected = formalItemOutcome(paper, f.questionId, formal);
      const result = grade?.verdict ?? appeal?.verdict ?? projected?.result ?? f.result;
      if (result !== 'incorrect' && result !== 'partial') return [];
      const errorStage = grade ? canonicalErrorStage('errorStage' in grade && grade.errorStage) : projected?.errorStage ?? f.errorStage;
      return [{ questionId: f.questionId, result, errorStage }];
    });
    const bySubject = new Map<string, { excerpts: string[]; concepts: Set<string>; sources: Item['sources'] }>();
    for (const f of wrong) {
      const index = paper.questions.findIndex(q => q.id === f.questionId);
      const question = paper.questions[index];
      if (!question) continue;
      let linked;
      for (const id of question.conceptIds ?? []) {
        const match = await conceptSubject(id);
        if (match) { linked = { id, ...match }; break; }
      }
      const bank = question.kind === 'bank' && sources.find(([fact]) =>
        fact.ref.id === question.sourceQuestionRef.id && fact.ref.rev === question.sourceQuestionRef.rev);
      const subject = linked?.subject ?? (bank ? discipline(bank[0].value) : undefined) ?? fallback;
      const group = bySubject.get(subject) ?? { excerpts: [], concepts: new Set<string>(), sources: [...sources] };
      if (linked && !group.concepts.has(linked.id)) {
        group.sources.push(...linked.sources);
        group.concepts.add(linked.id);
      }
      const stage = f.errorStage ? '·' + ERROR_STAGE_META[f.errorStage].shortLabel : '';
      group.excerpts.push(`第${index + 1}题${f.result === 'partial' ? '部分正确' : '答错'}${stage}`);
      bySubject.set(subject, group);
    }
    for (const [subject, group] of bySubject) {
      await add({
        id: row.id, rev: row.currentRev, title, subject, kind: 'attempt',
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
  const examTitle = truncateCodepoints(str(e.title) || arr(e.scope).map(str).join('、'), 10);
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
