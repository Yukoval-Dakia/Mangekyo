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
export const flashRoute = { id: 'eval-magpie-flash', label: 'Magpie Flash', protocol: 'openai',
  baseUrl: 'http://127.0.0.1:3425/v1', model: 'group/flash', apiKey: '' };
export async function loadLiveProfile(ctx) {
  const settingsMod = await import('../../executors/llm-transport/provider-settings.ts');
  if (ctx.configPath || ctx.magpieFlash) {
    const raw = ctx.magpieFlash ? flashRoute : JSON.parse(readFileSync(ctx.configPath, 'utf8'));
    const id = raw.id ?? 'eval-live';
    const provider = { id, label: raw.label ?? 'Eval Live', baseUrl: raw.baseUrl, protocol: raw.protocol ?? 'openai', model: raw.model, reasoningEffort: raw.reasoningEffort ?? 'default', apiKey: raw.apiKey ?? '' };
    const stored = settingsMod.normalizeSaved({ providers: [provider], activeProviderId: id, mcpServers: [], allowSearch: false });
    return { stored, profile: settingsMod.flatten(stored, 'companion') };
  }
  throw new Error('live 模式需要 --magpie-flash 或显式 --config=<provider.json>');
}
const stripFence = s => s.replace(/^```(?:json)?\s*|\s*```$/gm, '').trim();
async function liveCompletion(ctx, { systemBlocks, userText, maxTokens }) {
  const { invokeBackgroundCompletion } = await import('../../executors/teaching/authoring-shared.ts');
  const messages = (systemBlocks ?? []).map(block => ({ role: 'system', content: block.text }));
  messages.push({ role: 'user', content: userText });
  return invokeBackgroundCompletion(ctx.profile, messages, { requestPrefix: 'teaching-eval', maxTokens: maxTokens ?? 2400 });
}
// Production companion wiring, with no learner account and no external side effects.
export function liveOptions(profile) {
  return {
    provider: profile,
    runEffect: (_step, invoke) => invoke(crypto.randomUUID()),
  };
}

export async function solveCompanionTurn({ input }, ctx) {
  const { runCompanionTurn } = await import('../../executors/teaching/skills/companion-skill.ts');
  const rounds = [];
  const material = input.learnerContext && JSON.stringify(input.learnerContext);
  const started = Date.now();
  const reply = await runCompanionTurn(input.learnerMessage, input.history ?? [], material, {
    ...liveOptions(ctx.profile),
    ...(input.memoryBlock && { learningMemory: input.memoryBlock }),
    onRound: round => rounds.push(round),
  });
  return {
    observed: { text: reply.message, learnerVisible: reply.message },
    usage: reply.usage, reportedModel: reply.reportedModel, rounds, latencyMs: Date.now() - started,
  };
}
// The legacy dataset provides four labels without numerical thresholds.
// When the input declares an actual scale, use its ordered bands instead.
function creditLevel(check, points) {
  if (!(check.possible > 0) || !Number.isFinite(check.earned)) return;
  const bands = points.find(p => p.id === check.criterion)?.bands;
  if (!bands) return 'L' + Math.round(3 * check.earned / check.possible);
  const level = bands.toSorted((a, b) => a.earned - b.earned).findIndex(b => b.earned === check.earned);
  return level >= 0 ? 'L' + level : undefined;
}

async function solveRubric({ input }, ctx) {
  const { assessWithAgent } = await import('../../executors/teaching/skills/assessment-skill.ts');
  const answer = input.evidence.filter(e => e.type === 'studentAnswer').map(e => e.text).join('\n');
  const result = await assessWithAgent({
    question: input.assessmentItem.stem, answer, maximum: input.maxScore,
    ...(input.assessmentItem.subject && { context: { subject: input.assessmentItem.subject } }),
    rubric: JSON.stringify({ ...input.rubric, points: input.points, instruction: '逐项使用原 id 作为 criterion，按 maxScore 分配分值。' }),
  }, liveOptions(ctx.profile));
  const dimensions = (result.checks ?? []).map(c => ({
    id: c.criterion, level: creditLevel(c, input.points),
    quotes: c.quote ? [c.quote] : [], earned: c.earned, possible: c.possible,
  }));
  return {
    observed: {
      dimensions, totalScore: result.score?.earned, feedback: result.feedback, marking: result.checks,
      verdict: result.verdict, pendingReason: result.pendingReason,
    },
    usage: result.usage, reportedModel: result.reportedModel,
  };
}

// The baseline parser validates checkedSources but discards it. A rework
// verdict alone cannot distinguish a valid blocker from a missing source.
export function reviewSourcesCovered(review, sources, checked) {
  if (typeof review.sourcesCovered === 'boolean') return review.sourcesCovered;
  if (!Array.isArray(sources) || !sources.length || !Array.isArray(checked)) return false;
  return sources.every(source =>
    typeof source?.id === 'string' && source.id.length > 0 && typeof source.excerpt === 'string' &&
    checked.some(item => item?.id === source.id && typeof item.quote === 'string' &&
      item.quote.trim().length >= 4 && item.quote.length <= 120 && source.excerpt.includes(item.quote)));
}

async function solveBlindReview({ input }, ctx) {
  const { runBackgroundSkill } = await import('../../executors/teaching/authoring-shared.ts');
  const { facultyBlindRehearsalSkill } = await import('../../executors/teaching/skills/faculty-blind-rehearsal-skill.ts');
  const { output, usage } = await runBackgroundSkill({
    ...facultyBlindRehearsalSkill,
    parse(raw, text, request, phase) {
      const review = facultyBlindRehearsalSkill.parse(raw, text, request, phase);
      return { ...review, sourcesCovered: reviewSourcesCovered(review, request.sources, raw.checkedSources) };
    },
  }, {
    targetArtifactId: 'draft', targetKind: 'textbook_page', artifactTitle: input.subject,
    artifactBody: input.item.stem, antiPatterns: [], localRubricOverlays: [],
    ...(input.sources ? { sources: input.sources } : {}),
  }, { provider: ctx.profile });
  return { usage, reportedModel: usage.reportedModel, observed: {
    verdict: output.verdict, summary: output.summary, sourcesCovered: output.sourcesCovered,
    faults: output.findings.map(f => ({ kind: f.category, note: f.detail, quote: f.evidenceQuote, severity: f.severity })),
  } };
}

async function solveGenui({ input }, ctx) {
  const { graders } = await import('./scorers.mjs');
  const allowedKinds = ['steps', 'timeline', 'compare', 'curve', 'checklist', 'selection'];
  const system = input.systemPrompt + ' 可用类型为 ' + allowedKinds.join('、') + '。';
  const ask = userText => liveCompletion(ctx, { systemBlocks: [{ text: system }], userText });
  const first = await ask(input.prompt);
  const parse = text => {
    try { return JSON.parse(stripFence(text)); } catch { return null; }
  };
  const valid = artifact => graders.valid_presentation_json({ artifact }, { allowedKinds }).pass;
  const firstPassValid = valid(parse(first.content));
  const retry = firstPassValid ? undefined : await ask(input.prompt + '\n上次输出不符合格式，请修正。\n' + first.content.slice(0, 900));
  const last = retry ?? first;
  const artifact = parse(last.content);
  const rounds = [first, retry].filter(Boolean).map(({ content, ...meta }) => meta);
  return { observed: { text: last.content, artifact, firstPassValid, healed: valid(artifact) }, rounds, reportedModel: last.reportedModel };
}
export async function solveLive(row, ctx) {
  if (['zhejiang-18s-grader', 'criterion-credit', 'scale-credit'].includes(row.suite)) return solveRubric(row, ctx);
  if (['blind-review-faults', 'grounded-review'].includes(row.suite)) return solveBlindReview(row, ctx);
  if (row.suite === 'genui-v2-compile') return solveGenui(row, ctx);
  return solveCompanionTurn(row, ctx);
}
// tier-3 cross-family binary-checklist judge — live only, honest not-run otherwise
export async function judgeTier3(rows, ctx) {
  if (!ctx.judgeProfile) return { ran: false, reason: '缺少独立评审供应商（--judge-config），tier-3 记为 not-run' };
  if (ctx.profile.model === ctx.judgeProfile.model) throw new Error('评审模型与受测模型相同');
  const verdicts = new Map();
  for (const row of rows) {
    const checklist = row.expected?.judgeChecklist;
    if (!Array.isArray(checklist) || !checklist.length || row.tier !== 3) continue;
    const items = checklist.map((item, i) => `${i + 1}. ${item}`).join('\n');
    const userText = `逐条核对清单，只输出 JSON {"checks":[true/false,...]}：\n${items}\n\n待评输出：\n${JSON.stringify(row.observed).slice(0, 3000)}`;
    const { content } = await liveCompletion({ ...ctx, profile: ctx.judgeProfile }, { systemBlocks: [], userText });
    try {
      const parsed = JSON.parse(stripFence(content));
      const valid = Array.isArray(parsed.checks) && parsed.checks.length === checklist.length &&
        parsed.checks.every(v => typeof v === 'boolean');
      verdicts.set(row, valid ? parsed.checks : checklist.map(() => false));
    } catch { verdicts.set(row, checklist.map(() => false)); }
  }
  return verdicts.size ? { ran: true, verdicts } : { ran: false, reason: '无适用的独立清单' };
}
