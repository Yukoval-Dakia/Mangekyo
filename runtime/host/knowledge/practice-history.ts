import {
  isFactUnavailable, listFactsStatus, readAvailable, snapshotFactReaders,
  type FactId, type FactSnapshot, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { readConceptAttemptEvidence, type ConceptEvidenceRow } from '@mangekyo/module-activity/views/concept-evidence';
import { previewEvidence, searchEvidence, sha256Hex } from '@mangekyo/executor-agent-platform';
import { submissionFields, type PracticeSelection } from '@mangekyo/teaching/workspace-tools';
import { optionalRecord } from '@mangekyo/module-activity/views/validation';
import { workbookAttempt, workbookAttemptType } from '@mangekyo/module-activity/views/workbook-values';
import { workbookCorrection, workbookCorrectionType } from '@mangekyo/module-activity/views/workbook-correction-values';
import { assetType } from '@mangekyo/module-content/views/asset-contract';
import { conceptLinksFromSnap } from '@mangekyo/module-content/views/knowledge-edge';
import {
  compareIndependentMoments, describePracticeContrasts, independentObservation, selectPracticeContrasts,
} from '@mangekyo/module-learner/views/diagnosis-slice';
import type { FlowGraphSnapshot } from '@mangekyo/module-learner/views/record-flow';
import { createExternalSourceReader } from '../core/external-source-host.ts';
import { purpose } from '../core/identity.ts';
import { teachingRecipient } from './context-focus.ts';
import { listMemoryHolds } from './memory-holds.ts';
import { decodeReadCursor, encodeReadCursor, readCursorAuthority } from './read-cursor.ts';
import { openWorkbookQuestionSources, type SourceTrack, type WorkspaceSourceRecipient } from './source-read.ts';
import { workspaceAssessmentBasis, type WorkspaceAssessmentBasis } from './workspace-read.ts';

const maxConceptsPerPage = 3;
const maxCatalogItemsPerPage = 24;
const maxTrajectorySamplesPerPage = 12;
const maxTrajectoryBytes = 12 * 1024;

type TrajectoryCursorState = Readonly<{ c: number; s: number }>;
type CatalogCursorState = Readonly<{ o: number }>;

function parseTrajectoryCursor(raw: unknown): TrajectoryCursorState | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const row = raw as Record<string, unknown>;
  if (Object.keys(row).some(k => k !== 'c' && k !== 's')) return undefined;
  const { c, s } = row;
  if (typeof c !== 'number' || !Number.isSafeInteger(c) || c < 0 || c > 500) return undefined;
  if (typeof s !== 'number' || !Number.isSafeInteger(s) || s < 0 || s > 10_000) return undefined;
  return { c, s };
}

function parseCatalogCursor(raw: unknown): CatalogCursorState | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const row = raw as Record<string, unknown>;
  if (Object.keys(row).length !== 1 || typeof row.o !== 'number' || !Number.isSafeInteger(row.o) ||
      row.o < 1 || row.o > 10_000) return undefined;
  return { o: row.o };
}

function topicsFor(root: FactSnapshot, links: ReturnType<typeof conceptLinksFromSnap>) {
  if (root.type === assetType && optionalRecord(root.value)?.kind === 'concept') return [root.ref.id];
  if (root.type !== workbookAttemptType) return [];
  const topics = new Set<FactId>();
  for (const q of workbookAttempt(root.value).paper.questions) {
    q.conceptIds?.forEach(id => topics.add(id));
    const ref = q.sourceQuestionRef;
    if (ref) for (const link of links) {
      if (link.questionId === ref.id && link.questionRev === ref.rev) topics.add(link.conceptId);
    }
  }
  return [...topics];
}

function excerpt(value: string | number | null | undefined, limit: number) {
  if (value == null) return null;
  const text = String(value).trim();
  return text.length > limit ? text.slice(0, limit).toWellFormed() + '…' : text;
}

// Resolving a title, date or revision is navigation, even for one search hit.
export function practiceDirectoryEntry(fact: FactSnapshot) {
  const attempt = workbookAttempt(fact.value);
  const { id, rev } = fact.ref;
  const items = attempt.paper.questions.filter(q => !attempt.focusIds || attempt.focusIds.includes(q.id)).length;
  return {
    ok: true as const, id, rev, kind: 'attempt', title: excerpt(attempt.paper.title, 80),
    submittedAt: attempt.submittedAt, items, scope: 'directory', fields: submissionFields,
    open: { refs: id, lens: 'raw', part: 'submission' }, byItem: { refs: id, lens: 'raw', part: 'catalog' },
    scopeNote: '仅目录。核对交卷日期与题号，版本不符就停。只看一栏时按题序传 number、requested 和 field。',
  };
}

type Selection = Exclude<PracticeSelection, 'catalog'>;
function practiceField(
  value: string | number | null | undefined, field: 'question' | 'answer', sample: string, rev: number, focus?: Selection,
) {
  if (value == null) return null;
  const text = String(value);
  const limit = field === 'question' ? 220 : 280;
  if (text.length <= limit) return text;
  const version = { ref: sample, rev };
  const locator = focus?.field !== field ? undefined
    : focus.query !== undefined ? { ...version, query: focus.query }
    : focus.start !== undefined ? { ...version, start: focus.start } : undefined;
  const { window, nearby } = locator
    ? searchEvidence(version, text, locator, 'query' in locator ? 320 : 1200)
    : { window: previewEvidence(version, text, limit), nearby: false };
  const next = window.omitted.find(gap => !locator || gap.start >= (window.parts[0]?.end ?? 0));
  return {
    parts: window.parts, omitted: window.omitted, totalChars: window.totalChars,
    ...(locator && { expanded: window.parts.length > 0 }),
    ...(locator && 'query' in locator && {
      match: nearby ? '同一行包含所有检索词，顺序和间隔可能不同。只按返回原文核对。'
        : window.parts.length ? '原文首处命中。按原句给出记录的内容，保留数字和单位。' : '未找到该原句。',
    }),
    ...(next && { part: { sample, field, start: next.start, ...(focus?.requested && { requested: focus.requested }) } }),
  };
}

// One actual submission, in paper order. Unlike trajectory samples these
// locators require neither an inferred topic nor an assessment. The host has
// already opened the entire reference and checked each original source.
export function readSubmissionPart(fact: FactSnapshot, selection: PracticeSelection) {
  if (fact.type !== workbookAttemptType || (selection !== 'catalog' &&
      (selection.samples || selection.contrast || selection.field === 'both'))) return;
  const attempt = workbookAttempt(fact.value);
  const { id, rev } = fact.ref;
  const base = {
    id, rev, title: excerpt(attempt.paper.title, 80), kind: 'attempt', lens: 'raw',
    submittedAt: attempt.submittedAt, referenceAnswer: 'unavailable', assessment: 'unavailable', independence: 'unknown',
  };
  const samples = attempt.paper.questions.flatMap((item, i) => !attempt.focusIds || attempt.focusIds.includes(item.id)
    ? [{ number: i + 1, sample: 'q' + sha256Hex(JSON.stringify([id, rev, fact.accessEpoch, i, item.id])).slice(0, 16) }]
    : []);
  if (selection === 'catalog') return {
    ...base, scope: 'directory', samples, fields: submissionFields,
    next: '使用题序对应的 sample。按学习者要求的栏目选 field，同一短语在两栏的记载可能完全不同。查原句另传 query。',
  };
  const row = selection.number === undefined
    ? samples.find(entry => entry.sample === selection.sample)
    : samples.find(entry => entry.number === selection.number);
  if (!row || !selection.field || (selection.sample !== undefined && row.sample !== selection.sample)) return;
  const item = attempt.paper.questions[row.number - 1]!;
  return {
    ...base, number: row.number, scope: 'submission_only', citation: `[[cite:${id}]]`,
    ...(selection.field === 'question'
      ? { sourceLabel: '交卷时的原题', question: practiceField(item.prompt, 'question', row.sample, rev, selection) }
      : { sourceLabel: '当时填写的原答', answerRole: 'learner_submission',
        answer: practiceField(attempt.answers[item.id], 'answer', row.sample, rev, selection) }),
  };
}

export async function readSubmissionCatalogPage(
  tx: ReadTransaction, fact: FactSnapshot, maySend: WorkspaceSourceRecipient, cursor?: string,
) {
  if (fact.type !== workbookAttemptType) return undefined;
  const base = readSubmissionPart(fact, 'catalog');
  if (!base || !('samples' in base)) return undefined;
  const all = base.samples;
  const authority = await readCursorAuthority(tx, {
    entry: 'submission_catalog', purpose, recipient: `workspace:${maySend.recipientId ?? ''}`,
    root: { id: fact.ref.id, rev: fact.ref.rev, accessEpoch: fact.accessEpoch },
    query: { kind: 'catalog' },
  });
  let offset = 0;
  if (cursor !== undefined) {
    const decoded = decodeReadCursor(cursor, authority, parseCatalogCursor);
    if (!decoded.ok) return { cursorError: decoded } as const;
    offset = decoded.payload.o;
  }
  const page = all.slice(offset, offset + maxCatalogItemsPerPage);
  const nextOffset = offset + page.length;
  const truncated = nextOffset < all.length;
  const nextCursor = truncated ? encodeReadCursor(authority, { o: nextOffset }) : undefined;
  return {
    ...base,
    samples: page,
    totalItems: all.length,
    truncated,
    incomplete: truncated,
    ...(nextCursor ? { cursor: nextCursor, nextCursor } : {}),
  };
}

export async function readPracticeHistory(
  tx: ReadTransaction, root: FactSnapshot, snap: FlowGraphSnapshot,
  access: {
    maySend: WorkspaceSourceRecipient; track: SourceTrack;
    trackAssessment?: ((basis: WorkspaceAssessmentBasis) => void) | undefined;
  },
  selection?: PracticeSelection,
  cursor?: string,
) {
  const focus = selection === 'catalog' ? undefined : selection;
  // Stage the evidence until the complete selection is known. A partial
  // pair must not look like the learner only made one attempt.
  const wanted = focus?.samples ?? (focus?.sample ? [focus.sample] : undefined);
  const found = new Set<string>();
  const assessments: WorkspaceAssessmentBasis[] = [];
  const evidence: Parameters<SourceTrack>[] = [];
  const links = conceptLinksFromSnap(snap);
  const held = await listMemoryHolds(tx);
  if (held.has(root.ref.id)) return;
  const targets = topicsFor(root, links).filter(id => !held.has(id) && snap.factsById.has(id));
  if (!targets.length || (focus?.contrast && targets.length !== 1)) return;
  const authority = await readCursorAuthority(tx, {
    entry: 'practice_trajectory',
    purpose,
    recipient: `workspace:${access.maySend.recipientId ?? ''}`,
    root: { id: root.ref.id, rev: root.ref.rev, accessEpoch: root.accessEpoch },
    query: { selection: selection ?? 'mixed' },
    holds: held,
  });
  let cursorState: TrajectoryCursorState = { c: 0, s: 0 };
  if (cursor !== undefined) {
    const decoded = decodeReadCursor(cursor, authority, parseTrajectoryCursor);
    if (!decoded.ok) return { cursorError: decoded } as const;
    cursorState = decoded.payload;
    if (cursorState.c >= targets.length) {
      return {
        cursorError: { ok: false as const, code: 'basis_stale' as const, message: '概念范围已变化，请去掉 cursor 重查。' },
      } as const;
    }
  }
  const pagedTargets = wanted ? targets : targets.slice(cursorState.c, cursorState.c + maxConceptsPerPage);
  const concepts = new Set(pagedTargets);
  const permitted = teachingRecipient(access.maySend);
  const maySend = Object.assign((fact: FactSnapshot) => !held.has(fact.ref.id) && permitted(fact),
    permitted.recipientId ? { recipientId: permitted.recipientId } : {});
  const base = snapshotFactReaders(tx)(purpose, maySend);
  const read = createExternalSourceReader(tx, { base, purpose, recipient: maySend });
  const result = await readConceptAttemptEvidence(tx, read, links.filter(l => concepts.has(l.conceptId)), isFactUnavailable, {
    purpose, concepts, held,
  });
  const open = (id: FactId) => readAvailable(() => read.fact(id, { mode: 'following' }));
  const paperHeads = new Map<string, number>();
  const latestPaperRevOf = async (paperId: string) => {
    if (!paperHeads.has(paperId)) {
      const [status] = await listFactsStatus(tx, [paperId]);
      paperHeads.set(paperId, status?.currentRev ?? 0);
    }
    return paperHeads.get(paperId) ?? 0;
  };
  // Count visible submissions, not rows. One paper can have several
  // items or topics. A correction is a separate event, not a new sitting.
  const sittings = new Map<number, Map<FactId, string>>();
  function label(at: string, id: FactId) {
    const time = Date.parse(at);
    const group = sittings.get(time) ?? new Map<FactId, string>();
    sittings.set(time, group);
    if (!group.has(id)) group.set(id, String.fromCharCode(65 + group.size));
    return group.get(id);
  }
  const materialize = async (row: ConceptEvidenceRow) => {
    const witnesses: Parameters<SourceTrack>[] = [];
    const track: SourceTrack = (...args) => { witnesses.push(args); };
    const submission = await open(row.submission.id);
    if (!submission || submission.type !== row.submission.type || submission.ref.rev !== row.submission.rev) return;
    const correction = submission.type === workbookCorrectionType ? workbookCorrection(submission.value) : undefined;
    const original = correction ? await open(correction.attempt.id) : submission;
    if (!original || original.type !== workbookAttemptType || (correction && original.ref.rev !== correction.attempt.rev)) return;
    if (!row.itemId || !await openWorkbookQuestionSources(tx, original, { purpose, maySend, track }, row.itemId)) return;
    const attempt = workbookAttempt(original.value);
    const ordinal = attempt.paper.questions.findIndex(q => q.id === row.itemId) + 1;
    const question = attempt.paper.questions[ordinal - 1];
    if (!question || (question.kind === 'exact' && question.selfCheck)) return;
    for (const ref of row.basisRefs) {
      const fact = await open(ref.id);
      if (!fact || fact.ref.rev !== ref.rev || fact.type !== ref.type) return;
      track(fact, 'following');
    }
    const assessment = row.assessment && await workspaceAssessmentBasis(tx, {
      kind: 'slot', mode: 'following', ...row.assessment,
    }, maySend);
    if (row.assessment && (!assessment || !access.trackAssessment)) return;
    track(submission, 'following');
    // A selector never grants access. Derive it anew only after checking the
    // actual submission, item sources, correction and current assessment.
    const sample = sha256Hex(JSON.stringify([
      root.ref, root.accessEpoch, row.conceptId, row.itemId, row.submission, row.outcome, row.assessment,
      witnesses.map(([fact]) => [fact.ref.id, fact.ref.rev, fact.accessEpoch]).sort(),
    ])).slice(0, 16);
    if (wanted && (!wanted.includes(sample) || found.has(sample))) return;
    found.add(sample);
    if (assessment) assessments.push(assessment);
    evidence.push(...witnesses);
    const currentPaperRev = await latestPaperRevOf(attempt.paperId);
    const paperRev = attempt.paperRev ?? null;
    const historicalRevision = Boolean(
      correction ||
      (paperRev !== null && currentPaperRev > paperRev) ||
      (root.type === workbookAttemptType && (original.ref.id !== root.ref.id || original.ref.rev !== root.ref.rev)),
    );
    const summary = {
      conceptId: row.conceptId, at: row.occurredAt, paper: excerpt(attempt.paper.title, 80), ordinal,
      attemptRev: original.ref.rev,
      ...(paperRev !== null ? { paperRev } : {}),
      historicalRevision,
      ...(historicalRevision ? { editionNote: '历史作答或旧版快照引文，不冒充现版内容' } : {}),
      sourceLabel: correction ? '本人订正记录' : assessment ? '后续批改记录' : '交卷时的反馈',
      outcome: row.outcome, independent: independentObservation(row), help: row.helpLevel,
    };
    if (selection === 'catalog') return {
      paper: excerpt(attempt.paper.title, 48), at: summary.at, itemId: row.itemId, ordinal,
      attemptRev: summary.attemptRev,
      ...(paperRev !== null ? { paperRev } : {}),
      historicalRevision,
      ...(targets.length > 1 && { topic: row.conceptId }), part: { sample },
      outcome: summary.outcome, independent: summary.independent,
      ...(correction ? { corrected: true } : { sitting: label(summary.at, submission.ref.id) }),
    };
    const answer = correction ? correction.correctedAnswer : attempt.answers[row.itemId];
    return {
      ...summary, id: submission.ref.id, rev: submission.ref.rev, itemId: row.itemId,
      verdictLabel: { correct: '判对', incorrect: '判错', partial: '部分正确', unknown: '未核实' }[row.outcome],
      citation: `[[cite:${submission.ref.id}]]`,
      ...((focus?.samples || focus?.contrast) && { part: { sample } }),
      ...(focus?.field !== 'answer' && { question: practiceField(question.prompt, 'question', sample, submission.ref.rev, focus) }),
      ...(focus?.field !== 'question' && { answer: practiceField(answer, 'answer', sample, submission.ref.rev, focus) }),
      ...(correction && { correctionOf: original.ref.id }),
      ...(row.errorStage && { errorStage: row.errorStage }),
      ...(row.criteria?.length && { criteria: row.criteria.slice(0, 5).map(c => ({
        outcome: c.outcome, ...(c.error_stage && { errorStage: c.error_stage }),
      })) }),
    };
  };
  const observations = [];
  const topics = [];
  const asOf = new Date().toISOString();
  let usedBytes = 0;
  let nextState: TrajectoryCursorState | undefined;
  let pageHitCap = false;
  const samplePageCap = selection === 'catalog' ? 18 : maxTrajectorySamplesPerPage;
  for (let offsetIdx = 0; offsetIdx < pagedTargets.length; offsetIdx += 1) {
    const absConceptIdx = wanted ? offsetIdx : cursorState.c + offsetIdx;
    const id = pagedTargets[offsetIdx]!;
    const concept = await open(id);
    const value = optionalRecord(concept?.value);
    if (!concept || concept.type !== assetType || value?.kind !== 'concept' || value.archived) continue;
    const candidates = result.attempts.filter(row => row.conceptId === id);
    const { selected, truncated: contrastTruncated, eligible } = selectPracticeContrasts(candidates, asOf, root.ref.id);
    const startSample = !wanted && offsetIdx === 0 ? cursorState.s : 0;
    const comparison = focus?.contrast ? compareIndependentMoments(eligible, focus.contrast, focus.minDays) : undefined;
    // Never break a tie or substitute a different earlier answer to fit
    // a limit or an unavailable source. Offer the directory instead.
    if (comparison && comparison.rows.length > 3) return;
    const fullPool = comparison?.rows ?? (
      selection === 'catalog'
        ? eligible
        : focus
          ? [...new Set([...eligible, ...selected])]
          : [...new Set([...selected, ...eligible])]
    );
    const shown: ConceptEvidenceRow[] = [];
    let stoppedSampleIdx: number | undefined;
    for (let si = startSample; si < fullPool.length; si += 1) {
      const sample = fullPool[si]!;
      const item = await materialize(sample);
      if (!item && comparison) return;
      if (!item) continue;
      const itemBytes = Buffer.byteLength(JSON.stringify(item)) + 2;
      if (!wanted && !comparison && (
        observations.length >= samplePageCap || (observations.length > 0 && usedBytes + itemBytes > maxTrajectoryBytes)
      )) {
        stoppedSampleIdx = si;
        pageHitCap = true;
        break;
      }
      shown.push(sample);
      observations.push(item);
      usedBytes += itemBytes;
      if (wanted && wanted.length === found.size) break;
    }
    if (focus && !comparison && !shown.length) continue;
    evidence.push([concept, 'following']);
    const conceptLimited = !!result.windowTruncated || result.incompleteConceptIds.has(id) ||
      stoppedSampleIdx !== undefined || shown.length !== eligible.length;
    topics.push({
      id, title: typeof value.canonicalName === 'string' ? excerpt(value.canonicalName, 100) : null,
      sample: describePracticeContrasts(shown),
      ...(comparison && { comparison: {
        contrast: focus?.contrast, field: focus?.field, minDays: focus?.minDays ?? 0, status: comparison.status,
        scope: '仅限此知识点当前窗口中可核准的独立作答。同一时刻不分先后。缺少对照不能推出没有练习。',
      } }),
      limited: conceptLimited,
      ...(!selection && contrastTruncated && { more: { part: 'catalog' } }),
    });
    if (stoppedSampleIdx !== undefined) {
      nextState = { c: absConceptIdx, s: stoppedSampleIdx };
      break;
    }
  }
  if (!topics.length || (wanted && wanted.length !== found.size)) return;
  if (!wanted && !focus?.contrast && !nextState && cursorState.c + pagedTargets.length < targets.length) {
    nextState = { c: cursorState.c + pagedTargets.length, s: 0 };
  }
  const nextCursor = nextState ? encodeReadCursor(authority, nextState) : undefined;
  const truncated = Boolean(nextCursor) || pageHitCap ||
    !!result.windowTruncated || result.incompleteConceptIds.size > 0;
  for (const assessment of assessments) access.trackAssessment?.(assessment);
  for (const witness of evidence) access.track(...witness);
  const identity = {
    id: root.ref.id, rev: root.ref.rev, lens: 'trajectory', asOf, topics,
    totalConcepts: targets.length,
    conceptWindow: { start: wanted ? 0 : cursorState.c, count: topics.length },
    truncated,
    incomplete: truncated,
    ...(nextCursor ? { cursor: nextCursor, nextCursor } : {}),
  };
  if (selection !== 'catalog') return { ...identity, observations };
  // A timestamp tie is one moment, regardless of record or item order. Never
  // imply that a partial list accounts for the learner's entire history.
  const groups = Map.groupBy(observations, item => Date.parse(item.at));
  let counted = 0;
  const catalog = [...groups.keys()].sort((a, b) => b - a).map((time, index) => {
    const count = sittings.get(time)?.size ?? 0;
    const positions = Array.from({ length: count }, () => ++counted);
    return {
      moment: index + 1, at: new Date(time).toISOString(), positions,
      items: groups.get(time)!.map(({ at: _at, ...item }) => item),
    };
  });
  return {
    ...identity, catalog, order: 'positions 为本窗口可读交卷从新到旧的序号，订正不占号。' +
      '同一时刻相同 sitting 的多题算一卷，多个序号表示并列，不可按字母先后挑卷。' +
      '卷内题号看 ordinal，不按题项出现顺序猜。limited 表示只看到了部分样本。',
    next: { refs: root.ref.id, lens: 'trajectory',
      instructions: '由你选出对照项。field:"answer" 已有原答、判定、日期与引用。核对题目变化才另选 question 或 both。' +
        '一次读多次原答时，part 只含 samples 数组和 field:"answer"。' +
        '从每个目标的 part.sample 原样复制 2 至 3 个不同的码。这里不传 number。单项可带该项的 part 加 field 或 query。' +
        '按时间间隔和判定挑独立作答可用 part:{contrast,field,minDays}。minDays 非必填，从最新一组算起。' +
        '明确需要帮助、订正等不同来源时可用 part:"mixed" 混合抽样，可能含目录之前的反例。' },
  };
}
