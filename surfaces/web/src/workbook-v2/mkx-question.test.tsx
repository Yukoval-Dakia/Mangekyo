// @vitest-environment happy-dom
import { useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { factId, type Revision } from '@mangekyo/kernel';
import {
  evaluateBankCriterion, frozenWorkbookSubmission, validateBankItem, workbookCriterionReview, workbookReviewAnswers,
} from '../../../../modules/activity/views/question-assessment.ts';
import { formalItemOutcome } from '../../../../modules/activity/views/workbook.ts';
import { assessmentResult, readAssessmentScore } from '../../../../modules/activity/views/assessment-values.ts';
import { connectSim } from '../__tests__/sim-harness.ts';
import type { AssessmentItem } from '../../../../modules/content/views/assessment.ts';
import { clickElement, mountComponent, pressKey, setInputValue, type MountedHarness } from '../__tests__/dom-harness.ts';
import * as transport from '../api.ts';
import { FocusedQuestionCard } from './FocusedQuestionCard.tsx';
import { buildSubmissionBody } from './sitting-draft.ts';
import type { FocusedQuestion } from './types.ts';

let mounted: MountedHarness;
const save = vi.fn();
const find = (selector: string) => mounted.container.querySelector<HTMLInputElement>(selector)!;
const button = (name: string) => [...mounted.container.querySelectorAll('button')].find(b => b.textContent === name)!;
const ref = (suffix: number) => ({ id: factId('01ARZ3NDEKTSV4RRFFQ69G5F' + suffix), rev: 1 as Revision });
const common = { maximum: 2, source: { kind: 'product-rubric', ref: ref(12) }, missingEvidence: 'insufficient-evidence' } as const;
const item: AssessmentItem = {
  itemId: 'q',
  slots: [
    { slotId: 'a', schemaVersion: 'v1', fields: [{ path: '/pick', kind: 'structured' }, { path: '/size', kind: 'numeric' }] },
    { slotId: 'b', schemaVersion: 'v1', fields: [{ path: '', kind: 'structured' }] },
  ],
  criteria: [
    {
      ...common, criterionId: 'pick', inputs: [{ slotId: 'a', path: '/pick' }], evaluator: { id: 'selection-constraint', version: '1' },
      parameters: { domains: [[{ id: 'x', value: 'one' }, { id: 'y', value: 'two' }]], test: { kind: 'count', equals: 1 } },
    },
    {
      ...common, criterionId: 'size', inputs: [{ slotId: 'a', path: '/size' }], evaluator: { id: 'numeric-equivalence', version: '1' },
      parameters: { expected: 5, tolerance: 0, unit: 'm' },
    },
    {
      ...common, criterionId: 'line', inputs: [{ slotId: 'b', path: '' }], evaluator: { id: 'geometry-vector-constraint', version: '1' },
      parameters: { constraints: [{ kind: 'vector', index: 0, target: { from: [0, 0], to: [5, 0] }, lengthRatio: { min: 1, max: 1 } }] },
    },
  ],
};
const block = (id: string, source: string) => ({ kind: 'mkx', id, source, fallback: '按提示选择、填写并作图' });
const question: FocusedQuestion = {
  kind: 'bank', id: 'q', responseSchema: item.slots, prompt: '组合题',
  blocks: [
    block('one', '<ChoiceGroup bindSlot="a" bindPath="/pick" maxSelect="1">' +
      '<Choice value="x">选项甲</Choice><Choice value="y">选项乙</Choice></ChoiceGroup>' +
      '<InputSlot bindSlot="a" bindPath="/size" unit="m" inputKind="numeric"/>'),
    { kind: 'list', id: 'list', order: 'bullet', items: [
      block('two', '<Stage><DrawLayer bindSlot="b" tools="vector" maxItems="1"/></Stage>'),
    ] },
  ],
};

function Card({ q = question, submitted = false }: { q?: FocusedQuestion; submitted?: boolean }) {
  const [answer, setAnswer] = useState('');
  return <FocusedQuestionCard question={q} index={0} total={1} paperId="paper" answer={submitted ? '' : answer}
    submitted={submitted} submittedAnswer={submitted ? answer : undefined}
    onAnswer={(id, next) => { save(id, next); setAnswer(next); }} />;
}

beforeEach(() => {
  vi.spyOn(transport, 'api').mockResolvedValue({});
});

afterEach(async () => {
  vi.restoreAllMocks();
  await mounted?.unmount();
  localStorage.clear();
  save.mockReset();
});

it.each(['rich', 'simple'])('grades the actual %s Workbook draft with the frozen backend and locks replay', async mode => {
  localStorage.setItem('mangekyo:visual-mode', mode);
  mounted = await mountComponent(<Card />);
  expect(find('.wbv2-bank-slots')).toBeNull();
  expect(find('.mkx-Stage') !== null).toBe(mode === 'rich');
  expect(mounted.container.textContent).toContain('按提示选择、填写并作图');
  expect(mounted.container.textContent).not.toMatch(/bindSlot|DrawLayer|lengthRatio|a\/size/);
  expect(find('.mkx-draw legend').textContent).toBe('作图区 · 已记录 0 / 1');
  await pressKey(button('选项甲'), ' ');
  await setInputValue(find('[aria-label="作答"]'), '4');
  await clickElement(button('添加起点'));
  await setInputValue(find('[aria-label="x 坐标"]'), '5');
  await pressKey(find('[aria-label="x 坐标"]'), 'Enter');
  await setInputValue(find('[aria-label="作答"]'), '5');
  const answer = save.mock.lastCall![1];
  const paper = { id: 'paper', revision: 1, title: '组合题', questions: [question] };
  const body = buildSubmissionBody(paper, paper.questions, {
    requestId: 'mkx-test', revision: 1, items: { q: { answer, confidence: null } },
    focusIds: [], flaggedIds: [], currentId: 'q', frozen: false,
  }, {}, null, []);
  const release = { releaseRef: ref(10), items: [item] };
  validateBankItem(item, release.releaseRef);
  const submission = frozenWorkbookSubmission(release, ref(11), body.answers);
  expect(submission.answers).toHaveLength(3);
  for (const criterion of item.criteria) {
    expect(evaluateBankCriterion(item, criterion, submission)).toMatchObject({ state: 'scored', earned: 2 });
  }
  await mounted.rerender(<Card submitted />);
  expect(find('[aria-label="作答"]').value).toBe('5');
  expect(button('选项甲').getAttribute('aria-checked')).toBe('true');
  expect(find('.mkx button:not(:disabled), .mkx input:not(:disabled)')).toBeNull();
  await clickElement(button('清空'));
  expect(save).toHaveBeenCalledTimes(4);
});

it('keeps a single root text field on the plain Workbook wire', async () => {
  const q: FocusedQuestion = {
    kind: 'bank', id: 'q', prompt: '说明',
    responseSchema: [{ slotId: 's', fields: [{ kind: 'text', path: '' }] }],
    blocks: [block('one', '<InputSlot inputKind="text" bindSlot="s"/>')],
  };
  mounted = await mountComponent(<Card q={q} />);
  expect(find('.wbv2-answer')).toBeNull();
  await setInputValue(find('[aria-label="作答"]'), '保留原文');
  expect(save).toHaveBeenLastCalledWith('q', '保留原文');
});

it('merges the host text editor and public interaction with a separate mkx field', async () => {
  const q: FocusedQuestion = {
    kind: 'bank', id: 'q', prompt: '分项',
    responseSchema: [
      { slotId: 's', fields: [{ kind: 'numeric', path: '/n' }, { kind: 'text', path: '/note', hostTextFallback: true }] },
      { slotId: 'legacy', fields: [{ kind: 'text', path: '' }] },
    ],
    blocks: [block('one', '<InputSlot inputKind="numeric" bindSlot="s" bindPath="/n"/>')],
    interaction: { controls: [{ kind: 'note', id: 'legacy', label: '补充' }] },
  };
  mounted = await mountComponent(<Card q={q} />);
  expect(mounted.container.querySelectorAll('.wbv2-bank-slot')).toHaveLength(1);
  await setInputValue(find('.wbv2-bank-slot textarea'), '说明');
  await setInputValue(find('[aria-label="作答"]'), '7');
  await setInputValue(find('.wbv2-artifact textarea'), '补充说明');
  await clickElement(button('记录作答'));
  expect(JSON.parse(save.mock.lastCall![1])).toEqual([
    { slotId: 's', path: '/note', value: { kind: 'text', value: '说明' } },
    { slotId: 's', path: '/n', value: { kind: 'numeric', value: 7, unit: null } },
    { slotId: 'legacy', path: '', value: { kind: 'text', value: '补充说明' } },
  ]);
});

it.each(['inputs-only', 'sim-snapshot'])('MAN-265 grades the recorded %s through the Workbook wire', async mode => {
  localStorage.setItem('mangekyo:visual-mode', 'rich');
  const snapshot = mode === 'sim-snapshot';
  const keys = snapshot ? '["x","y"]' : '[]';
  const source = '<State name="v" initial={5}/><Sim bindSlot="run" bindPath="/trial" bind={["v"]} captureKeys={' + keys + '}>' +
    'function onReset(s){s.x=3;s.y=4} function onStep(dt,s){s.x=-s.x} function onDraw(){}</Sim>';
  const slots = [{ slotId: 'run', schemaVersion: '1', fields: [{ path: '/trial', kind: 'structured' as const }] }];
  const q: FocusedQuestion = { ...question, responseSchema: slots, blocks: [block('sim', source)] };
  mounted = await mountComponent(<Card q={q} />);
  const frame = mounted.container.querySelector('iframe')!;
  const { frames, sent } = await connectSim(frame);
  await frames(1, 1);
  expect(save).not.toHaveBeenCalled();
  await clickElement(button(snapshot ? '记录当前状态' : '记录当前参数'));
  expect(JSON.stringify(sent.mock.calls)).not.toMatch(/assertions|inputBounds|invariants|diagnosticRules|masteryWeightMode/);
  const answer = save.mock.lastCall![1];
  const body = buildSubmissionBody({ id: 'sim', revision: 1, title: '仿真', questions: [q] }, [q], {
    requestId: 'sim-test', revision: 1, items: { q: { answer, confidence: null } },
    focusIds: [], flaggedIds: [], currentId: 'q', frozen: false,
  }, {}, null, []);
  const sample = JSON.parse(body.answers.q!)[0].value.value;
  expect(sample).toEqual({
    kind: 'sim-snapshot', inputs: { v: 5 }, ...(snapshot && { state: { x: -3, y: 4 }, elapsedSec: 1 / 60 }),
  });
  for (const masteryWeightMode of ['full', 'formative-only']) {
    const criterion = {
      ...common, criterionId: 'motion', inputs: [{ slotId: 'run', path: '/trial' }], evaluator: { id: 'state-predicate', version: '1' },
      parameters: {
        mode, masteryWeightMode, inputBounds: { v: { min: 0, max: 6 } },
        assertions: [{ expression: snapshot ? 'x<0' : 'v^2/2==12.5' }],
        ...(snapshot && { stateFields: { x: 'number', y: 'number' }, invariants: [{ expression: 'x^2+y^2==v^2' }] }),
      },
    };
    const simItem = { itemId: 'q', slots, criteria: [criterion] };
    const release = { releaseRef: ref(10), items: [simItem] };
    validateBankItem(simItem, release.releaseRef);
    const submission = frozenWorkbookSubmission(release, ref(11), body.answers);
    const hit = evaluateBankCriterion(simItem, criterion, submission);
    expect(hit).toMatchObject({ state: 'scored', earned: 2 });
    const result = assessmentResult({ releaseRef: ref(10), submissionRef: ref(11), outcomes: [hit] }, release, submission);
    expect(readAssessmentScore(result, release, submission)).toMatchObject({ earned: 2, maximum: 2 });
    const paper = { title: '仿真', savedAt: '2026-12-13T00:00:00.000Z', materialId: null, questions: [], assessmentRelease: release };
    const mastery = formalItemOutcome(paper, 'q', { state: 'complete', releaseRef: ref(10), result });
    expect(mastery).toEqual(masteryWeightMode === 'full' ? { result: 'correct', scoreNorm: 1 } : { result: 'unknown' });

    function altered(patch: object) {
      const rows = JSON.parse(answer);
      Object.assign(rows[0].value.value, patch);
      const attempt = frozenWorkbookSubmission(release, ref(11), { q: JSON.stringify(rows) });
      return { attempt, outcome: evaluateBankCriterion(simItem, criterion, attempt) };
    }
    const miss = altered(snapshot ? { state: { x: 3, y: 4 } } : { inputs: { v: 3 }, state: { v: 5 }, elapsedSec: 9 });
    expect(miss.outcome).toMatchObject({ state: 'pending', escalation: { reason: 'fast-pass-miss' } });
    expect(miss.outcome).not.toHaveProperty('earned');
    expect(workbookCriterionReview(criterion, miss.outcome)).toMatchObject({ kind: 'fast-pass' });
    if (!snapshot) {
      const review = workbookReviewAnswers(simItem, criterion, miss.attempt);
      expect(review[0]?.value).toEqual({ kind: 'structured', value: { kind: 'sim-snapshot', inputs: { v: 3 } } });
      expect(altered({ state: { v: 0 } }).outcome).toMatchObject({ state: 'scored', earned: 2 });
    }
    const invalid = [{ inputs: { v: 7 } }, { inputs: { v: '5' } }, { inputs: { v: 5, x: 0 } }];
    const corruption = [{ state: { x: -3, y: 3 } }, { state: { x: -3, y: true } }, { elapsedSec: -1 }];
    for (const patch of [...invalid, ...(snapshot ? corruption : [])]) {
      const { outcome } = altered(patch);
      expect(outcome).toMatchObject({ state: 'ungradable' });
      expect(workbookCriterionReview(criterion, outcome)).toBeUndefined();
    }
  }
  await mounted.rerender(<Card q={q} submitted />);
  expect(find('iframe')).toBeNull();
  expect(button(snapshot ? '记录当前状态' : '记录当前参数').disabled).toBe(true);
  expect(mounted.container.textContent).toContain('v=5');
  expect(mounted.container.textContent).not.toContain('undefined');
});

it('restores recorded inputs-only Sim parameters in readOnly review without undefined summary text', async () => {
  const source = '<State name="v" initial={1}/><Slider label="速度" bind="v" min={0} max={6} step={1}/>' +
    '<Sim bindSlot="run" bind={["v"]} captureKeys={[]}>function onReset(){} function onStep(){} function onDraw(){}</Sim>';
  const slots = [{ slotId: 'run', schemaVersion: '1', fields: [{ path: '', kind: 'structured' as const }] }];
  const q: FocusedQuestion = { ...question, responseSchema: slots, blocks: [block('sim', source)] };
  const recorded = JSON.stringify([
    { slotId: 'run', path: '', value: { kind: 'structured', value: { kind: 'sim-snapshot', inputs: { v: 5 } } } },
  ]);
  mounted = await mountComponent(<FocusedQuestionCard question={q} index={0} total={1} paperId="paper" answer=""
    submitted submittedAnswer={recorded} onAnswer={save} />);
  expect(find('input[type="range"]').value).toBe('5');
  expect(mounted.container.textContent).toContain('已记录参数：v=5');
  expect(mounted.container.textContent).toContain('已记录参数 v=5');
  expect(mounted.container.textContent).not.toContain('undefined');
});

it('strips client sim state only when reviewing an inputs-only criterion sharing the same slot', () => {
  const slots = [{ slotId: 'run', schemaVersion: '1', fields: [{ path: '/trial', kind: 'structured' as const }] }];
  const inputsOnly = {
    ...common, criterionId: 'closed', inputs: [{ slotId: 'run', path: '/trial' }],
    evaluator: { id: 'state-predicate', version: '1' },
    parameters: { mode: 'inputs-only', inputBounds: { v: { min: 0, max: 6 } }, assertions: [{ expression: 'v==5' }] },
  };
  const simSnapshot = {
    ...common, criterionId: 'final', inputs: [{ slotId: 'run', path: '/trial' }],
    evaluator: { id: 'state-predicate', version: '1' },
    parameters: {
      mode: 'sim-snapshot', inputBounds: { v: { min: 0, max: 6 } }, stateFields: { x: 'number' },
      assertions: [{ expression: 'x<0' }], invariants: [{ expression: 'x<=v' }],
    },
  };
  const simItem = { itemId: 'q', slots, criteria: [inputsOnly, simSnapshot] };
  const release = { releaseRef: ref(10), items: [simItem] };
  validateBankItem(simItem, release.releaseRef);
  const recorded = JSON.stringify([{
    slotId: 'run', path: '/trial',
    value: { kind: 'structured', value: { kind: 'sim-snapshot', inputs: { v: 3 }, state: { x: 2 }, elapsedSec: 1.5 } },
  }]);
  const submission = frozenWorkbookSubmission(release, ref(11), { q: recorded });
  expect(workbookReviewAnswers(simItem, inputsOnly, submission)[0]?.value).toEqual({
    kind: 'structured', value: { kind: 'sim-snapshot', inputs: { v: 3 } },
  });
  expect(workbookReviewAnswers(simItem, simSnapshot, submission)[0]?.value).toEqual({
    kind: 'structured', value: { kind: 'sim-snapshot', inputs: { v: 3 }, state: { x: 2 }, elapsedSec: 1.5 },
  });
});
