import { instant, integer, object, oneOf, text } from '../validation.ts';

export type ConceptMasteryState = 'solid' | 'fading' | 'weak' | 'unknown';
export type NodePracticeQuestionOutcome = 'correct' | 'incorrect' | 'partial' | 'unknown' | null;
export type NodePracticeHelpLevel = 'independent' | 'hinted' | 'unknown' | null;
export type ConceptNodeTarget = {
  readonly id: string;
  readonly title: string;
  readonly masteryState: ConceptMasteryState;
  readonly directPrerequisiteIds: readonly string[];
};
export type NodePracticeCandidate = {
  readonly questionRef: string;
  readonly parentQuestionRef?: string | null;
  readonly partOrder?: number;
  readonly conceptId?: string;
  readonly archetypeId?: string | null;
  readonly lastOutcome: NodePracticeQuestionOutcome;
  readonly helpLevel: NodePracticeHelpLevel;
  readonly lastAttemptedAt: string | null;
  readonly isRedPenError: boolean;
  readonly informationGain?: number;
  readonly evidenceRef?: string;
};
export type SelectNodePracticeInput = {
  readonly node: ConceptNodeTarget;
  readonly candidates: readonly NodePracticeCandidate[];
  readonly now?: string;
  readonly limit?: number;
};
export type NodePracticeReasonTag = 'red-pen-error' | 'unmastered-wrong' | 'hinted-only-correct' | 'unverified-high-info' | 'stale-review';
export type NodePracticeBasisItem = {
  readonly questionRef: string;
  readonly conceptId: string;
  readonly scope: 'target' | 'prerequisite';
  readonly archetypeId: string | null;
  readonly priority: NodePracticeReasonTag;
  readonly evidenceRef: string;
};
export type NodePracticeSelection =
  | { readonly kind: 'empty'; readonly suggestedAction: 'start_classroom'; readonly reason: '该知识点尚未收录可自测题，建议先开 10 分钟微课或拍入相关练习。' }
  | { readonly kind: 'ready'; readonly title: string; readonly questionRefs: readonly string[]; readonly reason: string; readonly basis: readonly NodePracticeBasisItem[] };

const EMPTY_REASON = '该知识点尚未收录可自测题，建议先开 10 分钟微课或拍入相关练习。' as const;
const MASTERY_STATES = ['solid', 'fading', 'weak', 'unknown'] as const;
const OUTCOMES = ['correct', 'incorrect', 'partial', 'unknown'] as const;
const HELP_LEVELS = ['independent', 'hinted', 'unknown'] as const;
const EXPOSURE_CODES = new Set(['exposed_attempted', 'exposed_posttest', 'exposed_help', 'variant_spoiled']);
const PRIORITY_RANK: Readonly<Record<NodePracticeReasonTag, number>> = {
  'red-pen-error': 0, 'unmastered-wrong': 1, 'hinted-only-correct': 2, 'unverified-high-info': 3, 'stale-review': 4,
};

type NormalizedCandidate = NodePracticeBasisItem & {
  readonly parentQuestionRef: string | null;
  readonly partOrder?: number;
  readonly unattempted: boolean;
  readonly outcomeRank: number;
  readonly attemptedMs: number | null;
  readonly informationGain: number;
};
type PracticePart = Pick<NodePracticeCandidate, 'questionRef' | 'parentQuestionRef' | 'partOrder' | 'archetypeId'>;

const optionalText = (value: unknown): string | null => (value === undefined || value === null ? null : text(value));

function parseCandidate(input: unknown, nodeId: string, prerequisites: ReadonlySet<string>): NormalizedCandidate | null {
  const row = object(input);
  if (typeof row.isRedPenError !== 'boolean') throw new Error('红笔错题标记无效。');
  const questionRef = text(row.questionRef);
  const conceptId = row.conceptId === undefined ? nodeId : text(row.conceptId);
  const lastOutcome: NodePracticeQuestionOutcome = row.lastOutcome === null ? null : oneOf(row.lastOutcome, OUTCOMES);
  const helpLevel: NodePracticeHelpLevel = row.helpLevel === null ? null : oneOf(row.helpLevel, HELP_LEVELS);
  const lastAttemptedAt = row.lastAttemptedAt === null ? null : instant(row.lastAttemptedAt);
  const archetypeId = optionalText(row.archetypeId);
  if (row.informationGain !== undefined && (typeof row.informationGain !== 'number' || !Number.isFinite(row.informationGain) || row.informationGain < 0 || row.informationGain > 1)) {
    throw new Error('信息增益超出范围。');
  }
  const scope = conceptId === nodeId ? 'target' : prerequisites.has(conceptId) ? 'prerequisite' : null;
  if (!scope) return null;
  // S11: only an independently completed correct attempt counts as mastered.
  const independentMastered = lastOutcome === 'correct' && helpLevel === 'independent';
  const priority: NodePracticeReasonTag = row.isRedPenError && !independentMastered ? 'red-pen-error'
    : lastOutcome === 'incorrect' || lastOutcome === 'partial' ? 'unmastered-wrong'
    : lastOutcome === 'correct' && helpLevel === 'hinted' ? 'hinted-only-correct'
    : !independentMastered ? 'unverified-high-info' : 'stale-review';
  return {
    questionRef, conceptId, scope, archetypeId, priority,
    parentQuestionRef: optionalText(row.parentQuestionRef),
    ...(row.partOrder === undefined ? {} : { partOrder: integer(row.partOrder, 1, Number.MAX_SAFE_INTEGER) }),
    unattempted: lastAttemptedAt === null && lastOutcome === null,
    outcomeRank: lastOutcome === 'incorrect' ? 0 : lastOutcome === 'partial' ? 1 : 2,
    attemptedMs: lastAttemptedAt === null ? null : Date.parse(lastAttemptedAt),
    informationGain: (row.informationGain as number | undefined) ?? (lastOutcome === null || lastOutcome === 'unknown' ? 0.5 : 0),
    evidenceRef: row.evidenceRef === undefined ? questionRef : text(row.evidenceRef),
  };
}

function compareCandidates(a: NormalizedCandidate, b: NormalizedCandidate): number {
  const byPriority = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
  if (byPriority !== 0) return byPriority;
  if (a.outcomeRank !== b.outcomeRank) return a.outcomeRank - b.outcomeRank;
  const byScope = (a.scope === 'target' ? 0 : 1) - (b.scope === 'target' ? 0 : 1);
  if (byScope !== 0) return byScope;
  if (a.priority === 'unverified-high-info' && a.informationGain !== b.informationGain) return b.informationGain - a.informationGain;
  const aTime = a.attemptedMs ?? Number.NEGATIVE_INFINITY;
  const bTime = b.attemptedMs ?? Number.NEGATIVE_INFINITY;
  if (aTime !== bTime) return aTime - bTime;
  return b.informationGain - a.informationGain || a.questionRef.localeCompare(b.questionRef);
}

function buildReason(selected: readonly NormalizedCandidate[], foldedCount: number): string {
  const count = (tag: NodePracticeReasonTag) => selected.filter(item => item.priority === tag).length;
  const redPen = count('red-pen-error');
  const wrong = count('unmastered-wrong');
  const hinted = count('hinted-only-correct');
  const unverified = count('unverified-high-info');
  const stale = count('stale-review');
  const hasPrereq = selected.some(item => item.scope === 'prerequisite');
  const parts: string[] = [];
  if (redPen > 0) parts.push(`优先纳入 ${redPen} 道红笔错题`);
  if (wrong > 0) parts.push(`${redPen > 0 ? '' : '优先纳入 '}${wrong} 道未独立做对题`);
  if (hinted > 0) parts.push(`${hinted} 道曾受助做对题需独立复核`);
  if (unverified > 0) parts.push(`${unverified} 道尚待核对题补足辨别证据`);
  if (stale > 0) parts.push(`${stale} 道距今较久题间隔复测`);
  if (hasPrereq) parts.push('并衔接直接先修薄弱点');
  if (foldedCount > 0) parts.push(`已按母题原型折叠跳过 ${foldedCount} 道同型变式`);
  const lead = hasPrereq ? `已选取 ${selected.length} 道练习题` : `已选取该知识点下的 ${selected.length} 道练习题`;
  return `${lead}：${parts.join('，')}。`;
}

function clusterParts<T extends PracticePart>(anchors: readonly T[], unattempted: readonly T[], limit: number): T[] {
  const groups = new Map<string, T[]>();
  const byPart = (a: T, b: T) => (a.partOrder ?? Number.MAX_SAFE_INTEGER) - (b.partOrder ?? Number.MAX_SAFE_INTEGER);
  for (const item of [...anchors, ...unattempted]) {
    if (!item.parentQuestionRef) continue;
    const list = groups.get(item.parentQuestionRef) ?? [];
    list.push(item);
    groups.set(item.parentQuestionRef, list);
  }
  const included = new Set<string>();
  const reservedArchetypes = new Set(anchors.map(item => item.archetypeId).filter(Boolean));
  const selected = new Set(anchors.map(item => item.questionRef));
  const result: T[] = [];
  for (const anchor of anchors) {
    if (included.has(anchor.questionRef)) continue;
    const room = limit - result.length;
    if (room <= 0) break;
    const siblings = groups.get(anchor.parentQuestionRef ?? '') ?? [anchor];
    const earlier = siblings
      .filter(item => !selected.has(item.questionRef) && item.partOrder !== undefined && anchor.partOrder !== undefined && item.partOrder < anchor.partOrder)
      .sort(byPart);
    const grouped = [anchor];
    for (const item of [...siblings.filter(s => selected.has(s.questionRef)), ...earlier]) {
      if (grouped.length >= room) break;
      if (included.has(item.questionRef) || grouped.some(h => h.questionRef === item.questionRef)) continue;
      if (!selected.has(item.questionRef) && item.archetypeId) {
        if (reservedArchetypes.has(item.archetypeId)) continue;
        reservedArchetypes.add(item.archetypeId);
      }
      grouped.push(item);
    }
    for (const item of grouped.sort(byPart)) {
      included.add(item.questionRef);
      result.push(item);
    }
  }
  return result;
}

export function questionPartMembership(
  edges: readonly { readonly kind: string; readonly fromId: string; readonly toId: string; readonly scope: string }[],
): ReadonlyMap<string, Pick<NodePracticeCandidate, 'parentQuestionRef' | 'partOrder'>> {
  const byId = new Map<string, Pick<NodePracticeCandidate, 'parentQuestionRef' | 'partOrder'>>();
  const ambiguous = new Set<string>();
  for (const edge of edges) {
    if (edge.kind !== 'part_of') continue;
    const order = /^question-part:([1-9][0-9]{0,8})$/.exec(edge.scope)?.[1];
    const existing = byId.get(edge.fromId);
    if (existing && existing.parentQuestionRef !== edge.toId) ambiguous.add(edge.fromId);
    const partOrder = order !== undefined ? Number(order) : existing?.parentQuestionRef === edge.toId ? existing.partOrder : undefined;
    byId.set(edge.fromId, { parentQuestionRef: edge.toId, ...(partOrder !== undefined ? { partOrder } : {}) });
  }
  for (const id of ambiguous) byId.delete(id);
  return byId;
}

export function selectQuestionsForConceptNode(input: SelectNodePracticeInput): NodePracticeSelection {
  const row = object(input);
  const nodeRow = object(row.node);
  if (!Array.isArray(nodeRow.directPrerequisiteIds)) throw new Error('先修节点需要列表。');
  const node: ConceptNodeTarget = {
    id: text(nodeRow.id),
    title: text(nodeRow.title),
    masteryState: oneOf(nodeRow.masteryState, MASTERY_STATES),
    directPrerequisiteIds: [...new Set(nodeRow.directPrerequisiteIds.map(text))],
  };
  if (!Array.isArray(row.candidates)) throw new Error('候选题目需要列表。');
  if (row.now !== undefined) instant(row.now);
  const defaultLimit = node.masteryState === 'weak' ? 5 : node.masteryState === 'solid' ? 3 : 4;
  const limit = row.limit === undefined ? defaultLimit : integer(row.limit, 1, 5);
  const prerequisites = new Set(node.directPrerequisiteIds.filter(id => id !== node.id));

  const byRef = new Map<string, NormalizedCandidate>();
  for (const raw of row.candidates) {
    const parsed = parseCandidate(raw, node.id, prerequisites);
    if (!parsed) continue;
    const held = byRef.get(parsed.questionRef);
    if (!held || compareCandidates(parsed, held) < 0) byRef.set(parsed.questionRef, parsed);
  }
  const ordered = [...byRef.values()].sort(compareCandidates);
  const seenArchetypes = new Set<string>();
  const selected: NormalizedCandidate[] = [];
  let foldedCount = 0;
  for (const candidate of ordered) {
    if (candidate.archetypeId !== null) {
      if (seenArchetypes.has(candidate.archetypeId)) {
        foldedCount += 1;
        continue;
      }
      seenArchetypes.add(candidate.archetypeId);
    }
    selected.push(candidate);
    if (selected.length >= limit) break;
  }
  if (!selected.length) return { kind: 'empty', suggestedAction: 'start_classroom', reason: EMPTY_REASON };

  const clustered = clusterParts(selected, ordered.filter(item => item.unattempted), limit);
  return {
    kind: 'ready',
    title: node.title.endsWith('自测') ? node.title : `${node.title} · 节点自测`,
    questionRefs: clustered.map(item => item.questionRef),
    reason: buildReason(clustered, foldedCount),
    basis: clustered.map(({ questionRef, conceptId, scope, archetypeId, priority, evidenceRef }) =>
      ({ questionRef, conceptId, scope, archetypeId, priority, evidenceRef })),
  };
}

/** Apply the information-gain plan and exposure locks before grouping sibling questions. */
export function finalizeNodePracticeSelection(input: {
  readonly practice: SelectNodePracticeInput;
  readonly initial: Extract<NodePracticeSelection, { kind: 'ready' }>;
  readonly selectionPlan: { readonly selected: readonly { readonly id: string }[]; readonly eliminated: readonly { readonly reasonCode: string }[] } | undefined;
  readonly lockIds: Iterable<string>;
  readonly redPenRefs: readonly string[];
  readonly fillEarlierSiblings: boolean;
}) {
  const { practice, initial, selectionPlan, lockIds, redPenRefs, fillEarlierSiblings } = input;
  const locked = new Set(lockIds);
  const allExposureLocked = Boolean(
    selectionPlan && !selectionPlan.selected.length && selectionPlan.eliminated.length > 0 &&
    selectionPlan.eliminated.every(entry => EXPOSURE_CODES.has(entry.reasonCode)),
  );
  let chosen: string[];
  if (selectionPlan?.selected.length) {
    const linked = new Set(practice.candidates.map(c => c.questionRef));
    const engine = selectionPlan.selected.map(item => item.id).filter(id => linked.has(id));
    const redPen = redPenRefs.filter(id => !locked.has(id));
    chosen = [...new Set([...redPen, ...engine])].slice(0, practice.limit ?? 5);
  } else if (allExposureLocked) {
    chosen = [];
  } else {
    chosen = selectionPlan ? initial.questionRefs.filter(id => !locked.has(id)) : [...initial.questionRefs];
  }
  const eligible = practice.candidates.filter(item => !selectionPlan || !locked.has(item.questionRef));
  const byRef = new Map(eligible.map(item => [item.questionRef, item]));
  const anchors = chosen.map(questionRef => byRef.get(questionRef) ?? { questionRef });
  const unattempted = fillEarlierSiblings ? [...byRef.values()].filter(i => i.lastAttemptedAt === null && i.lastOutcome === null) : [];
  chosen = clusterParts(anchors, unattempted, practice.limit ?? Math.max(chosen.length, initial.questionRefs.length)).map(i => i.questionRef);

  const consistent = selectQuestionsForConceptNode({
    ...practice,
    candidates: practice.candidates.filter(item => chosen.includes(item.questionRef)),
    limit: Math.max(1, chosen.length),
  });
  const basisSource = consistent.kind === 'ready' ? consistent.basis : initial.basis.filter(item => chosen.includes(item.questionRef));
  return {
    title: initial.title,
    questionRefs: chosen,
    reason: consistent.kind === 'ready' ? consistent.reason
      : chosen.length ? initial.reason : '该知识点下的题目均已曝光，无法独立检验，建议先补拍新题或生成安全变式。',
    basis: [...basisSource].sort((a, b) => chosen.indexOf(a.questionRef) - chosen.indexOf(b.questionRef)),
  };
}

export function nodePracticeRequest(input: Record<string, unknown>, nodeId: string, stableId: (...parts: string[]) => string) {
  const { requestId, count, durationMinutes } = input;
  if (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{8,100}$/.test(requestId)) return { error: '抽题请求标识无效。' };
  if (count !== undefined && (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1 || count > 5)) return { error: '抽题数量须为 1 到 5。' };
  if (durationMinutes !== undefined && (typeof durationMinutes !== 'number' || !Number.isSafeInteger(durationMinutes) || durationMinutes < 1 || durationMinutes > 240)) {
    return { error: '练习时长无效。' };
  }
  const canonicalId = stableId('graph-quick-paper', nodeId, requestId, String(count), String(durationMinutes));
  return { canonicalId, count, durationMinutes, paperIds: [canonicalId, requestId].map(key => stableId('workbook-paper', key)) };
}

export async function readNodeQuickPaperReplay(
  paperIds: readonly string[],
  links: readonly { readonly questionId: string; readonly questionRev: number }[],
  readPaper: (id: string) => Promise<{ readonly title: string; readonly questions: readonly { readonly sourceQuestionRef?: { readonly id: string; readonly rev: number } }[] } | null>,
) {
  for (const id of paperIds) {
    const paper = await readPaper(id);
    if (!paper) continue;
    const stillLinked = paper.questions.every(({ sourceQuestionRef: ref }) =>
      ref && links.some(link => link.questionId === ref.id && link.questionRev === ref.rev));
    return stillLinked ? { body: quickPaperReceipt(id, paper.title, paper.questions.length) } : { conflict: true as const };
  }
  return null;
}

export function quickPaperReceipt(paperId: string, title: string, questionCount: number) {
  return { kind: 'paper' as const, paperId, title, questionCount, href: `/papers/${paperId}` };
}
