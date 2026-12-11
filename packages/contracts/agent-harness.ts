/**
 * Zero-dependency contracts & pure state machines for AgentHarness v2 (ADR-0015):
 * - Native structured output (`response_format`) & `tool_choice` protocol specs
 * - Lightweight JSON Schema argument validator for harness-enforced tool contracts
 * - Serializable signature-level Doom-Loop detector
 * - Committed Compaction Checkpoints & deterministic structured context summarizer
 * - Per-round telemetry, lifecycle hooks, and subagent budget contracts
 */

export type ResponseFormatSpec =
  | { readonly type: 'json_object' }
  | {
      readonly type: 'json_schema';
      readonly json_schema: {
        readonly name: string;
        readonly description?: string;
        readonly schema: Record<string, unknown>;
        readonly strict?: boolean;
      };
    };

export type ToolChoiceSpec =
  | 'auto'
  | 'none'
  | 'required'
  | { readonly type: 'function'; readonly function: { readonly name: string } };

export type SchemaValidationResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly field?: string; readonly message: string };

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function matchesJsonType(value: unknown, expected: string): boolean {
  if (expected === 'null') return value === null;
  if (expected === 'boolean') return typeof value === 'boolean';
  if (expected === 'string') return typeof value === 'string';
  if (expected === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (expected === 'integer') return typeof value === 'number' && Number.isInteger(value);
  if (expected === 'array') return Array.isArray(value);
  if (expected === 'object') return isPlainRecord(value);
  return true;
}

function validateNode(
  schema: Record<string, unknown>,
  value: unknown,
  fieldPath: string,
  depth: number,
): SchemaValidationResult {
  if (depth > 8) return { ok: true };
  const union = Array.isArray(schema.anyOf) ? schema.anyOf : Array.isArray(schema.oneOf) ? schema.oneOf : null;
  if (union && union.length > 0) {
    const branches = union.filter(isPlainRecord);
    if (branches.length > 0 && !branches.some(branch => validateNode(branch, value, fieldPath, depth + 1).ok)) {
      return {
        ok: false,
        ...(fieldPath ? { field: fieldPath } : {}),
        message: `字段 ${fieldPath || 'arguments'} 不符合任一允许的格式定义。`,
      };
    }
  }
  if (Array.isArray(schema.enum) && !schema.enum.some(item => Object.is(item, value))) {
    return {
      ok: false,
      ...(fieldPath ? { field: fieldPath } : {}),
      message: `字段 ${fieldPath || 'arguments'} 取值必须在允许枚举内。`,
    };
  }
  const typeDecl = schema.type;
  if (typeof typeDecl === 'string' && !matchesJsonType(value, typeDecl)) {
    return {
      ok: false,
      ...(fieldPath ? { field: fieldPath } : {}),
      message: `字段 ${fieldPath || 'arguments'} 类型应为 ${typeDecl}。`,
    };
  }
  if (Array.isArray(typeDecl) && typeDecl.length > 0) {
    const allowed = typeDecl.filter((t): t is string => typeof t === 'string');
    if (allowed.length > 0 && !allowed.some(t => matchesJsonType(value, t))) {
      return {
        ok: false,
        ...(fieldPath ? { field: fieldPath } : {}),
        message: `字段 ${fieldPath || 'arguments'} 类型应为 ${allowed.join(' | ')}。`,
      };
    }
  }
  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      return { ok: false, ...(fieldPath ? { field: fieldPath } : {}), message: `字段 ${fieldPath || 'arguments'} 长度不能少于 ${schema.minLength}。` };
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      return { ok: false, ...(fieldPath ? { field: fieldPath } : {}), message: `字段 ${fieldPath || 'arguments'} 长度不能超过 ${schema.maxLength}。` };
    }
  }
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      return { ok: false, ...(fieldPath ? { field: fieldPath } : {}), message: `字段 ${fieldPath || 'arguments'} 不能小于 ${schema.minimum}。` };
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      return { ok: false, ...(fieldPath ? { field: fieldPath } : {}), message: `字段 ${fieldPath || 'arguments'} 不能大于 ${schema.maximum}。` };
    }
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      return { ok: false, ...(fieldPath ? { field: fieldPath } : {}), message: `字段 ${fieldPath || 'arguments'} 至少需要 ${schema.minItems} 项。` };
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      return { ok: false, ...(fieldPath ? { field: fieldPath } : {}), message: `字段 ${fieldPath || 'arguments'} 最多允许 ${schema.maxItems} 项。` };
    }
    if (isPlainRecord(schema.items)) {
      for (let i = 0; i < value.length; i += 1) {
        const res = validateNode(schema.items, value[i], fieldPath ? `${fieldPath}[${i}]` : `[${i}]`, depth + 1);
        if (!res.ok) return res;
      }
    }
  }
  if (isPlainRecord(value)) {
    const props = isPlainRecord(schema.properties) ? schema.properties : undefined;
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (typeof reqKey === 'string' && (value[reqKey] === undefined)) {
          const path = fieldPath ? `${fieldPath}.${reqKey}` : reqKey;
          return { ok: false, field: path, message: `缺少必填字段 ${path}。` };
        }
      }
    }
    if (schema.additionalProperties === false && props && Object.keys(props).length > 0) {
      for (const key of Object.keys(value)) {
        if (!(key in props)) {
          const path = fieldPath ? `${fieldPath}.${key}` : key;
          return { ok: false, field: path, message: `不支持未声明字段 ${path}。` };
        }
      }
    }
    if (props) {
      for (const [key, propSchema] of Object.entries(props)) {
        if (value[key] === undefined || !isPlainRecord(propSchema)) continue;
        const res = validateNode(propSchema, value[key], fieldPath ? `${fieldPath}.${key}` : key, depth + 1);
        if (!res.ok) return res;
      }
    }
  }
  return { ok: true };
}

/** Validate parsed tool arguments against a JSON Schema declaration. */
export function validateJsonSchemaArgs(schema: Record<string, unknown>, args: unknown): SchemaValidationResult {
  if (!isPlainRecord(args)) {
    return { ok: false, field: 'arguments', message: '工具参数必须是合法的 JSON 对象。' };
  }
  return validateNode(schema, args, '', 0);
}

/** Canonical deterministic JSON serialization with sorted keys for loop signatures. */
export function canonicalJson(value: unknown, depth = 0): string {
  if (depth > 8) return '"..."';
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(v => canonicalJson(v, depth + 1)).join(',')}]`;
  const entries = Object.keys(value as Record<string, unknown>)
    .sort()
    .map(k => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k], depth + 1)}`);
  return `{${entries.join(',')}}`;
}

export type WrapUpReason = 'doom_loop' | 'budget' | 'final_round';

export function buildWrapUpInstruction(reason: WrapUpReason): string {
  const cause = reason === 'doom_loop'
    ? '连续触发重复调用/翻页熔断，本轮工具调用已强制关闭。'
    : reason === 'budget'
      ? '本轮工具调用预算已用尽，工具调用已关闭。'
      : '本轮已进入最终收口轮次，工具调用已关闭。';
  return `${cause}严禁再输出任何工具调用协议标签（如 <｜DSML｜...>、<｜tool▁call▁begin｜>、<function_calls>、<invoke>）、伪调用 JSON 或未渲染的原始 HTML/JS 代码；请直接基于已有上下文，用清晰自然的语言给出完整可读的回答。`;
}

export type DoomLoopConfig = Readonly<{
  maxIdenticalCalls?: number;
  maxConsecutiveToolErrors?: number;
  maxOpensPerHandle?: number;
  maxSameOpenRepeat?: number;
  maxTripsBeforeWrapUp?: number;
}>;

export type DoomLoopState = {
  lastSignature: string;
  lastRound: number;
  consecutiveIdentical: number;
  signatureRounds: Record<string, number>;
  consecutiveErrorTool: string;
  consecutiveToolErrors: number;
  tripCount?: number;
  handleOpens?: Record<string, number>;
  openSignatures?: Record<string, number>;
};

export function createDoomLoopState(): DoomLoopState {
  return {
    lastSignature: '', lastRound: -1, consecutiveIdentical: 0,
    signatureRounds: {}, consecutiveErrorTool: '', consecutiveToolErrors: 0,
    tripCount: 0, handleOpens: {}, openSignatures: {},
  };
}

export type DoomLoopCheck = Readonly<{
  tripped: boolean;
  reason?: string;
  count: number;
  tripCount?: number;
  disableTools?: boolean;
}>;

/**
 * Evaluate whether the model is trapped in a doom loop across rounds
 * (including `open_tool_result` repeated-offset / per-handle cap, identical calls, or consecutive errors).
 * `'pending'` records call signatures/paging before execution; `'ok'`/`'error'` after execution update only
 * the consecutive-error streak.
 */
export function checkAndRecordDoomLoop(
  state: DoomLoopState,
  round: number,
  tool: string,
  args: Record<string, unknown>,
  outcome: 'pending' | 'ok' | 'error',
  config?: DoomLoopConfig,
): DoomLoopCheck {
  const maxTrips = config?.maxTripsBeforeWrapUp ?? 2;
  const trip = (count: number, reason: string): DoomLoopCheck => {
    const nextTrips = (state.tripCount ?? 0) + 1;
    state.tripCount = nextTrips;
    return { tripped: true, count, reason, tripCount: nextTrips, disableTools: nextTrips >= maxTrips };
  };

  if (tool === 'open_tool_result' && outcome === 'pending') {
    const handle = typeof args.handle === 'string' ? args.handle.trim() : '';
    const start = typeof args.start === 'number' && Number.isSafeInteger(args.start) ? args.start : 0;
    const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
    const handleOpens = (state.handleOpens ??= {});
    const openSignatures = (state.openSignatures ??= {});
    const openKey = `${handle}:${start}:${query}`;
    const sameOpen = (openSignatures[openKey] = (openSignatures[openKey] ?? 0) + 1);
    const totalForHandle = handle ? (handleOpens[handle] = (handleOpens[handle] ?? 0) + 1) : sameOpen;
    const maxSame = config?.maxSameOpenRepeat ?? 2;
    const maxPerHandle = config?.maxOpensPerHandle ?? 4;
    if (sameOpen >= maxSame) {
      return trip(sameOpen, `工具 open_tool_result 对同一位置 (${handle}@${start}) 重复读取 ${sameOpen} 次，触发防死循环熔断；请使用 query 关键词定位或基于已有内容直接收口。`);
    }
    if (handle && totalForHandle > maxPerHandle) {
      return trip(totalForHandle, `工具 open_tool_result 对句柄 ${handle} 已达单句柄读取上限（${maxPerHandle} 次），触发翻页熔断；请停止翻页并直接回答。`);
    }
    return { tripped: false, count: totalForHandle, tripCount: state.tripCount ?? 0 };
  }

  const maxIdentical = config?.maxIdenticalCalls ?? 3;
  const maxErrors = config?.maxConsecutiveToolErrors ?? 4;
  if (outcome !== 'pending') {
    state.consecutiveToolErrors = outcome === 'error' ? (tool === state.consecutiveErrorTool ? state.consecutiveToolErrors + 1 : 1) : 0;
    state.consecutiveErrorTool = outcome === 'error' ? tool : '';
    if (outcome === 'error' && state.consecutiveToolErrors >= maxErrors) {
      return trip(state.consecutiveToolErrors, `工具 ${tool} 连续失败 ${state.consecutiveToolErrors} 次，触发防死循环熔断；请停止重复调用并说明当前阻塞。`);
    }
    return { tripped: false, count: state.consecutiveToolErrors, tripCount: state.tripCount ?? 0 };
  }

  const sig = `${tool}:${canonicalJson(args).slice(0, 400)}`;
  const sameRoundRepeat = sig === state.lastSignature && round === state.lastRound;
  if (!sameRoundRepeat) {
    state.consecutiveIdentical = sig === state.lastSignature ? state.consecutiveIdentical + 1 : 1;
    state.lastSignature = sig;
    state.lastRound = round;
    state.signatureRounds[sig] = (state.signatureRounds[sig] ?? 0) + 1;
  }
  const totalRounds = state.signatureRounds[sig] ?? 1;

  if (state.consecutiveIdentical >= maxIdentical || totalRounds >= maxIdentical + 1) {
    const count = Math.max(state.consecutiveIdentical, totalRounds);
    return trip(count, `工具 ${tool} 已以相同参数跨 ${count} 轮重复调用，触发防死循环熔断；请换用其他参数、工具或基于已有信息直接收口。`);
  }
  return { tripped: false, count: totalRounds, tripCount: state.tripCount ?? 0 };
}

export function splitsUtf16Surrogate(text: string, offset: number): boolean {
  if (offset <= 0 || offset >= text.length) return false;
  const left = text.charCodeAt(offset - 1), right = text.charCodeAt(offset);
  return left >= 0xd800 && left <= 0xdbff && right >= 0xdc00 && right <= 0xdfff;
}

export type ArchivedRangeMatch = Readonly<{ line: number; offset: number; text: string }>;

export type OpenArchivedRangeResult =
  | { readonly ok: false; readonly field: 'start' | 'length' | 'query'; readonly message: string }
  | {
      readonly ok: true;
      readonly handle: string;
      readonly start: number;
      readonly end: number;
      readonly totalChars: number;
      readonly truncated: boolean;
      readonly text: string;
      readonly matchedLines?: readonly ArchivedRangeMatch[];
    };

export function openArchivedTextRange(
  handle: string,
  value: string,
  args: Record<string, unknown>,
): OpenArchivedRangeResult {
  const rawLength = args.length ?? 4000;
  if (typeof rawLength !== 'number' || !Number.isSafeInteger(rawLength) || rawLength < 1 || rawLength > 8000) {
    return { ok: false, field: 'length', message: 'length 必须是 1 到 8000 之间的整数。' };
  }
  const rawQuery = args.query;
  if (rawQuery !== undefined && (typeof rawQuery !== 'string' || !rawQuery.trim() || rawQuery.length > 200)) {
    return { ok: false, field: 'query', message: 'query 必须是非空字符串且不超过 200 字符。' };
  }
  const query = typeof rawQuery === 'string' ? rawQuery.trim() : '';
  let matchedLines: ArchivedRangeMatch[] | undefined;
  let defaultStart = 0;
  if (query) {
    const needle = query.toLowerCase();
    const lines = value.split('\n');
    const hits: ArchivedRangeMatch[] = [];
    let offset = 0;
    for (let i = 0; i < lines.length && hits.length < 12; i += 1) {
      const lineText = lines[i]!;
      const idx = lineText.toLowerCase().indexOf(needle);
      if (idx !== -1) {
        const hitOffset = offset + idx;
        if (hits.length === 0) defaultStart = Math.max(0, hitOffset - 120);
        const winStart = Math.max(0, idx - 80);
        const snippet = lineText.slice(winStart, winStart + 240);
        hits.push({ line: i + 1, offset: hitOffset, text: snippet });
      }
      offset += lineText.length + 1;
    }
    matchedLines = hits;
  }
  if (splitsUtf16Surrogate(value, defaultStart)) defaultStart += 1;
  const start = args.start ?? defaultStart;
  if (typeof start !== 'number' || !Number.isSafeInteger(start) || start < 0 || start > value.length || splitsUtf16Surrogate(value, start)) {
    return { ok: false, field: 'start', message: '请使用返回的下一段位置。' };
  }
  let end = Math.min(start + rawLength, value.length);
  if (splitsUtf16Surrogate(value, end)) end -= 1;
  return {
    ok: true,
    handle,
    start,
    end,
    totalChars: value.length,
    truncated: end < value.length,
    text: value.slice(start, end),
    ...(matchedLines ? { matchedLines } : {}),
  };
}

export type ArchivedHandleSnapshot = Readonly<{
  step: number;
  value: string;
  mediaType?: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
}>;

export type CompactionCheckpoint = Readonly<{
  /** Number of non-system messages folded into `summary`. */
  compactedCount: number;
  /** Structured summary text injected once right after system prompts. */
  summary: string;
  /** Round at which this checkpoint was committed. */
  committedAtRound: number;
  /** Whether an LLM compactor or deterministic fallback generated the summary. */
  strategy: 'llm' | 'deterministic';
}>;

export type CompactionMessageLike = Readonly<{
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | readonly unknown[] | null;
  name?: string;
  tool_calls?: readonly unknown[];
}>;

const ULID_OR_HANDLE_RE = /\b[0-9A-HJKMNP-TV-Z]{26}\b|@(?:res|calc)_[a-z0-9_]+/g;

function extractText(content: CompactionMessageLike['content']): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map(p => (isPlainRecord(p) && typeof p.text === 'string' ? p.text : ''))
    .filter(Boolean)
    .join(' ');
}

const excerpt = (text: string, maxChars: number): string => {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length <= maxChars ? clean : `${clean.slice(0, maxChars - 1)}…`;
};

/**
 * Deterministic structured compaction summary preserving goals, verified IDs/handles,
 * tool execution history, unresolved errors, and key turns (used as fallback when no LLM compactor is provided).
 */
export function buildDeterministicCompactionSummary(
  messages: readonly CompactionMessageLike[],
  maxChars = 2_400,
): string {
  const goals: string[] = [];
  const decisions: string[] = [];
  const toolsUsed = new Set<string>();
  const errors: string[] = [];
  const ids = new Set<string>();

  for (const msg of messages) {
    const text = extractText(msg.content);
    for (const match of text.match(ULID_OR_HANDLE_RE) ?? []) {
      if (ids.size < 16) ids.add(match);
    }
    if (msg.role === 'user' && text.trim()) {
      if (goals.length < 4) goals.push(excerpt(text, 140));
    } else if (msg.role === 'assistant') {
      if (Array.isArray(msg.tool_calls)) {
        for (const call of msg.tool_calls) {
          const fn = isPlainRecord(call) && isPlainRecord(call.function) ? call.function.name : undefined;
          if (typeof fn === 'string' && fn) toolsUsed.add(fn);
        }
      }
      if (text.trim() && decisions.length < 5) decisions.push(excerpt(text, 140));
    } else if (msg.role === 'tool') {
      if (msg.name) toolsUsed.add(msg.name);
      if (/"ok"\s*:\s*false|"error"\s*:/.test(text) && errors.length < 4) {
        errors.push(`${msg.name ?? 'tool'}: ${excerpt(text, 120)}`);
      }
    }
  }

  const lines: string[] = ['[上下文自动压缩摘要 · 已提交结构化检查点]'];
  if (goals.length) lines.push('目标与提问：', ...goals.map(g => `- ${g}`));
  if (ids.size) lines.push(`已触达记录与句柄：${[...ids].join(', ')}`);
  if (toolsUsed.size) lines.push(`已调用工具：${[...toolsUsed].join(', ')}`);
  if (decisions.length) lines.push('关键回复与结论：', ...decisions.map(d => `- ${d}`));
  if (errors.length) lines.push('历史未决/工具报错：', ...errors.map(e => `- ${e}`));
  const joined = lines.join('\n');
  return joined.length <= maxChars ? joined : `${joined.slice(0, maxChars - 1)}…`;
}

export type ToolCallTelemetry = Readonly<{
  id: string;
  name: string;
  durationMs: number;
  status: 'done' | 'error';
  errorCode?: string;
}>;

export type AgentRoundTelemetry = Readonly<{
  round: number;
  startedAtMs: number;
  durationMs: number;
  ttftMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  cacheHitRate?: number;
  compacted?: boolean;
  prunedTools?: number;
  activatedSkills?: readonly string[];
  toolCalls: readonly ToolCallTelemetry[];
}>;

export type SubagentBudget = Readonly<{
  maxRounds?: number;
  toolCallBudget?: number;
  maxTokens?: number;
  timeoutMs?: number;
}>;

export type SteeringKind = 'steer' | 'follow_up';
export type SteeringEntry = Readonly<{ id: string; text: string; kind: SteeringKind; createdAt: number }>;
export type SteeringChannel = {
  pollSteer(): Promise<readonly SteeringEntry[]>;
  pollFollowUp(): Promise<readonly SteeringEntry[]>;
};
export type SteeringAdapter = {
  enqueue?(turnId: string, entry: SteeringEntry): Promise<void> | void;
  poll?(turnId: string, kind: SteeringKind): Promise<readonly SteeringEntry[]>;
};

export type StreamEventSink = {
  readonly onModel?: (model: string) => void | Promise<void>;
  readonly onProgress?: (progress: { readonly phase: 'thinking' | 'reading' | 'checking' | 'replying'; readonly message?: string }) => void | Promise<void>;
  readonly onThinking?: (delta: string) => void | Promise<void>;
  readonly onTextDelta?: (delta: string) => void | Promise<void>;
  readonly onToolStart?: (info: { readonly id: string; readonly name: string; readonly label: string; readonly summary?: string }) => void | Promise<void>;
  readonly onToolCallDelta?: (info: { readonly id: string; readonly name: string; readonly arguments: string }) => void | Promise<void>;
  readonly onToolEnd?: (info: {
    readonly id: string; readonly name: string; readonly label: string; readonly summary?: string;
    readonly status: 'done' | 'error'; readonly durationMs: number;
  }) => void | Promise<void>;
  readonly onRetry?: (info: { readonly attempt: number; readonly maxRetries: number; readonly delayMs: number; readonly reason: string }) => void | Promise<void>;
};
