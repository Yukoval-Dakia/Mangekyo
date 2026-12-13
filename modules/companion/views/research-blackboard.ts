import blackboardFact from '../facts/blackboard-entry.ts';

export const blackboardEntryType = blackboardFact.type;
export const blackboardEntry = blackboardFact.schema.parse;
export const recordBlackboardCommand = 'companion.recordBlackboard';

export type BlackboardEntry = ReturnType<typeof blackboardEntry>;
export type BlackboardEntryKind = BlackboardEntry['kind'];

export function dismissalIsActive(cooldownUntilMs: number | undefined, nowMs: number): boolean {
  return cooldownUntilMs !== undefined && cooldownUntilMs > nowMs;
}
