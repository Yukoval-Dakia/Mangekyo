import { expect, it } from 'vitest';
import {
  assetSummary,
  parseTextbookBlockBody,
  publicQuestionBlocks,
  questionAsset,
  type QuestionAsset,
} from './views/asset-contract.ts';
import { buildAuthoredQuestionDrafts, parseSaveQuestion, questionSkeleton } from './views/question-authoring.ts';
import { backgroundSummary, buildQuestionStructure, type StructuredMkxBlock } from './views/question-structure.ts';
import { projectQuestionPrompt } from './views/question-verification.ts';
import { buildDraftQuestionAsset } from './views/workspace-slice.ts';

const read = { async fact(): Promise<never> { throw new Error('Unexpected read'); } };
const source = '<Slider bindSlot="length" bindPath="/x" min={0} max={10}/>';
const mkx = { kind: 'mkx', source, fallback: '在刻度上选取长度', title: '标尺' } as const;
const prompt = { id: 'prompt', parentId: null, body: { kind: 'text', text: '读数是多少？' } } as const;
const diagram = { id: 'mkx', parentId: null, body: mkx };
const slots = [{ slotId: 'length', schemaVersion: '1', fields: [{ path: '/x', kind: 'numeric' }] }] as const;
const criterion = {
  criterionId: 'c', inputs: [{ slotId: 'length', path: '/x' }], evaluator: { id: 'range', version: '1' },
  parameters: { expected: 4 }, maximum: 1, missingEvidence: 'insufficient-evidence',
};
const contract = { response_schema: slots, assessment_contract: [criterion] };

it('MAN-675 filters numeric clones without merging powers, parts, response slots or concepts', async () => {
  const prompt = '2x^2 + 3 = 11';
  const key = (text: string) => questionSkeleton({ prompt: text, conceptIds: ['b', 'a'] }).key;
  expect(key(prompt)).toBe(key('９x^2+1.5=42'));
  expect(key(prompt)).not.toBe(key('2x^3 + 3 = 11'));
  expect(key(prompt)).not.toBe(key('2(x^2 + 3) = 11'));
  for (const [left, right] of [
    ['x^(2)+1=0', 'x^(3)+1=0'], ['x^{-2}+1=0', 'x^{-3}+1=0'],
    ['x^{2/3}+1=0', 'x^{2/5}+1=0'], ['x^{n+2}+1=0', 'x^{n+3}+1=0'],
    ['α1+2=0', 'α2+3=0'], ['x^-2+1=0', 'x^-3+1=0'],
    ['x_{n+(i+2)}+1=0', 'x_{n+(i+3)}+1=0'],
  ] as const) expect(key(left)).not.toBe(key(right));
  expect(key('2x^{(n+2)/3}+4=0')).toBe(key('5x^{(n+2)/3}+1=7'));
  const draft = { prompt, answer: '2', explanation: 'x > 0', conceptIds: ['a', 'b'] };
  expect(questionSkeleton(draft).key).toBe(key(prompt));
  expect(questionSkeleton({ ...draft, response_schema: slots }).key).not.toBe(key(prompt));
  const part = { label: 'i', prompt: 'x+3', answer: '5' };
  expect(questionSkeleton({ ...draft, parts: [part] }).key).not.toBe(
    questionSkeleton({ ...draft, parts: [{ ...part, prompt: 'x-3' }] }).key,
  );
  const { questions } = await buildAuthoredQuestionDrafts({
    requestId: 'set', mode: 'concept_gap', witnesses: [], conceptIds: ['a', 'b'],
    existingQuestionPrompts: ['7x^2 + 9 = 37'],
    drafts: [draft, { ...draft, conceptIds: ['c'] }, { ...draft, prompt: '5x^2+4=24', conceptIds: ['c'] }],
  });
  expect(questions.map(q => q.draftIndex)).toEqual([1]);
});

it('MAN-675 compares historical prompt shapes within the requested concepts despite draft-only fields', async () => {
  const draft = { prompt: '2x+3=7', answer: '2', explanation: 'isolate x' };
  const input = {
    requestId: 'history', mode: 'concept_gap' as const, witnesses: [], conceptIds: ['b', 'a'],
    existingQuestionPrompts: ['5x+4=14'],
  };
  for (const extra of [{ sourceIds: ['source'] }, { conceptIds: ['a'] }, contract]) {
    const { questions } = await buildAuthoredQuestionDrafts({
      ...input, drafts: [{ ...draft, ...extra }, { ...draft, prompt: '2x-3=1' }],
    });
    expect(questions.map(q => q.draftIndex)).toEqual([1]);
  }
});

const create = { title: '读数', prompt: prompt.body.text, mkx, ...contract };
const question: QuestionAsset = {
  kind: 'question', promptBlockId: prompt.id, title: create.title, blocks: [prompt, diagram], ...contract,
};

it('stores one shared block shape, projects only public data and indexes fallback text', async () => {
  const parsed = parseSaveQuestion(create);
  if (parsed.kind !== 'create') throw new Error('Expected creation');
  const asset = buildDraftQuestionAsset(parsed, []);
  expect(asset.blocks).toEqual(question.blocks);
  expect(() => parseTextbookBlockBody(mkx)).toThrow();
  const structure = buildQuestionStructure({ asset });
  const projected: StructuredMkxBlock = { id: diagram.id, ...mkx };
  expect(structure.blocks).toEqual([projected]);
  expect(backgroundSummary(structure)).toBe(mkx.fallback);
  expect(assetSummary(asset)).toBe(`${prompt.body.text} ${mkx.fallback}`);
  const released = await projectQuestionPrompt(read, asset, slots);
  expect(released).toMatchObject({ kind: 'ready', content: { blocks: [projected] } });
  expect(JSON.stringify(released)).not.toMatch(/expected|assessment_contract|parameters/);

  const answerSlot = [{ slotId: 'answer', schemaVersion: '1', fields: [{ path: '/answer', kind: 'text' }] }] as const;
  const answerMkx = {
    kind: 'mkx', source: '<InputSlot inputKind="text" bindSlot="answer" bindPath="/answer"/>', fallback: '填写表达式',
  } as const;
  const answerContract = {
    response_schema: answerSlot,
    assessment_contract: [{ ...criterion, inputs: [{ slotId: 'answer', path: '/answer' }] }],
  };
  const answerParsed = parseSaveQuestion({ title: '填空', prompt: prompt.body.text, mkx: answerMkx, ...answerContract });
  if (answerParsed.kind !== 'create') throw new Error('Expected creation');
  const answerAsset = buildDraftQuestionAsset(answerParsed, []);
  expect(publicQuestionBlocks(answerAsset)).toHaveLength(2);
  expect(await projectQuestionPrompt(read, answerAsset, answerSlot)).toMatchObject({ kind: 'ready' });
});

it('rejects leaked or invalid blocks independently on create, direct storage, public filtering and release', async () => {
  for (const change of [
    { source: '<Card>gradingKey</Card>' + source }, { source: '<Card>答案：四</Card>' + source },
    { fallback: '答案：四' }, { title: 'solution' }, { source: '<Submit/>' + source },
    { source: source.replace('length', 'missing') }, { source: source.replace('/x', '/y') },
    { source: '<InputSlot inputKind="text" bindSlot="length" bindPath="/x"/>' }, { source: '<Card/>' },
  ]) {
    const body = { ...mkx, ...change };
    const asset = { ...question, blocks: [prompt, { ...diagram, body }] };
    expect(() => parseSaveQuestion({ ...create, mkx: body })).toThrow();
    expect(() => questionAsset(asset)).toThrow();
    expect(() => publicQuestionBlocks(asset)).toThrow();
    expect(await projectQuestionPrompt(read, asset, slots)).toMatchObject({ kind: 'blocked' });
  }
  const invalid = { assessment_contract: [{ ...criterion, inputs: [{ slotId: 'length', path: '' }] }] };
  expect(() => parseSaveQuestion({ ...create, ...invalid })).toThrow();
  expect(() => publicQuestionBlocks({ ...question, ...invalid })).toThrow();
  expect(await projectQuestionPrompt(read, question, [])).toMatchObject({ kind: 'blocked' });
});
