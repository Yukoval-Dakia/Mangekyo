import { detectSafetyFallback, type AutonomyGuardState } from '@mangekyo/module-learner/views/autonomy-fading';
import type { CampaignArcState } from './campaign-arc.ts';
import { getStrategicBlankScopeIds, normalizeTriageTier, type TriagePolicy } from './triage-policy.ts';
import { DAY_MS } from './validation.ts';

export type StuckReorientationInput = {
  readonly anchor: { id: string; title: string; kind: 'archetype' | 'concept' } | null;
  readonly campaignArc: CampaignArcState | null;
  readonly triagePolicy: TriagePolicy | null;
  readonly guard: AutonomyGuardState;
  readonly now: number;
  readonly bypassedAt: number | null;
  readonly shownToday: number;
  readonly visible: boolean;
};

const exits = { bypass: '先绕开，记一笔', push: '那就打通它' } as const;
const pressure = /[\p{N}%％]|倒计时|倒数|排名|名次|分数|得分|落后|距考|还剩|剩余|第.+名/u;

export function projectStuckReorientation(input: StuckReorientationInput) {
  const { anchor, campaignArc: arc, guard, triagePolicy, bypassedAt } = input;
  if (input.visible || input.shownToday >= 2 || !anchor || !arc || !triagePolicy) return null;
  if (arc.source === 'default' && arc.daysToExam === null) return null;
  if (bypassedAt !== null && input.now - bypassedAt < 7 * DAY_MS) return null;
  if (arc.daysToExam !== null && arc.daysToExam <= 2) return null;
  if (detectSafetyFallback(guard) !== 'failure_slope') return null;

  // 排程允许缺省 core，这里的定位必须能指出实际判断所依据的板块。
  const entry = triagePolicy.entries.find(e => e.scopeId === anchor.id);
  if (!entry || !normalizeTriageTier(entry.tier)) return null;
  const title = anchor.title.trim().replace(/\s+/gu, ' ');
  if (!title || pressure.test(title)) return null;
  const name = [...title].length > 14 ? [...title].slice(0, 13).join('') + '…' : title;
  const ease = arc.policy.calmShield || arc.activeDormantScopeIds.includes(anchor.id)
    || getStrategicBlankScopeIds(triagePolicy).has(anchor.id);
  const position = anchor.kind === 'archetype' ? '母题' : '主干';
  const advice = ease ? '本阶段可以先绕开' : '本阶段值得打通';
  return { line: `这题属于「${name}」${position} · ${advice}`, exits };
}
