import {
  extractJsonObject, formatCurrentDatePrompt, runAgent, type AgentSpec, type EffectLedgerPort,
} from '@mangekyo/executor-agent-platform';
import { TeachingError, type CompletionUsage } from '@mangekyo/executor-llm-transport';
import { mapAgentErrorToTeachingError } from '../authoring-shared.ts';
import { first45Answer, first45Diagnostic, first45Histories, first45Question } from '../examples.ts';
import { teachingPrompt } from '../teaching-skills.ts';
import type { TeachingAction, TeachingDependencies, TeachingEvidence, TeachingInput, TeachingResponse, TeachingResult } from '../index.ts';
import type { TeachingFeedback } from '../session-feedback.ts';
import {
  checkTwoLegVariant, readDiagnosticReasons, readTwoLegVariant, renderDiagnosticReasons,
  twoLegDiagnosticFormat, type DiagnosticReason, type TwoLegVariant,
} from '../two-leg-diagnostic.ts';

type TeachDecision = { type: 'teach' } & (
  | TeachingResponse
  | { action: 'diagnostic_question'; evidenceIds: readonly string[]; diagnosticLegs: TwoLegVariant; diagnosticReasons: readonly DiagnosticReason[] }
);
type Decision = { type: 'read_evidence'; id: string } | TeachDecision;
type EvidenceRead = TeachingEvidence & { body: string | null };

const maximumReads = 3, maximumRecordLength = 16_000, maximumContextLength = 16_000, maximumCatalogEntries = 50;
const actions = new Set<unknown>(['diagnostic_question', 'transfer_question', 'targeted_explanation', 'clarifying_question']);
const requiredText = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max && v.trim().length > 0;
const invalidDecision = () => new TeachingError('invalid_decision', '教学模型没有返回有效的教学动作。');

function parseDecision(decision: unknown, structuredDiagnostic: boolean): Decision | null {
  if (typeof decision !== 'object' || decision === null) return null;
  const f = decision as Record<string, unknown>;
  if (f.type === 'read_evidence' && requiredText(f.id, 160)) return { type: 'read_evidence', id: f.id };
  if (f.type !== 'teach' || !actions.has(f.action) || !Array.isArray(f.evidenceIds) || f.evidenceIds.length > maximumReads ||
      !f.evidenceIds.every((id: unknown): id is string => requiredText(id, 160))) return null;
  const evidenceIds = [...new Set(f.evidenceIds)];
  if (structuredDiagnostic && f.action === 'diagnostic_question') {
    const diagnosticLegs = readTwoLegVariant(f.diagnosticLegs), diagnosticReasons = readDiagnosticReasons(f.diagnosticReasons, evidenceIds);
    return diagnosticLegs && diagnosticReasons ? { type: 'teach', action: 'diagnostic_question', evidenceIds, diagnosticLegs, diagnosticReasons } : null;
  }
  if (!requiredText(f.rationale, 280) || !requiredText(f.nextStep, 800)) return null;
  return { type: 'teach', action: f.action as TeachingAction, rationale: f.rationale.trim(), nextStep: f.nextStep.trim(), evidenceIds };
}

function collectCatalog(input: TeachingInput): Map<string, TeachingEvidence> {
  if (!requiredText(input.question, maximumContextLength) || !requiredText(input.answer, maximumContextLength)) {
    throw new TeachingError('invalid_input', '请提供有效的题目和原作答。');
  }
  if (input.followUp && (!requiredText(input.followUp.answer, maximumContextLength) || !actions.has(input.followUp.previous.action) || !requiredText(input.followUp.previous.nextStep, 800))) {
    throw new TeachingError('invalid_input', '请提供有效的追答和上一步教学内容。');
  }
  if (input.evidenceCatalog.length > maximumCatalogEntries) throw new TeachingError('invalid_input', '当前题目的历史证据目录过大，请先缩小目录范围。');
  const catalog = new Map<string, TeachingEvidence>();
  for (const { id, title } of input.evidenceCatalog) {
    if (!requiredText(id, 160) || !requiredText(title, 240) || catalog.has(id)) throw new TeachingError('invalid_input', '历史证据目录包含无效或重复的记录。');
    catalog.set(id, { id, title });
  }
  return catalog;
}

export async function runTeachingTurn(input: TeachingInput, deps: TeachingDependencies): Promise<TeachingResult> {
  const catalog = collectCatalog(input);
  const lookedUp = new Map<string, EvidenceRead>();
  const reads: (TeachingEvidence & { reportedModel?: string })[] = [];
  const originalLegs = input.diagnostic?.originalLegs, structuredDiagnostic = originalLegs !== undefined;
  const followUp = input.followUp && { previousAction: input.followUp.previous.action, previousNextStep: input.followUp.previous.nextStep, answer: input.followUp.answer };
  let repair: string | undefined, repaired = false, expandedBudget = false, preloadedId: string | undefined, ignoredPreloadedRead = false;
  let lastUsage: CompletionUsage | undefined;
  if (!input.followUp && catalog.size === 1) {
    const ev = [...catalog.values()][0]!;
    await deps.onProgress?.({ phase: 'reading' });
    const record = await deps.readEvidence(ev.id);
    if (record && record.length > maximumRecordLength) throw new TeachingError('evidence_limit', '所选证据正文超过本轮读取上限。');
    lookedUp.set(ev.id, { ...ev, body: record || null });
    if (record) reads.push({ ...ev });
    preloadedId = ev.id;
  }
  const systemMsg = { role: 'system' as const, content: `${teachingPrompt}\n\n${formatCurrentDatePrompt()}` };
  const buildUser = () => ({
    role: 'user' as const,
    content: JSON.stringify({
      question: input.question, answer: input.answer, followUp, evidenceCatalog: [...catalog.values()],
      evidenceRead: [...lookedUp.values()], readsRemaining: Math.min(maximumReads - lookedUp.size, catalog.size - lookedUp.size),
      diagnosticFormat: originalLegs && { originalLegs, instructions: twoLegDiagnosticFormat }, repair,
    }),
  });
  let finalResult: TeachingResult | undefined;
  const maxRounds = maximumReads + 2 + 1;
  const effectLedger: EffectLedgerPort = {
    async runEffect(req, invoke) {
      const raw = await deps.runEffect({ index: req.index, provider: req.provider, model: req.model, requestDigest: req.requestDigest }, invoke);
      try { const p = JSON.parse(raw) as { usage?: CompletionUsage }; if (p.usage) lastUsage = p.usage; } catch { /* ignore */ }
      return raw;
    },
  };
  const spec: AgentSpec<TeachingInput, TeachingResult> = {
    id: 'intro-diagnostic', maxRounds, maxTokens: 2048, maxNudges: maxRounds, verifyModelFamily: true,
    resolveMaxTokens: () => (expandedBudget ? 8192 : repair ? 4096 : 2048),
    buildInitialMessages: () => [systemMsg, buildUser()],
    transformContext: () => [systemMsg, buildUser()],
    async needsMoreWork(state) {
      if (state.lastTruncated) {
        if (expandedBudget) throw new TeachingError('provider_incomplete', '模型回复被长度限制截断，请缩小范围或继续提问。');
        expandedBudget = true; return 'expand';
      }
      const decision = parseDecision(extractJsonObject(state.lastText), structuredDiagnostic);
      if (!decision) {
        if (repaired) throw invalidDecision();
        repair = '上次的 JSON 字段无法读取。按教学目的选择动作。读证据只给 type 和 id。教学动作必须有 type、action、evidenceIds。一般教学须有字符串 rationale 和 nextStep。' +
          (structuredDiagnostic ? '若仍选择 diagnostic_question，另给 diagnosticLegs（恰好两个对象，各含正数 speed 与 duration）和 diagnosticReasons（从 ambiguous_original、assisted_only、missing_method、response_unclear 选一至两项）。这些字段与 action 同级。' : '');
        repaired = true; return 'repair';
      }
      if (decision.type === 'read_evidence') {
        const evidence = catalog.get(decision.id);
        if (!evidence) throw new TeachingError('evidence_scope', '教学模型请求了本轮范围外的证据。');
        if (preloadedId === evidence.id && !ignoredPreloadedRead && lookedUp.get(evidence.id)?.body != null) {
          ignoredPreloadedRead = true;
          repair = undefined;
          return 'continue';
        }
        const readsRemaining = Math.min(maximumReads - lookedUp.size, catalog.size - lookedUp.size);
        if (ignoredPreloadedRead || lookedUp.has(evidence.id) || readsRemaining === 0) throw new TeachingError('evidence_limit', '教学模型重复读取或超过本轮证据读取上限。');
        await deps.onProgress?.({ phase: 'reading' });
        const record = await deps.readEvidence(evidence.id);
        if (record && record.length > maximumRecordLength) throw new TeachingError('evidence_limit', '所选证据正文超过本轮读取上限。');
        lookedUp.set(evidence.id, { ...evidence, body: record || null });
        if (record) reads.push({ ...evidence, ...(state.reportedModel === undefined ? {} : { reportedModel: state.reportedModel }) });
        repair = undefined; return 'continue';
      }
      if (!followUp && catalog.size > 0 && lookedUp.size === 0) throw new TeachingError('invalid_decision', '教学模型尚未读取相关历史证据。');
      if (decision.evidenceIds.some(id => !lookedUp.get(id)?.body)) throw new TeachingError('evidence_scope', '教学模型引用了本轮没有读取到的证据。');
      await deps.onProgress?.({ phase: 'checking' });
      const base = { action: decision.action, evidenceIds: decision.evidenceIds, reads, ...(state.reportedModel === undefined ? {} : { reportedModel: state.reportedModel }), ...(lastUsage ? { usage: lastUsage } : {}) };
      if (!('diagnosticLegs' in decision)) { finalResult = { ...base, rationale: decision.rationale, nextStep: decision.nextStep }; return null; }
      const q = originalLegs && checkTwoLegVariant(originalLegs, decision.diagnosticLegs);
      if (q && followUp?.previousAction === 'diagnostic_question' && followUp.previousNextStep.endsWith(q)) {
        if (repaired) throw new TeachingError('invalid_decision', '教学模型重复了上一道诊断题，未能根据追答给出下一步。');
        repair = '你刚刚已经问过这道完全相同的题。请根据 followUp.answer 选择下一步。如果学生在询问题意或提出新假设，先针对他自己的表述澄清，再继续解题。';
        repaired = true; return 'repair';
      }
      if (!q) {
        if (repaired) throw new TeachingError('invalid_decision', '教学模型未给出能区分解法的可用诊断题。');
        repair = '未能验收上一个诊断题。请检查字段和数值，只改一个条件，并确认两种解法得出不同结果。';
        repaired = true; return 'repair';
      }
      finalResult = { ...base, rationale: renderDiagnosticReasons(decision.diagnosticReasons), nextStep: (followUp?.previousAction === 'transfer_question' ? '回到最初的两段骑行题，试一道变式。' : '') + q };
      return null;
    },
    finalize() {
      if (!finalResult) throw new TeachingError('evidence_limit', '教学模型已用完本轮调用次数。');
      return finalResult;
    },
  };
  try {
    return (await runAgent(spec, input, {
      provider: deps.provider,
      ...(deps.signal ? { signal: deps.signal } : {}),
      effectLedger,
      ...(deps.onProgress ? { sink: { onProgress: p => deps.onProgress!(p.phase === 'replying' ? { phase: 'replying', message: p.message ?? '' } : { phase: p.phase }) } } : {}),
    })).output;
  } catch (error) {
    throw mapAgentErrorToTeachingError(error);
  }
}

export async function runIntroTeachingTurn(
  params: { selected: 'independent' | 'workedExample'; parentId?: string | null; answer?: string | null; settings: TeachingDependencies['provider']; signal?: AbortSignal; onProgress: NonNullable<TeachingDependencies['onProgress']>; runEffect: TeachingDependencies['runEffect'] },
  ports: { loadParentReply: (parentId: string) => Promise<{ action: string; rationale: string; message: string; evidenceIds: readonly string[] }>; readEvidenceRecord: (id: string) => Promise<{ id: string; title: string; text: string }> },
): Promise<TeachingFeedback> {
  const catalog = first45Histories[params.selected].map(({ id, title }) => ({ id, title }));
  const actual = new Map<string, { id: string; title: string; text: string }>();
  let followUp: TeachingInput['followUp'];
  if (params.parentId && params.answer) {
    const prev = await ports.loadParentReply(params.parentId);
    followUp = { previous: { action: prev.action as TeachingAction, rationale: prev.rationale, nextStep: prev.message, evidenceIds: prev.evidenceIds }, answer: params.answer };
  }
  await params.onProgress({ phase: 'thinking' });
  const result = await runTeachingTurn({ question: first45Question, answer: first45Answer, diagnostic: first45Diagnostic, evidenceCatalog: catalog, ...(followUp ? { followUp } : {}) }, {
    provider: params.settings, ...(params.signal ? { signal: params.signal } : {}), onProgress: params.onProgress, runEffect: params.runEffect,
    readEvidence: async id => {
      const v = await ports.readEvidenceRecord(id);
      actual.set(id, v);
      return v.text;
    },
  });
  return {
    action: result.action, rationale: result.rationale, message: result.nextStep ?? '', model: params.settings.model ?? '',
    ...(params.settings.reasoningEffort ? { reasoningEffort: params.settings.reasoningEffort } : {}),
    evidenceIds: result.evidenceIds,
    ...(result.reportedModel ? { reportedModel: result.reportedModel } : {}),
    reads: result.reads.map(r => ({ ...actual.get(r.id)!, ...(r.reportedModel ? { reportedModel: r.reportedModel } : {}) })),
  };
}
