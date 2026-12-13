import { expect, it } from 'vitest';
import { estimateTokens } from '@mangekyo/executor-agent-platform';
import { splitMkxSegments, validateMkxSource } from '@mangekyo/presentation-runtime/mkx';
import { stripPendingCiteTail } from '@mangekyo/presentation-runtime/inline-citations';
import { buildCompanionTurnMessages, type CompanionTurnOptions } from './companion-tools.ts';
import { runCompanionAgent } from './skills/companion-skill.ts';
import { companionText } from './teaching-skills.ts';
import { deps, providerModel, responseFrame, sseResponse, watchFetch } from './test/chat.ts';
import { presentationTool } from './workspace-tools.ts';

const workspace = { presentationTool: presentationTool({}, ''), writes: () => [], execute: async () => '{}' };
const options = { ...deps, tools: { workspace: { ...workspace, presentationOnly: true as const } } };
const question = '画图解释电磁感应';
function system(overrides: Partial<CompanionTurnOptions>, prepare = false) {
  return buildCompanionTurnMessages(question, [], undefined, { ...options, ...overrides }, prepare)
    .filter(m => m.role === 'system').map(m => m.content).join('\n');
}

it('MAN-257 replaces both V2 directives only on opted-in conceptual companion turns', () => {
  const guide = companionText('mkx');
  expect(estimateTokens(guide)).toBeLessThanOrEqual(1200);
  const example = splitMkxSegments(guide).find(seg => seg.kind === 'mkx');
  expect(example && validateMkxSource(example.source).ok).toBe(true);
  for (const visualMode of ['rich', 'auto'] as const) {
    const prompt = system({ mkxCanary: true, provider: { ...deps.provider, visualMode } });
    expect(prompt).toContain(guide);
    expect(prompt).not.toMatch(/InteractiveArtifactV2|主动调用 mount_artifact/);
  }
  expect(system({})).toContain('InteractiveArtifactV2');
  expect(system({ mkxCanary: false })).toContain('InteractiveArtifactV2');
  for (const override of [
    { classroomChat: true }, { structuredLesson: true }, { teachCompanion: true as const },
    { teachingCraft: { sealedAssessment: true } }, { tools: { workspace } },
    { provider: { ...deps.provider, visualMode: 'simple' as const } },
  ]) expect(system({ mkxCanary: true, ...override })).not.toContain(guide);
  expect(system({ mkxCanary: true }, true)).not.toContain(guide);
});

it('MAN-257 delivers open array brackets immediately, suppressing only a trailing citation in prose', async () => {
  const head = '区间左端 [\n```mkx fallback="拖动"\n<Stage origin={';
  const chunks = [head, '[', '40,', '190]}><Drag snap={[[', '0,1]]}/></Stage>\n```\n结论', '[[cite:01ARZ'];
  const expected = chunks.slice(0, -1).join('');
  expect(stripPendingCiteTail('区间[`code`')).toBe('区间[`code`');
  expect(stripPendingCiteTail('区间[```mkx\n<Stage origin={[40,')).toBe('区间[```mkx\n<Stage origin={[40,');
  watchFetch().mockResolvedValue(sseResponse(chunks.map((content, i) =>
    responseFrame({ content }, providerModel, i === chunks.length - 1 ? 'stop' : null)).join('') + 'data: [DONE]\n\n'));
  const emitted: string[] = [];
  const result = await runCompanionAgent([{ role: 'user', content: question }], {
    ...options, onTextDelta: async d => { emitted.push(d); },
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
