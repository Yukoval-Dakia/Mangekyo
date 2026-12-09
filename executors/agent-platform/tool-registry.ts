import {
  openArchivedTextRange, splitsUtf16Surrogate, validateJsonSchemaArgs, type ArchivedHandleSnapshot,
} from '@mangekyo/contracts/agent-harness';
import { createToolError, type ToolErrorCode, type ToolNext } from '@mangekyo/contracts/tool-error';
import { isRecord, rrfFuse } from '@mangekyo/kernel';
import { cosineSimilarity, safeSlice, sha256Hex } from './sanitize-kit.ts';

export type ToolAccess = 'read' | 'serial' | readonly string[];
export type EffectLedgerRequest = {
  readonly index: number; readonly provider: string; readonly model: string;
  readonly requestDigest: string; readonly metadata?: Record<string, unknown>;
};
export type EffectLedgerPort = {
  runEffect(
    request: EffectLedgerRequest,
    invoke: (clientRequestId: string, dispatch?: <T>(send: () => Promise<T>) => Promise<T>) => Promise<string>,
  ): Promise<string>;
};
export type ToolImage = { readonly mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'; readonly data: string };
export type ToolContext = {
  readonly round: number; readonly step: number; readonly callId: string; readonly priorRead: Promise<unknown>;
  readonly signal?: AbortSignal; readonly effectLedger?: EffectLedgerPort; readonly archive: ToolResultArchive;
};
export type ToolExecutionOutput = {
  readonly content: string; readonly preview?: string; readonly summary?: string;
  readonly image?: ToolImage; readonly delivery?: unknown; readonly isError?: boolean;
};
export type ToolSpec<TArgs = Record<string, unknown>> = {
  readonly name: string; readonly description: string; readonly parameters: Record<string, unknown>;
  readonly access: 'read' | 'serial' | ((args: TArgs) => ToolAccess); readonly label: string;
  readonly discoverable?: boolean; readonly journaled?: boolean; readonly validateArgs?: boolean;
  readonly summarizeArgs?: (args: TArgs) => string | undefined;
  readonly summarizeResult?: (args: TArgs, output: string) => string | undefined;
  readonly recoveryTarget?: (args: TArgs) => string;
  readonly parseArgs?: (raw: Record<string, unknown>) => TArgs;
  readonly execute: (args: TArgs, ctx: ToolContext) => Promise<ToolExecutionOutput | string>;
};
export type ToolDefinition = {
  readonly type: 'function';
  readonly function: { readonly name: string; readonly description: string; readonly parameters: Record<string, unknown> };
};

/** Build a ToolSpec from its provider-facing definition so schema declarations have one owner. */
export function defineToolSpec<TArgs = Record<string, unknown>>(
  definition: ToolDefinition,
  behavior: Omit<ToolSpec<TArgs>, 'name' | 'description' | 'parameters'>,
): ToolSpec<TArgs> {
  return {
    name: definition.function.name, description: definition.function.description,
    parameters: definition.function.parameters, ...behavior,
    ...(behavior.parseArgs && behavior.validateArgs !== true ? { validateArgs: false } : {}),
  };
}

/** Project a ToolSpec into the provider tool definition; never declares a second schema. */
export function toolDefinition(spec: ToolSpec<any>): ToolDefinition {
  return { type: 'function', function: { name: spec.name, description: spec.description, parameters: spec.parameters } };
}

function toolErrorOut(
  code: ToolErrorCode, message: string, options?: { readonly field?: string; readonly next?: ToolNext },
): ToolExecutionOutput {
  return { content: JSON.stringify(createToolError(code, message, options)), isError: true };
}

/** Validate parsed tool arguments against a ToolSpec's JSON Schema declaration. */
export function validateToolSpecArgs(spec: ToolSpec<any>, args: Record<string, unknown>): ToolExecutionOutput | null {
  if (spec.validateArgs === false) return null;
  const check = validateJsonSchemaArgs(spec.parameters, args);
  if (check.ok) return null;
  return toolErrorOut('invalid_args', check.message, check.field ? { field: check.field } : undefined);
}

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
            ? run.then(async result => { await previous; return result; })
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

export type ArchivedHandleEntry = ArchivedHandleSnapshot;

export type ToolResultArchive = ReturnType<typeof createToolResultArchive>;

export function createToolResultArchive(initial?: Readonly<Record<string, ArchivedHandleEntry>>) {
  const values = new Map<string, ArchivedHandleEntry>(initial ? Object.entries(initial) : undefined);

  function store(kind: 'res' | 'calc', step: number, value: string, mediaType?: ToolImage['mediaType']): string {
    const handle = `@${kind}_${step.toString(36)}_${sha256Hex(value).slice(0, 16)}`;
    values.set(handle, { step, value, ...(mediaType ? { mediaType } : {}) });
    return handle;
  }
  const handle = (ref: string): ArchivedHandleEntry | undefined => values.get(ref);
  const snapshot = (): Record<string, ArchivedHandleEntry> => Object.fromEntries(values.entries());

  function publish(tool: string, step: number, output: string, thresholdBytes = 8192): ToolExecutionOutput {
    const bytes = Buffer.byteLength(output);
    if (bytes <= thresholdBytes) return { content: output };
    const handleId = store(tool === 'run_calculation' || tool === 'python' ? 'calc' : 'res', step, output);
    let headEnd = Math.min(600, output.length);
    if (splitsUtf16Surrogate(output, headEnd)) headEnd--;
    let tailStart = Math.max(headEnd, output.length - 300);
    if (splitsUtf16Surrogate(output, tailStart)) tailStart++;
    const next = { tool: 'open_tool_result', args: { handle: handleId, start: headEnd } };
    const summary = { ok: true, archived: true, tool, handle: handleId, bytes, totalChars: output.length, next };
    const content = JSON.stringify({ ...summary, preview: { head: output.slice(0, headEnd), tail: output.slice(tailStart) } });
    return { content, preview: JSON.stringify(summary) };
  }

  function open(args: Record<string, unknown>): ToolExecutionOutput {
    const ref = typeof args.handle === 'string' ? args.handle : '';
    const entry = values.get(ref);
    if (!entry) return toolErrorOut('not_found', '请使用本轮工具结果中提供的句柄。', { field: 'handle' });
    const range = openArchivedTextRange(ref, entry.value, args);
    if (!range.ok) return toolErrorOut('invalid_args', range.message, { field: range.field });
    const { start, end, totalChars, truncated, text, matchedLines } = range;
    const len = typeof args.length === 'number' ? args.length : 4000;
    return {
      content: JSON.stringify({
        handle: ref, start, end, totalChars, truncated, text,
        ...(matchedLines ? { matchedLines } : {}),
        ...(truncated ? { next: { tool: 'open_tool_result', args: { handle: ref, start: end, length: len } } } : {}),
      }),
      preview: JSON.stringify({ archived: true, handle: ref, start, end, totalChars, truncated }),
      delivery: { step: entry.step, output: entry.value, start, end },
    };
  }

  return { store, handle, snapshot, publish, open };
}

export const openToolResultSpec: ToolSpec = {
  name: 'open_tool_result',
  description: '按本轮句柄读取工具原始结果，支持 start、length（≤8000）或 query 关键词定位。',
  access: 'read', label: '展开工具结果',
  parameters: {
    type: 'object', required: ['handle'], additionalProperties: false,
    properties: {
      handle: { type: 'string' }, start: { type: 'integer', minimum: 0 },
      length: { type: 'integer', minimum: 1, maximum: 8000 }, query: { type: 'string', minLength: 1, maxLength: 200 },
    },
  },
  summarizeArgs: args => (typeof args.handle === 'string' ? args.handle : undefined),
  recoveryTarget: args => (typeof args.handle === 'string' ? args.handle : ''),
  execute: async (args, ctx) => ctx.archive.open(args),
};

export type EmbedToolTexts = (texts: readonly string[], inputType: 'query' | 'document') => Promise<readonly (readonly number[] | undefined)[] | null>;
const maximumQuery = 500, maximumMatches = 3, minSemanticScore = 0.28, rrfK = 60, maxVectorCache = 512;

export const findToolsSpec: ToolSpec = {
  name: 'find_tools',
  description: '按任务关键词或准确名称查找本轮已授权的按需工具。匹配工具的参数定义在结果中返回，之后用 call_discovered_tool 传入工具名与参数对象调用。',
  parameters: {
    type: 'object', required: ['query'], additionalProperties: false,
    properties: { query: { type: 'string', minLength: 1, maxLength: maximumQuery } },
  },
  access: 'read', journaled: false, label: '查找可用工具',
  execute: async () => '',
};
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
    let peers = SYNONYM_MAP.get(key);
    if (!peers) SYNONYM_MAP.set(key, (peers = new Set<string>()));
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

const paramKeys = (schema: unknown): string =>
  isRecord(schema) && isRecord(schema.properties) ? Object.keys(schema.properties).join(' ') : '';

function expandTerms(exactQuery: string, rawQuery: string): Map<string, number> {
  const weights = new Map<string, number>();
  for (const term of [...(exactQuery.match(/\p{Script=Han}{2,}/gu) ?? []), ...words(rawQuery)]) weights.set(term, 1);
  for (const term of [...weights.keys()]) {
    for (const peer of SYNONYM_MAP.get(term) ?? []) if (!weights.has(peer)) weights.set(peer, 0.65);
  }
  for (const han of HAN_SYNONYMS) {
    if (!exactQuery.includes(han)) continue;
    if (!weights.has(han)) weights.set(han, 0.9);
    for (const peer of SYNONYM_MAP.get(han) ?? []) if (!weights.has(peer)) weights.set(peer, 0.65);
  }
  return weights;
}

export type McpServerRef = { readonly id: string; readonly url: string; readonly token?: string; readonly allowedTools: readonly string[] };
export type McpToolSchema = { readonly name: string; readonly description: string; readonly inputSchema: Record<string, unknown> };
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
      const suffix = sha256Hex(JSON.stringify([server.id, tool.name])).slice(0, 12);
      const wire = 'mcp_' + tool.name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 45) + '_' + suffix;
      specs.push({
        name: wire, description: tool.description, parameters: tool.inputSchema, access: 'serial',
        label: `MCP · ${server.id} / ${tool.name}`, discoverable: options?.discoverable ?? true,
        summarizeResult: (_args, output) => `MCP · ${server.id} / ${tool.name}\n${safeSlice(output, 600)}`,
        async execute(args, ctx) {
          const invoke = () => port.callTool(server, tool.name, args);
          const value = ctx.effectLedger
            ? JSON.parse(await ctx.effectLedger.runEffect(
                { index: ctx.step, provider: `tool:mcp:${server.id}`, model: options?.model ?? 'mcp', requestDigest: sha256Hex(JSON.stringify({ wire, args, round: ctx.round })) },
                async () => JSON.stringify(await invoke()),
              ))
            : await invoke();
          return { content: typeof value === 'string' ? value : JSON.stringify(value ?? '') };
        },
      });
    }
  }
  return specs;
}

export const callDiscoveredToolName = 'call_discovered_tool';

export async function invokeDiscoveredTool(
  registry: ToolRegistry, targetName: unknown, targetArgs: unknown, ctx: ToolContext,
): Promise<ToolExecutionOutput> {
  if (typeof targetName !== 'string' || !targetName.trim()) {
    return toolErrorOut('invalid_args', '请传要调用的工具名。', { field: 'tool' });
  }
  if (targetName === callDiscoveredToolName || targetName === 'find_tools' || targetName === 'open_tool_result') {
    return toolErrorOut('invalid_args', '该工具不支持代理调用。', { field: 'tool' });
  }
  const spec = registry.get(targetName);
  if (!spec) return toolErrorOut('not_found', `没有名为 ${targetName} 的工具，请用 find_tools 查询准确名称。`, { field: 'tool' });
  if (!spec.discoverable) return toolErrorOut('invalid_args', `工具 ${targetName} 是本轮常驻工具，请直接调用。`, { field: 'tool' });
  const args = isRecord(targetArgs) ? targetArgs : targetArgs === undefined ? {} : null;
  if (args === null) return toolErrorOut('invalid_args', 'arguments 必须是 JSON 对象。', { field: 'arguments' });
  const schemaErr = validateToolSpecArgs(spec, args);
  if (schemaErr) return schemaErr;
  const rawOut = await spec.execute(spec.parseArgs ? spec.parseArgs(args) : args, ctx);
  return typeof rawOut === 'string' ? { content: rawOut } : rawOut;
}

const callDiscoveredToolSpec: ToolSpec = {
  name: callDiscoveredToolName,
  description: '调用经 find_tools 在本轮发现并授权的工具。传入准确工具名与其参数对象。',
  parameters: {
    type: 'object', required: ['tool'], additionalProperties: false,
    properties: {
      tool: { type: 'string', minLength: 1, maxLength: 200, description: 'find_tools 返回的工具名' },
      arguments: { type: 'object', description: '按 find_tools 返回的参数定义填写的 JSON 对象' },
    },
  },
  access: 'serial', journaled: false, label: '调用已发现工具',
  async execute() { throw new Error('代理工具必须通过本轮发现与授权入口调用。'); },
};

export class ToolRegistry {
  private readonly specs = new Map<string, ToolSpec<any>>();
  private readonly embedTexts: EmbedToolTexts | undefined;
  private readonly includeFindTools: boolean;
  private readonly residentHints: Readonly<Record<string, readonly string[]>> | undefined;
  private readonly maxEmptyFindTools: number | undefined;
  private readonly freezeDiscoveredTools: boolean;
  private emptyFindToolsCount = 0;

  constructor(options?: {
    readonly specs?: readonly ToolSpec<any>[]; readonly embedTexts?: EmbedToolTexts;
    readonly includeFindTools?: boolean; readonly includeOpenResult?: boolean;
    readonly residentHints?: Readonly<Record<string, readonly string[]>>;
    readonly maxEmptyFindTools?: number; readonly freezeDiscoveredTools?: boolean;
  }) {
    this.embedTexts = options?.embedTexts;
    this.includeFindTools = options?.includeFindTools ?? true;
    this.residentHints = options?.residentHints;
    this.maxEmptyFindTools = options?.maxEmptyFindTools;
    this.freezeDiscoveredTools = options?.freezeDiscoveredTools === true;
    for (const spec of options?.specs ?? []) this.register(spec);
    if ((options?.includeOpenResult ?? true) && !this.specs.has(openToolResultSpec.name)) this.register(openToolResultSpec);
    if (!this.specs.has(callDiscoveredToolName)) this.register(callDiscoveredToolSpec);
  }

  register<TArgs>(spec: ToolSpec<TArgs>): this { this.specs.set(spec.name, spec); return this; }
  get(name: string): ToolSpec<any> | undefined { return this.specs.get(name); }
  has(name: string): boolean { return this.specs.has(name); }
  discoverableSpecs(): ToolSpec<any>[] { return [...this.specs.values()].filter(s => s.discoverable === true); }
  accessFor(name: string, rawArgs: Record<string, unknown>): ToolAccess {
    const spec = this.specs.get(name);
    return !spec ? 'serial' : typeof spec.access === 'function' ? spec.access(rawArgs) : spec.access;
  }

  /** Create an isolated ToolRegistry containing only an allowlisted subset of tool specs (used by Subagents). */
  cloneSubset(allowedNames: readonly string[]): ToolRegistry {
    const allow = new Set(allowedNames);
    return new ToolRegistry({
      specs: [...this.specs.values()].filter(s => allow.has(s.name)),
      ...(this.embedTexts ? { embedTexts: this.embedTexts } : {}),
      includeFindTools: allow.has('find_tools'),
      includeOpenResult: allow.has('open_tool_result'),
      freezeDiscoveredTools: this.freezeDiscoveredTools,
    });
  }

  definitions(activatedNames: ReadonlySet<string> = new Set()): ToolDefinition[] {
    const defs: ToolDefinition[] = [];
    const hasDiscoverable = this.discoverableSpecs().length > 0;
    for (const spec of this.specs.values()) {
      if (spec.discoverable && (this.freezeDiscoveredTools || !activatedNames.has(spec.name))) continue;
      if (spec.name === callDiscoveredToolName && (!this.freezeDiscoveredTools || !hasDiscoverable)) continue;
      defs.push(toolDefinition(spec));
    }
    if (this.freezeDiscoveredTools && hasDiscoverable && this.includeFindTools && !this.specs.has('find_tools')) {
      defs.push(toolDefinition(findToolsSpec));
    }
    return defs;
  }

  async findTools(query: unknown): Promise<{ readonly matchedNames: readonly string[]; readonly content: string; readonly summary: string }> {
    const reply = (payload: unknown, summary: string, matchedNames: readonly string[] = []) => ({
      matchedNames, content: JSON.stringify(payload), summary,
    });
    if (typeof query !== 'string' || query.length > maximumQuery || !query.trim()) {
      return reply(createToolError('invalid_args', '查询需填写任务关键词或准确工具名，最多 500 个字符。', { field: 'query' }), '查找工具 · 参数错误');
    }
    const trimmed = query.trim();
    const resident = [...this.specs.values()].filter(s => s.discoverable !== true);
    const exactResident = resident.find(s => s.name === trimmed);
    if (exactResident) {
      this.emptyFindToolsCount = 0;
      return reply({ ok: true, data: { tool: exactResident.name, available: true, parameters: exactResident.parameters } }, '查找工具');
    }
    const lowerQuery = trimmed.toLowerCase();
    const looseResident = this.residentHints
      ? resident.find(s => this.residentHints![s.name]?.some(h => lowerQuery.includes(h.toLowerCase())))
      : undefined;

    const catalog = this.discoverableSpecs().map(spec => {
      const declarationVersion = sha256Hex(JSON.stringify({ name: spec.name, description: spec.description, parameters: spec.parameters }));
      const pKeys = paramKeys(spec.parameters);
      const nameWords = words(spec.name), paramWords = words(pKeys), descriptionWords = words(spec.description);
      const allWords = new Set([...nameWords, ...paramWords, ...descriptionWords]);
      return {
        spec, declarationVersion, schemaRef: `local:${spec.name}@${declarationVersion}`, originalName: normalize(spec.name),
        nameWords, paramWords, descriptionWords, descriptionText: normalize(spec.description), allWords,
        docLen: Math.max(1, allWords.size), embedText: `${spec.name}: ${spec.description}${pKeys ? ` [${pKeys}]` : ''}`,
      };
    });

    const df = new Map<string, number>();
    let totalDocLen = 0;
    for (const entry of catalog) {
      totalDocLen += entry.docLen;
      for (const word of entry.allWords) df.set(word, (df.get(word) ?? 0) + 1);
    }
    const docCount = Math.max(1, catalog.length), avgDl = totalDocLen / docCount || 1;
    const idf = (term: string) => Math.log(1 + (docCount - (df.get(term) ?? 0) + 0.5) / ((df.get(term) ?? 0) + 0.5));
    const exactQuery = normalize(trimmed), exactWireName = wireName.test(exactQuery);
    const weighted = exactWireName ? new Map<string, number>() : expandTerms(exactQuery, query);
    type Entry = (typeof catalog)[number];
    type Scored = { entry: Entry; exact: boolean; name: string[]; description: string[]; score: number; semScore: number };
    const byName = (a: Entry, b: Entry) => (a.spec.name < b.spec.name ? -1 : a.spec.name > b.spec.name ? 1 : 0);

    const ranked: Scored[] = catalog.map(entry => {
      const exact = exactQuery === entry.originalName, name: string[] = [], description: string[] = [];
      let score = 0;
      if (!exactWireName) {
        const norm = 0.5 + 0.5 * (entry.docLen / avgDl);
        for (const [term, qWeight] of weighted) {
          const inName = entry.nameWords.has(term), inParam = entry.paramWords.has(term);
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
    const lexRanked = ranked.filter(m => (hasExact ? m.exact : m.score > 0)).sort((a, b) => b.score - a.score || byName(a.entry, b.entry));
    let finalMatches = lexRanked;

    if (!hasExact && this.embedTexts && catalog.length) {
      try {
        const missing = catalog.filter(e => !vectorCache.has(e.declarationVersion));
        if (missing.length) {
          const vecs = await this.embedTexts(missing.map(e => e.embedText), 'document');
          vecs?.forEach((vec, i) => { if (vec?.length) rememberVector(missing[i]!.declarationVersion, vec); });
        }
        const qVec = (await this.embedTexts([trimmed], 'query'))?.[0];
        if (qVec?.length) {
          for (const item of ranked) {
            const docVec = vectorCache.get(item.entry.declarationVersion);
            item.semScore = docVec ? cosineSimilarity(qVec, docVec) : 0;
          }
          const semRanked = ranked.filter(m => m.semScore >= minSemanticScore).sort((a, b) => b.semScore - a.semScore || byName(a.entry, b.entry));
          if (semRanked.length) {
            const fused = rrfFuse([lexRanked.map(m => m.entry.schemaRef), semRanked.map(m => m.entry.schemaRef)], rrfK);
            finalMatches = ranked
              .filter(m => fused.has(m.entry.schemaRef))
              .sort((a, b) =>
                (fused.get(b.entry.schemaRef) ?? 0) - (fused.get(a.entry.schemaRef) ?? 0) ||
                b.score - a.score || b.semScore - a.semScore || byName(a.entry, b.entry));
          }
        }
      } catch { finalMatches = lexRanked; }
    }

    const picked = finalMatches.slice(0, maximumMatches);
    if (picked.length === 0) {
      if (looseResident) {
        this.emptyFindToolsCount = 0;
        return reply({ ok: true, data: { tool: looseResident.name, available: true } }, '查找工具');
      }
      this.emptyFindToolsCount += 1;
      if (this.maxEmptyFindTools !== undefined && this.emptyFindToolsCount >= this.maxEmptyFindTools) {
        return reply(createToolError('limit_exceeded', '本轮工具查找已两次无匹配，请直接使用已开放的常驻工具答复。', {
          next: { tool: 'find_tools', args: { query: 'save_belief' } },
        }), '查找工具 · 已收敛');
      }
    } else this.emptyFindToolsCount = 0;

    const items = picked.map(({ entry, exact, name, description }) => ({
      name: entry.spec.name, declarationVersion: entry.declarationVersion, schemaRef: entry.schemaRef,
      description: entry.spec.description, parameters: entry.spec.parameters,
      match: exact ? { by: 'name' as const }
        : name.length || description.length ? { by: 'keywords' as const, name: name.slice(0, 4), description: description.slice(0, 4) }
        : { by: 'semantic' as const },
    }));
    const message = items.length
      ? '匹配工具已获本轮授权。请用 call_discovered_tool 调用：tool 传返回的 name，arguments 按 parameters 定义填写。'
      : '本轮没有匹配的已授权工具。可换用更具体的任务词或准确工具名，也可用当前工具继续。';
    return reply({ items, message }, `查找工具 · ${items.length ? `${items.length} 项匹配` : '无匹配'}`, picked.map(p => p.entry.spec.name));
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
      name: string, parsedArgs: Record<string, unknown>, invoke: () => Promise<T>,
    ): Promise<T> {
      const id = `${name}:${targetFor(name, parsedArgs)}`, anyTarget = `${name}:`;
      const offeredKey = offered.has(id) ? id : id !== anyTarget && offered.has(anyTarget) ? anyTarget : id;
      const chain = offered.get(offeredKey), current = state.get(id);
      const recovery = Boolean(chain && state.get(chain) === 'offered');
      const retry = !recovery && current === 'retry';
      if ((!recovery && chain && state.has(chain)) || (!recovery && !retry && current)) {
        return {
          content: JSON.stringify({ ...createToolError('limit_exceeded', '本次恢复机会已用完，请说明仍缺少的依据。'), recovery_exhausted: true }),
          summary: '工具恢复已用完',
        } as T;
      }
      if (recovery && chain) state.set(chain, 'recovering');
      if (retry) state.set(id, 'finished');
      const result = await invoke();
      let payload: Record<string, unknown> | null = null;
      if (result.content.trim().startsWith('{')) {
        try { const parsed: unknown = JSON.parse(result.content); if (isRecord(parsed)) payload = parsed; } catch { /* non-JSON */ }
      }
      if (payload?.ok === false && isRecord(payload.next) && typeof payload.next.tool === 'string') {
        const nextArgs = isRecord(payload.next.args) ? payload.next.args : {};
        const root = recovery && chain ? chain : id;
        offered.set(`${payload.next.tool}:${targetFor(payload.next.tool, nextArgs)}`, root);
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
