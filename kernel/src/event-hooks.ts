// Rules are data. No callback, command name, model payload or UI target crosses this boundary.
const events = [
  'attempt.submitted', 'cognition.forgetting_threshold', 'exam.taper_entered',
  'learner.reentry_after_gap', 'source.ingested', 'interactive_check.stuck',
] as const;
export type LearningEvent = typeof events[number];
type HookAction =
  | { readonly kind: 'schedule_agent_job'; readonly skillId: 'maintenance' | 'classroom-prep' }
  | { readonly kind: 'read_projection'; readonly projection: 'exam' | 'mastery' }
  | { readonly kind: 'proposal'; readonly level: 2; readonly topic: 'review' };
export type EventHook = {
  readonly event: LearningEvent;
  readonly when?: { readonly minCount: number };
  readonly cooldownHours: number;
  readonly quietDuringCarePause: boolean;
  readonly quietDuringExamTaper: boolean;
  readonly action: HookAction;
};

function dataFields(value: unknown, keys: string[]) {
  return typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype &&
    Reflect.ownKeys(value).every(key => typeof key === 'string' && keys.includes(key) &&
      'value' in Object.getOwnPropertyDescriptor(value, key)!);
}

export function evaluateEventHook(rule: EventHook, input: {
  event: LearningEvent; count: number; carePause: boolean; examTaper: boolean; now: number; lastAt?: number;
}): HookAction | undefined {
  if (!dataFields(rule, ['event', 'when', 'cooldownHours', 'quietDuringCarePause', 'quietDuringExamTaper', 'action']) ||
      !events.includes(rule.event) || rule.event !== input.event ||
      typeof rule.quietDuringCarePause !== 'boolean' || typeof rule.quietDuringExamTaper !== 'boolean' ||
      !Number.isFinite(rule.cooldownHours) || rule.cooldownHours < 0 || !Number.isFinite(input.now) ||
      !Number.isFinite(input.count) || (rule.quietDuringCarePause && input.carePause) ||
      (rule.quietDuringExamTaper && input.examTaper) ||
      (input.lastAt !== undefined && !(input.now - input.lastAt >= rule.cooldownHours * 3_600_000))) return;
  if (rule.when !== undefined && (!dataFields(rule.when, ['minCount']) ||
      !Number.isFinite(rule.when.minCount) || input.count < rule.when.minCount)) return;
  const a = rule.action;
  if (!dataFields(a, ['kind', 'skillId', 'projection', 'topic', 'level'])) return;
  if (a.kind === 'schedule_agent_job' && dataFields(a, ['kind', 'skillId']) &&
      (a.skillId === 'maintenance' || a.skillId === 'classroom-prep')) return { kind: a.kind, skillId: a.skillId };
  if (a.kind === 'read_projection' && dataFields(a, ['kind', 'projection']) &&
      (a.projection === 'exam' || a.projection === 'mastery')) return { kind: a.kind, projection: a.projection };
  if (a.kind === 'proposal' && dataFields(a, ['kind', 'level', 'topic']) && a.level === 2 && a.topic === 'review')
    return { kind: a.kind, level: 2, topic: 'review' };
  return undefined;
}
