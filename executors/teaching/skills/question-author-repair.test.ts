import { afterEach, expect, it, vi } from 'vitest';
import type { CompletionTransport } from '@mangekyo/executor-llm-transport';
import { AuthoringError } from '../authoring-shared.ts';
import { deps } from '../test/chat.ts';
import { authorQuestionsWithModel, type QuestionAuthorOptions } from './question-author-skill.ts';

const base = {
  title: '匀速直线运动', prompt: '小车匀速行驶，2 秒前进 6 米，选择速度（米每秒）。',
  answer: '3', explanation: '用路程除以时间。', hints: ['找路程', '读出时间', '用路程除以时间'],
  rigor: { experiment: null, decimal: null, premises: [] },
};
const range = { kind: 'range', id: 'v', label: '速度', unit: 'm/s', values: [1, 2, 3, 4], initial: 0 };
const submit = { kind: 'action', id: 'send', label: '提交', intent: 'submit', inputs: ['v'] };
const interaction = (nodes: object[]) => ({
  version: 1, id: 'speed', revision: 'v1', title: '速度', fallback: '选择速度并提交',
  sections: [{ id: 'main', title: '作答', layout: 'stack', nodes }],
});
const criterion = {
  criterionId: 'speed_check', inputs: [{ slotId: 'v', path: '' }], evaluator: { id: 'numeric-equivalence', version: '1' },
  parameters: { expected: 3, tolerance: 0 }, maximum: 1, missingEvidence: 'insufficient-evidence',
};
const scored = {
  ...base, response_schema: [{ slotId: 'v', schemaVersion: '1', fields: [{ path: '', kind: 'numeric' }] }],
  assessment_contract: [criterion],
};
const question = { ...scored, interaction: interaction([range, submit]) };
const mkxQuestion = (source: string) => ({ ...scored, mkx: { kind: 'mkx', source, fallback: '填写速度' } });
const control = '<InputSlot inputKind="numeric" bindSlot="v"/>';
const diagram = (stroke: string) => '<Stage><Line stroke="' + stroke + '"/></Stage>' + control;
const batch = (...questions: object[]) => JSON.stringify({ questions });

function author(initial: string, repaired: string, options: Partial<QuestionAuthorOptions> = {}) {
  const calls: string[] = [];
  const transport: CompletionTransport = async (_url, raw, _key, id) => {
    calls.push(JSON.parse(raw).messages.at(-1).content);
    return { content: id.endsWith('-repair') ? repaired : initial };
  };
  const result = authorQuestionsWithModel({ topic: 'PRIVATE_CONTEXT' }, {
    provider: deps.provider, mode: 'concept_gap', count: 1, format: 'interactive', verify: false, transport, ...options,
  });
  return { result, calls };
}

afterEach(() => {
  vi.restoreAllMocks();
});

it('MAN-328 repairs V1 schema, submit binding and assessment addresses in one pass', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const first = batch(
    { ...question, interaction: interaction([{ ...range, unit: undefined }, submit]) },
    { ...question, interaction: interaction([range, { ...submit, inputs: ['unknown'] }]) },
    { ...question, response_schema: [{ ...scored.response_schema[0], slotId: 'not_submitted' }] },
    { ...question, assessment_contract: [{ ...criterion, inputs: [{ slotId: 'v', path: '/unknown' }] }] },
  );
  const { result, calls } = author(first, batch(question));
  await expect(result).resolves.toMatchObject({ questions: [{ interaction: question.interaction, format: 'interactive' }] });
  expect(calls).toHaveLength(2);
  expect(calls[1]).toContain('view.sections[0].nodes[0] missing unit');
  expect(calls[1]).toContain('invalid initial value, geometry or binding at send');
  expect(calls[1]).toContain('response_schema[0]:slotId_not_in_submit_inputs');
  expect(calls[1]).toContain('assessment_contract[0]:inputs[0]:slotId_path_not_in_response_schema');
  expect(warn).toHaveBeenCalledTimes(1);
});

it('MAN-328 feeds back MKX paint, capture and assessment binding diagnostics without logging model values', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const first = batch(
    mkxQuestion(diagram('PRIVATE_COLOR')),
    mkxQuestion(control.replace('bindSlot="v"', 'bindSlot="orphan"')),
    { ...mkxQuestion(control), response_schema: [...scored.response_schema, { ...scored.response_schema[0], slotId: 'unused' }] },
  );
  const fixed = mkxQuestion(diagram('primary'));
  const { result, calls } = author(first, batch(fixed), { mkxCanary: true });
  await expect(result).resolves.toMatchObject({ questions: [{ format: 'interactive', mkx: fixed.mkx }] });
  expect(calls).toHaveLength(2);
  expect(calls[1]).toContain('Invalid mkx attribute value: <Line stroke>');
  expect(calls[1]).toContain('primary | accent');
  expect(calls[1]).toContain('Undeclared binding');
  expect(calls[1]).toContain('Unbound slot field');
  expect(warn.mock.calls).toEqual([['[question-author]', [
    { index: 0, reason: 'mkx_invalid:attribute_value' },
    { index: 1, reason: 'mkx_invalid:undeclared_binding' },
    { index: 2, reason: 'mkx_invalid:bindings' },
  ]]]);
});

it('MAN-328 keeps invalid MKX out of auto fallback and public errors on a failed repair', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const invalid = batch(mkxQuestion(diagram('#ff00ff')));
  const { result, calls } = author(invalid, invalid, { format: 'auto', mkxCanary: true });
  await expect(result).rejects.toMatchObject({
    status: 502, code: 'model_failed', message: '新题还没通过检查，请再试一次。',
    cause: { message: expect.stringContaining('Invalid mkx attribute value: <Line stroke>') },
  });
  expect(calls).toHaveLength(2);
  expect(warn).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(warn.mock.calls)).not.toContain('#ff00ff');
});

it('MAN-328 logs only positions and codes on both failures and keeps diagnostics in the cause', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const first = batch(
    { ...question, hints: ['长'.repeat(26), '步骤', '结论'] },
    { ...question, prompt: '如图所示，求小车速度。' },
    { ...question, parts: [] },
    { ...question, answer: '4' },
    { ...question, title: '', explanation: '' },
    base,
    { ...question, interaction: { ...question.interaction, PRIVATE_KEY: 'PRIVATE_VALUE' } },
  );
  const { result, calls } = author(first, first);
  await expect(result).rejects.toBeInstanceOf(AuthoringError);
  await expect(result).rejects.toMatchObject({
    status: 502, code: 'model_failed', message: '新题还没通过检查，请再试一次。',
    cause: { message: expect.stringContaining('unexpected property PRIVATE_KEY') },
  });
  expect(calls).toHaveLength(2);
  const reasons = [
    'hints_invalid:L1_exceeds_25_characters', 'rigor_failed:missing_diagram', 'parts_conflict',
    'contract_inconsistent:assessment_contract[0]:answer_outside_expected_tolerance', 'missing_fields:title,explanation',
    'missing_interactive_payload', 'interaction_invalid:schema',
  ];
  const log = ['[question-author]', reasons.map((reason, index) => ({ index, reason }))];
  expect(warn.mock.calls).toEqual([log, log]);
  for (const reason of reasons) expect(calls[1]).toContain(reason);
});

it('MAN-328 also conceals runner JSON failures and limits repairs to one', async () => {
  const { result, calls } = author('invalid', 'still invalid');
  await expect(result).rejects.toMatchObject({
    status: 502, code: 'model_failed', message: '新题还没通过检查，请再试一次。',
    cause: { message: expect.stringContaining('Invalid JSON') },
  });
  expect(calls).toHaveLength(2);
});

it('MAN-328 repairs an empty text batch but never retries or logs partial success', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const partial = batch({ ...base, title: '' }, base);
  const initial = author(partial, '', { format: 'text' });
  await expect(initial.result).resolves.toMatchObject({ questions: [{ prompt: base.prompt }] });
  expect(initial.calls).toHaveLength(1);
  expect(warn).not.toHaveBeenCalled();
  const empty = author(batch(), partial, { format: 'text' });
  await expect(empty.result).resolves.toMatchObject({ questions: [{ prompt: base.prompt }] });
  expect(empty.calls).toHaveLength(2);
  expect(empty.calls[1]).toContain('questions:expected_nonempty_array');
});
