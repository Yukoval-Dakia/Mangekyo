import {
  openArchivedTextRange, splitsUtf16Surrogate, validateJsonSchemaArgs, type ArchivedHandleSnapshot,
} from '@mangekyo/contracts/agent-harness';
import {
  createGuidedToolError, createToolError, type ToolErrorCode, type ToolNext,
} from '@mangekyo/contracts/tool-error';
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
export type ToolSuspension = {
  readonly kind: 'suspended';
  readonly interaction: Record<string, unknown>;
  readonly checkpoint?: unknown;
};
export type ToolSpec<TArgs = Record<string, unknown>> = {
  readonly name: string; readonly description: string; readonly parameters: Record<string, unknown>;
  readonly access: 'read' | 'serial' | ((args: TArgs) => ToolAccess); readonly label: string;
  readonly maxCallsPerTurn?: number;
  /** Opt in only for reads independent of earlier results that can never suspend. */
  readonly independentRead?: true;
  readonly allowProxy?: true;
  /** Bind one repair to each trusted input. Missing witnesses share one turn-local allowance. */
  readonly repairTargets?: (args: TArgs, archive?: ToolResultArchive) => readonly string[];
  readonly guidedErrors?: true;
  /** Show a derived outline of large tagged unions when the full spec can be read via find_tools. */
  readonly outlineVariants?: boolean | {
    /** Common top-level fields alongside each branch's required ones. The complete
     * conditional schema stays available through exact discovery and validation. */
    readonly fields?: readonly string[];
  };
  /** Use only while exact, authorized lookup of the complete declaration is available. */
  readonly summaryForDiscovery?: string;
  /** Public worked examples supplied locally. Never inferred from tool responses or remote descriptions. */
  readonly examplesForDiscovery?: Readonly<Record<string, Record<string, unknown>>>;
  /** Small related sets of local tools may share a discoverable topic. Never populated from remote descriptions. */
  readonly discoveryTopic?: string;
  readonly discoverable?: boolean; readonly journaled?: boolean; readonly validateArgs?: boolean;
  readonly summarizeArgs?: (args: TArgs) => string | undefined;
  readonly summarizeResult?: (args: TArgs, output: string) => string | undefined;
  readonly recoveryTarget?: (args: TArgs) => string;
  readonly parseArgs?: (raw: Record<string, unknown>) => TArgs;
  readonly execute: (args: TArgs, ctx: ToolContext) => Promise<ToolExecutionOutput | ToolSuspension | string>;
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
  const parameters = spec.parameters;
  return { type: 'function', function: { name: spec.name, description: spec.description, parameters } };
}

// Only project a provider-facing copy. Discovery, validation and execution
// all retain the same original ToolSpec, including nested required fields.
function outlineVariants(
  schema: Record<string, unknown>, tool: string, fields?: readonly string[],
): Record<string, unknown> {
  function shape(s: unknown, depth = 0): string {
    if (!isRecord(s)) return '?';
    if (Array.isArray(s.enum)) return s.enum.join('|');
    if (Array.isArray(s.oneOf)) return s.oneOf.map(child => shape(child, depth)).join(' | ');
    if (s.type === 'array') return '[' + shape(s.items, depth) + ']';
    if (s.type === 'object' && isRecord(s.properties)) {
      const { kind, ...fields } = s.properties;
      const tagged = isRecord(kind) && typeof kind.const === 'string';
      if (depth > 0) return tagged ? String(kind.const) : 'object';
      const required = Array.isArray(s.required) ? s.required : [];
      const labels = Object.entries(tagged ? fields : s.properties).filter(([field]) => required.includes(field))
        .map(([field, value]) => {
          const format = shape(value, depth + 1);
          return format === 'string' ? field : field + ':' + format;
        });
      return (tagged ? kind.const : '') + '{' + labels.join(',') + '}';
    }
    return String(s.const ?? s.type ?? '?');
  }
  if (Array.isArray(schema.oneOf) && schema.oneOf.length >= 4 && JSON.stringify(schema).length > 4096) {
    const kinds = schema.oneOf.map(s => isRecord(s) && isRecord(s.properties) && isRecord(s.properties.kind)
      && Array.isArray(s.required) && s.required.includes('kind') && s.properties.kind.const);
    if (kinds.every(k => typeof k === 'string') && new Set(kinds).size === kinds.length) {
      return {
        type: 'object', properties: { kind: { type: 'string', enum: kinds } }, required: ['kind'],
        description: 'Required fields by kind. Nested fields: find_tools(query="' + tool + '"). ' + shape(schema),
      };
    }
  }
  if (Array.isArray(schema.oneOf)) {
    return { ...schema, oneOf: schema.oneOf.map(v => isRecord(v) ? outlineVariants(v, tool, fields) : v) };
  }
  if (isRecord(schema.properties)) {
    const required = Array.isArray(schema.required) ? schema.required : [];
    const all = Object.entries(schema.properties);
    const advertised = fields ? all.filter(([key]) => fields.includes(key) || required.includes(key)) : all;
    const entries = advertised.map(([key, value]) => {
      if (!isRecord(value)) return [key, value];
      if (!required.includes(key) && typeof value.type === 'string' && JSON.stringify(value).length > 320) {
        return [key, {
          type: value.type, ...(value.type === 'array' && { items: {} }),
          description: 'Optional. Before use: find_tools(query="' + tool + '").',
        }];
      }
      return [key, outlineVariants(value, tool)];
    });
    // Do not mark undisplayed properties as forbidden, or reference one
    // in a conditional constraint on this abbreviated provider surface.
    const header = advertised.length === all.length ? schema : { type: 'object', required };
    return { ...header, properties: Object.fromEntries(entries) };
  }
  if (isRecord(schema.items)) return { ...schema, items: outlineVariants(schema.items, tool) };
  return schema;
}

function toolErrorOut(
  code: ToolErrorCode, message: string, options?: { readonly field?: string; readonly next?: ToolNext },
): ToolExecutionOutput {
  return { content: JSON.stringify(createToolError(code, message, options)), isError: true };
}

const guidance = {
  invalid_args: '请核对工具声明和参数。',
  not_found: '没有可用的匹配项。',
  access_revoked: '当前操作未获准，请停止该操作。',
  basis_stale: '依据已失效，请重新核对。',
  version_conflict: '当前版本有变，请先刷新。',
  evidence_not_opened: '请先打开本轮获准的依据。',
  limit_exceeded: '已达操作上限，请使用已有结果。',
};
export function guidedFailure(tool: string, code: keyof typeof guidance, field: string) {
  const next = { tool: 'find_tools', args: { query: tool } };
  const error = createGuidedToolError(code, guidance[code], next, [], { field });
  return { content: JSON.stringify(error), isError: true as const };
}

/** Validate parsed tool arguments against a ToolSpec's JSON Schema declaration. */
export function validateToolSpecArgs(spec: ToolSpec<any>, args: Record<string, unknown>): ToolExecutionOutput | null {
  if (spec.validateArgs === false) return null;
  const check = validateJsonSchemaArgs(spec.parameters, args);
  if (check.ok) return null;
  if (spec.guidedErrors) {
    const field = check.field?.split(/[.\[]/, 1)[0];
    const properties = spec.parameters.properties;
    const known = field && isRecord(properties) && Object.hasOwn(properties, field);
    return guidedFailure(spec.name, 'invalid_args', known ? field : 'arguments');
  }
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

export type ArchivedHandleEntry = ArchivedHandleSnapshot & { readonly sourceIds?: readonly string[] };

export type ToolResultArchive = ReturnType<typeof createToolResultArchive>;

export function createToolResultArchive(initial?: Readonly<Record<string, ArchivedHandleEntry>>) {
  const values = new Map<string, ArchivedHandleEntry>(initial ? Object.entries(initial) : undefined);

  function store(
    kind: 'res' | 'calc', step: number, value: string, mediaType?: ToolImage['mediaType'],
    sourceIds?: readonly string[],
  ): string {
    const handle = `@${kind}_${step.toString(36)}_${sha256Hex(value).slice(0, 16)}`;
    values.set(handle, { step, value, ...(mediaType && { mediaType }), ...(sourceIds?.length && { sourceIds }) });
    return handle;
  }
  const handle = (ref: string): ArchivedHandleEntry | undefined => values.get(ref);
  const snapshot = (): Record<string, ArchivedHandleEntry> => Object.fromEntries(values.entries());

  function publish(
    tool: string, step: number, output: string, thresholdBytes = 8192, kind: 'res' | 'calc' = 'res',
  ): ToolExecutionOutput {
    const bytes = Buffer.byteLength(output);
    if (bytes <= thresholdBytes) return { content: output };
    const handleId = store(kind, step, output);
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
    if (!entry) return toolErrorOut('not_found', 'Unknown result handle.', { field: 'handle' });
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
  description: 'Read a result by handle with start and length (up to 8000), or a query.',
  access: 'read', label: 'Open result',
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
  description: 'Look up tools by name or topic. Use declared names directly or call_discovered_tool after discovery.',
  parameters: {
    type: 'object', required: ['query'], additionalProperties: false,
    properties: { query: { type: 'string', minLength: 1, maxLength: maximumQuery } },
  },
  access: 'read', journaled: false, label: 'Find tools',
  execute: async () => '',
};
const segmenter = new Intl.Segmenter(undefined, { granularity: 'word' });
const normalize = (text: string) => text.normalize('NFKC').toLowerCase();
const hasHan = /\p{Script=Han}/u;
const wireName = /^mcp_[a-z0-9_-]*_[a-f0-9]{12}$/;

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

function expandTerms(exactQuery: string, rawQuery: string, groups: readonly (readonly string[])[] = []): Map<string, number> {
  const weights = new Map<string, number>();
  for (const term of [...(exactQuery.match(/\p{Script=Han}{2,}/gu) ?? []), ...words(rawQuery)]) weights.set(term, 1);
  const exact = new Set(weights.keys());
  for (const group of groups) {
    if (!group.some(term => exact.has(term) || (hasHan.test(term) && exactQuery.includes(term)))) continue;
    for (const term of group) if (!exact.has(term)) weights.set(term, exactQuery.includes(term) ? 0.9 : 0.65);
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

const callDiscoveredToolSpec: ToolSpec = {
  name: callDiscoveredToolName,
  description: 'Invoke an activated tool using its returned name and arguments. Prefer declared functions directly.',
  parameters: {
    type: 'object', required: ['tool'], additionalProperties: false,
    properties: {
      tool: { type: 'string', minLength: 1, maxLength: 200, description: 'Name from find_tools' },
      arguments: { type: 'object', description: 'Arguments matching the discovered schema' },
    },
  },
  access: 'serial', journaled: false, label: 'Call discovered tool',
  async execute() { throw new Error('Discovery requires agent dispatch.'); },
};

type ToolSurface = { readonly kind: 'none' } | { readonly kind: 'resident' | 'progressive'; readonly archive: boolean };

type ToolCounts = Readonly<Record<string, number>>;

function available(spec: ToolSpec<any>, calls?: ToolCounts) {
  if (spec.maxCallsPerTurn === undefined) return true;
  const used = calls && Object.hasOwn(calls, spec.name) ? calls[spec.name]! : 0;
  return used < spec.maxCallsPerTurn;
}

function discoveryExample(spec: ToolSpec<any>, example: unknown) {
  const catalog = spec.examplesForDiscovery;
  if (!catalog || typeof example !== 'string' || example.length > 48 || !Object.hasOwn(catalog, example)) return;
  const args = catalog[example];
  return args && validateJsonSchemaArgs(spec.parameters, args).ok ? args : undefined;
}

function matchesResidentReceipt(spec: ToolSpec<any>, data: Record<string, unknown>) {
  if (data.invoke !== 'direct') return false;
  const fields = Object.keys(data).length;
  if (data.available === true) {
    // A loose hint grants only the name, availability and invocation mode.
    if (fields === 3) return true;
    return fields === 5 && spec.description === data.description &&
      JSON.stringify(spec.parameters) === JSON.stringify(data.parameters);
  }
  const args = discoveryExample(spec, data.example);
  return fields === 4 && !!args && JSON.stringify(args) === JSON.stringify(data.args);
}

export class ToolRegistry {
  private readonly specs = new Map<string, ToolSpec<any>>();
  private readonly options;
  private emptyFindToolsCount = 0;

  constructor({ specs = [], toolSurface = { kind: 'resident', archive: true }, ...search }: {
    readonly specs?: readonly ToolSpec<any>[]; readonly embedTexts?: EmbedToolTexts;
    readonly toolSurface?: ToolSurface;
    readonly residentHints?: Readonly<Record<string, readonly string[]>>;
    readonly synonyms?: readonly (readonly string[])[];
    readonly maxEmptyFindTools?: number;
  } = {}) {
    this.options = { toolSurface: { ...toolSurface }, ...search };
    for (const spec of specs) this.register(spec);
    if (toolSurface.kind !== 'none' && toolSurface.archive && !this.has(openToolResultSpec.name)) this.register(openToolResultSpec);
    // Explicit find_tools also returns proxy instructions when activated tools join the catalog.
    if (toolSurface.kind === 'progressive' || this.has(findToolsSpec.name)) {
      if (!this.has(callDiscoveredToolName)) this.register(callDiscoveredToolSpec);
      if (!this.has(findToolsSpec.name)) this.register(findToolsSpec);
    }
  }

  register<TArgs>(spec: ToolSpec<TArgs>): this { this.specs.set(spec.name, spec); return this; }
  unregister(name: string): boolean { return this.specs.delete(name); }
  get(name: string): ToolSpec<any> | undefined { return this.specs.get(name); }
  has(name: string): boolean { return this.specs.has(name); }
  discoverableSpecs(): ToolSpec<any>[] { return [...this.specs.values()].filter(s => s.discoverable === true); }
  active(names: readonly string[], calls?: ToolCounts): string[] {
    if (!this.has(findToolsSpec.name) || !this.has(callDiscoveredToolName)) return [];
    return names.filter(name => {
      const spec = this.get(name);
      return spec?.discoverable && available(spec, calls);
    });
  }
  /** Discovery receipts also carry full schemas. Recheck them before reusing a checkpoint. */
  revalidateDiscovery(content: string, active: ReadonlySet<string>, calls?: ToolCounts): string {
    try {
      const saved: unknown = JSON.parse(content);
      if (isRecord(saved) && Array.isArray(saved.items) && !('data' in saved)) {
        const items = saved.items.filter(item => {
          if (!isRecord(item) || typeof item.name !== 'string' || !active.has(item.name)) return false;
          const current = this.get(item.name);
          return current && item.declarationVersion === sha256Hex(JSON.stringify(toolDefinition(current).function));
        });
        return JSON.stringify({ ...saved, items });
      }
      if (isRecord(saved) && saved.ok === true && Object.keys(saved).length === 2 && isRecord(saved.data)) {
        const { tool } = saved.data;
        const spec = typeof tool === 'string' ? this.get(tool) : undefined;
        if (spec && !spec.discoverable && available(spec, calls) && matchesResidentReceipt(spec, saved.data))
          return content;
      }
    } catch { /* An unreadable prior declaration is not authoritative. */ }
    return JSON.stringify({ items: [] });
  }
  accessFor(name: string, rawArgs: Record<string, unknown>): ToolAccess {
    const spec = this.specs.get(name);
    return !spec ? 'serial' : typeof spec.access === 'function' ? spec.access(rawArgs) : spec.access;
  }

  /** Create an isolated ToolRegistry containing only an allowlisted subset of tool specs (used by Subagents). */
  cloneSubset(allowedNames: readonly string[]): ToolRegistry {
    const allow = new Set(allowedNames);
    if (!allow.has(findToolsSpec.name)) allow.delete(callDiscoveredToolName);
    if (this.options.toolSurface.kind === 'progressive' && !allow.has(callDiscoveredToolName)) allow.delete(findToolsSpec.name);
    const child = new ToolRegistry(this.options);
    child.specs.clear();
    for (const spec of this.specs.values()) if (allow.has(spec.name)) child.register(spec);
    return child;
  }

  definitions(activatedNames: ReadonlySet<string> = new Set(), calls?: ToolCounts): ToolDefinition[] {
    const progressive = this.options.toolSurface.kind === 'progressive';
    const discoverable = progressive ? this.discoverableSpecs().filter(spec => available(spec, calls)) : [];
    const canDiscover = discoverable.length > 0;
    const lookup = this.get(findToolsSpec.name);
    const canLookup = Boolean(lookup && available(lookup, calls) && (!progressive || canDiscover));
    return [...this.specs.values()].filter(spec => {
      if (!available(spec, calls)) return false;
      if (spec.discoverable) return activatedNames.has(spec.name);
      if (spec.name === callDiscoveredToolName || (progressive && spec.name === findToolsSpec.name)) return canDiscover;
      return true;
    }).map(spec => {
      if (spec.name === findToolsSpec.name && canLookup) {
        const index = canDiscover ? discoverable.flatMap(s => s.discoveryTopic ? [s.discoveryTopic] : []) : [];
        const topics = [...new Set(index)].slice(0, 8);
        const examples = [...this.specs.values()].some(item =>
          !item.discoverable && item.examplesForDiscovery && available(item, calls));
        const parameters = spec.parameters;
        return toolDefinition({
          ...spec,
          ...(topics.length ? {
            description: spec.description + ' Search an exact topic to see related steps together: ' + topics.join(' / '),
          } : {}),
          ...(examples && isRecord(parameters.properties) && {
            parameters: {
              ...parameters,
              properties: { ...parameters.properties, example: { type: 'string', maxLength: 48 } },
            },
          }),
        });
      }
      if (!spec.outlineVariants || !canLookup) return toolDefinition(spec);
      const hints = typeof spec.outlineVariants === 'object' ? spec.outlineVariants : undefined;
      return toolDefinition({
        ...spec, description: spec.summaryForDiscovery ?? spec.description,
        parameters: outlineVariants(spec.parameters, spec.name, hints?.fields),
      });
    });
  }

  async findTools(query: unknown, calls?: ToolCounts, example?: unknown): Promise<{
    readonly matchedNames: readonly string[]; readonly content: string; readonly summary: string;
  }> {
    const reply = (payload: unknown, summary: string, matchedNames: readonly string[] = []) => ({
      matchedNames, content: JSON.stringify(payload), summary,
    });
    if (typeof query !== 'string' || query.length > maximumQuery || !query.trim()) {
      return reply(createToolError('invalid_args', 'Expected 1 to 500 characters.', { field: 'query' }), 'Invalid query');
    }
    const trimmed = query.trim();
    const resident = [...this.specs.values()].filter(s => !s.discoverable && available(s, calls));
    const exactResident = resident.find(s => s.name === trimmed);
    if (example !== undefined) {
      const args = exactResident && discoveryExample(exactResident, example);
      if (args) {
        this.emptyFindToolsCount = 0;
        return reply({ ok: true, data: { invoke: 'direct', tool: trimmed, example, args } }, 'Find example');
      }
      // Unknown and unavailable names have the same response. No fuzzy search,
      // embedding call or accidental activation of a similarly named tool.
      return reply(createToolError('not_found', 'No matching example.', { field: 'example' }), 'No example');
    }
    if (exactResident) {
      this.emptyFindToolsCount = 0;
      return reply({ ok: true, data: {
        invoke: 'direct',
        tool: exactResident.name, available: true, description: exactResident.description,
        parameters: exactResident.parameters,
      } }, 'Find tools');
    }
    const lowerQuery = trimmed.toLowerCase();
    const { residentHints, embedTexts, maxEmptyFindTools } = this.options;
    const looseResident = resident.find(s => residentHints?.[s.name]?.some(h => lowerQuery.includes(h.toLowerCase())));

    const catalog = this.discoverableSpecs().filter(spec => available(spec, calls)).map(spec => {
      const declarationVersion = sha256Hex(JSON.stringify(toolDefinition(spec).function));
      const pKeys = paramKeys(spec.parameters);
      const description = spec.discoveryTopic ? spec.discoveryTopic + ' ' + spec.description : spec.description;
      const nameWords = words(spec.name), paramWords = words(pKeys), descriptionWords = words(description);
      const allWords = new Set([...nameWords, ...paramWords, ...descriptionWords]);
      return {
        spec, declarationVersion, schemaRef: `local:${spec.name}@${declarationVersion}`, originalName: normalize(spec.name),
        nameWords, paramWords, descriptionWords, descriptionText: normalize(description), allWords,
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
    const weighted = exactWireName ? new Map<string, number>() : expandTerms(exactQuery, query, this.options.synonyms);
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
    const topicMatches = hasExact ? [] : ranked.filter(m => m.entry.spec.discoveryTopic === trimmed);
    const lexRanked = topicMatches.length ? topicMatches
      : ranked.filter(m => (hasExact ? m.exact : m.score > 0)).sort((a, b) => b.score - a.score || byName(a.entry, b.entry));
    let finalMatches = lexRanked;

    if (!hasExact && !topicMatches.length && !exactWireName && embedTexts && catalog.length) {
      try {
        const missing = catalog.filter(e => !vectorCache.has(e.declarationVersion));
        if (missing.length) {
          const vecs = await embedTexts(missing.map(e => e.embedText), 'document');
          vecs?.forEach((vec, i) => { if (vec?.length) rememberVector(missing[i]!.declarationVersion, vec); });
        }
        const qVec = (await embedTexts([trimmed], 'query'))?.[0];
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

    // Expand only from the current registry. A child with a narrower allowlist
    // must not discover a sibling from its parent's index.
    const stillAvailable = ({ entry }: (typeof ranked)[number]) =>
      this.get(entry.spec.name) === entry.spec && available(entry.spec, calls);
    finalMatches = finalMatches.filter(stillAvailable);
    const first = finalMatches[0];
    const topic = first?.entry.spec.discoveryTopic;
    const related = topic ? ranked.filter(m => m !== first && stillAvailable(m) && m.entry.spec.discoveryTopic === topic) : [];
    const picked = first && related.length
      ? [...new Set([first, ...related, ...finalMatches])].slice(0, maximumMatches)
      : finalMatches.slice(0, maximumMatches);
    if (picked.length === 0) {
      if (looseResident && this.get(looseResident.name) === looseResident && available(looseResident, calls)) {
        this.emptyFindToolsCount = 0;
        return reply({ ok: true, data: { tool: looseResident.name, available: true, invoke: 'direct' } }, 'Find tools');
      }
      this.emptyFindToolsCount += 1;
      if (maxEmptyFindTools !== undefined && this.emptyFindToolsCount >= maxEmptyFindTools) {
        return reply(createToolError('limit_exceeded', 'Discovery limit reached. Use the available tools.'), 'Discovery limit');
      }
    } else this.emptyFindToolsCount = 0;

    const items = picked.map(({ entry, exact, name, description }) => ({
      name: entry.spec.name, declarationVersion: entry.declarationVersion, schemaRef: entry.schemaRef,
      ...(entry.spec.discoveryTopic && { topic: entry.spec.discoveryTopic }),
      description: entry.spec.description, parameters: entry.spec.parameters,
      match: exact ? { by: 'name' as const }
        : name.length || description.length ? { by: 'keywords' as const, name: name.slice(0, 4), description: description.slice(0, 4) }
        : topic && topic === entry.spec.discoveryTopic ? { by: 'topic' as const } : { by: 'semantic' as const },
    }));
    const message = items.length
      ? 'Use the declared function directly next round or call_discovered_tool with its name and arguments.'
      : 'No matches. Try an exact name or use available tools.';
    return reply({ items, message }, `Found ${items.length} tools`, picked.map(p => p.entry.spec.name));
  }
}

type RecoveryPhase = 'offered' | 'recovering' | 'retry' | 'repaired' | 'finished';
type ToolPolicyState = Readonly<Record<string, number | boolean>>;
export type ToolRecoveryPolicy = {
  snapshot(): ToolPolicyState;
  restore(saved: ToolPolicyState): void;
};
type RecoverySnapshot = {
  offered: [string, string][];
  state: [string, RecoveryPhase][];
  fields?: [string, string[]][];
  policy?: ToolPolicyState;
};

export function createRecoveryGuard(
  registry?: ToolRegistry, initial?: RecoverySnapshot, policy?: ToolRecoveryPolicy, archive?: ToolResultArchive,
) {
  if (initial?.policy) policy?.restore(initial.policy);
  const offered = new Map(initial?.offered);
  const state = new Map(initial?.state);
  const fields = new Map(initial?.fields);
  const inFlight = new Set<string>();
  const targetFor = (tool: string, args: Record<string, unknown>): string => {
    const custom = registry?.get(tool)?.recoveryTarget?.(args);
    if (custom !== undefined) return custom;
    const raw = args.ref ?? args.id ?? args.target ?? args.name ?? args.handle ?? args.query ?? '';
    return typeof raw === 'string' ? raw.trim().replace(/@\d+$/, '') : '';
  };

  return {
    snapshot: (): RecoverySnapshot => ({
      offered: [...offered], state: [...state],
      ...(fields.size && { fields: [...fields] }),
      ...(policy && { policy: policy.snapshot() }),
    }),
    close(name: string, args: Record<string, unknown>) {
      const target = registry?.get(name)?.repairTargets ? '*' : targetFor(name, args);
      state.set(name + ':' + target, 'finished');
    },
    async run<T extends { content: string; summary?: string }>(
      name: string, parsedArgs: Record<string, unknown>, invoke: () => Promise<T>,
    ): Promise<T | { content: string; summary: string; isError: true }> {
      const anyTarget = `${name}:`;
      const spec = registry?.get(name);
      const targets = spec?.repairTargets?.(parsedArgs, archive);
      const keys = targets && (targets.length ? targets : ['']).map(target => anyTarget + target);
      const id = keys?.[0] ?? anyTarget + targetFor(name, parsedArgs);
      const offeredKey = !offered.has(id) && offered.has(anyTarget) ? anyTarget : id;
      const chain = keys ? undefined : offered.get(offeredKey), current = state.get(id);
      const recovery = Boolean(chain && state.get(chain) === 'offered');
      const retry = !keys && !recovery && current === 'retry';
      const exhausted = keys
        ? state.has(anyTarget + '*') || keys.some(k => state.get(k) === 'finished' || inFlight.has(k))
        : inFlight.has(id) || current === 'finished' ||
          (!recovery && chain && state.has(chain)) || (!recovery && !retry && current);
      if (exhausted) {
        if (spec?.guidedErrors) return {
          ...guidedFailure(name, 'limit_exceeded', 'arguments'), summary: 'Recovery exhausted',
        };
        return {
          content: JSON.stringify({ ...createToolError('limit_exceeded', 'No more recovery attempts.'), recovery_exhausted: true }),
          summary: 'Recovery exhausted', isError: true,
        };
      }
      if (recovery && chain) state.set(chain, 'recovering');
      if (retry) state.set(id, 'finished');
      const locked = keys ?? (recovery || retry || fields.has(id) ? [id] : []);
      for (const key of locked) inFlight.add(key);
      let result: T;
      try { result = await invoke(); }
      finally { for (const key of locked) inFlight.delete(key); }
      let payload: Record<string, unknown> | null = null;
      if (result.content.trim().startsWith('{')) {
        try { const parsed: unknown = JSON.parse(result.content); if (isRecord(parsed)) payload = parsed; } catch { /* non-JSON */ }
      }
      const failed = payload?.ok === false;
      // Only an explicit read of the current version can repair a stale basis.
      const reopen = name === 'open_learning' && isRecord(payload?.next) && payload.next.tool === name;
      const noRetry = payload?.retryable === false || (payload?.code === 'basis_stale' && !reopen) ||
        ['access_revoked', 'unavailable', 'unconfirmed', 'external_source_unconfirmed',
          'execution_failed', 'partial_success', 'tool_error'].includes(String(payload?.code));
      if (keys) {
        // A successful repair permits further calculations, but never another repair.
        if (payload?.ok !== false) {
          for (const key of keys) if (state.get(key) === 'retry') state.set(key, 'repaired');
          return result;
        }
        let canRetry = !noRetry && payload.code !== 'limit_exceeded' && payload.code !== 'budget_or_limit';
        if (!canRetry) state.set(anyTarget + '*', 'finished');
        // Charge every source even when another one exhausts this call's allowance.
        for (const key of keys) {
          const phase = state.get(key);
          if (phase === 'retry' || phase === 'repaired') {
            state.set(key, 'finished');
            canRetry = false;
          } else state.set(key, 'retry');
        }
        if (canRetry) return result;
        const { next: _next, ...error } = payload;
        return { ...result, isError: true, content: JSON.stringify({ ...error, recovery_exhausted: true }) };
      }
      if ((failed && noRetry) || (!failed && 'isError' in result && result.isError)) {
        if (recovery && chain) {
          offered.delete(offeredKey);
          state.set(chain, 'finished');
        }
        // A denied mutation may still point to a safe catalog read.
        // Do not grant a retry of the original operation.
        state.set(id, 'finished');
        return result;
      }
      // Validation can surface a different field after the first defect has
      // been fixed. Text, argument order and array indices are not identities.
      // A direct repair and a schema-assisted repair share the same allowance.
      if (failed && (payload?.code === 'invalid_args' || (payload?.code === 'image_unavailable' && payload.field === 'crop')) &&
          (!chain || chain === id)) {
        const path = typeof payload.field === 'string' ? payload.field : 'arguments';
        const field = path.replace(/\[\d+\]/g, '[]').replace(/^arguments\./, '') || 'arguments';
        const previous = fields.get(id) ?? [];
        if (recovery) offered.delete(offeredKey);
        if (previous.includes(field)) {
          state.set(id, 'finished');
          if (spec?.guidedErrors) return result;
          const { next: _next, ...error } = payload;
          return { ...result, isError: true, content: JSON.stringify({ ...error, recovery_exhausted: true }) };
        }
        fields.set(id, [...previous, field]);
        state.delete(id);
        return result;
      }
      // A recovery is one attempt, not the start of another chain. In particular,
      // an unsuccessful wildcard suggestion must not poison future unrelated tools.
      if ((recovery || retry) && payload?.ok === false) {
        if (recovery) offered.delete(offeredKey);
        state.set(recovery && chain ? chain : id, 'finished');
        state.set(id, 'finished');
      } else if (payload?.ok === false && isRecord(payload.next) && typeof payload.next.tool === 'string') {
        const nextArgs = isRecord(payload.next.args) ? payload.next.args : {};
        offered.set(`${payload.next.tool}:${targetFor(payload.next.tool, nextArgs)}`, id);
        state.set(id, 'offered');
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
