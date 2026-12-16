import { teachingSkillSections } from '../skill-content.ts';
import { AgentBudgets, extractJsonObject, runAgent, ToolRegistry, type AgentSpec } from '@mangekyo/executor-agent-platform';
import { isRecord } from '@mangekyo/kernel';
import type { CompletionUsage } from '@mangekyo/executor-llm-transport';
import { assessmentQuote } from './assessment-evidence.ts';
export { assessmentQualityIssues } from './assessment-quality.ts';
import { assessmentQualityIssues, type QuestionQualityIssue } from './assessment-quality.ts';
import { runIsolatedPythonCheck, type PythonCheckVerifier } from '../python-ast-check.ts';
import { buildSearchSpecs } from '../agent-tools.ts';
import { createSimpleEffectLedger, forwardProgress } from '../authoring-shared.ts';
import type { TeachingDependencies } from '../index.ts';

type MaterialRef = { readonly paragraphId: string; readonly charSpan: readonly [start: number, end: number] };
type MaterialEvidence = MaterialRef & { readonly criterionRef: string; readonly materialQuote: string; readonly quote: string };
export type CritiqueCheckDefinition = { readonly checkId: string; readonly label: string };
export type CritiqueGradingInput = {
  readonly verifiableChecks?: readonly CritiqueCheckDefinition[];
  readonly ungradableDimensions?: readonly string[];
  readonly focusCheckId?: string;
};
type GradingInput = {
  question: string; answer: string; rubric: string; appeal?: { reason: string; prior: unknown };
  readonly moduleScope?: string; readonly requiredActor?: string;
  readonly criterionRef?: Readonly<Record<string, MaterialRef>>; readonly paragraphs?: Readonly<Record<string, string>>;
  readonly critique?: CritiqueGradingInput;
  readonly context?: unknown;
  readonly maximum?: number | null;
};
const errorStages = ['reading', 'modeling', 'strategy', 'execution', 'expression'] as const;
type ErrorStage = (typeof errorStages)[number];
export type Assessment = {
  verdict: 'correct' | 'partial' | 'incorrect' | 'pending'; feedback: string;
  checks?: readonly {
    criterion: string; status: 'met' | 'unmet' | 'partial' | 'pending'; evidence: string; quote: string; reference: string;
    earned?: number; possible?: number; stepRef?: string; errorStage?: ErrorStage;
  }[];
  qualitySignals?: readonly QuestionQualityIssue[];
  score?: { earned: number; maximum: number }; errorStage?: ErrorStage;
  evidence: string[]; trace: string[]; materialEvidence?: readonly MaterialEvidence[];
  reportedModel?: string; usage?: CompletionUsage;
  /** 模型返回的开放作答双轨批注原始 JSON，由模块层 openCritiqueValue 校验后才可入库。 */
  critiqueRaw?: unknown;
};

const skillText = teachingSkillSections('assessment-skill');
const instructions = skillText('assessment');

const gateInstructions = '\n' + skillText('material-gates');

const critiqueInstructions = '\n' + skillText('critique');

const labels = { correct: '满足', partial: '部分满足', incorrect: '未满足', pending: '待判' } as const;
type Verdict = keyof typeof labels;
const validVerdict = (v: unknown): v is Verdict => typeof v === 'string' && Object.hasOwn(labels, v);
const shortText = (v: unknown, limit: number): v is string =>
  typeof v === 'string' && v.trim().length > 0 && v.length <= limit && v.isWellFormed() && !v.includes('\0');
const gateFields = ['moduleScope', 'requiredActor'] as const;
const normalized = (text: string) => text.normalize('NFKC').trim().replace(/\s+/gu, ' ');

function materialSpans(input: GradingInput) {
  const result = new Map<string, { readonly ref: MaterialRef; readonly text: string }>();
  for (const [id, ref] of Object.entries(input.criterionRef ?? {})) {
    if (!isRecord(ref) || typeof ref.paragraphId !== 'string' || !Array.isArray(ref.charSpan) || ref.charSpan.length !== 2)
      throw new Error('没能在原材料里找到这处批改引用的内容。');
    const paragraph = input.paragraphs && Object.hasOwn(input.paragraphs, ref.paragraphId) ? input.paragraphs[ref.paragraphId] : undefined;
    const [start, end] = ref.charSpan;
    if (!shortText(id, 100) || typeof paragraph !== 'string' || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
        start < 0 || start >= end || end > paragraph.length || !paragraph.slice(start, end).trim())
      throw new Error('没能在原材料里找到这处批改引用的内容。');
    result.set(id, { ref, text: paragraph.slice(start, end) });
  }
  return result;
}

function parseRubricMaximum(rubricRaw: string): number | undefined {
  const rubric = rubricRaw.normalize('NFKC');
  const explicit = [...rubric.matchAll(/(?:总分|总计|合计)\s*[为共:：]?\s*(\d+(?:\.\d+)?)\s*分/g)];
  const clauses = explicit.length ? explicit : [...rubric.matchAll(/满分\s*[为:：]?\s*(\d+(?:\.\d+)?)\s*分/g)];
  const totals = clauses.map(m => Number(m[1]));
  return totals.length && totals.every(n => n === totals[0] && n > 0 && n <= 10_000) ? totals[0] : undefined;
}

function parseAssessmentOutput(
  rawText: string, input: GradingInput, maximum: number | undefined,
  audit: Pick<Assessment, 'trace' | 'reportedModel' | 'usage'>,
  spans: ReturnType<typeof materialSpans>,
): Assessment {
  const pending: Assessment = { verdict: 'pending', feedback: '评阅依据无法与原提交核对，本题待判。', evidence: [], ...audit };
  const output = extractJsonObject(rawText);
  if (input.critique) {
    if (!output || output.score !== undefined || !isRecord(output.critique)) return pending;
    return { ...pending, feedback: '已按题目声明批注，主观维度不计分。', critiqueRaw: output.critique };
  }
  if (!output || !validVerdict(output.verdict)) return pending;
  const evidence = new Set<string>();
  const gates = isRecord(output.gates) ? output.gates : undefined;
  let gatePending = false;
  for (const field of gateFields) {
    const expected = input[field];
    if (expected === undefined) continue;
    const observed = gates?.[field];
    const quote = isRecord(observed) && shortText(observed.quote, 500) && assessmentQuote(input.answer, observed.quote);
    if (!isRecord(observed) || !shortText(observed.value, 100) || !quote ||
        (field === 'requiredActor' && !assessmentQuote(quote, observed.value))) {
      gatePending = true;
      continue;
    }
    if (normalized(expected) !== normalized(observed.value)) {
      return {
        verdict: 'incorrect', ...(maximum === undefined ? {} : { score: { earned: 0, maximum } }),
        errorStage: field === 'moduleScope' ? 'modeling' : 'reading',
        feedback: field === 'moduleScope' ? `作答超出指定模块：${expected}。` : `行为主体须为${expected}。`,
        evidence: [quote], ...audit,
      };
    }
    evidence.add(quote);
  }
  if (gatePending || !Array.isArray(output.checks) || !output.checks.length || output.checks.length > 12) return pending;
  const feedback: string[] = [], materialEvidence: MaterialEvidence[] = [];
  const checks: NonNullable<Assessment['checks']>[number][] = [];
  const seenRefs = new Set<string>();
  let earned = 0, rawEarned = 0, possible = 0, materialMissing = false, hasCredit = false;
  const qualitySignals = assessmentQualityIssues(output.qualitySignals);
  if (output.qualitySignals !== undefined && !qualitySignals) return pending;
  for (const item of output.checks as Record<string, unknown>[]) {
    if (!shortText(item?.criterion, 100) || !validVerdict(item.status) || !shortText(item.reference, 320) ||
        typeof item.quote !== 'string' || item.quote.length > 500) return pending;
    const quote = assessmentQuote(input.answer, item.quote);
    if (quote === undefined || quote.length > 500 || (item.status === 'correct' && !quote)) return pending;
    if (quote) evidence.add(quote);
    const { stepRef, errorStage: checkStage } = item;
    if (stepRef != null && (!shortText(stepRef, 12) || !/^step-[1-9]\d{0,6}$/u.test(stepRef))) return pending;
    if (checkStage != null && !errorStages.some(stage => stage === checkStage)) return pending;
    let missingLink = false;
    if (spans.size && item.criterionRef !== undefined) {
      const id = item.criterionRef;
      if (typeof id !== 'string' || seenRefs.has(id)) return pending;
      const span = spans.get(id);
      if (!span) return pending;
      seenRefs.add(id);
      if (item.materialQuote === undefined || item.materialQuote === '') {
        missingLink = item.status === 'correct' || item.status === 'partial' || (item.principleMet === true && !!quote);
        materialMissing ||= missingLink;
      } else {
        const materialQuote = shortText(item.materialQuote, 500) && assessmentQuote(span.text, item.materialQuote);
        if (!materialQuote || materialQuote.length > 500 || !quote) return pending;
        materialEvidence.push({ ...span.ref, criterionRef: id, materialQuote, quote });
      }
    }
    if (!missingLink && (item.status === 'correct' || item.status === 'partial')) hasCredit = true;
    const status = missingLink ? 'incorrect' : item.status;
    let mark: string = labels[status];
    const check: NonNullable<Assessment['checks']>[number] = {
      criterion: item.criterion, evidence: quote, quote,
      reference: missingLink ? '原答未结合指定材料。' : item.reference,
      status: status === 'correct' ? 'met' : status === 'incorrect' ? 'unmet' : status,
      ...(typeof stepRef === 'string' && { stepRef }),
      ...(checkStage != null && status !== 'correct' && { errorStage: checkStage as ErrorStage }),
    };
    if (maximum !== undefined && output.verdict !== 'pending') {
      if (status === 'pending') return pending;
      const e = item.earned as number, p = item.possible as number;
      if (!Number.isFinite(e) || !Number.isFinite(p) || e < 0 || p < e || p <= 0 ||
          (item.status === 'correct' && e !== p) || (item.status === 'incorrect' && e !== 0)) return pending;
      const credit = missingLink ? 0 : e;
      rawEarned += e;
      earned += credit;
      possible += p;
      check.earned = credit;
      check.possible = p;
      mark += ` ${credit}/${p}`;
    }
    checks.push(check);
    feedback.push(`${item.criterion}（${mark}）· ${missingLink ? '原答未结合指定材料。' : item.reference}`);
  }
  if (seenRefs.size !== spans.size && output.verdict !== 'pending') return pending;
  if (output.verdict !== 'pending' && !evidence.size) return pending;
  if (maximum !== undefined && output.verdict !== 'pending' && Math.abs(possible - maximum) > 1e-8) return pending;
  if (maximum !== undefined && ((output.verdict === 'correct' && Math.abs(rawEarned - maximum) > 1e-8) ||
      (output.verdict === 'incorrect' && rawEarned > 0))) return pending;
  const score = maximum !== undefined && output.verdict !== 'pending' ? { earned: Number(earned.toFixed(6)), maximum } : undefined;
  if (output.error_stage !== undefined && output.error_stage !== null && !(errorStages as readonly string[]).includes(String(output.error_stage))) return pending;
  const credited = score ? score.earned > 0 : hasCredit;
  const verdict = materialMissing && output.verdict !== 'pending'
    ? credited ? 'partial' : 'incorrect' : output.verdict;
  const firstStep = checks.filter(check => check.stepRef && check.status !== 'met' && check.status !== 'pending')
    .sort((a, b) => Number(a.stepRef!.slice(5)) - Number(b.stepRef!.slice(5)))[0];
  const classifiedStage = firstStep?.errorStage ?? output.error_stage;
  const errorStage = materialMissing && (verdict === 'incorrect' || verdict === 'partial')
    ? { errorStage: 'expression' as const }
    : (verdict === 'incorrect' || verdict === 'partial') &&
    typeof classifiedStage === 'string' && evidence.size && (score === undefined || score.earned < score.maximum)
    ? { errorStage: classifiedStage as ErrorStage } : {};
  return { verdict, ...(score ? { score } : {}), ...errorStage, feedback: feedback.join('\n'), evidence: [...evidence],
    ...(checks.length && verdict !== 'pending' ? { checks } : {}),
    ...(qualitySignals?.length && verdict !== 'pending' ? { qualitySignals } : {}),
    ...(materialEvidence.length ? { materialEvidence } : {}),
    ...audit };
}

export async function assessWithAgent(
  input: GradingInput,
  options: Omit<TeachingDependencies, 'readEvidence'> & {
    readonly disableRetries?: boolean;
    readonly verifyPython?: PythonCheckVerifier; readonly maxOutputTokens?: number;
    readonly requireDispatch?: boolean; readonly exaApiKey?: string; readonly allowSearch?: boolean; readonly publicSearchQuery?: string;
  },
): Promise<Assessment> {
  if (!shortText(input.question, 96_000) || !shortText(input.answer, 96_000) || !shortText(input.rubric, 16_000)) {
    throw new Error('评阅需要本题的题面、有效作答与评分约定。');
  }
  if (gateFields.some(f => input[f] !== undefined && !shortText(input[f], 100))) throw new Error('批改设置有误，请检查后再试。');
  const spans = materialSpans(input);
  const gated = spans.size > 0 || gateFields.some(field => input[field] !== undefined);
  const maximum = input.critique || input.maximum === null ? undefined : input.maximum ?? parseRubricMaximum(input.rubric);
  const pinnedQuery = options.publicSearchQuery?.trim();
  const specs = buildSearchSpecs({
    allowSearch: Boolean(pinnedQuery) && options.allowSearch === true, publishArchive: true,
    ...(options.exaApiKey ? { exaApiKey: options.exaApiKey } : {}), ...(pinnedQuery ? { pinnedQuery } : {}),
    searchDesc: `通过 Exa 搜索公开参考资料。${pinnedQuery ? `本轮只会检索学生指定的公开主题：${pinnedQuery}` : ''}`,
    summarizeResult: (_name, a, o) => `Exa 检索 · ${String(a.query ?? '').slice(0, 150)}\n${o.slice(0, 1400)}`,
  });
  const verify = options.verifyPython ?? runIsolatedPythonCheck;
  const registry = new ToolRegistry({ specs, toolSurface: { kind: 'resident', archive: true } });
  if (!input.critique) registry.register<{ expression: string }>({
    name: 'python_check', label: 'Python 验算', access: 'serial', journaled: false,
    description: '执行有界 Python 表达式并检查布尔断言。支持算术、比较及安全数学函数。',
    parameters: { type: 'object', additionalProperties: false, required: ['expression'],
      properties: { expression: { type: 'string', maxLength: 2000 } } },
    execute: async ({ expression }, { signal }) => JSON.stringify(await verify(String(expression), signal)),
  });
  let lastUsage: CompletionUsage | undefined;
  const spec: AgentSpec<GradingInput, Assessment> = {
    id: 'assessment', ...(input.critique ? AgentBudgets.singleShot : { maxRounds: 4, toolCallBudget: 3, maxNudges: 0 }),
    ...(options.disableRetries && { maxMidFlowRetries: 0 }),
    ...(options.maxOutputTokens === undefined ? {} : { maxTokens: options.maxOutputTokens }),
    verifyModelFamily: true, parallelToolCalls: false,
    tools: () => registry,
    buildInitialMessages: i => [
      { role: 'system', content: i.critique ? critiqueInstructions : gated ? instructions + gateInstructions : instructions },
      { role: 'user', content: JSON.stringify({ ...i, maximum }) },
    ],
    finalize: state => parseAssessmentOutput(state.lastText, input, maximum, {
      trace: state.trace, ...(state.reportedModel ? { reportedModel: state.reportedModel } : {}), ...(lastUsage ? { usage: lastUsage } : {}),
    }, spans),
  };
  const sink = forwardProgress(options.onProgress);
  return (await runAgent(spec, input, {
    provider: options.provider, effectLedger: createSimpleEffectLedger(options.runEffect, u => { lastUsage = u; }), legacyReadOrder: true,
    ...(options.disableRetries && { maxRetries: 0 }),
    ...(options.requireDispatch ? { requireDispatch: 'each-request' } : {}), ...(sink ? { sink } : {}),
  })).output;
}
