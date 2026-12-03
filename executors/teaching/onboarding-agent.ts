import { randomUUID } from 'node:crypto';
import {
  checkProviderOutcome,
  profileFor,
  providerEndpoint,
  providerIdentifier,
  providerProtocol,
  requestCompletion,
  TeachingError,
  type TeachingProvider,
} from './provider.ts';
import type { Completion, FunctionCall, ProviderHooks, ProviderTurn } from './provider-stream.ts';
import type { ProviderSettings } from './provider-settings.ts';
import {
  createStreamWatchdog,
  DEFAULT_IDLE_MS,
  DEFAULT_TTFT_MS,
  normalizeWatchdogMs,
  runWithWatchdog,
} from './stream-watchdog.ts';
import {
  assembleToolProposal,
  buildOnboardingToolDefinitions,
  createOnboardingToolExecutor,
  createOnboardingToolState,
  missingOnboardingSections,
  type OnboardingToolState,
} from './onboarding-tools.ts';

export type OnboardingAgentErrorCode = 'model_unavailable' | 'timeout' | 'model_failed';

export class OnboardingAgentError extends Error {
  readonly code: OnboardingAgentErrorCode;

  constructor(code: OnboardingAgentErrorCode, message: string) {
    super(message);
    this.name = 'OnboardingAgentError';
    this.code = code;
  }
}

export type OnboardingQuickPrefs = {
  readonly stage?: string;
  readonly dailyMinutes?: number;
  readonly campaign?: 'steady' | 'sprint' | 'recovery';
  readonly teachingStyle?: string;
};

export type OnboardingAgentInput = {
  readonly profileText: string;
  readonly currentDate: string;
  readonly timeZone: string;
  readonly quickPrefs?: OnboardingQuickPrefs;
  readonly mode?: 'llm' | 'offline_manual';
};

export type OnboardingExamRecord = {
  subject: string;
  examName: string;
  status: 'completed' | 'upcoming' | 'exempt';
  confidence: 'high' | 'needs_confirm';
  reason: string;
};

export type OnboardingUpcomingExam = {
  id: string;
  title: string;
  date: string;
  dateCertainty: 'exact' | 'estimated';
  scope: string[];
  weights: { topic: string; weight: number }[];
  note: string;
};

export type OnboardingProposalDraft = {
  learnerSummary: {
    headline: string;
    stage: string;
    regionOrSchool: string;
    selectedSubjects: string[];
    inferredPeriod: string;
    dailyMinutes: number;
    teachingStyle: string;
  };
  examStatus: {
    completedExams: OnboardingExamRecord[];
    upcomingExams: OnboardingUpcomingExam[];
  };
  studyPlan: {
    goalText: string;
    campaign: 'steady' | 'sprint' | 'recovery';
    dailyWindow: { weekday: number | null; start: number; end: number; label: string };
    progressTopics: { topic: string; stage: 'current' | 'preview' }[];
    companionMemo: string;
    preferenceNotes: string[];
  };
  disciplines: {
    key: string;
    title: string;
    learningScope: string;
    mastery: string;
    assessment: string[];
    boundaries: string[];
  }[];
  knowledgeGraph: {
    concepts: {
      key: string;
      subject: string;
      title: string;
      summary: string;
      semesterTag: string;
      selected: boolean;
    }[];
    edges: {
      fromKey: string;
      toKey: string;
      kind: 'prereq_of' | 'related_to';
      rationale: string;
    }[];
  };
  starterQuestions: {
    key: string;
    subject: string;
    title: string;
    prompt: string;
    answer: string;
    rubric: string;
    conceptKeys: string[];
    difficulty: 'foundation' | 'core' | 'stretch';
    selected: boolean;
    parts?: {
      key: string;
      label: string;
      prompt: string;
      answer: string;
      rubric: string;
      conceptKeys: string[];
    }[];
  }[];
  meta: {
    generatedAt: string;
    currentDate: string;
    timeZone: string;
    source: 'llm' | 'offline_manual';
    model?: string;
    honestyNote: string;
  };
};

export type OnboardingUsage = {
  readonly model: string;
  readonly reportedModel?: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly durationMs: number;
};

export type OnboardingAgentResult = {
  readonly proposal: OnboardingProposalDraft;
  readonly usage: OnboardingUsage;
};

export type OnboardingTransport = (
  endpoint: string,
  body: string,
  apiKey: string | undefined,
  clientRequestId: string,
  hooks: ProviderHooks,
  provider: TeachingProvider,
  signal?: AbortSignal,
) => Promise<Completion | { rejectedHttpStatus: number; rejectedReason?: string }>;

export type OnboardingStageId =
  | 'connect'
  | 'profile_exams'
  | 'disciplines_plan'
  | 'knowledge_graph'
  | 'starter_questions'
  | 'verify';

export type OnboardingFindingKind =
  | 'subject'
  | 'exam'
  | 'discipline'
  | 'concept'
  | 'edge'
  | 'question'
  | 'goal'
  | 'search'
  | 'verify'
  | 'repair';

export type OnboardingStreamEvent =
  | { readonly event: 'meta'; readonly data: { readonly model: string; readonly currentDate: string; readonly timeZone: string } }
  | { readonly event: 'stage'; readonly data: { readonly stage: OnboardingStageId; readonly status: 'active' | 'done' | 'error'; readonly detail?: string } }
  | { readonly event: 'thinking'; readonly data: { readonly stage: OnboardingStageId; readonly delta: string } }
  | { readonly event: 'finding'; readonly data: { readonly stage: OnboardingStageId; readonly kind: OnboardingFindingKind; readonly label: string; readonly detail?: string } };

export function formatOnboardingSse(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

export const onboardingSseHeaders = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-transform',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no',
} as const;

export async function runOnboardingSseStream<TProposal>(
  res: { writeHead: (status: number, headers: Record<string, string>) => unknown; flushHeaders?: () => void; setTimeout?: (ms: number) => unknown; write: (chunk: string) => unknown; end: () => unknown; readonly writableEnded: boolean; readonly destroyed: boolean; once: (event: 'close', cb: () => void) => unknown; off: (event: 'close', cb: () => void) => unknown },
  req: { setTimeout?: (ms: number) => unknown; once: (event: 'close', cb: () => void) => unknown; off: (event: 'close', cb: () => void) => unknown },
  run: (ctx: {
    signal: AbortSignal;
    emit: (event: string, data: unknown) => void;
    trackStage: (stage: OnboardingStageId) => void;
  }) => Promise<{ proposal: TProposal; mode: 'llm' | 'offline_manual' } | null>,
  classifyError: (error: unknown) => { code: 'model_unavailable' | 'timeout' | 'model_failed' | 'invalid_input'; message: string },
): Promise<void> {
  req.setTimeout?.(0);
  res.setTimeout?.(0);
  res.writeHead(200, onboardingSseHeaders);
  res.flushHeaders?.();
  const controller = new AbortController();
  const abort = () => controller.abort();
  req.once('close', abort);
  res.once('close', abort);
  const keepalive = setInterval(() => {
    if (!controller.signal.aborted && !res.writableEnded && !res.destroyed) res.write(': keepalive\n\n');
  }, 15_000);
  keepalive.unref?.();
  const emit = (event: string, data: unknown) => {
    if (!controller.signal.aborted && !res.writableEnded && !res.destroyed) res.write(formatOnboardingSse(event, data));
  };
  let stage: OnboardingStageId = 'connect';
  try {
    const done = await run({ signal: controller.signal, emit, trackStage: next => { stage = next; } });
    if (done && !controller.signal.aborted) {
      emit('stage', { stage: 'verify', status: 'done' });
      emit('done', done);
    }
  } catch (error) {
    if (!controller.signal.aborted) {
      const { code, message } = classifyError(error);
      emit('stage', { stage, status: 'error', detail: message });
      emit('error', { message, code, stage, ...(code === 'model_unavailable' ? { next: 'settings' as const } : {}) });
    }
  } finally {
    clearInterval(keepalive);
    req.off('close', abort);
    res.off('close', abort);
    if (!res.writableEnded && !res.destroyed) res.end();
  }
}

export type OnboardingAgentOptions = {
  readonly provider?: TeachingProvider | ProviderSettings | null;
  readonly requestId?: string;
  readonly maxTokens?: number;
  readonly timeoutMs?: number;
  readonly ttftMs?: number;
  readonly idleMs?: number;
  readonly now?: () => Date;
  readonly transport?: OnboardingTransport;
  readonly onEvent?: (event: OnboardingStreamEvent) => void | Promise<void>;
  readonly signal?: AbortSignal;
  readonly allowSearch?: boolean;
  readonly allowPythonVerify?: boolean;
  readonly exaApiKey?: string;
  readonly searchTool?: (query: string) => Promise<string>;
  readonly pythonTool?: (code: string) => Promise<string>;
  readonly initialState?: Partial<OnboardingToolState>;
  readonly onCheckpoint?: (state: OnboardingToolState) => void | Promise<void>;
};

const defaultMaxTokens = 8_192;
const maxToolRounds = 20;
const weekdaysZh = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'] as const;
const weekdaysEn = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function describeDate(currentDate: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(currentDate.trim());
  if (!match) return currentDate;
  const day = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))).getUTCDay();
  return `${currentDate}（${weekdaysZh[day]} / ${weekdaysEn[day]}）`;
}

function buildSystemPrompt(allowSearch: boolean, allowPythonVerify: boolean): string {
  return [
    '你是 Mangekyō 私人教研团的首席教研规划 Agent。你要像资深教研组长一样做**深度查证、高层结构拆解与分层诊断设计**，严禁产出泛泛而谈的聊天式草稿。',
    '',
    '【快速迭代原则：可反复提交与局部修订，切忌单轮超长思考】',
    '- 所有 `submit_*` 工具在调用 `finalize_onboarding_plan` 之前都**允许反复调用、随时修订**；传入 `mode: "merge"` 即可按 `key`/`id` 增量追加或只改单条，不会覆盖之前已提交的内容；随时可调用 `inspect_draft` 查漏补缺。',
    '- **不要试图在单轮思考里一次性完美构思全部几十项内容**！应快速分小批落盘（例如图谱可按学科分 2–3 次 `mode: "merge"` 提交，摸底题也可分批提交或在 `verify_python` 后用 `mode: "merge"` 局部修正单题），每轮思考保持简短果断。',
    '',
    '【工作流程：优先使用分步工具完成深度教研】',
    allowSearch
      ? '1. **先联网查证（`web_search`）**：只要学习者提到具体省市/地区、考试体系（如浙江 7选3 学考/选考、各地新高考、408、雅思/托福、特定教材版本等），先发起 1–3 次精准 `web_search` 核实真实考试时间窗口、科目安排、学期核心模块与高频丢分点，再落笔，绝不凭印象瞎猜。'
      : '1. **精准分析**：结合注入的精确 `currentDate` 与星期，严谨推演学习者当前所处学期、已考/待考边界与真实备考节奏；未确认项明确标为 `needs_confirm` / `estimated`。',
    '2. **分步快速提交与迭代修正**：',
    '   - `submit_profile_and_exams`：提交精准的 `learnerSummary`（`headline` 须为 1 句 <= 28 字的精炼标题，不要塞入整段分析）与完整的 `examStatus`：**凡该学段/考制下学习者必须参加的全部统考/学考/合格考科目（包括非选考但仍须过关的科目，如同一考试窗口里的思想政治学考等），都必须完整记录在 `completedExams`（按状态标 `completed`/`upcoming`/`exempt`）与 `upcomingExams` 中，绝不能在 `note` 里提到了某科却从结构化考试列表里漏掉**；注明哪些日期/科目经查证、哪些仍需核对，`weights` 中 topic 属于 scope 且权重和 <= 100。',
    '   - `submit_disciplines_and_plan`：逐科写出具体可落地的 `learningScope`（覆盖当前学段与即将考试的真实模块）、`mastery`（可检验的达标标准）、`assessment`（题型与失分点）、`boundaries`（边界约定）；`studyPlan.companionMemo` 浓缩为高密度教研备忘（<= 700 字）。',
    '   - `submit_knowledge_graph`：**作为初始开局，必须建“高层、全面、均衡的学科主干骨架图谱”（共 14–22 个大模块/主干章节级节点，10–20 条主干先修/关联边）**。',
    '     * 粒度要求：节点必须是**章/模块/知识域级**（如“力学与运动规律”“静电场与带电粒子”“电路分析与电学实验”“化学平衡与调控”“水溶液中的离子平衡”“算法与程序设计”“通用技术设计与制图”“哲学与文化”等），把具体子考点概括在 `summary` 中；**禁止一上来堆砌零散细小解题技巧**（如“伏安法内接外接”“最大输出功率”），微考点会在后续刷题中自然生长分叉。',
    '     * 均衡覆盖要求：**每一门纳入 `disciplines` 以及即将参加学考/统考的科目都应均衡分配 3–5 个高层主干节点**，避免某科堆 9 个细点而另一科只剩 1–2 个的偏科开局；推荐按学科分批 `mode: "merge"` 快速提交。',
    allowPythonVerify
      ? '   - `verify_python` + `submit_starter_questions`：设计 **6–8 道** 分层诊断摸底题（`foundation`/`core`/`stretch`，覆盖关键薄弱/高权重模块，规范使用 `$...$` LaTeX）；涉及数值计算或公式推导先调用 `verify_python` 验算，确保零算术错误。**凡包含 2 个及以上小问的综合大题或带共享阅读材料的题组，必须把公共题干/材料写在 `prompt`，把各小问独立拆进 `parts` 数组（每小问自带 `label`/`prompt`/`answer`/`rubric`/`conceptKeys`），系统会自动写成父大题 + 独立小题资产 + `sharedMaterial` 引用 + `part_of` 关系边，严禁把 (1)/(2)/(3) 硬塞成一段纯文本**。'
      : '   - `submit_starter_questions`：设计 **6–8 道** 分层诊断摸底题（`foundation`/`core`/`stretch`，覆盖关键薄弱/高权重模块，规范使用 `$...$` LaTeX）。**凡包含 2 个及以上小问的综合大题或带共享阅读材料的题组，必须把公共题干/材料写在 `prompt`，把各小问独立拆进 `parts` 数组（每小问自带 `label`/`prompt`/`answer`/`rubric`/`conceptKeys`），系统会自动写成父大题 + 独立小题资产 + `sharedMaterial` 引用 + `part_of` 关系边，严禁把 (1)/(2)/(3) 硬塞成一段纯文本**。',
    '   - `inspect_draft` -> `finalize_onboarding_plan`：定稿前可调用 `inspect_draft` 快速核对各科图谱均衡度与未匹配引用，若有遗漏立刻用 `mode: "merge"` 补齐，最后调用 `finalize_onboarding_plan` 写入诚实清晰的 `honestyNote` 完成装订。',
    '',
    '【通用性与诚实不确定性原则】',
    '- 严禁套用无关省市或学段模板；学习者未提及的考制/学校安排绝不臆造。',
    '- 凡非学习者明说且未从权威考历查证到精确日期的考试，`dateCertainty` 必须设为 `"estimated"`；推断的已考科目 `confidence` 必须设为 `"needs_confirm"`。',
    '- 若当前模型环境不支持工具调用，也可直接输出包含 7 个顶层字段（learnerSummary / examStatus / studyPlan / disciplines / knowledgeGraph / starterQuestions / meta）的单个合法 JSON 对象。',
  ].join('\n');
}

function buildUserPrompt(input: OnboardingAgentInput): string {
  const payload = {
    currentDate: input.currentDate,
    currentDateDetail: describeDate(input.currentDate),
    timeZone: input.timeZone,
    profileText: input.profileText.trim(),
    ...(input.quickPrefs ? { quickPrefs: input.quickPrefs } : {}),
  };
  return `请根据以下学习者信息与当前时间，生成完整的冷启动配置 JSON：\n${JSON.stringify(payload, null, 2)}`;
}

function buildRepairPrompt(rawOutput: string, reason: string, input: OnboardingAgentInput): string {
  const snippet = rawOutput.length > 12_000 ? rawOutput.slice(0, 12_000) : rawOutput;
  return [
    `上一次输出未能通过 JSON 校验（原因：${reason}）。`,
    '请仅返回一个完整、语法完全合法的 JSON 对象（不要输出任何 Markdown 围栏或额外说明）。若上次被截断，请适度精简每条 summary/rubric 文案以确保完整闭合，但仍需保留全部 7 个顶层字段（learnerSummary / examStatus / studyPlan / disciplines / knowledgeGraph / starterQuestions / meta）及 8–12 个知识点、5–6 道摸底题。',
    `当前日期：${describeDate(input.currentDate)}，时区：${input.timeZone}。`,
    snippet.trim() ? `上次残缺输出供修复参考：\n${snippet}` : '上次输出为空，请直接重新生成完整 JSON。',
  ].join('\n\n');
}

const validJsonEscape = new Set(['"', '\\', '/', 'b', 'f', 'n', 'r', 't']);

function repairInvalidJsonEscapes(raw: string): string {
  let out = '';
  let inString = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (!inString) {
      if (ch === '"') inString = true;
      out += ch;
      continue;
    }
    if (ch === '"') {
      inString = false;
      out += ch;
      continue;
    }
    if (ch === '\n') { out += '\\n'; continue; }
    if (ch === '\r') { out += '\\r'; continue; }
    if (ch !== '\\') { out += ch; continue; }
    const next = raw[i + 1];
    if (next !== undefined && validJsonEscape.has(next)) {
      out += '\\' + next;
      i++;
    } else if (next === 'u' && /^[0-9a-fA-F]{4}$/.test(raw.slice(i + 2, i + 6))) {
      out += '\\u';
      i++;
    } else {
      out += '\\\\';
    }
  }
  return out;
}

export function extractJsonObject(raw: string): Record<string, unknown> | null {
  const cleaned = raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  if (!cleaned) return null;

  const tryParse = (candidate: string): Record<string, unknown> | null => {
    try {
      const parsed: unknown = JSON.parse(candidate);
      return isRecord(parsed) ? parsed : null;
    } catch {
      try {
        const repaired: unknown = JSON.parse(repairInvalidJsonEscapes(candidate));
        return isRecord(repaired) ? repaired : null;
      } catch {
        return null;
      }
    }
  };

  const direct = tryParse(cleaned);
  if (direct) return direct;

  const fenced = /```(?:json)?\s*([\s\S]*?)\s*```/i.exec(cleaned);
  if (fenced?.[1]) {
    const fromFence = tryParse(fenced[1].trim());
    if (fromFence) return fromFence;
  }

  let start = -1;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === '}' && depth > 0) {
      depth--;
      if (depth === 0 && start >= 0) {
        const balanced = tryParse(cleaned.slice(start, i + 1));
        if (balanced) return balanced;
        start = -1;
      }
    }
  }
  return null;
}

function validateProposalShape(obj: Record<string, unknown>): string | null {
  if (!isRecord(obj.learnerSummary)) return '缺少 learnerSummary 对象';
  if (!isRecord(obj.examStatus)) return '缺少 examStatus 对象';
  if (!isRecord(obj.studyPlan)) return '缺少 studyPlan 对象';
  if (!Array.isArray(obj.disciplines)) return '缺少 disciplines 数组';
  if (!isRecord(obj.knowledgeGraph) || !Array.isArray(obj.knowledgeGraph.concepts) || !obj.knowledgeGraph.concepts.length)
    return '缺少非空的 knowledgeGraph.concepts 数组';
  if (!Array.isArray(obj.starterQuestions)) return '缺少 starterQuestions 数组';
  return null;
}

function finalizeProposal(
  raw: Record<string, unknown>,
  input: OnboardingAgentInput,
  model: string,
  generatedAt: string,
): OnboardingProposalDraft {
  const existingMeta = isRecord(raw.meta) ? raw.meta : {};
  const honestyNote = typeof existingMeta.honestyNote === 'string' && existingMeta.honestyNote.trim()
    ? existingMeta.honestyNote.trim()
    : `以上学期进度、已考/待考科目与考试日期基于 ${input.currentDate} 自动推断，标注“待确认”或“约计”的项目请核对后再一键配置。`;
  return {
    ...(raw as unknown as OnboardingProposalDraft),
    meta: {
      generatedAt,
      currentDate: input.currentDate,
      timeZone: input.timeZone,
      source: 'llm',
      model,
      honestyNote,
    },
  };
}

function mapProviderError(error: unknown): OnboardingAgentError {
  if (error instanceof OnboardingAgentError) return error;
  if (error instanceof TeachingError) {
    if (error.code === 'provider_timeout') return new OnboardingAgentError('timeout', error.message);
    if (error.code === 'provider_configuration' || error.code === 'provider_unavailable') {
      return new OnboardingAgentError('model_unavailable', error.message);
    }
    return new OnboardingAgentError('model_failed', error.message);
  }
  return new OnboardingAgentError('model_failed', error instanceof Error ? error.message : '冷启动推演调用失败。');
}

const stageOrder: readonly OnboardingStageId[] = [
  'connect', 'profile_exams', 'disciplines_plan', 'knowledge_graph', 'starter_questions', 'verify',
];

function decodeJsonString(encoded: string): string {
  try { return JSON.parse(`"${encoded}"`) as string; } catch {
    try { return JSON.parse(repairInvalidJsonEscapes(`"${encoded}"`)) as string; } catch { return encoded; }
  }
}

function matchClosedFields(slice: string, key: string): string[] {
  const regex = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`, 'g');
  const values: string[] = [];
  for (const match of slice.matchAll(regex)) {
    const decoded = decodeJsonString(match[1] ?? '').trim();
    if (decoded) values.push(decoded);
  }
  return values;
}

function matchClosedStringArray(slice: string, key: string): string[] {
  const regex = new RegExp(`"${key}"\\s*:\\s*\\[([^\\]]*)\\]`);
  const match = regex.exec(slice);
  if (!match?.[1]) return [];
  const items: string[] = [];
  for (const entry of match[1].matchAll(/"((?:[^"\\]|\\.)*)"/g)) {
    const decoded = decodeJsonString(entry[1] ?? '').trim();
    if (decoded) items.push(decoded);
  }
  return items;
}

function createOnboardingStreamScanner(emit: (event: OnboardingStreamEvent) => void | Promise<void>) {
  let activeStage: OnboardingStageId = 'connect';
  const stageStatus = new Map<OnboardingStageId, 'active' | 'done'>();
  const seenFindings = new Set<string>();

  const setStage = async (target: OnboardingStageId, detail?: string) => {
    const targetIdx = stageOrder.indexOf(target);
    for (let i = 0; i < targetIdx; i++) {
      const prior = stageOrder[i]!;
      if (stageStatus.get(prior) !== 'done') {
        stageStatus.set(prior, 'done');
        await emit({ event: 'stage', data: { stage: prior, status: 'done' } });
      }
    }
    if (!stageStatus.has(target)) {
      stageStatus.set(target, 'active');
      activeStage = target;
      await emit({ event: 'stage', data: { stage: target, status: 'active', ...(detail ? { detail } : {}) } });
    }
  };

  const finding = async (stage: OnboardingStageId, kind: OnboardingFindingKind, label: string, detail?: string) => {
    const cleanLabel = label.replace(/\s+/g, ' ').trim().slice(0, 80);
    if (!cleanLabel) return;
    const key = `${stage}:${kind}:${cleanLabel}`;
    if (seenFindings.has(key)) return;
    seenFindings.add(key);
    const cleanDetail = detail?.replace(/\s+/g, ' ').trim().slice(0, 60);
    await emit({ event: 'finding', data: { stage, kind, label: cleanLabel, ...(cleanDetail ? { detail: cleanDetail } : {}) } });
  };

  const sectionKeys = [
    'learnerSummary', 'examStatus', 'studyPlan', 'disciplines', 'knowledgeGraph', 'starterQuestions', 'meta',
  ] as const;

  const scan = async (raw: string) => {
    const text = raw.replace(/<think>[\s\S]*?<\/think>/gi, '');
    const positions = sectionKeys
      .map(key => ({ key, idx: text.indexOf(`"${key}"`) }))
      .filter(entry => entry.idx >= 0)
      .sort((a, b) => a.idx - b.idx);
    if (!positions.length) return;
    const sliceOf = (key: (typeof sectionKeys)[number]): string | undefined => {
      const posIdx = positions.findIndex(entry => entry.key === key);
      if (posIdx < 0) return undefined;
      const start = positions[posIdx]!.idx;
      const end = positions[posIdx + 1]?.idx ?? text.length;
      return text.slice(start, end);
    };

    const learnerSlice = sliceOf('learnerSummary');
    const examSlice = sliceOf('examStatus');
    if (learnerSlice || examSlice) {
      await setStage('profile_exams');
      if (learnerSlice) {
        for (const subject of matchClosedStringArray(learnerSlice, 'selectedSubjects')) {
          await finding('profile_exams', 'subject', subject);
        }
      }
      if (examSlice) {
        const upIdx = examSlice.indexOf('"upcomingExams"');
        const completedPart = upIdx >= 0 ? examSlice.slice(0, upIdx) : examSlice;
        const upcomingPart = upIdx >= 0 ? examSlice.slice(upIdx) : '';
        for (const examName of matchClosedFields(completedPart, 'examName')) {
          await finding('profile_exams', 'exam', examName, '已考/待核对');
        }
        if (upcomingPart) {
          const titles = matchClosedFields(upcomingPart, 'title');
          const dates = matchClosedFields(upcomingPart, 'date');
          for (let i = 0; i < titles.length; i++) {
            await finding('profile_exams', 'exam', titles[i]!, dates[i]);
          }
        }
      }
    }

    const planSlice = sliceOf('studyPlan');
    const discSlice = sliceOf('disciplines');
    if (planSlice || discSlice) {
      await setStage('disciplines_plan');
      if (planSlice) {
        for (const goal of matchClosedFields(planSlice, 'goalText')) {
          await finding('disciplines_plan', 'goal', goal);
        }
      }
      if (discSlice) {
        for (const title of matchClosedFields(discSlice, 'title')) {
          await finding('disciplines_plan', 'discipline', title);
        }
      }
    }

    const graphSlice = sliceOf('knowledgeGraph');
    if (graphSlice) {
      await setStage('knowledge_graph');
      const edgeIdx = graphSlice.indexOf('"edges"');
      const conceptsPart = edgeIdx >= 0 ? graphSlice.slice(0, edgeIdx) : graphSlice;
      const edgesPart = edgeIdx >= 0 ? graphSlice.slice(edgeIdx) : '';
      const conceptTitles = matchClosedFields(conceptsPart, 'title');
      const conceptSubjects = matchClosedFields(conceptsPart, 'subject');
      for (let i = 0; i < conceptTitles.length; i++) {
        await finding('knowledge_graph', 'concept', conceptTitles[i]!, conceptSubjects[i]);
      }
      if (edgesPart) {
        for (const rationale of matchClosedFields(edgesPart, 'rationale')) {
          await finding('knowledge_graph', 'edge', rationale);
        }
      }
    }

    const questionsSlice = sliceOf('starterQuestions');
    if (questionsSlice) {
      await setStage('starter_questions');
      const qTitles = matchClosedFields(questionsSlice, 'title');
      const qSubjects = matchClosedFields(questionsSlice, 'subject');
      for (let i = 0; i < qTitles.length; i++) {
        await finding('starter_questions', 'question', qTitles[i]!, qSubjects[i]);
      }
    }
  };

  return {
    currentStage: () => activeStage,
    setStage,
    finding,
    scan,
  };
}

function addTokens(current: number | undefined, next: number | undefined): number | undefined {
  if (next === undefined) return current;
  return (current ?? 0) + next;
}

export async function proposeOnboardingWithAgent(
  input: OnboardingAgentInput,
  options: OnboardingAgentOptions = {},
): Promise<OnboardingAgentResult> {
  if (!input.profileText || !input.profileText.trim()) {
    throw new OnboardingAgentError('model_failed', '请先输入你的学习背景与目标。');
  }
  const rawProvider = options.provider;
  if (!rawProvider || !rawProvider.baseUrl?.trim()) {
    throw new OnboardingAgentError('model_unavailable', '尚未配置可用的 AI 模型，请先前往设置配置模型或使用离线手动配置。');
  }

  let endpoint: string;
  let profile: { model: string; reasoningEffort: string };
  let provider: TeachingProvider;
  try {
    provider = {
      baseUrl: rawProvider.baseUrl,
      ...(rawProvider.apiKey ? { apiKey: rawProvider.apiKey } : {}),
      protocol: providerProtocol(rawProvider),
      ...(rawProvider.model ? { model: rawProvider.model } : {}),
      ...(rawProvider.reasoningEffort ? { reasoningEffort: rawProvider.reasoningEffort } : {}),
    };
    endpoint = providerEndpoint(provider);
    profile = profileFor(provider);
  } catch (error) {
    throw mapProviderError(error);
  }

  const maxTokens = Math.max(2048, Math.min(16_384, Math.trunc(options.maxTokens ?? defaultMaxTokens)));
  const fallbackMs = typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : undefined;
  const ttftMs = normalizeWatchdogMs(options.ttftMs ?? fallbackMs, DEFAULT_TTFT_MS);
  const idleMs = normalizeWatchdogMs(options.idleMs ?? fallbackMs, DEFAULT_IDLE_MS);
  const baseRequestId = options.requestId?.replace(/[^!-~]/g, '').slice(0, 480) || `onboarding-${randomUUID()}`;
  const now = options.now ?? (() => new Date());
  const startedAt = now().getTime();

  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  let reportedModel: string | undefined;
  const emit = async (event: OnboardingStreamEvent) => {
    if (!options.onEvent || options.signal?.aborted) return;
    await options.onEvent(event);
  };
  const scanner = createOnboardingStreamScanner(emit);
  await emit({ event: 'meta', data: { model: profile.model, currentDate: input.currentDate, timeZone: input.timeZone } });
  await scanner.setStage('connect');

  const allowSearch = options.allowSearch !== false;
  const allowPythonVerify = options.allowPythonVerify !== false;
  const toolDefs = buildOnboardingToolDefinitions({ allowSearch, allowPythonVerify });
  const toolState = createOnboardingToolState();
  if (options.initialState && isRecord(options.initialState)) Object.assign(toolState, options.initialState);
  const exaApiKey = options.exaApiKey ?? ('exaApiKey' in rawProvider && typeof rawProvider.exaApiKey === 'string' ? rawProvider.exaApiKey : undefined);
  const toolExecutor = createOnboardingToolExecutor({
    state: toolState,
    emitter: scanner,
    allowSearch,
    allowPythonVerify,
    ...(exaApiKey ? { exaApiKey } : {}),
    ...(options.searchTool ? { searchTool: options.searchTool } : {}),
    ...(options.pythonTool ? { pythonTool: options.pythonTool } : {}),
  });

  const reasoningEffort = profile.reasoningEffort;
  type ChatMsg =
    | { role: 'system' | 'user'; content: string }
    | { role: 'assistant'; content: string | null; tool_calls?: FunctionCall[]; providerTurn?: ProviderTurn }
    | { role: 'tool'; tool_call_id: string; content: string };

  const invoke = async (messages: ChatMsg[], suffix: string, scanContent: boolean, includeTools: boolean) => {
    const body = JSON.stringify({
      model: profile.model,
      max_tokens: maxTokens,
      stream: true,
      ...(reasoningEffort !== 'default' ? { reasoning_effort: reasoningEffort } : {}),
      ...(includeTools && toolDefs.length ? { tools: toolDefs } : {}),
      messages,
    });
    let thinkingBuf = '';
    let lastThinkingPush = 0;
    const flushThinking = async () => {
      if (!thinkingBuf) return;
      const delta = thinkingBuf;
      thinkingBuf = '';
      lastThinkingPush = Date.now();
      await emit({ event: 'thinking', data: { stage: scanner.currentStage(), delta } });
    };
    let result: Completion | { rejectedHttpStatus: number; rejectedReason?: string };
    const baseHooks: ProviderHooks = {
      allowTools: includeTools,
      ttftMs,
      idleMs,
      onRetry({ attempt, maxRetries, reason }) {
        void scanner.finding(scanner.currentStage(), 'repair', `波动重试 (${attempt}/${maxRetries})`, reason);
      },
      model(value) {
        const id = providerIdentifier(value, provider.apiKey);
        if (id && id !== reportedModel) {
          reportedModel = id;
          void emit({ event: 'meta', data: { model: id, currentDate: input.currentDate, timeZone: input.timeZone } });
        }
      },
      async thinking(delta) {
        if (!delta || !options.onEvent || options.signal?.aborted) return;
        thinkingBuf += delta;
        if (thinkingBuf.length >= 24 || Date.now() - lastThinkingPush >= 60) await flushThinking();
      },
      async content(text) {
        if (!options.onEvent || options.signal?.aborted) return;
        await flushThinking();
        if (scanContent) await scanner.scan(text);
      },
    };
    try {
      if (options.transport) {
        const watchdog = createStreamWatchdog({ ttftMs, idleMs, signal: options.signal });
        const customHooks: ProviderHooks = {
          ...baseHooks, onActivity() { watchdog.touch(); }, model(v) { watchdog.touch(); baseHooks.model?.(v); },
          async thinking(d) { watchdog.touch(); await baseHooks.thinking?.(d); }, toolCallsStart() { watchdog.touch(); },
          async content(t) { watchdog.touch(); await baseHooks.content?.(t); },
        };
        result = await runWithWatchdog(
          options.transport(endpoint, body, provider.apiKey, `${baseRequestId}-${suffix}`, customHooks, provider, watchdog.signal),
          watchdog, (_, message) => new OnboardingAgentError('timeout', message), '冷启动推演',
        );
      } else {
        result = await requestCompletion(endpoint, body, provider.apiKey, `${baseRequestId}-${suffix}`, baseHooks, provider, options.signal);
      }
    } catch (error) {
      throw mapProviderError(error);
    }
    await flushThinking();
    if ('rejectedHttpStatus' in result) {
      try { checkProviderOutcome(result); } catch (error) { throw mapProviderError(error); }
    }
    const completion = result as Completion;
    const id = providerIdentifier(completion.model, provider.apiKey);
    if (id && id !== reportedModel) {
      reportedModel = id;
      await emit({ event: 'meta', data: { model: id, currentDate: input.currentDate, timeZone: input.timeZone } });
    }
    inputTokens = addTokens(inputTokens, completion.usage?.prompt_tokens);
    outputTokens = addTokens(outputTokens, completion.usage?.completion_tokens);
    const truncated = 'truncated' in completion && completion.truncated === true;
    const content = 'content' in completion && typeof completion.content === 'string' ? completion.content : '';
    const toolCalls = 'toolCalls' in completion && Array.isArray(completion.toolCalls) ? completion.toolCalls : [];
    const providerTurn = completion.providerTurn;
    if (scanContent && content && !toolCalls.length) await scanner.scan(content);
    return { truncated, content, toolCalls, providerTurn };
  };

  const systemPrompt = buildSystemPrompt(allowSearch, allowPythonVerify);
  const userPrompt = buildUserPrompt(input);
  const messages: ChatMsg[] = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt },
  ];

  let lastText = '';
  let lastTruncated = false;
  const resumedMissing = missingOnboardingSections(toolState);
  let usedTools = resumedMissing.length < 4 || Boolean(toolState.researchSources.length);
  if (usedTools) {
    messages.push({
      role: 'user',
      content: `检测到上次推演在部分完成后中断，已保存的阶段快照无需重复生成：${JSON.stringify({
        hasProfile: Boolean(toolState.learnerSummary), hasExams: Boolean(toolState.examStatus),
        hasPlan: Boolean(toolState.studyPlan), disciplineCount: toolState.disciplines?.length ?? 0,
        hasGraph: Boolean(toolState.knowledgeGraph), starterQuestionCount: toolState.starterQuestions?.length ?? 0,
      })}。当前仍缺少：${resumedMissing.length ? resumedMissing.join(', ') : 'finalize_onboarding_plan'}。请直接补齐剩余部分并调用 finalize_onboarding_plan。`,
    });
  }
  let nudges = 0;

  let toolsEnabled = toolDefs.length > 0;
  let midFlowRetries = 0;
  for (let round = 0; round < maxToolRounds; round++) {
    let turn: Awaited<ReturnType<typeof invoke>>;
    try {
      turn = await invoke(messages, round === 0 ? 'init' : `step-${round}`, round === 0, toolsEnabled);
    } catch (error) {
      // Graceful fallback when a plain-text endpoint rejects `tools` with HTTP 400.
      if (round === 0 && toolsEnabled && error instanceof OnboardingAgentError && error.code === 'model_unavailable' && /HTTP 400\b/.test(error.message)) {
        toolsEnabled = false;
        messages[0] = {
          role: 'system',
          content: `${systemPrompt}\n\n当前模型端点不支持工具调用，请直接输出一个合法 JSON 对象，顶层键严格为 learnerSummary / examStatus / studyPlan / disciplines / knowledgeGraph / starterQuestions / meta，禁止输出 JSON 外的任何文本。`,
        };
        turn = await invoke(messages, 'init-notools', true, false);
      } else if (
        usedTools &&
        midFlowRetries < 5 &&
        !options.signal?.aborted &&
        error instanceof OnboardingAgentError &&
        (
          error.code === 'model_failed' ||
          error.code === 'timeout' ||
          (error.code === 'model_unavailable' && !/HTTP 40[01234]\b|余额|额度|权限|鉴权|密钥|无效|未配置/.test(error.message))
        )
      ) {
        midFlowRetries += 1;
        const missing = missingOnboardingSections(toolState);
        messages.push({
          role: 'user',
          content: `上一轮响应未能完整传回。已提交的内容已安全保留，请继续补齐剩余部分（${missing.length ? missing.join(', ') : 'finalize_onboarding_plan'}）；若题目较多请用 mode="merge" 分 2 批提交（每批 3–4 题），确保单次工具参数精简完整。`,
        });
        continue;
      } else {
        throw error;
      }
    }
    lastText = turn.content;
    lastTruncated = turn.truncated;

    if (turn.toolCalls.length > 0) {
      usedTools = true;
      messages.push({
        role: 'assistant',
        content: turn.content || null,
        tool_calls: turn.toolCalls,
        ...(turn.providerTurn ? { providerTurn: turn.providerTurn } : {}),
      });
      for (const call of turn.toolCalls) {
        const parsedArgs = extractJsonObject(call.function.arguments) ?? {};
        const output = await toolExecutor.execute(call.function.name, parsedArgs);
        messages.push({ role: 'tool', tool_call_id: call.id, content: output });
      }
      await options.onCheckpoint?.(toolState);
      if (toolState.finalized) break;
      continue;
    }

    if (usedTools) {
      const missing = missingOnboardingSections(toolState);
      if (missing.length === 0) break;
      if (nudges < 2) {
        nudges += 1;
        if (turn.content.trim()) messages.push({ role: 'assistant', content: turn.content.slice(0, 4_000) });
        messages.push({
          role: 'user',
          content: turn.truncated
            ? `上一轮输出达到长度上限被截断，已提交的内容已安全保留。还缺少：${missing.join(', ')}。请简短思考并用 mode="merge" 分小批（例如每次 3–4 题）补齐剩余部分，最后调用 finalize_onboarding_plan。`
            : `尚未完成全部冷启动分步提交，还缺少：${missing.join(', ')}。请立即继续调用这些工具补齐，最后调用 finalize_onboarding_plan。`,
        });
        continue;
      }
    }
    break;
  }

  await scanner.setStage('verify');
  let parsed: Record<string, unknown> | null = assembleToolProposal(toolState);
  let shapeError = parsed ? validateProposalShape(parsed) : null;

  if (!parsed || shapeError) {
    parsed = !lastTruncated ? extractJsonObject(lastText) : null;
    shapeError = parsed ? validateProposalShape(parsed) : (lastTruncated ? '输出达到长度上限被截断' : '输出不是合法的 JSON 对象');
  }

  if (!parsed || shapeError) {
    await scanner.finding('verify', 'repair', '自动修复结构中…', shapeError ?? undefined);
    const second = await invoke([
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
      ...(lastText.trim() ? [{ role: 'assistant' as const, content: lastText.slice(0, 12_000) }] : []),
      { role: 'user', content: buildRepairPrompt(lastText, shapeError ?? 'JSON 解析失败', input) },
    ], 'repair', false, false);
    if (second.truncated) {
      throw new OnboardingAgentError('model_failed', '模型在 JSON 修复重试后仍达到生成上限，请精简描述或更换更大上下文模型重试。');
    }
    parsed = extractJsonObject(second.content);
    shapeError = parsed ? validateProposalShape(parsed) : '修复重试后仍无法解析为合法 JSON 对象';
    if (!parsed || shapeError) {
      throw new OnboardingAgentError('model_failed', `冷启动方案解析失败：${shapeError}。请重试或先用离线手动配置。`);
    }
  }

  const finishedAt = now();
  const durationMs = Math.max(0, finishedAt.getTime() - startedAt);
  const servedModel = reportedModel ?? profile.model;
  return {
    proposal: finalizeProposal(parsed, input, servedModel, finishedAt.toISOString()),
    usage: {
      model: profile.model,
      ...(reportedModel ? { reportedModel } : {}),
      ...(inputTokens !== undefined ? { inputTokens } : {}),
      ...(outputTokens !== undefined ? { outputTokens } : {}),
      durationMs,
    },
  };
}
