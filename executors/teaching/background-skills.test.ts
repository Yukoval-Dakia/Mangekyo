import { expect, it, vi } from 'vitest';
import { runAgent, SkillRegistry } from '@mangekyo/executor-agent-platform';
import type { CompletionTransport } from '@mangekyo/executor-llm-transport';
import { runBackgroundSkill } from './authoring-shared.ts';
import { DEFAULT_BACKGROUND_SKILL_REGISTRY as skills, registerCompanionSkills, teachingSkillBody } from './skill-content.ts';
import { facultyBlindRehearsalSkill } from './skills/faculty-blind-rehearsal-skill.ts';
import { facultyRepresentationResearchSkill } from './skills/faculty-representation-research-skill.ts';
import { deps, toolCall } from './test/chat.ts';

const names = [
  'living-mine', 'faculty-orchestrator', 'question-author', 'question-verifier', 'textbook-author', 'question-meta-garden',
  'maintenance', 'studio-critique', 'faculty-blind-rehearsal', 'research-draft', 'faculty-representation-research',
].map(id => id + '-skill');
const read = (name: string) => toolCall('load', 'read_skill', { name });
const provider = deps.provider;

it('MAN-300 exposes all eleven background recipes via read_skill, never via the companion registry', async () => {
  const companion = new SkillRegistry();
  registerCompanionSkills(companion);
  expect(skills.list().map(entry => entry.name)).toEqual([...names].sort());
  for (const name of names) {
    expect(companion.readSkill(name).ok).toBe(false);
    expect(skills.renderCatalog({ includeBackground: true })).toContain(name);
    const { output } = await runAgent({
      id: 'read-recipe', skills, maxRounds: 2, toolCallBudget: 1,
      buildInitialMessages: () => [{ role: 'user', content: name }],
      finalize: state => state.messages.find(m => m.role === 'tool')?.content,
    }, null, { provider, transport: async (_url, raw) => JSON.parse(raw).tools ? { toolCalls: [read(name)] } : { content: 'ok' } });
    expect(JSON.parse(String(output))).toMatchObject({ ok: true, name, instructions: teachingSkillBody(name) });
  }
});

const blind = {
  targetArtifactId: 'id', targetKind: 'textbook_page', artifactTitle: '力与运动', artifactBody: '加速度随力增大。',
  antiPatterns: [], localRubricOverlays: [], sources: [{ id: 'origin', title: '实验', excerpt: '固定质量，逐步增大拉力。' }],
  assembledContext: { blocks: [{ id: 'B1', renderedText: 'PERSONA_SECRET' }] },
} as const;
const pass = { verdict: 'pass', findings: [], checkedSources: [{ id: 'origin', quote: '固定质量' }] };
const usage = {
  prompt_tokens: 12, completion_tokens: 3, total_tokens: 15, cache_read_input_tokens: 4,
  cache_creation_input_tokens: 2, cache_total_input_tokens: 16,
};

it('keeps rehearsal isolated, loads the recipe once and validates original evidence after a real tool round', async () => {
  const transport: CompletionTransport = async (_url, raw, _key, _id, hooks) => {
    const { tools, messages, max_tokens } = JSON.parse(raw);
    expect(raw).not.toMatch(/PERSONA_SECRET|question-verifier-skill|ask_learner|read_skill_resource/);
    expect(hooks.maxRetries).toBe(0);
    expect(max_tokens).toBe(2048);
    expect(messages[0].content).toContain('<available_skills>');
    expect(messages[0].content).not.toContain('presentation_clarity');
    if (tools) {
      expect(tools.map((t: { function: { name: string } }) => t.function.name)).toEqual(['read_skill']);
      return { toolCalls: [read(facultyBlindRehearsalSkill.recipe)], usage };
    }
    expect(messages[3].role).toBe('tool');
    expect(JSON.parse(messages[3].content).instructions).toBe(teachingSkillBody(facultyBlindRehearsalSkill.recipe));
    return { content: JSON.stringify(pass), usage, model: 'served-model' };
  };
  const options = { provider, transport, maxTokens: 2048 };
  await expect(runBackgroundSkill(facultyBlindRehearsalSkill, blind, options)).resolves.toMatchObject({
    output: { verdict: 'pass' },
    usage: { reportedModel: 'served-model', inputTokens: 24, outputTokens: 6, totalTokens: 30,
      cacheReadTokens: 8, cacheCreationTokens: 4, normalizedTotalInputTokens: 32, cacheHitRate: 0.25 },
  });
  const other = { ...blind, sources: [{ id: 'other', title: '另一份实验', excerpt: '固定质量' }] };
  await expect(runBackgroundSkill(facultyBlindRehearsalSkill, other, options)).resolves.toMatchObject({ output: { verdict: 'rework' } });
});

it.each([1, 2])('rejects repeated reads or oversized parallel batches (%i calls per round)', async count => {
  const transport = vi.fn(async () => ({ toolCalls: Array.from({ length: count }, () => read(facultyBlindRehearsalSkill.recipe)) }));
  await expect(runBackgroundSkill(facultyBlindRehearsalSkill, blind, { provider, transport }))
    .rejects.toMatchObject({ code: 'budget_exceeded' });
  expect(transport).toHaveBeenCalledTimes(count === 1 ? 2 : 1);
});

it.each([true, false])('counts tool fallback against the model cap even on protocol recovery (valid %s)', async valid => {
  let calls = 0;
  const transport: CompletionTransport = async (_url, raw) => {
    const { tools, messages } = JSON.parse(raw);
    if (++calls === 1 && tools) return { rejectedHttpStatus: 400, rejectedReason: 'tools unsupported' };
    expect(tools).toBeUndefined();
    expect(messages[0].content).toContain(teachingSkillBody(facultyBlindRehearsalSkill.recipe));
    expect(raw).not.toMatch(/PERSONA_SECRET|question-verifier-skill/);
    const protocol = '<｜DSML｜function_calls><｜DSML｜invoke name="read_skill"></｜DSML｜invoke></｜DSML｜function_calls>';
    return { content: valid ? JSON.stringify(pass) : protocol, usage };
  };
  const result = runBackgroundSkill(facultyBlindRehearsalSkill, blind, { provider, transport });
  if (valid) await expect(result).resolves.toMatchObject({ output: { verdict: 'pass' }, usage: { totalTokens: 15 } });
  else await expect(result).rejects.toMatchObject({ code: 'budget_exceeded' });
  expect(calls).toBe(2);
});

it.each([true, false])('permits one validation repair after reading the recipe (valid repair %s)', async valid => {
  const skill = facultyRepresentationResearchSkill;
  let calls = 0;
  const transport: CompletionTransport = async (_url, raw) => {
    const { tools, messages, max_tokens } = JSON.parse(raw);
    expect(max_tokens).toBeLessThanOrEqual(16_384);
    if (++calls === 1) return { toolCalls: [read(skill.recipe)], usage };
    expect(tools).toBeUndefined();
    if (calls === 2) return { content: '{}', usage };
    expect(messages.at(-1).content).toContain('JSON');
    expect(messages.at(-2).content).toContain('表达研究方案缺少');
    const plan = { cognitiveBottleneck: '质量条件', visualInteractiveDesign: '并列比较', informationHierarchy: ['受力分析'] };
    return { content: JSON.stringify(valid ? plan : {}), usage };
  };
  const result = runBackgroundSkill(skill, { topic: '运动', mode: 'full' }, { provider, transport, maxTokens: 999_999 });
  if (valid) await expect(result).resolves.toMatchObject({ output: { cognitiveBottleneck: '质量条件' }, usage: { totalTokens: 45 } });
  else await expect(result).rejects.toThrow('表达研究方案缺少');
  expect(calls).toBe(3);
});
