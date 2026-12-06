import type { Json } from '@mangekyo/kernel';
import {
  parseTriageResponse as parseResponse,
  TriageResponseError,
  type TriageSkillId,
  type TriageTier,
  type TriageTodoTemplate,
} from './research-triage-response.ts';
import { estimateScoutTokens } from './views/recall-budget.ts';

export { estimateScoutTokens };
export { TriageResponseError, type TriageAction, type TriageResponse } from './research-triage-response.ts';

export type TriageSnapshot = {
  readonly facts: Readonly<Record<string, Json>>;
  readonly events: Readonly<Record<string, Json>>;
  readonly todos: Readonly<Record<string, Json>>;
  readonly inventory: Readonly<Record<string, Json>>;
  readonly forecasts: Readonly<Record<string, Json>>;
  readonly work: Readonly<Record<string, Json>>;
  readonly memos: Readonly<Record<string, Json>>;
  readonly chain: Json;
  readonly budget: Json;
  readonly signals: Readonly<Record<string, Json>>;
};

export type TriageAllowedIds = {
  readonly facts: ReadonlySet<string>;
  readonly events: ReadonlySet<string>;
  readonly todos: ReadonlySet<string>;
  readonly inventory: ReadonlySet<string>;
  readonly forecasts: ReadonlySet<string>;
  readonly work: ReadonlySet<string>;
  readonly memos: ReadonlySet<string>;
  readonly signals: ReadonlySet<string>;
};

export function allowedTriageIds(snapshot: TriageSnapshot): TriageAllowedIds {
  return {
    facts: new Set(Object.keys(snapshot.facts)),
    events: new Set(Object.keys(snapshot.events)),
    todos: new Set(Object.keys(snapshot.todos)),
    inventory: new Set(Object.keys(snapshot.inventory)),
    forecasts: new Set(Object.keys(snapshot.forecasts)),
    work: new Set(Object.keys(snapshot.work)),
    memos: new Set(Object.keys(snapshot.memos)),
    signals: new Set(Object.keys(snapshot.signals)),
  };
}

export const scoutTokenCeiling = 1200;
export const reviewGoal = '为一份正式错题作答准备复习单';
const REVIEW_TEMPLATE = 'review_submitted_attempt';
export const noop = { kind: 'noop' } as const;
export const reviewAction = (source: string, template = REVIEW_TEMPLATE) => ({
  kind: 'emit_todo',
  template_id: template,
  source_fact_id: source,
});
type ReviewAction = ReturnType<typeof reviewAction>;

const makeTemplate = (
  id: TriageSkillId,
  trigger: TriageTodoTemplate['trigger'],
  workerProfile: TriageTodoTemplate['workerProfile'],
  autonomyTier: TriageTier,
  goal: string,
  refs: readonly string[],
  sourceFactRev: string,
): { readonly todoTemplate: TriageTodoTemplate } => ({
  todoTemplate: {
    dedupKey: `triage:${id}`,
    trigger,
    workerProfile,
    autonomyTier,
    goal,
    refs,
    sourceFactRev,
    budgetCap: 'snapshot.budget.remaining',
    chainId: 'snapshot.chain.current_or_new',
    hopCount: 'snapshot.chain.hop_count_plus_one',
  },
});

export const triageSkillTemplates: ReadonlyMap<TriageSkillId, { readonly todoTemplate: TriageTodoTemplate }> = new Map([
  [
    'remediate_misconception',
    makeTemplate(
      'remediate_misconception',
      { kind: 'immediate' },
      'heavy_tutor_prep',
      2,
      '备一份针对该错因的最小补救材料或变式练习。',
      ['misconception_id', 'knowledge_point_ids', 'latest_attempt_refs'],
      'latest_valid_attempt_fact_rev',
    ),
  ],
  [
    'preemptive_forgetting_prep',
    makeTemplate(
      'preemptive_forgetting_prep',
      { kind: 'scheduled', ref: 'snapshot.forecast.predicted_crossing_at_minus_6_to_12h' },
      'deterministic_compute',
      1,
      '到点前备一份低负担复测或保持检查，不自动改正式学习承诺。',
      ['forecast_id', 'knowledge_point_id', 'inventory_refs'],
      'forecast_fact_rev',
    ),
  ],
  [
    'defer_or_cancel_on_fatigue_or_undo',
    makeTemplate(
      'defer_or_cancel_on_fatigue_or_undo',
      { kind: 'event', ref: 'user_signal_or_undo_receipt' },
      'deep_analyst',
      3,
      '撤回或推迟受影响 Todo，并把需要本人确认的边界交给 escalate_to_user。',
      ['signal_id', 'todo_ids', 'fact_refs', 'receipt_refs'],
      'latest_signal_or_receipt_rev',
    ),
  ],
  [
    'exam_or_goal_shift_replan',
    makeTemplate(
      'exam_or_goal_shift_replan',
      { kind: 'immediate' },
      'deep_analyst',
      4,
      '按新目标/时间/范围重排计划，清理过时 Todo，并列出需要本人确认的冲突。',
      ['goal_fact_ids', 'active_todo_ids', 'inventory_refs', 'proposal_ids'],
      'latest_goal_or_schedule_fact_rev',
    ),
  ],
  [
    'chain_post_work_followup',
    makeTemplate(
      'chain_post_work_followup',
      { kind: 'event', ref: 'work_completed' },
      'deterministic_compute',
      2,
      '评估是否挂下一跳 event/scheduled 验收 Todo；没有明确下一步则 noop。',
      ['completed_work_ref', 'digest_fact_refs', 'next_candidate_refs'],
      'completion_receipt_fact_rev',
    ),
  ],
  [
    'escalate_ambiguous_deep_case',
    makeTemplate(
      'escalate_ambiguous_deep_case',
      { kind: 'immediate' },
      'deep_analyst',
      4,
      '只收集证据并给出分诊建议；不在前哨内完成深度教学推理。',
      ['ambiguous_event_refs', 'material_refs', 'attempt_refs', 'question_refs'],
      'latest_relevant_fact_rev',
    ),
  ],
]);

export const parseTriageResponse = (raw: string, snapshot: TriageSnapshot) =>
  parseResponse(raw, allowedTriageIds(snapshot), triageSkillTemplates);

export function response(action: ReviewAction | typeof noop) {
  return { matched_skill: null, reason_brief: '按已启用的复习单菜单处理。', actions: [action], memo_table: [], next_recheck_hint: null };
}

export function paidScoutInput(candidate: Json, action: ReviewAction) {
  const input = { candidate, menu: [noop, action], response_format: response(noop) };
  return estimateScoutTokens(JSON.stringify(input)) <= scoutTokenCeiling ? input : undefined;
}

export function coverage(visible: number, candidates: number, limit: number) {
  if (visible === 0) return candidates === 0 ? 'empty' : 'unavailable';
  return candidates > limit || visible < candidates ? 'partial' : 'available';
}

export function researchTriageRequest(input: {
  prefix: Omit<TriageSnapshot, 'events'>;
  events: Record<string, Json>;
  olderCandidate?: Json | undefined;
  settingsRevision: number;
  overview: unknown;
  retention: { state: string };
  recentWindow: number;
  todoCoverage: string;
  inventoryCoverage: string;
  foregroundCoverage: string;
  backgroundCoverage: string;
  action?: ReviewAction | undefined;
}) {
  const { prefix, events, olderCandidate, settingsRevision, overview, retention, recentWindow, action } = input;
  return {
    stablePrefix: JSON.stringify({
      ...prefix,
      settings_revision: settingsRevision,
      learning_overview: overview,
      retention,
      installed_template: {
        id: REVIEW_TEMPLATE,
        goal: reviewGoal,
        worker_profile: 'deterministic_compute',
        autonomy_tier: 1,
        budget_cap: 0,
      },
      coverage: {
        recent_attempts: recentWindow,
        recent_todos: recentWindow,
        todos: input.todoCoverage,
        inventory: input.inventoryCoverage,
        inventory_usage: 'unknown',
        retention: retention.state,
        preferences: 'unavailable',
        forecasts: 'unavailable',
        memos: 'unavailable',
        signals: 'unavailable',
        work: 'unavailable',
      },
    }),
    deltaSuffix: JSON.stringify({
      events,
      older_candidate: olderCandidate,
      wake_source: Object.values(events)
        .map(e => (e as { kind: string }).kind)
        .join(' '),
      coverage: { foreground_digests: input.foregroundCoverage, background_digests: input.backgroundCoverage },
      menu: action ? [noop, action] : [noop],
      response_format: response(noop),
    }),
  };
}

function selectedAction(value: unknown, expected: ReviewAction | typeof noop) {
  if (!Array.isArray(value) || value.length !== 1) return false;
  const [action] = value;
  return (
    action !== null &&
    typeof action === 'object' &&
    !Array.isArray(action) &&
    Object.keys(action).length === Object.keys(expected).length &&
    Object.entries(expected).every(([key, field]) => action[key] === field)
  );
}

export function researchDecisionWithMode(
  { snapshot, action }: { snapshot: TriageSnapshot; action: ReviewAction | undefined },
  raw?: string,
): { readonly decision: 'review' | 'noop' | 'invalid_reply'; readonly triageMode: 'llm' | 'deterministic_scoring' } {
  if (raw === undefined) {
    if (!action) return { decision: 'noop', triageMode: 'deterministic_scoring' };
    const allowed = allowedTriageIds(snapshot);
    const hasSource = allowed.facts.has(action.source_fact_id) || allowed.events.has(action.source_fact_id);
    const alreadyQueued = Object.values(snapshot.todos).some(
      todo =>
        todo !== null &&
        typeof todo === 'object' &&
        !Array.isArray(todo) &&
        ((todo as { source_fact_id?: unknown }).source_fact_id === action.source_fact_id ||
          (todo as { dedup_key?: unknown }).dedup_key === `review:${action.source_fact_id}`),
    );
    return { decision: hasSource && !alreadyQueued ? 'review' : 'noop', triageMode: 'deterministic_scoring' };
  }
  try {
    const envelope = JSON.parse(raw);
    const selected = action && selectedAction(envelope?.actions, action);
    const parsed = parseTriageResponse(selected ? JSON.stringify({ ...envelope, actions: [noop] }) : raw, snapshot);
    if (parsed.matchedSkill === null && parsed.memoTable.length === 0 && parsed.nextRecheckHint === null) {
      if (selected) return { decision: 'review', triageMode: 'llm' };
      if (selectedAction(envelope?.actions, noop)) return { decision: 'noop', triageMode: 'llm' };
    }
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof TriageResponseError)) throw error;
  }
  return { decision: 'invalid_reply', triageMode: 'llm' };
}

export function researchDecision(input: { snapshot: TriageSnapshot; action: ReviewAction | undefined }, raw?: string) {
  return researchDecisionWithMode(input, raw).decision;
}

export function projectResearchOverview(
  {
    goal,
    tasks,
  }: {
    goal: { state: 'set'; text: string | null } | { state: 'empty' | 'unavailable' };
    tasks: { state: string; items: readonly { title: string }[]; witnesses: readonly unknown[] } | { state: 'empty' | 'unavailable' };
  },
  detailLimit: number,
  textSlice: (text: string, offset: number, limit: number) => { content: string; nextOffset: number | null },
) {
  const goalText = goal.state === 'set' && goal.text !== null ? textSlice(goal.text, 0, 240) : null;
  return {
    goal: goalText ? { ...goal, text: goalText.content, truncated: goalText.nextOffset !== null } : goal,
    tasks:
      'items' in tasks
        ? {
            state: tasks.items.length > detailLimit ? 'partial' : tasks.state,
            items: tasks.items
              .slice(0, detailLimit)
              .map((task, idx) => ({ ...task, title: textSlice(task.title, 0, 80).content, witness: tasks.witnesses[idx] })),
          }
        : { state: tasks.state === 'empty' ? 'unknown' : tasks.state },
  };
}

export function projectReviewTodo(todo: {
  id: string;
  state: string;
  spec: {
    dedupKey: string;
    sourceFactRev: { id: string; revision: number };
    autonomyTier: number;
    workerProfile: string;
    goal: string;
    trigger: { kind: 'immediate' } | { kind: 'scheduled'; fireAtMs: number } | { kind: 'event'; event: { type: string } };
  };
}) {
  const { spec } = todo;
  return {
    todo_id: todo.id,
    dedup_key: spec.dedupKey,
    status: spec.trigger.kind === 'scheduled' && todo.state === 'pending' ? 'scheduled' : 'pending',
    dispatch_state: todo.state,
    trigger: spec.trigger.kind,
    source_fact_id: spec.sourceFactRev.id,
    source_fact_rev: String(spec.sourceFactRev.revision),
    autonomy_tier: spec.autonomyTier,
    worker_profile: spec.workerProfile,
    goal: spec.goal,
    ...(spec.trigger.kind === 'scheduled' ? { fire_at_ms: spec.trigger.fireAtMs } : {}),
    ...(spec.trigger.kind === 'event' ? { event_type: spec.trigger.event.type } : {}),
  };
}
