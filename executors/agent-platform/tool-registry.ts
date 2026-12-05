import { createHash } from 'node:crypto';
import type { FunctionCall } from '@mangekyo/executor-llm-transport';
import { extractJsonObject } from './json-repair.ts';
import { isRecord, safeSlice } from './sanitize-kit.ts';

export type ToolAccess = 'read' | 'serial' | readonly string[];

export type EffectLedgerRequest = {
  readonly index: number;
  readonly provider: string;
  readonly model: string;
  readonly requestDigest: string;
  readonly metadata?: Record<string, unknown>;
};

export type EffectLedgerPort = {
  runEffect(
    request: EffectLedgerRequest,
    invoke: (clientRequestId: string, dispatch?: <T>(send: () => Promise<T>) => Promise<T>) => Promise<string>,
  ): Promise<string>;
};

export type ToolImage = {
  readonly mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
  readonly data: string;
};

export type ToolContext = {
  readonly round: number;
  readonly step: number;
  readonly callId: string;
  readonly priorRead: Promise<unknown>;
  readonly signal?: AbortSignal;
  readonly effectLedger?: EffectLedgerPort;
  readonly archive: ToolResultArchive;
};

export type ToolExecutionOutput = {
  readonly content: string;
  readonly preview?: string;
  readonly summary?: string;
  readonly image?: ToolImage;
  readonly delivery?: unknown;
  readonly isError?: boolean;
};

export type ToolSpec<TArgs = Record<string, unknown>> = {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  readonly access: 'read' | 'serial' | ((args: TArgs) => ToolAccess);
  readonly label: string;
  readonly discoverable?: boolean;
  readonly journaled?: boolean;
  readonly summarizeArgs?: (args: TArgs) => string | undefined;
  readonly summarizeResult?: (args: TArgs, output: string) => string | undefined;
  readonly recoveryTarget?: (args: TArgs) => string;
  readonly parseArgs?: (raw: Record<string, unknown>) => TArgs;
  readonly execute: (args: TArgs, ctx: ToolContext) => Promise<ToolExecutionOutput | string>;
};

export type ToolDefinition = {
  readonly type: 'function';
  readonly function: {
    readonly name: string;
    readonly description: string;
    readonly parameters: Record<string, unknown>;
  };
};

/** Execute a batch of tool calls with read-parallelism, disjoint write-key barriers, and provider-order output. */
export async function executeToolBatch<Call, Result>(
  calls: readonly Call[],
  options: {
    readonly access: (call: Call) => ToolAccess;
    readonly readLimit?: number;
    readonly legacyReadOrder?: boolean;
    readonly execute: (call: Call, index: number, priorRead?: Promise<unknown>) => Promise<Result>;
    readonly append: (call: Call, result: Result) => void;
  },
): Promise<void> {
  const access = calls.map(options.access);
  for (let start = 0; start < calls.length;) {
    let end = start + 1;
    const first = access[start]!;
    if (first === 'read') {
      const limit = Math.min(start + (options.readLimit ?? calls.length), calls.length);
      while (end < limit && access[end] === 'read') end++;
    } else if (typeof first !== 'string' && first.length) {
      while (end < calls.length && typeof access[end] !== 'string' && access[end]!.length) end++;
    }

    let priorRead: Promise<unknown> = Promise.resolve();
    const tails = new Map<string, Promise<Result>>();
    const settled = await Promise.allSettled(
      calls.slice(start, end).map(async (call, offset) => {
        const index = start + offset;
        if (first === 'read' && !(options.legacyReadOrder && end === start + 1)) {
          const previous = priorRead;
          const run = options.execute(call, index, previous);
          priorRead = options.legacyReadOrder
            ? run.then(async result => {
                await previous;
                return result;
              })
            : Promise.all([previous, run]);
          void priorRead.catch(() => {});
          return options.legacyReadOrder ? (priorRead as Promise<Result>) : run;
        }
        const keys = access[index]!;
        if (typeof keys === 'string' || !keys.length) return options.execute(call, index);
        const run = Promise.all(keys.map(key => tails.get(key))).then(() => options.execute(call, index));
        for (const key of keys) tails.set(key, run);
        return run;
      }),
    );
    if (!options.legacyReadOrder) {
      const failure = settled.find(result => result.status === 'rejected');
      if (failure) throw failure.reason;
    }
    for (const [offset, result] of settled.entries()) {
      if (result.status === 'rejected') throw result.reason;
      options.append(calls[start + offset]!, result.value);
    }
    start = end;
  }
}

export type ArchivedHandleEntry = {
  readonly step: number;
  readonly value: string;
  readonly mediaType?: ToolImage['mediaType'];
};

function splitsSurrogate(text: string, offset: number): boolean {
  if (offset <= 0 || offset >= text.length) return false;
  const left = text.charCodeAt(offset - 1);
  const right = text.charCodeAt(offset);
  return left >= 0xd800 && left <= 0xdbff && right >= 0xdc00 && right <= 0xdfff;
}

export type ToolResultArchive = ReturnType<typeof createToolResultArchive>;

export function createToolResultArchive() {
  const values = new Map<string, ArchivedHandleEntry>();

  function store(kind: 'res' | 'calc', step: number, value: string, mediaType?: ToolImage['mediaType']): string {
    const digest = createHash('sha256').update(value).digest('hex').slice(0, 16);
    const handle = `@${kind}_${step.toString(36)}_${digest}`;
    values.set(handle, { step, value, ...(mediaType ? { mediaType } : {}) });
    return handle;
  }

  function handle(ref: string): ArchivedHandleEntry | undefined {
    return values.get(ref);
  }

  function publish(tool: string, step: number, output: string, thresholdBytes = 8192): ToolExecutionOutput {
    const bytes = Buffer.byteLength(output);
    if (bytes <= thresholdBytes) return { content: output };
    const handleId = store(tool === 'run_calculation' || tool === 'python' ? 'calc' : 'res', step, output);
    let headEnd = Math.min(600, output.length);
    if (splitsSurrogate(output, headEnd)) headEnd--;
    let tailStart = Math.max(headEnd, output.length - 300);
    if (splitsSurrogate(output, tailStart)) tailStart++;
    const next = { tool: 'open_tool_result', args: { handle: handleId, start: headEnd } };
    const summary = { ok: true, archived: true, tool, handle: handleId, bytes, next };
    const content = JSON.stringify({
      ...summary,
      preview: { head: output.slice(0, headEnd), tail: output.slice(tailStart) },
    });
    return { content, preview: JSON.stringify(summary) };
  }

  function open(args: Record<string, unknown>): ToolExecutionOutput {
    const ref = typeof args.handle === 'string' ? args.handle : '';
    const entry = values.get(ref);
    if (!entry) {
      return {
        content: JSON.stringify({ ok: false, code: 'not_found', field: 'handle', message: '请使用本轮工具结果中提供的句柄。' }),
        isError: true,
      };
    }
    const { value } = entry;
    const start = args.start ?? 0;
    if (typeof start !== 'number' || !Number.isSafeInteger(start) || start < 0 || start > value.length || splitsSurrogate(value, start)) {
      return {
        content: JSON.stringify({ ok: false, code: 'invalid_args', field: 'start', message: '请使用返回的下一段位置。' }),
        isError: true,
      };
    }
    let end = Math.min(start + 2800, value.length);
    if (splitsSurrogate(value, end)) end--;
    const preview = JSON.stringify({ archived: true, handle: ref, start });
    return {
      content: JSON.stringify({
        handle: ref,
        start,
        text: value.slice(start, end),
        ...(end < value.length ? { next: { tool: 'open_tool_result', args: { handle: ref, start: end } } } : {}),
      }),
      preview,
      delivery: { step: entry.step, output: value, start, end },
    };
  }

  return { store, handle, publish, open };
}

export const openToolResultSpec: ToolSpec<{ handle: string; start?: number }> = {
  name: 'open_tool_result',
  description: '按本轮句柄读取工具原始结果的一段。',
  parameters: {
    type: 'object',
    properties: { handle: { type: 'string' }, start: { type: 'integer', minimum: 0 } },
    required: ['handle'],
    additionalProperties: false,
  },
  access: 'read',
  label: '展开工具结果',
  summarizeArgs: args => (typeof args.handle === 'string' ? args.handle : undefined),
  recoveryTarget: args => (typeof args.handle === 'string' ? args.handle : ''),
  async execute(args, ctx) {
    return ctx.archive.open(args);
  },
};

export type EmbedToolTexts = (
  texts: readonly string[],
  inputType: 'query' | 'document',
) => Promise<readonly (readonly number[] | undefined)[] | null>;

const maximumQuery = 500;
const maximumMatches = 3;
const minSemanticScore = 0.28;
const rrfK = 60;
const maxVectorCache = 512;
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
const normalize = (text: string) => text.normalize('NFKC').toLowerCase();
const hasHan = /\p{Script=Han}/u;
const wireName = /^mcp_[a-z0-9_-]*_[a-f0-9]{12}$/;

const SYNONYM_GROUPS: readonly (readonly string[])[] = [
  ['搜索', '检索', '联网', '网页', '查找', 'search', 'web', 'exa', 'internet', 'lookup'],
  ['笔记', '文档', '页面', 'external', 'page', 'doc', 'docs', 'note', 'notes'],
  ['计算', '验算', '代码', '程序', 'python', 'calc', 'calculation', 'math', 'code', 'compute'],
  ['记忆', '偏好', '记住', 'memory', 'belief', 'preference', 'remember'],
  ['教材', '讲义', '课本', 'textbook', 'page', 'lesson'],
  ['题目', '出题', '练习', '试卷', 'question', 'paper', 'quiz', 'exercise'],
  ['图谱', '概念', '关系', '知识边', 'graph', 'concept', 'edge', 'relation'],
  ['日程', '考试', '计划', '日历', 'schedule', 'exam', 'plan', 'calendar'],
];

const SYNONYM_MAP = new Map<string, Set<string>>();
const HAN_SYNONYMS: string[] = [];
for (const group of SYNONYM_GROUPS) {
  for (const raw of group) {
    const key = normalize(raw);
    const peers = SYNONYM_MAP.get(key) ?? new Set<string>();
    SYNONYM_MAP.set(key, peers);
    for (const peer of group) {
      const p = normalize(peer);
      if (p !== key) peers.add(p);
    }
    if (hasHan.test(key)) HAN_SYNONYMS.push(key);
  }
}

const vectorCache = new Map<string, readonly number[]>();
function rememberVector(key: string, vector: readonly number[]): void {
  if (vectorCache.size >= maxVectorCache && !vectorCache.has(key)) {
    const oldest = vectorCache.keys().next().value;
    if (oldest !== undefined) vectorCache.delete(oldest);
  }
  vectorCache.set(key, vector);
}

const words = (text: string) => new Set(
  Array.from(segmenter.segment(normalize(text.replace(/([a-z0-9])([A-Z])/g, '$1 $2')).replace(/[^\p{L}\p{N}]+/gu, ' ')))
    .filter(({ isWordLike, segment }) => isWordLike && segment.length >= 2)
    .map(({ segment }) => segment),
);

const paramKeys = (schema: unknown): string => {
  const props = schema && typeof schema === 'object' ? (schema as { properties?: Record<string, unknown> }).properties : undefined;
  return props && typeof props === 'object' ? Object.keys(props).join(' ') : '';
};

function expandTerms(exactQuery: string, rawQuery: string): Map<string, number> {
  const weights = new Map<string, number>();
  for (const term of [...(exactQuery.match(/\p{Script=Han}{2,}/gu) ?? []), ...words(rawQuery)]) {
    weights.set(term, 1);
  }
  for (const term of [...weights.keys()]) {
    for (const peer of SYNONYM_MAP.get(term) ?? []) {
      if (!weights.has(peer)) weights.set(peer, 0.65);
    }
  }
  for (const han of HAN_SYNONYMS) {
    if (!exactQuery.includes(han)) continue;
    if (!weights.has(han)) weights.set(han, 0.9);
    for (const peer of SYNONYM_MAP.get(han) ?? []) {
      if (!weights.has(peer)) weights.set(peer, 0.65);
    }
  }
  return weights;
}

function cosine(a: readonly number[], b: readonly number[]): number {
  if (!a.length || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]!;
    const y = b[i]!;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  return normA > 0 && normB > 0 ? dot / Math.sqrt(normA * normB) : 0;
}

export type McpServerRef = {
  readonly id: string;
  readonly url: string;
  readonly token?: string;
  readonly allowedTools: readonly string[];
};

export type McpToolSchema = {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
};

export type McpPort = {
  discoverTools(server: McpServerRef): Promise<readonly McpToolSchema[]>;
  callTool(server: McpServerRef, toolName: string, args: Record<string, unknown>): Promise<unknown>;
  hasStatefulSession?(server: McpServerRef): boolean;
};

export function createMcpToolSpecs(
  port: McpPort,
  toolsByServer: readonly { readonly server: McpServerRef; readonly tools: readonly McpToolSchema[] }[],
  options?: { readonly model?: string; readonly discoverable?: boolean },
): ToolSpec[] {
  const specs: ToolSpec[] = [];
  let catalogBytes = 0;
  for (const { server, tools } of toolsByServer) {
    for (const tool of tools) {
      if (!server.allowedTools.includes(tool.name)) continue;
      catalogBytes += Buffer.byteLength(JSON.stringify(tool));
      if (specs.length >= 96 || catalogBytes > 256 * 1024) break;
      const suffix = createHash('sha256').update(JSON.stringify([server.id, tool.name])).digest('hex').slice(0, 12);
      const wire = 'mcp_' + tool.name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 45) + '_' + suffix;
      specs.push({
        name: wire,
        description: tool.description,
        parameters: tool.inputSchema,
        access: 'serial',
        label: `MCP · ${server.id} / ${tool.name}`,
        discoverable: options?.discoverable ?? true,
        summarizeResult: (_args, output) => `MCP · ${server.id} / ${tool.name}\n${safeSlice(output, 600)}`,
        async execute(args, ctx) {
          const runInvoke = () => port.callTool(server, tool.name, args);
          let value: unknown;
          if (ctx.effectLedger) {
            const digest = createHash('sha256').update(JSON.stringify({ wire, args, round: ctx.round })).digest('hex');
            const raw = await ctx.effectLedger.runEffect(
              { index: ctx.step, provider: `tool:mcp:${server.id}`, model: options?.model ?? 'mcp', requestDigest: digest },
              async () => JSON.stringify(await runInvoke()),
            );
            value = JSON.parse(raw);
          } else {
            value = await runInvoke();
          }
          const content = typeof value === 'string' ? value : JSON.stringify(value ?? '');
          return { content };
        },
      });
    }
  }
  return specs;
}

export const callDiscoveredToolName = 'call_discovered_tool';

/**
 * Invoke a discoverable tool through the frozen-tools proxy channel (MAN-30).
 * The runner verifies activation using its per-turn discovery ledger.
 */
export async function invokeDiscoveredTool(
  registry: ToolRegistry,
  targetName: unknown,
  targetArgs: unknown,
  ctx: ToolContext,
): Promise<ToolExecutionOutput> {
  if (typeof targetName !== 'string' || !targetName.trim()) {
    return { content: JSON.stringify({ ok: false, code: 'invalid_args', field: 'tool', message: '请传要调用的工具名。' }), isError: true };
  }
  if (targetName === callDiscoveredToolName || targetName === 'find_tools' || targetName === 'open_tool_result') {
    return { content: JSON.stringify({ ok: false, code: 'invalid_args', field: 'tool', message: '该工具不支持代理调用。' }), isError: true };
  }
  const spec = registry.get(targetName);
  if (!spec) {
    return { content: JSON.stringify({ ok: false, code: 'not_found', field: 'tool', message: `没有名为 ${targetName} 的工具，请用 find_tools 查询准确名称。` }), isError: true };
  }
  if (!spec.discoverable) {
    return { content: JSON.stringify({ ok: false, code: 'invalid_args', field: 'tool', message: `工具 ${targetName} 是本轮常驻工具，请直接调用。` }), isError: true };
  }
  const args = targetArgs && typeof targetArgs === 'object' && !Array.isArray(targetArgs)
    ? targetArgs as Record<string, unknown>
    : targetArgs === undefined ? {} : null;
  if (args === null) {
    return { content: JSON.stringify({ ok: false, code: 'invalid_args', field: 'arguments', message: 'arguments 必须是 JSON 对象。' }), isError: true };
  }
  const typedArgs = spec.parseArgs ? spec.parseArgs(args) : args;
  const rawOut = await spec.execute(typedArgs, ctx);
  return typeof rawOut === 'string' ? { content: rawOut } : rawOut;
}

function createCallDiscoveredToolSpec(): ToolSpec {
  return {
    name: callDiscoveredToolName,
    description: '调用经 find_tools 在本轮发现并授权的工具。传入准确工具名与其参数对象。',
    parameters: {
      type: 'object',
      properties: {
        tool: { type: 'string', minLength: 1, maxLength: 200, description: 'find_tools 返回的工具名' },
        arguments: { type: 'object', description: '按 find_tools 返回的参数定义填写的 JSON 对象' },
      },
      required: ['tool'],
      additionalProperties: false,
    },
    access: 'serial',
    journaled: false,
    label: '调用已发现工具',
    async execute() { throw new Error('代理工具必须通过本轮发现与授权入口调用。'); },
  };
}

export class ToolRegistry {
  private readonly specs = new Map<string, ToolSpec<any>>();
  private readonly embedTexts: EmbedToolTexts | undefined;
  private readonly includeFindTools: boolean;
  private readonly includeOpenResult: boolean;
  private readonly residentHints: Readonly<Record<string, readonly string[]>> | undefined;
  private readonly maxEmptyFindTools: number | undefined;
  private readonly freezeDiscoveredTools: boolean;
  private emptyFindToolsCount = 0;

  constructor(options?: {
    readonly specs?: readonly ToolSpec<any>[];
    readonly embedTexts?: EmbedToolTexts;
    readonly includeFindTools?: boolean;
    readonly includeOpenResult?: boolean;
    readonly residentHints?: Readonly<Record<string, readonly string[]>>;
    readonly maxEmptyFindTools?: number;
    readonly freezeDiscoveredTools?: boolean;
  }) {
    this.embedTexts = options?.embedTexts;
    this.includeFindTools = options?.includeFindTools ?? true;
    this.includeOpenResult = options?.includeOpenResult ?? true;
    this.residentHints = options?.residentHints;
    this.maxEmptyFindTools = options?.maxEmptyFindTools;
    this.freezeDiscoveredTools = options?.freezeDiscoveredTools === true;
    if (options?.specs) {
      for (const spec of options.specs) this.register(spec);
    }
    if (this.includeOpenResult && !this.specs.has(openToolResultSpec.name)) {
      this.register(openToolResultSpec);
    }
    if (!this.specs.has(callDiscoveredToolName)) {
      this.register(createCallDiscoveredToolSpec());
    }
  }

  register<TArgs>(spec: ToolSpec<TArgs>): this {
    this.specs.set(spec.name, spec);
    return this;
  }

  get(name: string): ToolSpec<any> | undefined {
    return this.specs.get(name);
  }

  has(name: string): boolean {
    return this.specs.has(name);
  }

  accessFor(name: string, rawArgs: Record<string, unknown>): ToolAccess {
    const spec = this.specs.get(name);
    if (!spec) return 'serial';
    if (typeof spec.access === 'function') return spec.access(rawArgs);
    return spec.access;
  }

  discoverableSpecs(): ToolSpec<any>[] {
    return [...this.specs.values()].filter(s => s.discoverable === true);
  }

  /**
   * Frozen wire tool list (MAN-30): resident tools plus the fixed discovery
   * pair (`find_tools` + `call_discovered_tool`), name-sorted for deterministic
   * serialization. Discoverable tools NEVER enter this list — find_tools
   * returns their schemas inside the tool result and the proxy invokes them —
   * so `tools[]` bytes stay constant across rounds and cache breakpoints hold.
   * The legacy `activatedNames` parameter is accepted but intentionally unused.
   */
  definitions(activatedNames: ReadonlySet<string> = new Set()): ToolDefinition[] {
    const defs: ToolDefinition[] = [];
    const hasDiscoverable = this.discoverableSpecs().length > 0;
    for (const spec of this.specs.values()) {
      if (spec.discoverable && (this.freezeDiscoveredTools || !activatedNames.has(spec.name))) continue;
      if (spec.name === callDiscoveredToolName && (!this.freezeDiscoveredTools || !hasDiscoverable)) continue;
      defs.push({
        type: 'function',
        function: { name: spec.name, description: spec.description, parameters: spec.parameters },
      });
    }
    if (this.freezeDiscoveredTools && hasDiscoverable && this.includeFindTools && !this.specs.has('find_tools')) {
      defs.push({
        type: 'function',
        function: {
          name: 'find_tools',
          description: '按任务关键词或准确名称查找本轮已授权的按需工具。匹配工具的参数定义在结果中返回，之后用 call_discovered_tool 传入工具名与参数对象调用。',
          parameters: {
            type: 'object',
            properties: { query: { type: 'string', minLength: 1, maxLength: maximumQuery } },
            required: ['query'],
            additionalProperties: false,
          },
        },
      });
    }
    return defs;
  }

  async findTools(query: unknown): Promise<{
    readonly matchedNames: readonly string[];
    readonly content: string;
    readonly summary: string;
  }> {
    if (typeof query !== 'string' || query.length > maximumQuery || !query.trim()) {
      return {
        matchedNames: [],
        content: JSON.stringify({
          ok: false,
          code: 'invalid_args',
          field: 'query',
          message: '查询需填写任务关键词或准确工具名，最多 500 个字符。',
        }),
        summary: '查找工具 · 参数错误',
      };
    }

    const trimmed = query.trim();
    const resident = [...this.specs.values()].filter(s => s.discoverable !== true);
    const exactResident = resident.find(s => s.name === trimmed);
    if (exactResident) {
      this.emptyFindToolsCount = 0;
      return {
        matchedNames: [],
        content: JSON.stringify({ ok: true, data: { tool: exactResident.name, available: true, parameters: exactResident.parameters } }),
        summary: '查找工具',
      };
    }
    const lowerQuery = trimmed.toLowerCase();
    const looseResident = this.residentHints
      ? resident.find(s => this.residentHints![s.name]?.some(h => lowerQuery.includes(h.toLowerCase())))
      : undefined;

    const candidates = this.discoverableSpecs();
    const catalog = candidates.map(spec => {
      const declarationVersion = createHash('sha256')
        .update(JSON.stringify({ name: spec.name, description: spec.description, parameters: spec.parameters }))
        .digest('hex');
      const nameWords = words(spec.name);
      const paramWords = words(paramKeys(spec.parameters));
      const descriptionWords = words(spec.description);
      const allWords = new Set([...nameWords, ...paramWords, ...descriptionWords]);
      const pKeys = paramKeys(spec.parameters);
      return {
        spec,
        declarationVersion,
        schemaRef: `local:${spec.name}@${declarationVersion}`,
        originalName: normalize(spec.name),
        nameWords,
        paramWords,
        descriptionWords,
        descriptionText: normalize(spec.description),
        allWords,
        docLen: Math.max(1, allWords.size),
        embedText: `${spec.name}: ${spec.description}${pKeys ? ' [' + pKeys + ']' : ''}`,
      };
    });

    const df = new Map<string, number>();
    let totalDocLen = 0;
    for (const entry of catalog) {
      totalDocLen += entry.docLen;
      for (const word of entry.allWords) df.set(word, (df.get(word) ?? 0) + 1);
    }
    const docCount = Math.max(1, catalog.length);
    const avgDl = totalDocLen / docCount || 1;
    const idf = (term: string) => Math.log(1 + (docCount - (df.get(term) ?? 0) + 0.5) / ((df.get(term) ?? 0) + 0.5));

    const exactQuery = normalize(query.trim());
    const exactWireName = wireName.test(exactQuery);
    const weighted = exactWireName ? new Map<string, number>() : expandTerms(exactQuery, query);
    type Entry = (typeof catalog)[number];
    type Scored = { entry: Entry; exact: boolean; name: string[]; description: string[]; score: number; semScore: number };
    const byName = (a: Entry, b: Entry) => (a.spec.name < b.spec.name ? -1 : a.spec.name > b.spec.name ? 1 : 0);

    const ranked: Scored[] = catalog.map(entry => {
      const exact = exactQuery === entry.originalName;
      const name: string[] = [];
      const description: string[] = [];
      let score = 0;
      if (!exactWireName) {
        const norm = 0.5 + 0.5 * (entry.docLen / avgDl);
        for (const [term, qWeight] of weighted) {
          const inName = entry.nameWords.has(term);
          const inParam = entry.paramWords.has(term);
          const inDesc = entry.descriptionWords.has(term) || (hasHan.test(term) && entry.descriptionText.includes(term));
          const tf = (inName ? 3 : 0) + (inParam ? 1.5 : 0) + (inDesc ? 1 : 0);
          if (tf <= 0) continue;
          (inName ? name : description).push(term);
          score += qWeight * idf(term) * ((tf * 2.2) / (tf + 1.2 * norm));
        }
      }
      return { entry, exact, name, description, score, semScore: 0 };
    });

    const hasExact = ranked.some(m => m.exact);
    const lexRanked = ranked
      .filter(m => (hasExact ? m.exact : m.score > 0))
      .sort((a, b) => b.score - a.score || byName(a.entry, b.entry));

    let finalMatches = lexRanked;
    if (!hasExact && this.embedTexts && catalog.length) {
      try {
        const missing = catalog.filter(e => !vectorCache.has(e.declarationVersion));
        if (missing.length) {
          const vecs = await this.embedTexts(missing.map(e => e.embedText), 'document');
          vecs?.forEach((vec, i) => {
            if (vec?.length) rememberVector(missing[i]!.declarationVersion, vec);
          });
        }
        const qVec = (await this.embedTexts([query.trim()], 'query'))?.[0];
        if (qVec?.length) {
          for (const item of ranked) {
            const docVec = vectorCache.get(item.entry.declarationVersion);
            item.semScore = docVec ? cosine(qVec, docVec) : 0;
          }
          const semRanked = ranked
            .filter(m => m.semScore >= minSemanticScore)
            .sort((a, b) => b.semScore - a.semScore || byName(a.entry, b.entry));
          if (semRanked.length) {
            const lexRank = new Map(lexRanked.map((m, i) => [m.entry.schemaRef, i + 1]));
            const semRank = new Map(semRanked.map((m, i) => [m.entry.schemaRef, i + 1]));
            const rrf = (m: Scored) => {
              const lr = lexRank.get(m.entry.schemaRef);
              const sr = semRank.get(m.entry.schemaRef);
              return (lr ? 1 / (rrfK + lr) : 0) + (sr ? 1 / (rrfK + sr) : 0);
            };
            finalMatches = ranked
              .filter(m => lexRank.has(m.entry.schemaRef) || semRank.has(m.entry.schemaRef))
              .sort((a, b) => rrf(b) - rrf(a) || b.score - a.score || b.semScore - a.semScore || byName(a.entry, b.entry));
          }
        }
      } catch {
        finalMatches = lexRanked;
      }
    }

    const picked = finalMatches.slice(0, maximumMatches);
    if (picked.length === 0) {
      if (looseResident) {
        this.emptyFindToolsCount = 0;
        return {
          matchedNames: [],
          content: JSON.stringify({ ok: true, data: { tool: looseResident.name, available: true } }),
          summary: '查找工具',
        };
      }
      this.emptyFindToolsCount += 1;
      if (this.maxEmptyFindTools !== undefined && this.emptyFindToolsCount >= this.maxEmptyFindTools) {
        return {
          matchedNames: [],
          content: JSON.stringify({
            ok: false,
            code: 'limit_exceeded',
            message: '本轮工具查找已两次无匹配，请直接使用已开放的常驻工具答复。',
            next: { tool: 'find_tools', args: { query: 'save_belief' } },
          }),
          summary: '查找工具 · 已收敛',
        };
      }
    } else {
      this.emptyFindToolsCount = 0;
    }
    const items = picked.map(({ entry, exact, name, description }) => ({
      name: entry.spec.name,
      declarationVersion: entry.declarationVersion,
      schemaRef: entry.schemaRef,
      description: entry.spec.description,
      parameters: entry.spec.parameters,
      match: exact
        ? { by: 'name' as const }
        : name.length || description.length
          ? { by: 'keywords' as const, name: name.slice(0, 4), description: description.slice(0, 4) }
          : { by: 'semantic' as const },
    }));
    return {
      matchedNames: picked.map(p => p.entry.spec.name),
      content: JSON.stringify({
        items,
        message: items.length
          ? '匹配工具已获本轮授权。请用 call_discovered_tool 调用：tool 传返回的 name，arguments 按 parameters 定义填写。'
          : '本轮没有匹配的已授权工具。可换用更具体的任务词或准确工具名，也可用当前工具继续。',
      }),
      summary: `查找工具 · ${items.length ? `${items.length} 项匹配` : '无匹配'}`,
    };
  }
}

export function createRecoveryGuard(registry?: ToolRegistry) {
  const offered = new Map<string, string>();
  const state = new Map<string, 'offered' | 'recovering' | 'retry' | 'finished'>();
  const targetFor = (tool: string, args: Record<string, unknown>): string => {
    const custom = registry?.get(tool)?.recoveryTarget?.(args);
    if (custom !== undefined) return custom;
    const raw = args.ref ?? args.id ?? args.target ?? args.name ?? args.handle ?? args.query ?? '';
    return typeof raw === 'string' ? raw.trim().replace(/@\d+$/, '') : '';
  };

  return {
    async run<T extends { content: string; summary?: string }>(
      call: FunctionCall,
      invoke: () => Promise<T>,
    ): Promise<T> {
      const name = call.function.name;
      const parsedArgs = extractJsonObject(call.function.arguments) ?? {};
      const id = `${name}:${targetFor(name, parsedArgs)}`;
      const anyTarget = `${name}:`;
      const offeredKey = offered.has(id) ? id : id !== anyTarget && offered.has(anyTarget) ? anyTarget : id;
      const chain = offered.get(offeredKey);
      const current = state.get(id);
      const recovery = Boolean(chain && state.get(chain) === 'offered');
      const retry = !recovery && current === 'retry';
      if ((!recovery && chain && state.has(chain)) || (!recovery && !retry && current)) {
        return {
          content: JSON.stringify({
            ok: false,
            code: 'limit_exceeded',
            message: '本次恢复机会已用完，请说明仍缺少的依据。',
            recovery_exhausted: true,
          }),
          summary: '工具恢复已用完',
        } as T;
      }
      if (recovery && chain) state.set(chain, 'recovering');
      if (retry) state.set(id, 'finished');
      const result = await invoke();
      let payload: Record<string, unknown> | null = null;
      if (result.content.trim().startsWith('{')) {
        try {
          const parsed: unknown = JSON.parse(result.content);
          if (isRecord(parsed)) payload = parsed;
        } catch {
          // Non-JSON result
        }
      }
      if (payload?.ok === false && isRecord(payload.next) && typeof payload.next.tool === 'string') {
        const nextArgs = isRecord(payload.next.args) ? payload.next.args : {};
        const target = `${payload.next.tool}:${targetFor(payload.next.tool, nextArgs)}`;
        const root = recovery && chain ? chain : id;
        offered.set(target, root);
        state.set(root, recovery || retry ? 'finished' : 'offered');
      } else if (recovery && chain && chain !== id) {
        offered.delete(offeredKey);
        state.set(chain, 'retry');
      } else if (recovery || retry) {
        offered.delete(offeredKey);
        state.delete(id);
      }
      return result;
    },
  };
}
