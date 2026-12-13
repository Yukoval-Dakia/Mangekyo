import type goal from '../facts/goal.ts';

export type GoalStatus = ReturnType<typeof goal.schema.parse>['status'];
export type PlanGoal = { id: string; text: string | null; status: GoalStatus };

export function hasActiveGoal(goal: PlanGoal | undefined): goal is PlanGoal & { text: string } {
  return goal?.status === 'active' && Boolean(goal.text);
}
