import { formatCurrentDatePrompt, isRecord, runAgent, ToolRegistry, type AgentSpec, type ToolSpec } from '@mangekyo/executor-agent-platform';
import { TeachingError, type CompletionUsage } from '@mangekyo/executor-llm-transport';
import { createSimpleEffectLedger, forwardProgress, mapAgentErrorToTeachingError } from './authoring-shared.ts';
import { first45Answer, first45Diagnostic, first45Histories, first45Question } from './examples.ts';
import type { TeachingAction, TeachingDependencies, TeachingEvidence, TeachingInput, TeachingResult } from './index.ts';
import type { TeachingFeedback } from './session-feedback.ts';
import { InteractionSuspended, type StudyAgentOptions } from './skills/companion-skill.ts';
import { teachingSkillBody } from './skill-content.ts';
import { checkTwoLegVariant, readDiagnosticReasons, readTwoLegVariant, renderDiagnosticReasons } from './two-leg-diagnostic.ts';

const MAX_READS = 3, MAX_LEN = 16_000, MAX_CATALOG = 50;
const actions = new Set<unknown>(['diagnostic_question', 'transfer_question', 'targeted_explanation', 'clarifying_question']);
const requiredText = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max && v.trim().length > 0;
const invalidDecision = () => new TeachingError('invalid_decision', '教学模型没有返回有效的教学动作。');

function collectCatalog(input: TeachingInput): Map<string, TeachingEvidence> {
  if (!requiredText(input.question, MAX_LEN) || !requiredText(input.answer, MAX_LEN)) throw new TeachingError('invalid_input', '请提供有效的题目和原作答。');
  if (input.followUp && (!requiredText(input.followUp.answer, MAX_LEN) ||
      !actions.has(input.followUp.previous.action) || !requiredText(input.followUp.previous.nextStep, MAX_LEN))) {
    throw new TeachingError('invalid_input', '请提供有效的追答和上一步教学内容。');
  }
  if (input.evidenceCatalog.length > MAX_CATALOG) throw new TeachingError('invalid_input', '当前题目的历史证据目录过大，请先缩小目录范围。');
  const catalog = new Map<string, TeachingEvidence>();
  for (const { id, title } of input.evidenceCatalog) {
    if (!requiredText(id, 160) || !requiredText(title, 240) || catalog.has(id)) throw new TeachingError('invalid_input', '历史证据目录包含无效或重复的记录。');
    catalog.set(id, { id, title });
  }
  return catalog;
}

type IntroOptions = TeachingDependencies & Pick<StudyAgentOptions, 'interaction' | 'turnId'>;

export async function runTeachingTurn(input: TeachingInput, deps: IntroOptions): Promise<TeachingResult> {
  const catalog = collectCatalog(input);
  const opened = new Set<string>();
  const reads: TeachingEvidence[] = [];
  const { interaction } = deps;
  let usage: CompletionUsage | undefined;
  let action: TeachingAction = 'targeted_explanation';
  let rationale = '';
  const load = async (id: string) => {
    const item = catalog.get(id);
    if (!item || opened.has(id) || opened.size >= MAX_READS) return;
    await deps.onProgress?.({ phase: 'reading' });
    const body = await deps.readEvidence(id);
    if (!requiredText(body, MAX_LEN)) return;
    opened.add(id);
    reads.push(item);
    return { ...item, body };
  };
  const saved = await interaction?.loadState?.();
  if (isRecord(saved) && Array.isArray(saved.opened) && actions.has(saved.action) && typeof saved.rationale === 'string') {
    for (const id of saved.opened) {
      if (typeof id !== 'string' || !(await load(id))) throw invalidDecision();
    }
    action = saved.action as TeachingAction;
    rationale = saved.rationale;
  }
  interaction?.bindState?.(() => ({ opened: [...opened], action, rationale }));
  const read: ToolSpec = {
    name: 'read_evidence', label: '核对旧作', description: '按目录 ID 读取获准的历史作答。每份只读一次。',
    access: 'serial', journaled: false, maxCallsPerTurn: MAX_READS,
    parameters: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: { type: 'string' } } },
    async execute({ id }) {
      const record = typeof id === 'string' && await load(id);
      return record ? JSON.stringify({ ok: true, data: record }) : { isError: true, content: '记录不可用或已读取。' };
    },
  };
  const tools = [read];
  if (interaction) tools.push({
    ...interaction.tool,
    description: '发起可跳过的随堂摸底。诊断变式传 diagnosticLegs 和 diagnosticReasons，其他问题传 fallback 和 rationale。',
    parameters: {
      type: 'object', additionalProperties: false, required: ['intent'],
      properties: {
        intent: { type: 'string', enum: ['diagnose', 'micro_check', 'clarify'] },
        fallback: { type: 'string' }, rationale: { type: 'string' },
        diagnosticLegs: { type: 'array', items: { type: 'object', required: ['speed', 'duration'],
          properties: { speed: { type: 'number' }, duration: { type: 'number' } } } },
        diagnosticReasons: { type: 'array', items: { type: 'string' } },
      },
    },
    async execute(args, ctx) {
      if (!input.followUp && catalog.size && !reads.length) return { isError: true, content: '请先核对目录中的旧作。' };
      let question = args.fallback, reason = args.rationale;
      if (args.intent === 'diagnose' && input.diagnostic) {
        question = checkTwoLegVariant(input.diagnostic.originalLegs, readTwoLegVariant(args.diagnosticLegs));
        const reasons = readDiagnosticReasons(args.diagnosticReasons, reads.map(r => r.id));
        reason = reasons && renderDiagnosticReasons(reasons);
      }
      if (!requiredText(question, 800) || !requiredText(reason, 280) || /[<>{}]/u.test(question) ||
          input.followUp?.previous.nextStep.endsWith(question)) {
        return { isError: true, content: '请核对题意与依据，变式只改一个条件，且应能区分两种解法。' };
      }
      action = args.intent === 'diagnose' ? 'diagnostic_question' :
        args.intent === 'clarify' ? 'clarifying_question' : 'transfer_question';
      rationale = reason;
      return interaction.tool.execute({
        intent: args.intent, fallback: question, skippable: true,
        promptMkx: `<Stack>${question}<InputSlot bindSlot="s" inputKind="text" placeholder="你的思路"/></Stack>`,
        slots: [{ slotId: 's', schemaVersion: '1', fields: [{ path: '', kind: 'text' }] }],
      }, ctx);
    },
  });
  const spec: AgentSpec<TeachingInput, TeachingResult> = {
    id: 'intro-diagnostic', maxRounds: 8, toolCallBudget: 7, verifyModelFamily: true, parallelToolCalls: false,
    tools: () => new ToolRegistry({ specs: tools, toolSurface: { kind: 'resident', archive: false } }),
    buildInitialMessages: data => [
      { role: 'system', content: teachingSkillBody('intro-diagnostic-skill') + '\n' + formatCurrentDatePrompt() },
      { role: 'user', content: JSON.stringify(data) },
    ],
    async finalize(state) {
      if (state.lastTruncated || !state.lastText.trim() || /^(?:```json|\{\s*")/iu.test(state.lastText.trim()) ||
          (!input.followUp && ((catalog.size && !reads.length) || (interaction && !interaction.answered)))) {
        throw invalidDecision();
      }
      await deps.onProgress?.({ phase: 'checking' });
      return {
        action, rationale, nextStep: state.lastText.trim(), reads, evidenceIds: reads.map(r => r.id),
        ...(state.reportedModel && { reportedModel: state.reportedModel }), ...(usage && { usage }),
      };
    },
  };
  const sink = forwardProgress(deps.onProgress);
  const options = {
    provider: deps.provider, ...(deps.signal && { signal: deps.signal }), ...(sink && { sink }),
    effectLedger: createSimpleEffectLedger(deps.runEffect, u => { usage = u; }),
  };
  try {
    if (!interaction) return (await runAgent(spec, input, options)).output;
    if (!deps.turnId) throw invalidDecision();
    const outcome = await runAgent(spec, input, { ...options, turnId: deps.turnId, checkpointStore: interaction.store });
    if (outcome.kind === 'suspended') throw new InteractionSuspended();
    return outcome.result.output;
  } catch (error) {
    if (error instanceof InteractionSuspended) throw error;
    throw mapAgentErrorToTeachingError(error);
  }
}

export async function runIntroTeachingTurn(
  params: {
    turnId: string; interaction: NonNullable<StudyAgentOptions['interaction']>;
    selected: 'independent' | 'workedExample'; parentId?: string | null; answer?: string | null;
    settings: TeachingDependencies['provider']; signal?: AbortSignal;
    onProgress: NonNullable<TeachingDependencies['onProgress']>; runEffect: TeachingDependencies['runEffect'];
  },
  ports: {
    loadParentReply: (parentId: string) => Promise<{ action: string; rationale: string; message: string; evidenceIds: readonly string[] }>;
    readEvidenceRecord: (id: string) => Promise<{ id: string; title: string; text: string }>;
  },
): Promise<TeachingFeedback> {
  const actual = new Map<string, { id: string; title: string; text: string }>();
  let followUp: TeachingInput['followUp'];
  if (params.parentId && params.answer) {
    const prev = await ports.loadParentReply(params.parentId);
    followUp = {
      previous: {
        action: prev.action as TeachingAction, rationale: prev.rationale, nextStep: prev.message, evidenceIds: prev.evidenceIds,
      },
      answer: params.answer,
    };
  }
  await params.onProgress({ phase: 'thinking' });
  const result = await runTeachingTurn(
    {
      question: first45Question, answer: first45Answer, diagnostic: first45Diagnostic,
      evidenceCatalog: first45Histories[params.selected].map(({ id, title }) => ({ id, title })),
      ...(followUp && { followUp }),
    },
    {
      turnId: params.turnId, interaction: params.interaction,
      provider: params.settings,
      ...(params.signal ? { signal: params.signal } : {}), onProgress: params.onProgress, runEffect: params.runEffect,
      readEvidence: async id => {
        const record = await ports.readEvidenceRecord(id);
        actual.set(id, record);
        return record.text;
      },
    },
  );
  return {
    action: result.action, rationale: result.rationale, message: result.nextStep ?? '', model: params.settings.model ?? '',
    ...(params.settings.reasoningEffort ? { reasoningEffort: params.settings.reasoningEffort } : {}),
    evidenceIds: result.evidenceIds, ...(result.reportedModel ? { reportedModel: result.reportedModel } : {}),
    reads: await Promise.all(result.reads.map(async r => actual.get(r.id) ?? ports.readEvidenceRecord(r.id))),
  };
}
