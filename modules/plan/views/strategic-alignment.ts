import type { JsonObject } from '@mangekyo/kernel';
import { resolveCampaignArc, type CampaignArcInput, type CampaignArcState, type DormantScope, type ExamMilestone } from './campaign-arc.ts';
import { evaluateCapacityLedger, type CapacityLedgerInput, type CapacityLedgerResult, type SubjectCapacityInput } from './capacity-ledger.ts';
import { computeSchoolPulse, type RecentSchoolIngest, type SchoolPulseInput, type SchoolPulseResult } from './school-pulse.ts';
import { createEmptyTriagePolicy, getStrategicBlankScopeIds, proposeStopLossTriage, type StopLossTriageProposal, type TopicYieldObservation, type TriagePolicy } from './triage-policy.ts';
import { asRecord, object } from './validation.ts';

export const strategicFactSchema = { parse: (value: unknown) => object(value) as JsonObject };
export class StrategicInputError extends Error {}
export const alignmentDecisionType = 'plan.alignmentDecision';
export const MAX_YEARLY_ALIGNMENT_CARDS = 8;
export const ALIGNMENT_UNDO_WINDOW_MS = 10_000;

export type InflectionKind = 'post_exam_48h' | 'd14_converge' | 'capacity_bankruptcy' | 'semester_switch';
export type StrategicAlignmentAction = {
  readonly id: string; readonly label: string;
  readonly kind: 'approve_phase' | 'apply_stop_loss' | 'adopt_triage' | 'switch_semester';
  readonly payload: Readonly<Record<string, string | number | boolean>>;
};
export type StrategicAlignmentBrief = {
  readonly id: string; readonly inflection: InflectionKind; readonly headline: string; readonly summary: string;
  readonly estimatedMinutes: 3; readonly parkLayer: 'L2'; readonly quiet: true;
  readonly undoWindowMs: number; readonly undoToken: string; readonly actions: readonly StrategicAlignmentAction[];
};
export type InflectionDetectionInput = {
  readonly now: string; readonly arc: CampaignArcState; readonly ledger: CapacityLedgerResult;
  readonly triageProposal?: StopLossTriageProposal | null; readonly semesterSwitched?: boolean;
  readonly shownCountThisYear?: number; readonly dismissedInflectionIds?: readonly string[];
};
export type StrategicAlignmentInput = {
  readonly now: string; readonly campaign: Omit<CampaignArcInput, 'now'>; readonly triagePolicy?: TriagePolicy;
  readonly capacity: CapacityLedgerInput; readonly schoolPulse: Omit<SchoolPulseInput, 'now'>;
  readonly topicObservations?: readonly TopicYieldObservation[]; readonly semesterSwitched?: boolean;
  readonly shownCountThisYear?: number; readonly dismissedInflectionIds?: readonly string[];
};
export type StrategicAlignmentSnapshot = {
  readonly generatedAt: string; readonly campaignArc: CampaignArcState; readonly triagePolicy: TriagePolicy;
  readonly strategicBlankScopeIds: readonly string[]; readonly capacityLedger: CapacityLedgerResult;
  readonly schoolPulse: SchoolPulseResult; readonly triageProposal: StopLossTriageProposal | null;
  readonly alignmentBrief: StrategicAlignmentBrief | null;
};
export type RawStrategicFactRow = { readonly id: string; readonly type: string; readonly data: Record<string, unknown> };
export type ExtractedStrategicState = {
  readonly manualOverride?: string | null; readonly exams: readonly ExamMilestone[];
  readonly dormantScopes: readonly DormantScope[]; readonly weeklyAvailableHours: number;
  readonly weeksRemaining: number; readonly semesterSwitched: boolean; readonly triagePolicy: TriagePolicy;
  readonly subjects: readonly SubjectCapacityInput[]; readonly recentIngests10d: readonly RecentSchoolIngest[];
  readonly dismissedInflectionIds: readonly string[]; readonly shownCountThisYear: number;
};

function makeBrief(
  inflection: InflectionKind, dayKey: string, anchor: string | undefined,
  headline: string, summary: string, actions: readonly StrategicAlignmentAction[],
  dismissed: ReadonlySet<string>,
): StrategicAlignmentBrief | null {
  const id = `align:${inflection}:${anchor || dayKey}`;
  if (dismissed.has(id)) return null;
  return { id, inflection, headline, summary, estimatedMinutes: 3, parkLayer: 'L2', quiet: true, undoWindowMs: ALIGNMENT_UNDO_WINDOW_MS, undoToken: `undo:${id}`, actions };
}

export function detectStrategicInflection(input: InflectionDetectionInput): StrategicAlignmentBrief | null {
  if ((input.shownCountThisYear ?? 0) >= MAX_YEARLY_ALIGNMENT_CARDS) return null;
  const dismissed = new Set(input.dismissedInflectionIds ?? []);
  const dayKey = input.now.slice(0, 10);

  if (input.ledger.status === 'overbooked' && input.ledger.stopLossOrder) {
    const order = input.ledger.stopLossOrder;
    return makeBrief('capacity_bankruptcy', dayKey, order.optionA.targetSubjectId, '3 分钟战略对齐 · 多科总账超限止损', order.lines[0], [
      { id: 'optionA', label: order.optionA.label, kind: 'apply_stop_loss', payload: { subjectId: order.optionA.targetSubjectId, posture: order.optionA.suggestedPosture } },
      { id: 'optionB', label: order.optionB.label, kind: 'apply_stop_loss', payload: { subjectId: order.optionB.targetSubjectId, posture: order.optionB.suggestedPosture } },
    ], dismissed);
  }
  if (input.arc.phase === 'converge' && input.arc.daysToExam !== null && input.arc.daysToExam <= 14) {
    const actions: StrategicAlignmentAction[] = [
      { id: 'confirm-converge', label: '确认封坑收敛（禁开新盲区）', kind: 'approve_phase', payload: { phase: 'converge' } },
      ...(input.triageProposal ? [{
        id: 'adopt-triage', label: `战略留白「${input.triageProposal.label}」`, kind: 'adopt_triage' as const,
        payload: { scopeId: input.triageProposal.scopeId, tier: input.triageProposal.suggestedTier },
      }] : []),
    ];
    return makeBrief('d14_converge', dayKey, input.arc.activeExamRef, `3 分钟战略对齐 · 考前 D-${input.arc.daysToExam} 正式封坑`, '接下来 80% 精力收敛到高频中档与稳分盘，不再强开新盲区。', actions, dismissed);
  }
  if (input.arc.daysSinceExam !== null && input.arc.daysSinceExam >= 1 && input.arc.daysSinceExam <= 2) {
    return makeBrief('post_exam_48h', dayKey, input.arc.activeExamRef, '3 分钟战略对齐 · 考后 48 小时换档', '先给情绪与节奏留白，按计划内放行与核心失分复盘后再切入下一波。', [
      { id: 'enter-reset', label: '进入考后休整换档', kind: 'approve_phase', payload: { phase: 'reset' } },
    ], dismissed);
  }
  if (input.semesterSwitched) {
    return makeBrief('semester_switch', dayKey, undefined, '3 分钟战略对齐 · 新学期休眠池归档', '把短期不再考的上学期旧章放入休眠池，直到大考 D-30 再整块唤醒。', [
      { id: 'confirm-semester', label: '启用新学期节奏', kind: 'switch_semester', payload: { phase: 'sync' } },
    ], dismissed);
  }
  return null;
}

export function projectStrategicAlignment(input: StrategicAlignmentInput): StrategicAlignmentSnapshot {
  const triagePolicy = input.triagePolicy ?? createEmptyTriagePolicy();
  const campaignArc = resolveCampaignArc({ ...input.campaign, now: input.now });
  const capacityLedger = evaluateCapacityLedger(input.capacity);
  const schoolPulse = computeSchoolPulse({ ...input.schoolPulse, now: input.now });
  const triageProposal = proposeStopLossTriage(input.topicObservations ?? [], triagePolicy, campaignArc.phase);
  const alignmentBrief = detectStrategicInflection({
    now: input.now, arc: campaignArc, ledger: capacityLedger, triageProposal,
    ...(input.semesterSwitched !== undefined ? { semesterSwitched: input.semesterSwitched } : {}),
    ...(input.shownCountThisYear !== undefined ? { shownCountThisYear: input.shownCountThisYear } : {}),
    ...(input.dismissedInflectionIds ? { dismissedInflectionIds: input.dismissedInflectionIds } : {}),
  });
  return {
    generatedAt: input.now, campaignArc, triagePolicy, strategicBlankScopeIds: [...getStrategicBlankScopeIds(triagePolicy)],
    capacityLedger, schoolPulse, triageProposal, alignmentBrief,
  };
}

function schoolIngests(rows: readonly RawStrategicFactRow[]) {
  const result: RecentSchoolIngest[] = [];
  for (const row of rows) {
    const d = asRecord(row.data);
    const chapterId = typeof d.chapterId === 'string' ? d.chapterId : typeof d.topic === 'string' ? d.topic : '';
    const ingestedAt = typeof d.ingestedAt === 'string' ? d.ingestedAt : typeof d.createdAt === 'string' ? d.createdAt : '';
    if (!chapterId || !ingestedAt) continue;
    result.push({ id: row.id, chapterId, ingestedAt, ...(typeof d.title === 'string' ? { chapterLabel: d.title } : {}) });
  }
  return result;
}

export function extractStrategicStateFromFacts(
  rows: readonly RawStrategicFactRow[], ingests: readonly RawStrategicFactRow[],
): ExtractedStrategicState {
  let campaign: Record<string, unknown> | undefined;
  let triagePolicy: TriagePolicy = createEmptyTriagePolicy();
  let subjects: SubjectCapacityInput[] = [];
  const ruleExams: ExamMilestone[] = [];
  const dismissedInflectionIds: string[] = [];

  for (const row of rows) {
    const d = asRecord(row.data);
    if (row.type === 'plan.campaignArc') campaign ??= d;
    else if (row.type === 'plan.triagePolicy' && !triagePolicy.entries.length && Array.isArray(d.entries)) {
      triagePolicy = { entries: d.entries as TriagePolicy['entries'], maxFocusFronts: Number(d.maxFocusFronts) || 3 };
    } else if (row.type === 'plan.subjectPosture' && !subjects.length && Array.isArray(d.subjects)) {
      subjects = d.subjects as SubjectCapacityInput[];
    } else if (row.type === alignmentDecisionType && typeof d.briefId === 'string') {
      dismissedInflectionIds.push(d.briefId);
    } else if (row.type === 'plan.rule' && d.kind === 'exam' && typeof d.date === 'string') {
      ruleExams.push({ ref: row.id, date: d.date, ...(typeof d.title === 'string' ? { title: d.title } : {}) });
    }
  }

  return {
    ...(campaign && 'manualOverride' in campaign ? { manualOverride: campaign.manualOverride as string | null } : {}),
    exams: [...(Array.isArray(campaign?.exams) ? (campaign.exams as ExamMilestone[]) : []), ...ruleExams],
    dormantScopes: Array.isArray(campaign?.dormantScopes) ? (campaign.dormantScopes as DormantScope[]) : [],
    weeklyAvailableHours: typeof campaign?.weeklyAvailableHours === 'number' ? campaign.weeklyAvailableHours : 12,
    weeksRemaining: typeof campaign?.weeksRemaining === 'number' ? campaign.weeksRemaining : 4,
    semesterSwitched: campaign?.semesterSwitched === true,
    triagePolicy, subjects, recentIngests10d: schoolIngests(ingests),
    dismissedInflectionIds, shownCountThisYear: dismissedInflectionIds.length,
  };
}
