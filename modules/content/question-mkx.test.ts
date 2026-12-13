import { expect, it } from 'vitest';
import {
  assetSummary, parseTextbookBlockBody, publicQuestionBlocks, questionAsset, type QuestionAsset,
} from './views/asset-contract.ts';
import { parseSaveQuestion } from './views/question-authoring.ts';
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

it('combines visible blocks across the question and accepts only explicit host text fallback', () => {
  const note = { slotId: 'note', schemaVersion: '1', fields: [{ kind: 'text', path: '' }] };
  const second = { ...mkx, source: '<InputSlot inputKind="text" bindSlot="note"/>' };
  const extra = { id: 'notes', body: second, parentId: 'prompt' };
  const asset = { ...question, response_schema: [...slots, note] };
  expect(() => questionAsset(asset)).toThrow();
  expect(questionAsset({ ...asset, blocks: [...asset.blocks, extra] }).blocks).toHaveLength(3);
  expect(() => questionAsset({ ...asset, blocks: [...asset.blocks, { ...extra, id: 'answer' }] })).toThrow();
  const fallback = { ...note, fields: [{ kind: 'text', path: '', hostTextFallback: true }] };
  expect(questionAsset({ ...asset, response_schema: [...slots, fallback] }).blocks).toHaveLength(2);
  const invalid = { ...note, fields: [{ kind: 'numeric', path: '', hostTextFallback: true }] };
  expect(() => questionAsset({ ...asset, response_schema: [...slots, invalid] })).toThrow();
});

it('merges existing interaction controls into whole-question slot reachability alongside display-only mkx', async () => {
  const promptText = '选择正确的节拍组合。';
  const choiceSlots = [{ slotId: 'choice', schemaVersion: '1', fields: [{ path: '', kind: 'structured' }] }] as const;
  const choiceCriterion = {
    criterionId: 'c1', inputs: [{ slotId: 'choice', path: '' }], evaluator: { id: 'exact', version: '1' },
    parameters: { expected: ['a'] }, maximum: 1, missingEvidence: 'insufficient-evidence',
  };
  const interaction = {
    version: 1,
    fallback: promptText,
    sections: [{
      nodes: [
        {
          kind: 'selection', id: 'choice', label: '选项', layout: 'beats', tail: '', selected: [],
          items: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }],
        },
        { kind: 'action', id: 'submit', intent: 'submit', inputs: ['choice'] },
      ],
    }],
  };
  const displayMkx = { kind: 'mkx', source: '<Card>题面示意</Card>', fallback: '题面示意' } as const;
  const saved = parseSaveQuestion({
    title: '节奏选择', prompt: promptText, interaction, mkx: displayMkx,
    response_schema: choiceSlots, assessment_contract: [choiceCriterion],
  });
  if (saved.kind !== 'create') throw new Error('Expected creation');
  const asset = buildDraftQuestionAsset(saved, []);
  expect(questionAsset(asset).blocks).toHaveLength(3);
  expect(publicQuestionBlocks(asset)).toHaveLength(3);
  expect(await projectQuestionPrompt(read, asset, choiceSlots)).toMatchObject({ kind: 'ready' });

  const tampered = {
    ...interaction,
    sections: [{
      nodes: [
        { ...interaction.sections[0]!.nodes[0]!, selected: ['a'] },
        interaction.sections[0]!.nodes[1]!,
      ],
    }],
  };
  expect(() => parseSaveQuestion({
    title: '节奏选择', prompt: promptText, interaction: tampered, mkx: displayMkx,
    response_schema: choiceSlots, assessment_contract: [choiceCriterion],
  })).toThrow();

  const revised = parseSaveQuestion({
    ref: '01KFS4AAA00000000000000000', expected_rev: 1,
    patch: { mkx: displayMkx, response_schema: choiceSlots },
  });
  expect(revised).toMatchObject({ kind: 'revise', patch: { mkx: displayMkx } });

  const reasonSlot = { slotId: 'reason', schemaVersion: '1', fields: [{ path: '', kind: 'text' }] } as const;
  const hybridSlots = [...choiceSlots, reasonSlot] as const;
  const hybridCriteria = [
    choiceCriterion,
    {
      criterionId: 'c2', inputs: [{ slotId: 'reason', path: '' }], evaluator: { id: 'exact', version: '1' },
      parameters: { expected: '拍点一致' }, maximum: 1, missingEvidence: 'insufficient-evidence',
    },
  ];
  const hybridMkx = { kind: 'mkx', source: '<InputSlot inputKind="text" bindSlot="reason"/>', fallback: '填写理由' } as const;
  const hybridSaved = parseSaveQuestion({
    title: '选择与说明', prompt: promptText, interaction, mkx: hybridMkx,
    response_schema: hybridSlots, assessment_contract: hybridCriteria,
  });
  if (hybridSaved.kind !== 'create') throw new Error('Expected creation');
  const hybridAsset = buildDraftQuestionAsset(hybridSaved, []);
  expect(questionAsset(hybridAsset).blocks).toHaveLength(3);
  expect(await projectQuestionPrompt(read, hybridAsset, hybridSlots)).toMatchObject({ kind: 'ready' });
  const extraSlot = { slotId: 'extra', schemaVersion: '1', fields: [{ path: '', kind: 'text' }] } as const;
  expect(() => questionAsset({ ...hybridAsset, response_schema: [...hybridSlots, extraSlot] })).toThrow();
});
