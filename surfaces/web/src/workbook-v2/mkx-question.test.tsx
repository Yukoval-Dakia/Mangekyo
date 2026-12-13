// @vitest-environment happy-dom
import { useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { factId, type Revision } from '@mangekyo/kernel';
import {
  evaluateBankCriterion, frozenWorkbookSubmission, validateBankItem,
} from '../../../../modules/activity/views/question-assessment.ts';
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
