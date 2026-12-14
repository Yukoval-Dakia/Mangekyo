import { expect, it } from 'vitest';
import { estimateTokens } from '@mangekyo/executor-agent-platform';
import { splitMkxSegments, validateMkxSource } from '@mangekyo/presentation-runtime/mkx';
import { stripPendingCiteTail } from '@mangekyo/presentation-runtime/inline-citations';
import { buildCompanionTurnMessages, type CompanionTurnOptions } from './companion-tools.ts';
import { runCompanionAgent, runCompanionTurn } from './skills/companion-skill.ts';
import { companionText } from './teaching-skills.ts';
import { deps, mockChat, providerModel, responseFrame, sseResponse, watchFetch } from './test/chat.ts';
import { companionMarkdown, splitCompanionTurn } from '@mangekyo/presentation-runtime';
import { learningHostDefinitions, type LearningTools } from './learning-tools.ts';
import { presentationTool } from './workspace-tools.ts';

const workspace = { presentationTool: presentationTool({}, ''), writes: () => [], execute: async () => '{}' };
const options = { ...deps, tools: { workspace: { ...workspace, presentationOnly: true as const } } };
const question = '画图解释电磁感应';
function system(overrides: Partial<CompanionTurnOptions>, prepare = false) {
  return buildCompanionTurnMessages(question, [], undefined, { ...options, ...overrides }, prepare)
    .filter(m => m.role === 'system').map(m => m.content).join('\n');
}

it('MAN-257 replaces both V2 directives on conceptual companion turns by default', () => {
  const guide = companionText('mkx');
  expect(estimateTokens(guide)).toBeLessThanOrEqual(1200);
  const example = splitMkxSegments(guide).find(seg => seg.kind === 'mkx');
  expect(example && validateMkxSource(example.source).ok).toBe(true);
  for (const visualMode of ['rich', 'auto'] as const) {
    const prompt = system({ mkxCanary: true, provider: { ...deps.provider, visualMode } });
    expect(prompt).toContain(guide);
    expect(prompt).not.toMatch(/InteractiveArtifactV2|主动调用 mount_artifact/);
  }
  expect(system({})).toContain(guide);
  expect(system({ mkxCanary: false })).not.toMatch(/InteractiveArtifactV2|micro_canvas|```mkx/);
  for (const override of [
    { classroomChat: true }, { structuredLesson: true }, { teachCompanion: true as const },
    { teachingCraft: { sealedAssessment: true } }, { tools: {} },
    { provider: { ...deps.provider, visualMode: 'simple' as const } },
  ]) expect(system({ mkxCanary: true, ...override })).not.toContain(guide);
  expect(system({ mkxCanary: true }, true)).not.toContain(guide);
});

const learningTools: LearningTools = {
  definitions: learningHostDefinitions(false, ['tutoring'], workspace.presentationTool),
  execute: async () => ({ ok: true, data: {} }), writes: () => [], writeKeys: () => [],
  preparePython: async () => ({ ok: true, values: [] }), authorizeHandles: async () => ({ ok: true }),
};

it.each([{ learningTools }, { tools: { workspace } }])('MAN-277 gates concept diagrams with records or workspace', setup => {
  const guide = companionText('mkx');
  expect(system({ ...setup, mkxCanary: true })).toContain(guide);
  expect(system({ ...setup, mkxCanary: false })).not.toMatch(/InteractiveArtifactV2|micro_canvas|```mkx/);
  expect(system(setup)).toContain(guide);
  for (const override of [
    { classroomChat: true }, { structuredLesson: true }, { teachCompanion: true as const },
    { teachingCraft: { sealedAssessment: true } }, { provider: { ...deps.provider, visualMode: 'simple' as const } },
  ]) expect(system({ ...setup, ...override, mkxCanary: true })).not.toContain(guide);
  expect(system({ ...setup, mkxCanary: true }, true)).not.toContain(guide);
});

it('MAN-277 allows inline diagrams even when read tools have no mount capability', () => {
  const readOnly = { ...learningTools, definitions: learningHostDefinitions(false, ['tutoring']) };
  const enabled = system({ learningTools: readOnly, mkxCanary: true });
  expect(enabled).toContain(companionText('mkx'));
  expect(enabled).not.toContain('InteractiveArtifactV2');
  expect(system({ learningTools: readOnly, mkxCanary: false })).not.toContain(companionText('mkx'));
});

it('MAN-277 caps recorded diagrams and preserves the fallback for simple mode, speech and export', async () => {
  const block = ['```mkx fallback="平衡位置速度最大"', '<Stage><Label text="O"/></Stage>', '```'].join('\n');
  mockChat(body => {
    expect(body.tools.map(t => t.function.name)).toEqual(expect.arrayContaining(['mount_artifact', 'search_learning']));
    expect(body.messages.some(m => m.content?.includes(companionText('mkx')))).toBe(true);
    return [block, block, block].join('\n');
  });
  const result = await runCompanionTurn(question, [], undefined, { ...deps, learningTools, mkxCanary: true });
  expect(splitCompanionTurn(result.message).filter(seg => seg.kind === 'mkx')).toHaveLength(2);
  expect(result.message.endsWith('平衡位置速度最大')).toBe(true);
  expect(companionMarkdown(result.message)).not.toMatch(/mkx|Stage/);
  expect(companionMarkdown(result.message)).toContain('平衡位置速度最大');
});

it.each([options, { ...deps, learningTools, useMkx: true }])('streams arrays and suppresses trailing citations', async setup => {
  const head = '区间左端 [\n```mkx fallback="拖动"\n<Stage origin={';
  const chunks = [head, '[', '40,', '190]}><Drag snap={[[', '0,1]]}/></Stage>\n```\n结论', '[[cite:01ARZ'];
  const expected = chunks.slice(0, -1).join('');
  expect(stripPendingCiteTail('区间[`code`')).toBe('区间[`code`');
  expect(stripPendingCiteTail('区间[```mkx\n<Stage origin={[40,')).toBe('区间[```mkx\n<Stage origin={[40,');
  watchFetch().mockResolvedValue(sseResponse(chunks.map((content, i) =>
    responseFrame({ content }, providerModel, i === chunks.length - 1 ? 'stop' : null)).join('') + 'data: [DONE]\n\n'));
  const emitted: string[] = [];
  const result = await runCompanionAgent([{ role: 'user', content: question }], {
    ...setup, onTextDelta: async d => { emitted.push(d); },
  }, true);
  expect(emitted).toEqual(chunks.slice(0, -1));
  expect(result.message).toBe(expected);
});

it('keeps earlier diagrams readable without teaching the disabled path to repeat their syntax', () => {
  const block = ['```mkx fallback="图解结论"', '<Card>图</Card>', '```'].join('\n');
  const history = [{ role: 'assistant' as const, content: block }];
  for (const mkxCanary of [false, true]) {
    const messages = buildCompanionTurnMessages(question, history, undefined, { ...options, mkxCanary }, false);
    expect(messages.find(m => m.role === 'assistant')?.content).toBe(mkxCanary ? block : '图解结论');
  }
  expect(history[0]?.content).toBe(block);
});
