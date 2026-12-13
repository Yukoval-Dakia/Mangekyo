import { teachingSkillSections } from '../skill-content.ts';
import { AgentBudgets, extractJsonObject, runAgent, ToolRegistry, type AgentSpec } from '@mangekyo/executor-agent-platform';
import { isRecord } from '@mangekyo/kernel';
import type { CompletionUsage } from '@mangekyo/executor-llm-transport';
import { buildStudyToolSpecs } from '../agent-tools.ts';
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
};
const errorStages = ['reading', 'modeling', 'strategy', 'execution', 'expression'] as const;
type ErrorStage = (typeof errorStages)[number];
export type Assessment = {
  verdict: 'correct' | 'partial' | 'incorrect' | 'pending'; feedback: string;
  checks?: readonly { criterion: string; status: 'met' | 'unmet' | 'partial'; evidence: string }[];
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
const shortText = (v: unknown, limit: number): v is string => typeof v === 'string' && v.trim().length > 0 && v.length <= limit;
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
    if (!isRecord(observed) || !shortText(observed.value, 100) || !shortText(observed.quote, 500) ||
        !input.answer.includes(observed.quote) ||
        (field === 'requiredActor' && !normalized(observed.quote).includes(normalized(observed.value)))) {
      gatePending = true;
      continue;
    }
    if (normalized(expected) !== normalized(observed.value)) {
      return {
        verdict: 'incorrect', ...(maximum === undefined ? {} : { score: { earned: 0, maximum } }),
        errorStage: field === 'moduleScope' ? 'modeling' : 'reading',
        feedback: field === 'moduleScope' ? `作答超出指定模块：${expected}。` : `行为主体须为${expected}。`,
        evidence: [observed.quote], ...audit,
      };
    }
    evidence.add(observed.quote);
  }
  if (gatePending || !Array.isArray(output.checks) || !output.checks.length || output.checks.length > 12) return pending;
  const feedback: string[] = [], materialEvidence: MaterialEvidence[] = [];
  const checks: NonNullable<Assessment['checks']>[number][] = [];
  const seenRefs = new Set<string>();
  let earned = 0, rawEarned = 0, possible = 0, materialMissing = false, hasCredit = false;
  for (const item of output.checks as Record<string, unknown>[]) {
    if (!shortText(item?.criterion, 100) || !validVerdict(item.status) || !shortText(item.reference, 320) ||
        typeof item.quote !== 'string' || item.quote.length > 500 || !input.answer.includes(item.quote)) return pending;
    if (item.quote.trim()) evidence.add(item.quote);
    if (item.status === 'correct' && !item.quote.trim()) return pending;
    let missingLink = false;
    if (spans.size && item.criterionRef !== undefined) {
      const id = item.criterionRef;
      if (typeof id !== 'string' || seenRefs.has(id)) return pending;
      const span = spans.get(id);
      if (!span) return pending;
      seenRefs.add(id);
      if (item.materialQuote === undefined || item.materialQuote === '') {
        missingLink = item.status === 'correct' || item.status === 'partial' || (item.principleMet === true && !!item.quote.trim());
        materialMissing ||= missingLink;
      } else {
        if (!shortText(item.materialQuote, 500) || !span.text.includes(item.materialQuote) || !item.quote.trim()) return pending;
        materialEvidence.push({ ...span.ref, criterionRef: id, materialQuote: item.materialQuote, quote: item.quote });
      }
    }
    if (!missingLink && (item.status === 'correct' || item.status === 'partial')) hasCredit = true;
    const status = missingLink ? 'incorrect' : item.status;
    let mark: string = labels[status];
    if (status !== 'pending') {
      checks.push({
        criterion: item.criterion, evidence: item.quote,
        status: status === 'correct' ? 'met' : status === 'incorrect' ? 'unmet' : 'partial',
      });
    }
    if (maximum !== undefined && output.verdict !== 'pending') {
      const e = item.earned as number, p = item.possible as number;
      if (!Number.isFinite(e) || !Number.isFinite(p) || e < 0 || p < e || p <= 0 ||
          (item.status === 'correct' && e !== p) || (item.status === 'incorrect' && e !== 0)) return pending;
      const credit = missingLink ? 0 : e;
      rawEarned += e;
      earned += credit;
      possible += p;
      mark += ` ${credit}/${p}`;
    }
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
  const errorStage = materialMissing && (verdict === 'incorrect' || verdict === 'partial')
    ? { errorStage: 'expression' as const }
    : (verdict === 'incorrect' || verdict === 'partial') &&
    typeof output.error_stage === 'string' && evidence.size && (score === undefined || score.earned < score.maximum)
    ? { errorStage: output.error_stage as ErrorStage } : {};
  return { verdict, ...(score ? { score } : {}), ...errorStage, feedback: feedback.join('\n'), evidence: [...evidence],
    ...(checks.length && verdict !== 'pending' ? { checks } : {}),
    ...(materialEvidence.length ? { materialEvidence } : {}),
    ...audit };
}

export async function assessWithAgent(
  input: GradingInput,
  options: Omit<TeachingDependencies, 'readEvidence'> & {
    readonly requireDispatch?: boolean; readonly exaApiKey?: string; readonly allowSearch?: boolean; readonly publicSearchQuery?: string;
  },
): Promise<Assessment> {
  if ([input.question, input.answer, input.rubric].some(f => typeof f !== 'string' || !f.trim() || f.length > 16_000)) {
    throw new Error('评阅需要本题的题面、有效作答与评分约定。');
  }
  if (gateFields.some(f => input[f] !== undefined && !shortText(input[f], 100))) throw new Error('批改设置有误，请检查后再试。');
  const spans = materialSpans(input);
  const gated = spans.size > 0 || gateFields.some(field => input[field] !== undefined);
  const maximum = input.critique ? undefined : parseRubricMaximum(input.rubric);
  const pinnedQuery = options.publicSearchQuery?.trim();
  const specs = buildStudyToolSpecs({
    allowSearch: Boolean(pinnedQuery) && options.allowSearch === true, publishArchive: true,
    ...(options.exaApiKey ? { exaApiKey: options.exaApiKey } : {}), ...(pinnedQuery ? { pinnedQuery } : {}),
    pythonDesc: '在隔离的 Python 中运算，以 print 输出结果。',
    searchDesc: `通过 Exa 搜索公开参考资料。${pinnedQuery ? `本轮只会检索学生指定的公开主题：${pinnedQuery}` : ''}`,
    summarizeResult: (name, a, o) => name === 'python'
      ? `Python 验算 · ${o.slice(0, 360)}\n程序 · ${String(a.code ?? '').slice(0, 600)}`
      : `Exa 检索 · ${String(a.query ?? '').slice(0, 150)}\n${o.slice(0, 1400)}`,
  });
  const registry = new ToolRegistry({ specs, toolSurface: { kind: 'resident', archive: true } });
  let lastUsage: CompletionUsage | undefined;
  const spec: AgentSpec<GradingInput, Assessment> = {
    id: 'assessment', ...AgentBudgets.singleShot, verifyModelFamily: true, parallelToolCalls: false,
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
    ...(options.requireDispatch ? { requireDispatch: 'each-request' } : {}), ...(sink ? { sink } : {}),
  })).output;
}
