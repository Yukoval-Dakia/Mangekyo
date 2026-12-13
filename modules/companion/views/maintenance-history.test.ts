import { expect, it } from 'vitest';
import { factId, learnerId, stableId, type FactSnapshot, type Revision, type Tick } from '@mangekyo/kernel';
import { questionTextBlocks } from '@mangekyo/module-content/views/asset-contract';
import {
  classifyMaintenanceEventFromChanges, gardenQuestionCandidates, maintenanceIntervals, summarizeMaintenanceHistory,
  triggersModelCompetition,
} from './maintenance-history.ts';

const change = (factType: string, kind = 'create') => ({ factType, kind });

it('撤回不触发维护，首个匹配事件保留，目标在同批内优先', () => {
  const changes = [change('unknown'), change('activity.studyGoal', 'retract'), change('plan.rule'), change('capture.source')];
  expect(classifyMaintenanceEventFromChanges(changes)).toBe('campaign_shifted');
  for (const goal of ['plan.goal', 'activity.studyGoal']) {
    expect(classifyMaintenanceEventFromChanges([...changes, change(goal, 'revise')])).toBe('goal_established');
  }
  expect(classifyMaintenanceEventFromChanges([change('capture.source', 'retract')])).toBeNull();
  for (const type of ['activity.classroomSession', 'activity.classroom']) {
    expect(classifyMaintenanceEventFromChanges([change(type)])).toBe('classroom_ended');
  }
  for (const type of ['capture.source', 'activity.textMaterial']) {
    expect(classifyMaintenanceEventFromChanges([change(type)])).toBe('material_ingested');
  }
});

it('模型竞争按本次变更独立判断，只有正式作答同时触发两条链路', () => {
  const attempt = change('activity.workbookAttempt');
  expect(classifyMaintenanceEventFromChanges([attempt])).toBe('paper_submitted');
  expect(triggersModelCompetition([change('plan.rule'), attempt])).toBe(true);
  for (const type of ['activity.workbookFormalAssessment', 'learner.evaluation', 'companion.mistakeCrystal']) {
    expect(classifyMaintenanceEventFromChanges([change(type)])).toBeNull();
    expect(triggersModelCompetition([change(type)])).toBe(true);
    expect(triggersModelCompetition([change(type, 'retract'), change('plan.rule')])).toBe(false);
  }
});

it('按学习日统计，强制执行不占每日次数，连续巡航只看倒序开头且可跨日', () => {
  const nowMs = Date.parse('2026-12-11T15:05:00Z');
  const row = (trigger: string, minutes: number, force = false) => ({
    input: { force }, endedTick: String(60 - minutes),
    result: { trigger, ranAtMs: nowMs - minutes * 60_000, basisDigest: 'digest', zeroOutputStreak: 2, failureCodes: ['first', 'second'] },
  });
  const rows = [row('idle_cruise', 1, true), row('idle_cruise', 5), row('idle_cruise', 6), row('new_signal', 7), row('idle_cruise', 8)];
  expect(summarizeMaintenanceHistory(rows, nowMs, 'Asia/Tokyo')).toEqual({
    currentDate: '2026-12-12', runsToday: 1, idleRunsToday: 2, consecutiveIdleRuns: 3, lastRunTick: '59',
    lastRunAtMs: nowMs - 60_000, lastTrigger: 'idle_cruise', lastBasisDigest: 'digest', zeroOutputStreak: 2,
    lastFailureCode: 'first', failureCodes: ['first', 'second'],
  });
  expect(summarizeMaintenanceHistory(rows, nowMs, 'UTC')).toMatchObject({ runsToday: 4, idleRunsToday: 4 });
  expect(summarizeMaintenanceHistory([row('legacy', 1)], nowMs, 'UTC').lastTrigger).toBeNull();
  expect(summarizeMaintenanceHistory([], nowMs, 'UTC')).toMatchObject({
    runsToday: 0, idleRunsToday: 0, consecutiveIdleRuns: 0, lastRunAtMs: null, lastRunTick: null, zeroOutputStreak: 0,
  });
});

it('保留后台节律和强制执行的间隔', () => {
  expect(maintenanceIntervals(false)).toEqual({ minIntervalMs: 300_000, idleCooldownMs: 1_800_000 });
  expect(maintenanceIntervals(false, 'gentle')).toEqual({ minIntervalMs: 600_000, idleCooldownMs: 3_600_000 });
  expect(maintenanceIntervals(false, 'active')).toEqual({ minIntervalMs: 300_000, idleCooldownMs: 900_000 });
  expect(maintenanceIntervals(true, 'gentle')).toEqual({ force: true, minIntervalMs: 0, idleCooldownMs: 0 });
});

const id = (name: string) => factId(stableId('maintenance-history', name));
const fact = (name: string, type: string, value: unknown, purpose = ['teaching']): FactSnapshot => ({
  ref: { id: id(name), learner: learnerId(id('learner')), rev: 2 as Revision }, type, purpose,
  accessEpoch: '3' as Tick, value: value as FactSnapshot['value'],
});
const question = (name: string, purpose?: string[]) => fact(name, 'content.asset', {
  kind: 'question', title: name, promptBlockId: 'prompt', blocks: questionTextBlocks('题干', '答案', '说明'),
}, purpose);

it('园艺按题源收集逐题用时，整卷均值只补一次，未匹配的逐题过程不能用整卷补齐', () => {
  const questions = ['a', 'b', 'a', 'c'].map((name, index) => ({ id: String(index), sourceQuestionRef: { id: id(name) } }));
  const paper = { questions };
  const pacing = { items: [
    { questionId: '2', effectiveDurationMs: 200 }, { questionId: '1', effectiveDurationMs: 400 },
    { questionId: '0', effectiveDurationMs: 0 },
  ] };
  const rows = [
    question('b'), fact('invalid', 'content.asset', {}), question('a'), question('c', ['all']), question('private', ['storage']),
    fact('timed', 'activity.workbookAttempt', { paper, pacing, effectiveDurationMs: 4_000 }),
    fact('legacy', 'activity.workbookAttempt', { paper, effectiveDurationMs: 2_000 }),
    fact('other', 'activity.classroom', { paper, pacing }),
  ];
  const snapshots = new Map(rows.map(row => [row.ref.id, row]));
  const candidates = [...gardenQuestionCandidates(snapshots)];
  expect(candidates.map(q => q.asset.title)).toEqual(['b', 'a']);
  expect(candidates[0]).toMatchObject({ ref: rows[0]!.ref, accessEpoch: '3', prompt: '题干', samples: [400, 500] });
  expect(candidates[1]?.samples).toEqual([200, 0, 500]);
  const forced = [...gardenQuestionCandidates(snapshots, new Set([id('c')]))];
  expect(forced.map(q => q.asset.title)).toEqual(['c']);
  expect(forced[0]?.samples).toEqual([500]);
  expect([...gardenQuestionCandidates(snapshots, new Set())]).toEqual([]);
});
