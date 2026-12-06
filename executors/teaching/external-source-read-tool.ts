import {
  learningToolFallback, toolFailure,
  type LearningError, type LearningResult, type ToolArgs, type ToolDefinition,
} from './learning-tools.ts';
import { toolDef } from './workspace-tools.ts';

export type ExternalSourceReadDiff = Readonly<{
  added: readonly string[]; removed: readonly string[]; edited: readonly string[]; moved: readonly string[];
}>;
export type ExternalSourceReadBlock = Readonly<{ id: string; parentId: string | null; text: string }>;
export type ExternalSourceReadOutput = Readonly<{
  sourceId: string; rev: number; accessEpoch: string; title: string;
  status: 'refreshed' | 'unchanged'; diff: ExternalSourceReadDiff; blocks: readonly ExternalSourceReadBlock[];
}>;
export type ExternalSourceReadInput = Readonly<{ sourceId: string; refresh: boolean; blockIds?: readonly string[] }>;
export type UnchangedExternalSourceReadSnapshot = Readonly<Omit<ExternalSourceReadOutput, 'status' | 'diff'>>;
type FailureKind = 'withdrawn' | 'denied' | 'stale' | 'stale_watermark' | 'unconfirmed' | 'not_found';

export type ExternalSourceReadHostOutcome =
  | { readonly ok: true; readonly data: ExternalSourceReadOutput }
  | { readonly ok: false; readonly kind: 'unchanged'; readonly snapshot: UnchangedExternalSourceReadSnapshot }
  | { readonly ok: false; readonly kind: FailureKind; readonly message?: string };

export type ExternalSourceReadHostPort = {
  read(input: ExternalSourceReadInput, context: { step: number }): Promise<ExternalSourceReadHostOutcome>;
};

export const externalSourceReadToolName = 'external_source_read';
export const externalSourceReadDefinition: ToolDefinition = toolDef(
  externalSourceReadToolName, '按需读取获准的外部来源笔记，可只读局部块或在同一 capture.source 上推进新修订。', {
    source_id: { type: 'string', minLength: 1, maxLength: 128 }, refresh: { type: 'boolean', default: false },
    block_ids: { type: 'array', minItems: 1, maxItems: 32, items: { type: 'string', minLength: 1 }, description: '最多 32 个非空 block_id，仅返回局部块。' },
  }, ['source_id'],
);
export const externalSourceReadWriteKeys = () => [] as const;
const invalidArgs = (message: string, field?: string): { ok: false; error: LearningError } =>
  ({ ok: false, error: toolFailure('invalid_args', message, learningToolFallback(externalSourceReadToolName), field) });

export function parseExternalSourceReadArgs(args: ToolArgs): { ok: true; input: ExternalSourceReadInput } | { ok: false; error: LearningError } {
  const unknown = Object.keys(args).find(key => key !== 'source_id' && key !== 'refresh' && key !== 'block_ids');
  if (unknown) return invalidArgs(`工具不支持字段 ${unknown}。`, unknown);
  const sourceId = args.source_id;
  if (typeof sourceId !== 'string' || !sourceId.trim() || sourceId.length > 128) return invalidArgs('source_id 须为 1–128 个字符的非空字符串。', 'source_id');
  if (args.refresh !== undefined && typeof args.refresh !== 'boolean') return invalidArgs('refresh 须为 boolean。', 'refresh');
  const rawBlockIds = args.block_ids;
  if (rawBlockIds !== undefined && (!Array.isArray(rawBlockIds) || rawBlockIds.length > 32 || rawBlockIds.some(id => typeof id !== 'string' || !id.trim()))) {
    return invalidArgs('block_ids 须为最多 32 个非空字符串。', 'block_ids');
  }
  return { ok: true, input: { sourceId, refresh: args.refresh === true, ...(rawBlockIds !== undefined && { blockIds: rawBlockIds as readonly string[] }) } };
}

const emptyDiff = { added: [], removed: [], edited: [], moved: [] } as const;
const ERROR_NAME_TO_KIND: Record<string, FailureKind> = {
  FactReadDeniedError: 'denied', ExternalSourceChanged: 'stale', LifecycleError: 'stale_watermark',
  ExternalSourceUnconfirmedError: 'unconfirmed', ExternalSourceTemporaryError: 'unconfirmed', ExternalSourceUncheckedError: 'unconfirmed',
};

function failureFor(kind: FailureKind, input: ExternalSourceReadInput, message: string | undefined): LearningError {
  if (kind === 'withdrawn' || kind === 'denied') return toolFailure('access_revoked', message ?? '外部来源已撤回或拒绝访问。', { tool: 'search_learning', args: {} }, 'source_id');
  if (kind === 'not_found') return toolFailure('not_found', message ?? '未找到获准的外部来源。', { tool: 'search_learning', args: {} }, 'source_id');
  const retry = { tool: externalSourceReadToolName, args: { source_id: input.sourceId, refresh: kind === 'unconfirmed' ? input.refresh : false } };
  return toolFailure('basis_stale', message ?? (kind === 'unconfirmed' ? '暂时无法确认外部来源，请稍后重试。' : '外部来源或访问代次已变化。'), retry, 'source_id');
}

function errorFrom(error: unknown, input: ExternalSourceReadInput): LearningError | undefined {
  const v = error as { code?: unknown; name?: unknown; message?: unknown; snapshot?: unknown; invalidated?: unknown } | null | undefined;
  const code = typeof v?.code === 'string' ? v.code : undefined, name = typeof v?.name === 'string' ? v.name : undefined;
  const message = typeof v?.message === 'string' ? v.message : undefined;
  if (code === 'external_source_unchanged' || name === 'UnchangedExternalSourceError') return v?.snapshot ? undefined : failureFor('unconfirmed', input, '外部原件未变化，请重试。');
  if (name === 'ExternalSourceUnavailable') return failureFor(v?.invalidated ? 'denied' : 'stale', input, message);
  return failureFor((name && ERROR_NAME_TO_KIND[name]) || 'unconfirmed', input, message);
}

export async function executeExternalSourceRead(args: ToolArgs, host: ExternalSourceReadHostPort, context: { step: number }): Promise<LearningResult> {
  const parsed = parseExternalSourceReadArgs(args);
  if (!parsed.ok) return parsed.error;
  try {
    const outcome = await host.read(parsed.input, context);
    if (outcome.ok) return { ok: true, data: outcome.data };
    return outcome.kind === 'unchanged'
      ? { ok: true, data: { ...outcome.snapshot, status: 'unchanged', diff: emptyDiff } }
      : failureFor(outcome.kind, parsed.input, outcome.message);
  } catch (error) {
    const mapped = errorFrom(error, parsed.input);
    if (mapped) return mapped;
    return error instanceof Error && typeof (error as { code?: unknown }).code === 'string'
      ? failureFor('stale', parsed.input, error.message)
      : failureFor('unconfirmed', parsed.input, error instanceof Error ? error.message : undefined);
  }
}
