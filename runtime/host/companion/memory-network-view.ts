import type { ReadTransaction } from '@mangekyo/kernel';
import { claimType } from '../../../modules/companion/claim.ts';
import { assembleKeypointBrief, softKeypointsFromSignals } from '../../../modules/companion/memory-keypoints.ts';
import type { KeypointBrief, KeypointCandidate, MemoryKeypoint, NetworkSignal, OmissionCause } from '../../../modules/companion/memory-keypoints.ts';
import { listMemoryHolds, readMemoryChangeCounts } from '../research/research-reads.ts';

export type MemoryNetworkAttempt = {
  readonly ordinal: number; readonly verdict: 'correct' | 'incorrect' | 'partial' | 'unknown';
  readonly occurredAt: string | null; readonly errorStage?: string; readonly href?: string;
};
export type MemoryNetworkNeighbor = {
  readonly id: string; readonly title: string; readonly relation: string; readonly direction: 'in' | 'out'; readonly href?: string;
};
export type ThreadStatus = 'fragile' | 'shaky' | 'steady' | 'unknown';
export type MemoryNetworkThread = {
  readonly conceptId: string; readonly title: string; readonly status: ThreadStatus; readonly statusText: string;
  readonly attempts: readonly MemoryNetworkAttempt[]; readonly companionHref?: string; readonly history?: readonly string[];
  readonly studyMarks?: readonly { text: string; href: string }[];
  readonly misconceptions: readonly { id: string; summary: string; status: string; supportCount: number; contradictCount: number; held: boolean; href?: string }[];
  readonly neighbors: readonly MemoryNetworkNeighbor[]; readonly evidenceHrefs: readonly string[]; readonly memoryRef?: { id: string; rev: number };
};
export type MemoryNetworkDirective = {
  readonly id: string; readonly rev: number; readonly accessEpoch: string; readonly kind: 'goal' | 'preference' | 'refusal';
  readonly text: string; readonly held: boolean;
  readonly correct?: { method: 'POST'; path: string; body: Record<string, unknown> };
  readonly forget?: { method: 'POST'; path: string; body: Record<string, unknown> };
};
export type MemoryNetworkUnknown = { readonly conceptId: string; readonly title: string; readonly reason: string; readonly probeHref?: string };
export type NetworkDirectiveInput = {
  readonly id: string; readonly rev: number; readonly accessEpoch: string; readonly factType: string;
  readonly category?: string; readonly text: string; readonly recordedTick: string; readonly kind?: string;
  readonly mayTeach?: boolean; readonly history?: readonly string[];
  readonly actions: {
    correct?: { method: 'POST'; path: string; body: Record<string, unknown> };
    forget?: { method: 'POST'; path: string; body: Record<string, unknown> };
  };
};
export type MemoryNetworkView = {
  readonly heldIds: readonly string[]; readonly keypoints: readonly MemoryKeypoint[];
  readonly keypointOmissions: KeypointBrief['omissions']; readonly graph: KeypointBrief['graph'];
  readonly threads: readonly MemoryNetworkThread[];
  readonly manageActions: readonly (NetworkDirectiveInput & { readonly kind?: string })[];
  readonly directives: { readonly goal: { text: string; witnessId: string } | null; readonly items: readonly MemoryNetworkDirective[] };
  readonly unknowns: { readonly count: number; readonly items: readonly MemoryNetworkUnknown[] };
  readonly recentActivity: { readonly corrections: number; readonly forgotten: number };
};
export type ThreadSignal = Omit<NetworkSignal, 'recentAttempts' | 'graphNeighbors' | 'misconceptions'> & {
  readonly recentAttempts: readonly ({ verdict: string; errorStage?: string; occurredAt: string | null; itemId: string } & { href?: string; attemptId?: string; attemptRev?: number })[];
  readonly graphNeighbors: readonly ({ id: string; title: string; relation: string; direction: 'in' | 'out' } & { href?: string })[];
  readonly misconceptions: readonly ({ id: string; summary: string; status: string; supportCount: number; contradictCount: number } & { evidenceHref?: string })[];
};
export type HardMemoryInput =
  | { source: 'goal'; id: string; rev: number; text: string }
  | { source: 'refusal'; id: string; rev: number; text: string }
  | { source: 'preference'; id: string; rev: number; text: string; declared?: boolean };
export type FlowSignalsPort = (focusIds: readonly string[], limit: number) => readonly (ThreadSignal & { witnessFactIds: readonly string[] })[];

const STATUS_TEXT: Record<ThreadStatus, string> = {
  fragile: '近期独立作答仍出错，需要巩固。',
  shaky: '有过进展但不稳定，容易误判。',
  steady: '近期独立作答稳定。',
  unknown: '还缺少独立作答证据。',
};

/** Uniform hard-keypoint candidates shared by the turn injection and the memory-network page. */
export function hardKeypointCandidates(inputs: readonly HardMemoryInput[]): KeypointCandidate[] {
  return inputs.map(input => {
    const base = {
      state: 'active', text: input.text, truncated: false,
      sourceRefs: [{ id: input.id, rev: input.rev }], factRef: { id: input.id, rev: input.rev },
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
  readonly dropped?: readonly { cause: OmissionCause; count: number }[];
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
  const focus = input.masteryEntries.filter(([, view]) => view.status !== 'unknown').map(([id]) => id);
  const focusIds = [...new Set([...input.weaknessConceptIds, ...focus])].slice(0, 8);
  const signals = input.signalsFor(focusIds, 6);
  const held = await listMemoryHolds(tx);
  const recallSignals: ThreadSignal[] = [];
  for (const signal of signals) {
    if (signal.witnessFactIds.length && (await Promise.all(signal.witnessFactIds.map(input.mayReadForTeaching))).every(Boolean)) {
      recallSignals.push(signal);
    }
  }
  const { rows: [changes] } = await readMemoryChangeCounts(tx, claimType, new Date(Date.now() - 7 * 86_400_000).toISOString());
  const goal = input.goal.witness && await input.mayReadForTeaching(input.goal.witness.id) ? input.goal : { ...input.goal, status: 'unavailable' };

  const directiveById = new Map(input.directives.map(item => [item.id, item]));
  const histories = new Map(input.hypotheses?.map(item => [item.id, item.history]));
  const allManageable = [
    ...input.directives,
    ...(input.hypotheses ?? []).flatMap(item => directiveById.has(item.id) ? [] : [{
      ...item, category: 'hypothesis', kind: item.kind === 'misconception' ? ('misconception' as const) : ('hypothesis' as const),
    }]),
  ];
  const heldIds = allManageable.filter(item => held.has(item.id)).map(item => item.id);
  const heldSet = new Set(heldIds);
  const masteryById = new Map(input.masteryEntries);

  const threads: MemoryNetworkThread[] = signals.map(signal => {
    const mStatus = masteryById.get(signal.id)?.status;
    const level = mStatus === 'steady' ? 'solid' : mStatus === 'fading' || mStatus === 'fragile' ? 'fragile' : 'unknown';
    const hasContra = signal.misconceptions.some(item => item.contradictCount > 0);
    const status: ThreadStatus = level === 'solid' ? 'steady' : level === 'unknown' ? 'unknown' : hasContra ? 'shaky' : 'fragile';
    const recent = signal.recentAttempts[0];
    const attempts: MemoryNetworkAttempt[] = signal.recentAttempts.slice(0, 4).reverse().map((a, idx) => ({
      ordinal: idx + 1,
      verdict: a.verdict === 'correct' || a.verdict === 'incorrect' || a.verdict === 'partial' ? a.verdict : 'unknown',
      occurredAt: a.occurredAt,
      ...(a.errorStage ? { errorStage: a.errorStage } : {}),
      ...(a.href ? { href: a.href } : {}),
    }));
    const misconceptions = signal.misconceptions.map(item => ({
      id: item.id, summary: item.summary, status: item.status, supportCount: item.supportCount, contradictCount: item.contradictCount,
      held: heldSet.has(item.id), ...(item.evidenceHref ? { href: item.evidenceHref } : {}),
    }));
    const history = misconceptions.flatMap(item => histories.get(item.id) ?? []);
    return {
      conceptId: signal.id, title: signal.title, status, statusText: STATUS_TEXT[status], attempts,
      ...(recent?.attemptId && recent.attemptRev ? { companionHref: `/companion?record=attempt&id=${recent.attemptId}&rev=${recent.attemptRev}` } : {}),
      ...(history.length ? { history } : {}),
      studyMarks: input.marksFor(signal.id),
      misconceptions,
      neighbors: signal.graphNeighbors.slice(0, 4).map(item => ({
        id: item.id, title: item.title, relation: item.relation, direction: item.direction, ...(item.href ? { href: item.href } : {}),
      })),
      evidenceHrefs: attempts.flatMap(item => item.href ? [item.href] : []).slice(0, 4),
    };
  });

  const directives: MemoryNetworkDirective[] = [];
  const hardInputs: HardMemoryInput[] = goal.state === 'set' && goal.status === 'active' && goal.text != null && goal.witness
    ? [{ source: 'goal', id: goal.witness.id, rev: goal.witness.rev, text: goal.text }] : [];
  for (const item of input.directives) {
    if (item.category !== 'refusal' && item.category !== 'preference') continue;
    directives.push({
      id: item.id, rev: item.rev, accessEpoch: item.accessEpoch, kind: item.category, text: item.text, held: held.has(item.id),
      ...(item.actions.correct ? { correct: item.actions.correct } : {}),
      ...(item.actions.forget ? { forget: item.actions.forget } : {}),
    });
    if (item.mayTeach) {
      hardInputs.push({
        source: item.category, id: item.id, rev: item.rev, text: item.text,
        ...(item.factType === 'learner.preference' ? { declared: true } : {}),
      });
    }
  }

  const brief = buildKeypointBrief({ hard: hardInputs, signals: recallSignals, scopeLinkIds: focusIds, revisionFor: input.revisionFor, held, byteBudget: 3200 });
  const unknownConcepts: MemoryNetworkUnknown[] = input.masteryEntries.flatMap(([id, view]) => view.status === 'unknown' ? [{
    conceptId: id, title: input.titleFor(id), reason: view.independentCount ? '已有独立作答，现有证据还不足以判断。' : '缺少独立作答证据。',
  }] : []);

  return {
    heldIds, keypoints: brief.keypoints, keypointOmissions: brief.omissions, graph: brief.graph,
    threads, manageActions: allManageable,
    directives: {
      goal: goal.state === 'set' && goal.text != null && goal.witness ? { text: goal.text, witnessId: goal.witness.id } : null,
      items: directives,
    },
    unknowns: { count: unknownConcepts.length, items: unknownConcepts.slice(0, 12) },
    recentActivity: changes ?? { corrections: 0, forgotten: 0 },
  };
}
