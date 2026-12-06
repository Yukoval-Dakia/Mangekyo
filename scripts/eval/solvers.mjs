// MAN-30 eval — replay + live solvers.
// replay: observed output comes from the case's labeled recorded fixture
// evidence, never computed and never invented live.
// live: drives production paths (companion turn assembly, structured skills,
// the shared rubric completion seam) through real llm-transport providers.
import { readFileSync } from 'node:fs';
export function solveReplay(row) {
  if (!row.recorded || row.recorded.output === undefined) {
    return { observed: undefined, error: '缺少 recorded 回放证据', provenance: 'missing' };
  }
  return { observed: row.recorded.output, provenance: row.recorded.provenance };
}
export async function loadLiveProfile(ctx) {
  const settingsMod = await import('../../executors/llm-transport/provider-settings.ts');
  if (ctx.configPath) {
    const raw = JSON.parse(readFileSync(ctx.configPath, 'utf8'));
    const id = raw.id ?? 'eval-live';
    const provider = { id, label: raw.label ?? 'Eval Live', baseUrl: raw.baseUrl, protocol: raw.protocol ?? 'openai', model: raw.model, reasoningEffort: raw.reasoningEffort ?? 'default', apiKey: raw.apiKey ?? '' };
    const stored = settingsMod.normalizeSaved({ providers: [provider], activeProviderId: id, mcpServers: [], allowSearch: false });
    return { stored, profile: settingsMod.flatten(stored, 'companion') };
  }
  const hostSettings = await import('../../runtime/host/core/settings.ts').catch(() => undefined);
  if (!hostSettings?.readStored) throw new Error('live 模式需要 --config=<provider.json> 或可读取的运行时设置');
  const stored = settingsMod.normalizeSaved(hostSettings.readStored());
  const profile = settingsMod.flatten(stored, 'companion');
  if (!profile) throw new Error('没有可用的已保存 Provider（live 拒绝虚构，改用 --mode=replay）');
  return { stored, profile }
}
const stripFence = s => s.replace(/^```(?:json)?\s*|\s*```$/gm, '').trim();
const completionText = c => (c?.blocks ?? []).map(b => b?.text ?? '').join('');
async function liveCompletion(ctx, { systemBlocks, userText, effort, maxTokens }) {
  const providerMod = await import('../../executors/llm-transport/provider.ts');
  const profile = ctx.profile;
  const messages = [];
  for (const block of systemBlocks ?? []) messages.push({ role: 'system', content: [{ type: 'text', text: block.text, cache: block.cache }] });
  messages.push({ role: 'user', content: [{ type: 'text', text: userText }] });
  const body = { model: profile.model, max_tokens: maxTokens ?? 1800, messages };
  if (effort && effort !== 'default') {
    if (profile.protocol === 'anthropic') body.thinking = { type: 'enabled', effort };
    else body.reasoning_effort = effort }
  const startedAt = Date.now();
  const completion = await providerMod.requestCompletion(profile, body);
  return { completion, latencyMs: Date.now() - startedAt };
}
// suites 01/02/06 — companion channel production assembly via composePromptLayers
async function solveCompanionTurn(row, ctx) {
  const teachingMod = await import('../../executors/teaching/companion-tools.ts');
  const input = row.input;
  const companion = { companionId: 'eval', name: '测评伴学', archetype: 'mentor' };
  const layers = teachingMod.composePromptLayers({ companion, learnerContext: input.learnerContext ?? undefined, memoryContext: input.memoryContext ?? undefined });
  const systemBlocks = [
    { text: layers.layer0, cache: 'static' },
    ...(layers.layer1 ? [{ text: layers.layer1, cache: 'static' }] : []),
    ...(layers.layer2 ? [{ text: layers.layer2, cache: 'dynamic' }] : []),
    ...(input.memoryBlock ? [{ text: input.memoryBlock, cache: 'dynamic' }] : [])];
  const { completion, latencyMs } = await liveCompletion(ctx, { systemBlocks, userText: input.learnerMessage, effort: 'low' });
  const text = completionText(completion);
  return { observed: { text, learnerVisible: text }, usage: completion.usage, latencyMs };
}
// suite 04 — grading production seam createRubricCompletion
async function solveRubric(row, ctx) {
  const authoringMod = await import('../../executors/teaching/authoring-shared.ts');
  const input = row.input;
  const result = await authoringMod.createRubricCompletion({
    invokeCompletion: async params => {
      const { completion, latencyMs } = await liveCompletion(ctx, {
        systemBlocks: [{ text: params.system, cache: 'static' }], userText: params.user, effort: 'high', maxTokens: 4096,
      });
      return { text: completionText(completion), usage: completion.usage, latencyMs };
    },
    input: { assessmentItem: input.assessmentItem, points: input.points, rubric: input.rubric, evidence: input.evidence ?? [] }, maxScore: input.maxScore });
  return { observed: result.output ?? { parseFailure: true }, meta: result.meta };
}
// suite 05 — blind-review production path runStructuredSkill(questionVerifierSkill)
async function solveBlindReview(row, ctx) {
  const runnerMod = await import('../../executors/agent-platform/structured-runner.ts');
  const skillMod = await import('../../executors/teaching/skills/question-verifier-skill.ts');
  const input = row.input;
  const result = await runnerMod.runStructuredSkill({
    executeTool: async () => ({ ok: false, error: { code: 'no_tools', message: 'eval harness exposes no tools' } }),
    spec: skillMod.questionVerifierSkill,
    request: { learnerFacingInstructions: input.instructions ?? '独立审查候选题，列出所有缺陷。', context: { item: input.item, subject: input.subject } },
    providerProfile: ctx.profile, reasoningEffort: 'high' });
  return { observed: result.ok ? result.result : { parseFailure: true, error: result.error?.message }, usage: result.usage };
}
// suite 03 — GenUI first-pass compile + one self-repair round
async function solveGenui(row, ctx) {
  const input = row.input;
  const ask = async userText => completionText((await liveCompletion(ctx, {
    systemBlocks: [{ text: input.systemPrompt, cache: 'static' }], userText, effort: 'default',
  })).completion);
  const tryParse = text => {
    try { const parsed = JSON.parse(stripFence(text)); return parsed && typeof parsed === 'object' && parsed.kind ? parsed : null; } catch { return null; } };
  const first = await ask(input.prompt);
  let artifact = tryParse(first);
  const firstPassValid = artifact !== null;
  let healed = firstPassValid;
  let finalText = first
  if (!firstPassValid) {
    finalText = await ask(`${input.prompt}\n\n上一次输出无法编译为合法 ArtifactView JSON，只输出修正后的 JSON：\n${first.slice(0, 800)}`);
    artifact = tryParse(finalText);
    healed = artifact !== null;
  }
  return { observed: { text: finalText, artifact, firstPassValid, healed } };
}
export async function solveLive(row, ctx) {
  if (row.suite === 'zhejiang-18s-grader') return solveRubric(row, ctx);
  if (row.suite === 'blind-review-faults') return solveBlindReview(row, ctx);
  if (row.suite === 'genui-v2-compile') return solveGenui(row, ctx);
  return solveCompanionTurn(row, ctx);
}
// tier-3 cross-family binary-checklist judge — live only, honest not-run otherwise
export async function judgeTier3(rows, ctx) {
  if (!ctx.judgeProfile) return { ran: false, reason: '缺少独立评审供应商（--judge-config），tier-3 记为 not-run' };
  const verdicts = new Map();
  for (const row of rows) {
    const checklist = row.expected?.judgeChecklist;
    if (!Array.isArray(checklist) || !checklist.length || row.tier !== 3) continue;
    const items = checklist.map((item, i) => `${i + 1}. ${item}`).join('\n');
    const userText = `逐条核对清单，只输出 JSON {"checks":[true/false,...]}：\n${items}\n\n待评输出：\n${JSON.stringify(row.observed).slice(0, 3000)}`;
    const { completion } = await liveCompletion({ ...ctx, profile: ctx.judgeProfile }, { systemBlocks: [], userText, effort: 'high' });
    try {
      const parsed = JSON.parse(stripFence(completionText(completion)));
      verdicts.set(row.id, Array.isArray(parsed.checks) ? parsed.checks.map(Boolean) : checklist.map(() => false));
    } catch { verdicts.set(row.id, checklist.map(() => false)); }
  }
  return { ran: true, verdicts };
}
