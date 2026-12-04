import {
  learningToolFallback,
  toolFailure,
  type LearningError,
  type LearningResult,
  type ToolArgs,
  type ToolDefinition,
} from './learning-tools.ts';

export type ExternalSourceReadDiff = Readonly<{
  added: readonly string[];
  removed: readonly string[];
  edited: readonly string[];
  moved: readonly string[];
}>;

export type ExternalSourceReadBlock = Readonly<{ id: string; parentId: string | null; text: string }>;

export type ExternalSourceReadOutput = Readonly<{
  sourceId: string;
  rev: number;
  accessEpoch: string;
  title: string;
  status: 'refreshed' | 'unchanged';
  diff: ExternalSourceReadDiff;
  blocks: readonly ExternalSourceReadBlock[];
}>;

export type ExternalSourceReadInput = Readonly<{
  sourceId: string;
  refresh: boolean;
  blockIds?: readonly string[];
}>;

export type UnchangedExternalSourceReadSnapshot = Readonly<Omit<ExternalSourceReadOutput, 'status' | 'diff'>>;

export type ExternalSourceReadHostOutcome =
  | { readonly ok: true; readonly data: ExternalSourceReadOutput }
  | { readonly ok: false; readonly kind: 'unchanged'; readonly snapshot: UnchangedExternalSourceReadSnapshot }
  | {
      readonly ok: false;
      readonly kind: 'withdrawn' | 'denied' | 'stale' | 'stale_watermark' | 'unconfirmed' | 'not_found';
      readonly message?: string;
    };

export type ExternalSourceReadHostPort = {
  read(input: ExternalSourceReadInput, context: { step: number }): Promise<ExternalSourceReadHostOutcome>;
};

export const externalSourceReadToolName = 'external_source_read';

export const externalSourceReadDefinition: ToolDefinition = {
  type: 'function',
  function: {
    name: externalSourceReadToolName,
    description: '按需读取获准的外部来源笔记，可只读局部块或在同一 capture.source 上推进新修订。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['source_id'],
      properties: {
        source_id: { type: 'string', minLength: 1, maxLength: 128 },
        refresh: { type: 'boolean', default: false },
        block_ids: {
          type: 'array',
          minItems: 1,
          maxItems: 32,
          items: { type: 'string', minLength: 1 },
          description: '最多 32 个非空 block_id，仅返回局部块。',
        },
      },
    },
  },
};

export const externalSourceReadWriteKeys = () => [] as const;

function invalidArgs(message: string, field?: string): LearningError {
  return toolFailure('invalid_args', message, learningToolFallback(externalSourceReadToolName), field);
}

export function parseExternalSourceReadArgs(args: ToolArgs): { ok: true; input: ExternalSourceReadInput } | { ok: false; error: LearningError } {
  const allowed = ['source_id', 'refresh', 'block_ids'];
  const unknownField = Object.keys(args).find(key => !allowed.includes(key));
  if (unknownField) return { ok: false, error: invalidArgs(`工具不支持字段 ${unknownField}。`, unknownField) };
  const sourceId = args.source_id;
  if (typeof sourceId !== 'string' || !sourceId.trim() || sourceId.length > 128)
    return { ok: false, error: invalidArgs('source_id 须为 1–128 个字符的非空字符串。', 'source_id') };
  if (args.refresh !== undefined && typeof args.refresh !== 'boolean')
    return { ok: false, error: invalidArgs('refresh 须为 boolean。', 'refresh') };
  const rawBlockIds = args.block_ids;
  if (rawBlockIds !== undefined && (!Array.isArray(rawBlockIds) || rawBlockIds.length > 32 ||
      rawBlockIds.some(id => typeof id !== 'string' || !id.trim())))
    return { ok: false, error: invalidArgs('block_ids 须为最多 32 个非空字符串。', 'block_ids') };
  const blockIds = rawBlockIds === undefined ? undefined : rawBlockIds as readonly string[];
  return { ok: true, input: { sourceId, refresh: args.refresh === true, ...(blockIds && { blockIds }) } };
}

const emptyDiff = { added: [], removed: [], edited: [], moved: [] } as const;

function failureFor(
  kind: 'withdrawn' | 'denied' | 'stale' | 'stale_watermark' | 'unconfirmed' | 'not_found',
  input: ExternalSourceReadInput,
  message: string | undefined,
): LearningError {
  const retry = { tool: externalSourceReadToolName, args: { source_id: input.sourceId, refresh: input.refresh } };
  switch (kind) {
    case 'withdrawn':
    case 'denied':
      return toolFailure('access_revoked', message ?? '外部来源已撤回或拒绝访问。', { tool: 'search_learning', args: {} }, 'source_id');
    case 'stale':
    case 'stale_watermark':
      return toolFailure('basis_stale', message ?? '外部来源或访问代次已变化。', { tool: externalSourceReadToolName, args: { source_id: input.sourceId, refresh: false } }, 'source_id');
    case 'unconfirmed':
      return toolFailure('basis_stale', message ?? '暂时无法确认外部来源，请稍后重试。', retry, 'source_id');
    case 'not_found':
      return toolFailure('not_found', message ?? '未找到获准的外部来源。', { tool: 'search_learning', args: {} }, 'source_id');
  }
}

function errorFrom(error: unknown, input: ExternalSourceReadInput): LearningError | undefined {
  const value = error as { code?: unknown; name?: unknown; message?: unknown; snapshot?: unknown; invalidated?: unknown } | null | undefined;
  const code = typeof value?.code === 'string' ? value.code : undefined;
  const name = typeof value?.name === 'string' ? value.name : undefined;
  const message = typeof value?.message === 'string' ? value.message : undefined;
  if (code === 'external_source_unchanged' || name === 'UnchangedExternalSourceError') {
    if (value?.snapshot) return;
    return failureFor('unconfirmed', input, '外部原件未变化，请重试。');
  }
  if (name === 'ExternalSourceUnavailable') return value?.invalidated ? failureFor('denied', input, message) : failureFor('stale', input, message);
  if (name === 'FactReadDeniedError') return failureFor('denied', input, message);
  if (name === 'ExternalSourceChanged') return failureFor('stale', input, message);
  if (name === 'ExternalSourceUnconfirmedError' || name === 'ExternalSourceTemporaryError' || name === 'ExternalSourceUncheckedError')
    return failureFor('unconfirmed', input, message);
  if (name === 'LifecycleError') return failureFor('stale_watermark', input, message);
  return failureFor('unconfirmed', input, message);
}

export async function executeExternalSourceRead(
  args: ToolArgs,
  host: ExternalSourceReadHostPort,
  context: { step: number },
): Promise<LearningResult> {
  const parsed = parseExternalSourceReadArgs(args);
  if (!parsed.ok) return parsed.error;
  try {
    const outcome = await host.read(parsed.input, context);
    if (outcome.ok) return { ok: true, data: outcome.data };
    if (outcome.kind === 'unchanged') {
      return { ok: true, data: { ...outcome.snapshot, status: 'unchanged', diff: emptyDiff } };
    }
    return failureFor(outcome.kind, parsed.input, outcome.message);
  } catch (error) {
    const mapped = errorFrom(error, parsed.input);
    if (mapped) return mapped;
    if (error instanceof Error && typeof (error as { code?: unknown }).code === 'string')
      return failureFor('stale', parsed.input, error.message);
    return failureFor('unconfirmed', parsed.input, error instanceof Error ? error.message : undefined);
  }
}
