import { expect, it } from 'vitest';
import type { CompletionTransport } from '@mangekyo/executor-llm-transport';
import { deps, toolCall } from '../test/chat.ts';
import { authorQuestionsWithModel, QuestionAuthorSkill } from './question-author-skill.ts';
import { isSelfContainedPrompt } from './question-rigor.ts';
import { verifyAuthoredQuestionDraft } from './question-verifier-skill.ts';

const source = [
  '<State name="v" initial={1}/><Slider bind="v" min={0} max={6} step={1}/>',
  '<Sim bindSlot="run" bind={["v"]} captureKeys={[]}>',
  'function onReset(s){s.x=0} function onStep(dt,s){s.x+=dt*s.v} function onDraw(ctx,s){ctx.fillRect(s.x,0,2,2)}</Sim>',
  '<ChoiceGroup bindSlot="pick"><Choice value="a">增加</Choice><Choice value="b">减少</Choice></ChoiceGroup>',
  '<InputSlot inputKind="expr" bindSlot="formula"/>',
  '<Stage><DrawLayer bindSlot="vector" tools="point"/></Stage>',
  '<InputSlot inputKind="numeric" bindSlot="speed"/>',
].join('');
const mkx = { kind: 'mkx', source, fallback: '设定速度，判断变化趋势，写出公式，标出位置并记录速度。' } as const;
const input = { mode: 'concept_gap', format: 'auto', mkxCanary: true, count: 1, context: { topic: '匀速运动' } } as const;
const criterion = (slotId: string, id: string, parameters: object) => ({
  inputs: [{ slotId, path: '' }], evaluator: { id, version: '1' }, parameters,
  maximum: 1, criterionId: slotId, missingEvidence: 'insufficient-evidence',
});
const controls = { mode: 'inputs-only', inputBounds: { v: { min: 0, max: 6 } }, assertions: [{ expression: 'v*2==10' }] };
const rule = {
  ruleId: 'direction', when: { answers: [{ kind: 'structured', value: { kind: 'selection', ids: ['b'] } }] },
  errorStage: 'modeling', misconceptionTag: 'private-trend',
};
const question = {
  title: '匀速运动', prompt: '调节速度使两秒内前进十米，判断路程随时间的变化并写出关系式，标记终点并填写速度。',
  answer: '5', explanation: '由路程除以时间得到速度。', hints: ['看时间', '比较路程', '求商'],
  rigor: { experiment: null, decimal: null, premises: [] }, mkx,
  response_schema: ['run', 'pick', 'formula', 'vector', 'speed'].map((slotId, i) => ({
    slotId, schemaVersion: '1', fields: [{ path: '', kind: i === 2 ? 'text' : i === 4 ? 'numeric' : 'structured' }],
  })),
  assessment_contract: [
    criterion('run', 'state-predicate', controls),
    criterion('pick', 'set-order-relation', { kind: 'selection', expected: ['a'], diagnosticRules: [rule] }),
    criterion('formula', 'symbolic-equivalence', { expected: String.raw`5\cdot t` }),
    criterion('vector', 'geometry-vector-constraint', {
      constraints: [{ kind: 'point-distance', index: 0, target: [10, 0], tolerance: 1 }],
    }),
    criterion('speed', 'numeric-equivalence', { expected: 5, tolerance: 0 }),
  ],
};

it('MAN-265 preserves the mixed contract for private review and only shares the public block with blind solvers', async () => {
  const requests: string[] = [];
  const transport: CompletionTransport = async (_url, raw, _key, id) => {
    const { messages, tools } = JSON.parse(raw);
    const usage = { prompt_tokens: 5, completion_tokens: 2, cache_read_input_tokens: 3, cache_total_input_tokens: 5 };
    if (tools) {
      const name = messages[0].content.includes('question-author-skill') ? 'question-author-skill' : 'question-verifier-skill';
      return { toolCalls: [toolCall('read', 'read_skill', { name })], usage };
    }
    requests.push(messages.map((m: { content: string }) => m.content).join('\n'));
    if (requests.length === 1) return { content: JSON.stringify({ questions: [question] }), usage };
    if (id.includes('-solve-')) return { content: JSON.stringify({ answer: '5' }), usage };
    return { content: JSON.stringify({ comparisons: [], qualitySignals: [] }), usage };
  };
  const { questions, usage } = await authorQuestionsWithModel(input.context, {
    provider: deps.provider, mode: input.mode, requestId: 'mkx-test', mkxCanary: true, transport,
  });
  expect(questions).toMatchObject([{
    mkx, response_schema: question.response_schema, assessment_contract: question.assessment_contract,
    verification: { status: 'verified' },
  }]);
  expect(usage).toMatchObject({ inputTokens: 40, outputTokens: 16, totalTokens: 56, cacheReadTokens: 24, cacheHitRate: 0.6 });
  expect(requests[0]).toContain('inputs-only');
  expect(requests).toHaveLength(4);
  for (const blind of requests.slice(1, 3)) {
    expect(blind).toContain('captureKeys');
    expect(blind).not.toMatch(/assessment_contract|private-trend|assertions|diagnosticRules/);
  }
  expect(requests[3]).toContain('private-trend');
  expect(requests[3]).toContain('守恒');
});

it('disables mkx generation by default and preserves the existing text and interactive prompts on rollback', () => {
  for (const format of ['auto', 'interactive', 'text'] as const) {
    const legacy = { context: input.context, mode: input.mode, count: 1, format };
    const messages = QuestionAuthorSkill.buildPrompt(legacy);
    expect(QuestionAuthorSkill.buildPrompt({ ...legacy, mkxCanary: false })).toEqual(messages);
    expect(JSON.stringify(messages)).not.toContain('mkx');
    if (format !== 'text') expect(JSON.stringify(messages)).toContain('interaction');
    else expect(QuestionAuthorSkill.buildPrompt({ ...legacy, mkxCanary: true })).toEqual(messages);
  }
  const [plain] = QuestionAuthorSkill.parse({ questions: [question] }, '', { ...input, mkxCanary: false });
  expect(plain?.format).toBe('text');
  expect(plain).not.toHaveProperty('mkx');
  expect(plain).not.toHaveProperty('assessment_contract');
});

const replaceRule = (parameters: object) => ({
  ...question, assessment_contract: [criterion('run', 'state-predicate', parameters), ...question.assessment_contract.slice(1)],
});
const invalid = [
  ...['<Submit/>', '<PredictGate skippable/>', '<Card>答案：5</Card>', '<Card>expected=5</Card>'].map(prefix => prefix + source),
  source.replace('bindSlot="run"', 'bindSlot="orphan"'),
  source.replace('bindSlot="run"', 'bindSlot="run" bindPath="/unknown"'),
  source.replace('inputKind="expr"', 'inputKind="numeric"'),
  source.replace('bind={["v"]}', 'bind={["z"]}'),
  ...['const answer=5', 'const score=s.v===5', 'const passThreshold=5', 'const diagnosticRules=[]'].map(
    body => source.replace('s.x=0', body)),
].map(source => ({ ...question, mkx: { ...mkx, source } }));

it.each([
  ...invalid,
  { ...question, mkx: { ...mkx, fallback: '答案：5' } },
  { ...question, response_schema: [...question.response_schema, { ...question.response_schema[0]!, slotId: 'unbound' }] },
  replaceRule({ ...controls, diagnosticRules: Array.from({ length: 9 }, (_, i) => ({ ...rule, ruleId: String(i) })) }),
  replaceRule({ ...controls, mode: 'sim-snapshot', stateFields: { x: 'number' }, invariants: [] }),
])('blocks invalid mkx in both author and verifier before model requests, case %#', async draft => {
  expect(() => QuestionAuthorSkill.parse({ questions: [draft] }, '', input)).toThrow();
  await expect(verifyAuthoredQuestionDraft(draft, { verify: false })).resolves.toMatchObject({ status: 'conflict' });
});

it('recognizes validated mkx Stage/Sim diagrams in rigor and self-contained prompt checks', () => {
  const diagramPrompt = '如图所示，调节速度使两秒内前进十米并完成作答。';
  const [parsed] = QuestionAuthorSkill.parse({ questions: [{ ...question, prompt: diagramPrompt }] }, '', input);
  expect(parsed?.mkx).toEqual(mkx);
  expect(isSelfContainedPrompt(diagramPrompt, parsed?.mkx)).toBe(true);
  const noDiagram = {
    kind: 'mkx' as const,
    source: '<ChoiceGroup bindSlot="p"><Choice value="a">甲</Choice></ChoiceGroup>',
    fallback: '选一项',
  };
  expect(isSelfContainedPrompt(diagramPrompt, noDiagram)).toBe(false);
});
