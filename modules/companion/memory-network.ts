import { assembleKeypointBrief, softKeypointsFromSignals, listMemoryHolds } from './memory-keypoints.ts';
import type { KeypointCandidate, MemoryKeypoint, KeypointBrief, NetworkSignal } from './memory-keypoints.ts';
import { readMemoryChangeCounts, type ReadTransaction } from '@mangekyo/kernel';
import { claimType } from './claim.ts';

export type MemoryNetworkAttempt = {
  readonly ordinal: number;
  readonly verdict: 'correct' | 'incorrect' | 'partial' | 'unknown';
  readonly occurredAt: string | null;
  readonly errorStage?: string;
  readonly href?: string;
};

export type MemoryNetworkNeighbor = {
  readonly id: string;
  readonly title: string;
  readonly relation: string;
  readonly direction: 'in' | 'out';
  readonly href?: string;
};

export type ThreadStatus = 'fragile' | 'shaky' | 'steady' | 'unknown';

export type MemoryNetworkThread = {
  readonly conceptId: string;
  readonly title: string;
  readonly status: ThreadStatus;
  /** One honest status sentence; never a fabricated percentage. */
  readonly statusText: string;
  readonly attempts: readonly MemoryNetworkAttempt[];
  readonly companionHref?: string;
  readonly history?: readonly string[];
  readonly studyMarks?: readonly { text: string; href: string }[];
  readonly misconceptions: readonly {
    id: string; summary: string; status: string; supportCount: number; contradictCount: number; held: boolean;
    href?: string;
  }[];
  readonly neighbors: readonly MemoryNetworkNeighbor[];
  readonly evidenceHrefs: readonly string[];
  readonly memoryRef?: { id: string; rev: number };
};

export type MemoryNetworkDirective = {
  readonly id: string;
  readonly rev: number;
  readonly accessEpoch: string;
  readonly kind: 'goal' | 'preference' | 'refusal';
  readonly text: string;
  readonly held: boolean;
  readonly correct?: { method: 'POST'; path: string; body: Record<string, unknown> };
  readonly forget?: { method: 'POST'; path: string; body: Record<string, unknown> };
};

export type MemoryNetworkUnknown = {
  readonly conceptId: string;
  readonly title: string;
  readonly reason: string;
  readonly probeHref?: string;
};

export type MemoryNetworkView = {
  readonly heldIds: readonly string[];
  readonly keypoints: readonly MemoryKeypoint[];
  readonly keypointOmissions: KeypointBrief['omissions'];
  readonly graph: KeypointBrief['graph'];
  readonly threads: readonly MemoryNetworkThread[];
  /** Actions for every manageable memory fact (sticky directives + hypotheses). */
  readonly manageActions: readonly (NetworkDirectiveInput & { readonly kind?: string })[];
  readonly directives: {
    readonly goal: { text: string; witnessId: string } | null;
    readonly items: readonly MemoryNetworkDirective[];
  };
  readonly unknowns: {
    readonly count: number;
    readonly items: readonly MemoryNetworkUnknown[];
  };
  readonly recentActivity: {
    readonly corrections: number;
    readonly forgotten: number;
  };
};

const statusText: Record<ThreadStatus, string> = {
  fragile: '近期独立作答仍出错，需要巩固。',
  shaky: '有过进展但不稳定，容易误判。',
  steady: '近期独立作答稳定。',
  unknown: '还缺少独立作答证据。',
};

function threadStatus(level: string, hasContradiction: boolean): ThreadStatus {
  if (level === 'solid') return 'steady';
  if (level === 'unknown') return 'unknown';
  if (hasContradiction || level === 'developing') return 'shaky';
  return 'fragile';
}

export type ThreadSignal = Omit<NetworkSignal, 'recentAttempts' | 'graphNeighbors' | 'misconceptions'> & {
  readonly recentAttempts: readonly ({ verdict: string; errorStage?: string; occurredAt: string | null; itemId: string } & { href?: string; attemptId?: string; attemptRev?: number })[];
  readonly graphNeighbors: readonly ({ id: string; title: string; relation: string; direction: 'in' | 'out' } & { href?: string })[];
  readonly misconceptions: readonly ({ id: string; summary: string; status: string; supportCount: number; contradictCount: number } & { evidenceHref?: string })[];
};

/** Merge learner-model signals into honest thread cards; no percentages, no fabricated confidence. */
export function projectThreads(signals: readonly ThreadSignal[], held: ReadonlySet<string>): readonly MemoryNetworkThread[] {
  return signals.map((signal): MemoryNetworkThread => {
    const contradictory = signal.misconceptions.some(item => item.contradictCount > 0);
    const status = threadStatus(signal.mastery.level, contradictory);
    const recent = signal.recentAttempts[0];
    const attempts = signal.recentAttempts.slice(0, 4).reverse().map((attempt, index) => ({
      ordinal: index + 1,
      verdict: attempt.verdict === 'correct' ? 'correct' as const
        : attempt.verdict === 'incorrect' ? 'incorrect' as const
        : attempt.verdict === 'partial' ? 'partial' as const : 'unknown' as const,
      occurredAt: attempt.occurredAt,
      ...(attempt.errorStage ? { errorStage: attempt.errorStage } : {}),
      ...(attempt.href ? { href: attempt.href } : {}),
    }));
    return {
      conceptId: signal.id,
      title: signal.title,
      status,
      statusText: statusText[status],
      attempts,
      ...(recent?.attemptId && recent.attemptRev ? { companionHref: `/companion?record=attempt&id=${recent.attemptId}&rev=${recent.attemptRev}` } : {}),
      misconceptions: signal.misconceptions.map(item => ({
        id: item.id, summary: item.summary, status: item.status,
        supportCount: item.supportCount, contradictCount: item.contradictCount,
        held: held.has(item.id),
        ...(item.evidenceHref ? { href: item.evidenceHref } : {}),
      })),
      neighbors: signal.graphNeighbors.slice(0, 4).map(item => ({
        id: item.id, title: item.title, relation: item.relation, direction: item.direction,
        ...(item.href ? { href: item.href } : {}),
      })),
      evidenceHrefs: attempts.flatMap(item => item.href ? [item.href] : []).slice(0, 4),
    };
  });
}

/** Compose the learner-facing memory-network view; keypoints reuse the exact injection brief. */
export function projectMemoryNetwork(input: {
  readonly brief: KeypointBrief;
  readonly heldIds: readonly string[];
  readonly threads: readonly MemoryNetworkThread[];
  readonly directives: {
    readonly goal: { text: string; witnessId: string } | null;
    readonly items: readonly MemoryNetworkDirective[];
  };
  readonly unknownConcepts: readonly MemoryNetworkUnknown[];
  readonly activity: { corrections: number; forgotten: number };
}): MemoryNetworkView {
  return {
    heldIds: input.heldIds,
    keypoints: input.brief.keypoints,
    keypointOmissions: input.brief.omissions,
    graph: input.brief.graph,
    threads: input.threads,
    manageActions: [],
    directives: input.directives,
    unknowns: {
      count: input.unknownConcepts.length,
      items: input.unknownConcepts.slice(0, 12),
    },
    recentActivity: input.activity,
  };
}

export type NetworkDirectiveInput = {
  readonly id: string;
  readonly rev: number;
  readonly accessEpoch: string;
  readonly factType: string;
  readonly category?: string;
  readonly text: string;
  readonly recordedTick: string;
  readonly kind?: string;
  readonly mayTeach?: boolean;
  readonly history?: readonly string[];
  readonly actions: {
    correct?: { method: 'POST'; path: string; body: Record<string, unknown> };
    forget?: { method: 'POST'; path: string; body: Record<string, unknown> };
  };
};

/** Pure assembly of the full memory-network view from authorized inputs. */
export function composeMemoryNetworkView(input: {
  readonly goal: { state: string; status?: string; text?: string | null; witness?: { id: string; rev: number } };
  readonly signals: readonly ThreadSignal[];
  readonly recallSignals: readonly ThreadSignal[];
  readonly focusIds: readonly string[];
  readonly held: ReadonlySet<string>;
  readonly directives: readonly NetworkDirectiveInput[];
  readonly hypotheses?: readonly Omit<NetworkDirectiveInput, 'category'>[];
  readonly activity: MemoryNetworkView['recentActivity'];
  readonly masteryEntries: readonly [string, { status: string; independentCount: number }][];
  readonly titleFor: (conceptId: string) => string;
  readonly revisionFor: (id: string) => number | undefined;
  readonly marksFor: (id: string) => readonly { text: string; href: string }[];
}): MemoryNetworkView {
  const directiveById = new Map(input.directives.map(item => [item.id, item]));
  const histories = new Map(input.hypotheses?.map(item => [item.id, item.history]));
  const hypothesisDirectives = (input.hypotheses ?? []).flatMap(item =>
    directiveById.has(item.id) ? [] : [{
      ...item,
      category: 'hypothesis',
      kind: item.kind === 'misconception' ? 'misconception' as const : 'hypothesis' as const,
    }]);
  const allManageable = [...input.directives, ...hypothesisDirectives];
  const heldIds = allManageable.filter(item => input.held.has(item.id)).map(item => item.id);
  const masteryById = new Map(input.masteryEntries);
  const threads = projectThreads(input.signals.map(signal => {
    const status = masteryById.get(signal.id)?.status;
    const level = status === 'steady' ? 'solid' : status === 'fading' || status === 'fragile' ? 'fragile' : 'unknown';
    return { ...signal, mastery: { ...signal.mastery, level } };
  }), new Set(heldIds));
  const goalInputs = input.goal.state === 'set' && input.goal.status === 'active' && input.goal.text != null && input.goal.witness
    ? [{ source: 'goal' as const, id: input.goal.witness.id, rev: input.goal.witness.rev, text: input.goal.text }]
    : [];
  const directives: MemoryNetworkDirective[] = [];
  const hardInputs: HardMemoryInput[] = [...goalInputs];
  for (const item of input.directives) {
    if (item.category !== 'refusal' && item.category !== 'preference') continue;
    directives.push({
      id: item.id, rev: item.rev, accessEpoch: item.accessEpoch, kind: item.category, text: item.text,
      held: input.held.has(item.id),
      ...(item.actions.correct ? { correct: item.actions.correct } : {}),
      ...(item.actions.forget ? { forget: item.actions.forget } : {}),
    });
    if (item.mayTeach) hardInputs.push({
      source: item.category,
      id: item.id,
      rev: item.rev,
      text: item.text,
      ...(item.factType === 'learner.preference' ? { declared: true } : {}),
    });
  }
  const brief = buildKeypointBrief({
    hard: hardInputs,
    signals: input.recallSignals,
    scopeLinkIds: input.focusIds,
    revisionFor: input.revisionFor,
    held: input.held,
    byteBudget: 3200,
  });
  const unknownConcepts = input.masteryEntries.flatMap(([id, view]) => view.status === 'unknown' ? [{
    conceptId: id, title: input.titleFor(id),
    reason: view.independentCount ? '已有独立作答，现有证据还不足以判断。' : '缺少独立作答证据。',
  }] : []);
  const view = projectMemoryNetwork({
    brief,
    heldIds,
    threads: threads.map(thread => {
      const history = thread.misconceptions.flatMap(item => histories.get(item.id) ?? []);
      return { ...thread, ...(history.length ? { history } : {}), studyMarks: input.marksFor(thread.conceptId) };
    }),
    directives: {
      goal: input.goal.state === 'set' && input.goal.text != null && input.goal.witness
        ? { text: input.goal.text, witnessId: input.goal.witness.id }
        : null,
      items: directives,
    },
    unknownConcepts,
    activity: input.activity,
  });
  return { ...view, manageActions: allManageable };
}

export type HardMemoryInput =
  | { source: 'goal'; id: string; rev: number; text: string }
  | { source: 'refusal'; id: string; rev: number; text: string }
  | { source: 'preference'; id: string; rev: number; text: string; declared?: boolean };

/** Uniform hard-keypoint candidates shared by the turn injection and the memory-network page. */
export function hardKeypointCandidates(inputs: readonly HardMemoryInput[]): KeypointCandidate[] {
  return inputs.map(input => {
    const base = {
      state: 'active', text: input.text, truncated: false,
      sourceRefs: [{ id: input.id, rev: input.rev }],
      factRef: { id: input.id, rev: input.rev },
    };
    if (input.source === 'goal') return { ...base, lane: 'hard' as const, topic: 'goal' as const, priority: 3, why: '当前生效的学习目标是教学的硬底线。' };
    if (input.source === 'refusal') return { ...base, lane: 'hard' as const, topic: 'refusal' as const, priority: 1, why: '学习者明确拒绝的边界，绝不越过。' };
    return { ...base, lane: 'hard' as const, topic: 'preference' as const, priority: 2, why: input.declared ? '学习者本人声明的核心学习偏好。' : '学习者保留的核心学习偏好。' };
  });
}

/** The exact brief pipeline shared by automatic injection and the learner-facing preview. */
export function buildKeypointBrief(input: {
  readonly hard: readonly HardMemoryInput[];
  readonly extraSoft?: readonly KeypointCandidate[];
  readonly signals: readonly NetworkSignal[];
  readonly scopeLinkIds: readonly string[];
  readonly held: ReadonlySet<string>;
  readonly revisionFor?: (id: string) => number | undefined;
  readonly dropped?: readonly { cause: import('./memory-keypoints.ts').OmissionCause; count: number }[];
  readonly byteBudget?: number;
}): KeypointBrief {
  const { candidates: softCandidates, graph } = softKeypointsFromSignals(input.signals, input.scopeLinkIds, input.revisionFor ?? (() => undefined));
  return assembleKeypointBrief({
    candidates: [...hardKeypointCandidates(input.hard), ...(input.extraSoft ?? []), ...softCandidates],
    held: input.held,
    ...(input.dropped ? { dropped: input.dropped } : {}),
    graph,
    ...(input.byteBudget ? { byteBudget: input.byteBudget } : {}),
  });
}

export type FlowSignalsPort = (focusIds: readonly string[], limit: number) => readonly (ThreadSignal & { witnessFactIds: readonly string[] })[];

/** Domain assembly of the memory-network view: focus selection, holds, activity sample and composition. */
export async function readMemoryNetworkView(
  tx: ReadTransaction,
  input: {
    readonly goal: { state: string; status?: string; text?: string | null; witness?: { id: string; rev: number } };
    readonly masteryEntries: readonly [string, { status: string; independentCount: number }][];
    readonly weaknessConceptIds: readonly string[];
    readonly directives: readonly NetworkDirectiveInput[];
    readonly hypotheses?: readonly Omit<NetworkDirectiveInput, 'category'>[];
    readonly signalsFor: FlowSignalsPort;
    readonly titleFor: (conceptId: string) => string;
    readonly revisionFor: (id: string) => number | undefined;
    readonly marksFor: (id: string) => readonly { text: string; href: string }[];
    readonly mayReadForTeaching: (id: string) => Promise<boolean>;
  },
): Promise<MemoryNetworkView> {
  const focus = input.masteryEntries
    .filter(([, view]) => view.status !== 'unknown')
    .map(([id]) => id);
  const focusIds = [...new Set([...input.weaknessConceptIds, ...focus])].slice(0, 8);
  const signals = input.signalsFor(focusIds, 6);
  const held = await listMemoryHolds(tx);
  const recallSignals: ThreadSignal[] = [];
  for (const signal of signals) {
    if (signal.witnessFactIds.length && (await Promise.all(signal.witnessFactIds.map(input.mayReadForTeaching))).every(Boolean))
      recallSignals.push(signal);
  }
  const { rows: [changes] } = await readMemoryChangeCounts(tx, claimType, new Date(Date.now() - 7 * 86_400_000).toISOString());
  return composeMemoryNetworkView({
    goal: input.goal.witness && await input.mayReadForTeaching(input.goal.witness.id) ? input.goal : { ...input.goal, status: 'unavailable' },
    signals,
    recallSignals,
    focusIds,
    held,
    directives: input.directives,
    ...(input.hypotheses ? { hypotheses: input.hypotheses } : {}),
    activity: changes ?? { corrections: 0, forgotten: 0 },
    masteryEntries: input.masteryEntries,
    titleFor: input.titleFor,
    revisionFor: input.revisionFor,
    marksFor: input.marksFor,
  });
}
