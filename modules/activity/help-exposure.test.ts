import { factId, learnerId, type Revision, type Tick } from '@mangekyo/kernel';
import { expect, test } from 'vitest';
import { activityEvidenceSlice, activityHelpProcess, classifyEvidenceNovelty } from './views/evidence.ts';
import { HELP_SCAFFOLD_TIERS, projectHelpExposure, shouldScheduleDeferredTransfer } from './views/help-exposure.ts';
import { helpExposure } from './views/help-exposure-values.ts';

const ref = (id: string) => ({ id: factId(id.padStart(26, '0')), rev: 1 as Revision });
const learner = learnerId(ref('1').id);

test('MAN-567 并列题位共用前史，换卷换编号不产生新情境', () => {
  const first = { submission: ref('1'), paperId: 'p', itemId: '1', sourceQuestionId: 'x', promptKey: 's1',
    occurredAt: '2026-03-01T00:00:00Z', result: 'incorrect', helpLevel: 'hint_l1', concepts: ['a'] } as const;
  const second = { ...first, itemId: '2', sourceQuestionId: 'y', promptKey: 's2', concepts: ['a', 'b'] };
  for (const [left, right] of [[first, second], [second, first]] as const) {
    for (const submission of [first.submission, ref('2')]) {
      const simultaneous = [{ ...right, itemId: '1', submission }, { ...left, itemId: '2' }];
      expect(classifyEvidenceNovelty(simultaneous).map(row => row.novelty)).toEqual(['isomorphic', 'isomorphic']);
    }
  }
  const later = { ...second, submission: ref('3'), paperId: 'q', occurredAt: '2026-03-08T00:00:00Z' };
  const classify = (prior: Parameters<typeof classifyEvidenceNovelty>[0][number]) =>
    classifyEvidenceNovelty([later, prior]).at(-1)?.novelty;
  expect(classify(first)).toBe('transfer');
  expect(classify({ ...first, helpLevel: 'unknown' })).toBe('isomorphic');
  expect(classify({ ...first, promptKey: later.promptKey })).toBe('same');
  expect(classify({ ...first, sourceQuestionId: later.sourceQuestionId })).toBe('same');
});
const mount = { activityId: ref('2').id, issuance: ref('3'), item: { itemId: 'first' } };
const target = { ...mount, item: { itemId: 'second' } };
const submission = { ref: { learner, ...ref('4') }, target, cutoff: '10' as Tick };
const coverage = { submission: submission.ref, target, through: submission.cutoff };
const example = { mount, alsoAppliesTo: [target.item], content: ref('5'), step: { kind: 'worked-example', order: 1 } } as const;
const shown = { ref: { learner, ...ref('6') }, value: { ...example, kind: 'displayed' as const }, admittedAt: '9' as Tick };
const late = { ...shown, ref: { learner, ...ref('7') }, admittedAt: '11' as Tick };
const prepared = { ...shown, ref: { learner, ...ref('8') }, value: { ...example, kind: 'prepared' as const } };

test('按实际展示的范围、录入顺序和观测覆盖投影证据', () => {
  const opened = { ...shown, ref: { learner, ...ref('9') }, value: { ...example, kind: 'opened' as const } };
  const general = {
    ...shown, value: helpExposure({ ...example, kind: 'displayed', step: { kind: 'hint', order: 1 } }),
  };
  expect(projectHelpExposure({ submission, coverage, events: [prepared, shown, shown, late] }))
    .toEqual({ kind: 'exposed', evidenceRefs: [shown.ref], scaffoldTier: 'faded_step_relay' });
  expect(projectHelpExposure({ submission, coverage, events: [prepared, late] }).kind).toBe('unexposed');
  expect(projectHelpExposure({ submission, coverage, events: [opened] }))
    .toEqual({ kind: 'unknown', reason: 'incomplete-observation', evidenceRefs: [] });
  const withGeneral = projectHelpExposure({ submission, coverage, events: [opened, general] });
  expect(activityHelpProcess(withGeneral, [opened, general]).helpLevel).toBe('hinted');
  expect(projectHelpExposure({ submission, coverage: null, events: [] }).kind).toBe('unknown');
});

function displayedTiers() {
  const displayed = (ref: typeof shown.ref, kind: 'hint_l1' | 'hint_l2' | 'solution', order: number) => ({
    ...shown, ref, value: helpExposure({ ...example, kind: 'displayed', step: { kind, order } }),
  });
  return [displayed(shown.ref, 'hint_l1', 1), displayed(late.ref, 'hint_l2', 2), displayed(prepared.ref, 'solution', 3)] as const;
}

test('分级切片只使用交卷之前实际绘制的提示档次', () => {
  const [first, second, answer] = displayedTiers();
  const project = (events: typeof first[]) => activityHelpProcess(projectHelpExposure({ submission, coverage, events }), events);
  expect(project([first, { ...second, admittedAt: late.admittedAt }]).helpLevel).toBe('hint_l1');
  const process = project([first, second]);
  expect(process.exposure).toMatchObject({ kind: 'exposed', level: 'hint_l2' });
  const occurredAt = '2026-11-21T00:00:00.000Z';
  expect(activityEvidenceSlice(submission.cutoff, occurredAt, undefined, [{
    submission: submission.ref, occurredAt, concepts: [], novelty: 'same', helpLevel: process.helpLevel, result: 'correct',
  }]).events[0]?.help_level).toBe('hint_l2');
  expect(project([shown]).helpLevel).toBe('hinted');
  expect(project([first, second, answer]).helpLevel).toBe('solution_seen');
  expect(() => helpExposure({ ...example, kind: 'displayed', step: { kind: 'hint_l1', order: 2 } })).toThrow('档次与阶次');
});

test('防苏格拉底疲劳三档枚举与次日换参复测判定', () => {
  expect(HELP_SCAFFOLD_TIERS).toEqual(['socratic_nudge', 'faded_step_relay', 'full_reveal_deferred']);
  const [nudge, relay, reveal] = displayedTiers();
  const e1 = projectHelpExposure({ submission, coverage, events: [nudge, { ...reveal, admittedAt: late.admittedAt }] });
  const e2 = projectHelpExposure({ submission, coverage, events: [relay, nudge] });
  const e3 = projectHelpExposure({ submission, coverage, events: [reveal, nudge] });
  expect([e1, e2, e3].map(e => e.kind === 'exposed' ? e.scaffoldTier : null)).toEqual(HELP_SCAFFOLD_TIERS);
  expect([e1, e2, e3, projectHelpExposure({ submission, coverage, events: [] }),
    projectHelpExposure({ submission, coverage: null, events: [] }), { kind: 'exposed' as const, evidenceRefs: [shown.ref] }]
    .map(shouldScheduleDeferredTransfer)).toEqual([false, false, true, false, false, false]);
});
