/**
 * Token-window context management (ADR-0015):
 * Committed Compaction Checkpoints keep normal rounds' KV-cache prefix invariant;
 * pluggable LLM compactor falls back to structured deterministic summarization preserving goals, ULIDs, handles & errors.
 */
import { estimateTokenCount } from '@mangekyo/contracts';
import { buildDeterministicCompactionSummary, type CompactionCheckpoint } from '@mangekyo/contracts/agent-harness';
import type { ModelCapabilities } from '@mangekyo/executor-llm-transport/discovery';
import { isRecord } from '@mangekyo/kernel';
import { sha256Hex } from './sanitize-kit.ts';

export type ContextBudget = Readonly<{
  contextWindow: number;
  maxOutputTokens: number;
  reservedOutputTokens: number;
  usableInputTokens: number;
  autoCompactTokenLimit: number;
  prewarmTokenLimit: number;
  historyTokenBudget: number;
  pruneTriggerTokens: number;
  keepRecentTokens: number;
}>;
export type ContextMessageLike = {
  readonly role: 'system' | 'user' | 'assistant' | 'tool';
  readonly content: string | readonly unknown[] | null;
  readonly name?: string; readonly tool_call_id?: string; readonly tool_calls?: readonly unknown[];
  readonly [key: string]: unknown;
};
export type ContextCompactor = (
  messages: readonly ContextMessageLike[],
  maxTokens: number,
  previousSummary?: string,
  signal?: AbortSignal,
) => Promise<string | null>;
export type PrewarmedCompaction = Readonly<{
  headEnd: number;
  prevCompactedCount: number;
  targetCount: number;
  readonly prefixDigest: string;
  promise: Promise<CompactionCheckpoint | null>;
}>;
export type PrewarmedCompactionLookup = Readonly<{
  headEnd: number;
  prevCompactedCount: number;
  targetCount: number;
  effectiveLimit: number;
  messages: readonly ContextMessageLike[];
}>;
export type CompactionPrewarmPlan<T extends ContextMessageLike = ContextMessageLike> = Readonly<{
  headEnd: number;
  prevCompactedCount: number;
  targetCount: number;
  deltaMessages: readonly T[];
  maxSummaryTokens: number;
  previousSummary?: string;
  prefixDigest: string;
  estimatedTokens: number;
}>;
export type ManagedContextResult<T extends ContextMessageLike> = Readonly<{
  messages: T[]; prunedToolMessages: number; compactedMessages: number; estimatedTokens: number; checkpoint?: CompactionCheckpoint;
}>;

export const estimateTokens = estimateTokenCount;

export function computeContextBudget(capabilities?: Partial<ModelCapabilities>): ContextBudget {
  const contextWindow = Math.max(4_096, Math.floor(capabilities?.contextWindow ?? 128_000));
  const maxOutputTokens = Math.max(512, Math.floor(capabilities?.maxOutputTokens ?? 8_192));
  const reservedOutputTokens = Math.min(
    maxOutputTokens,
    Math.max(Math.min(4_096, Math.floor(contextWindow * 0.25)), Math.min(20_000, Math.floor(contextWindow * 0.12))),
  );
  const usableInputTokens = Math.max(2_048, contextWindow - reservedOutputTokens);
  const autoCompactTokenLimit = capabilities?.autoCompactTokenLimit
    ? Math.max(512, Math.min(usableInputTokens - 256, Math.floor(capabilities.autoCompactTokenLimit)))
    : Math.floor(usableInputTokens * 0.85);
  const prewarmTokenLimit = Math.min(autoCompactTokenLimit - 1, Math.floor(autoCompactTokenLimit * 0.72));
  return {
    contextWindow,
    maxOutputTokens,
    reservedOutputTokens,
    usableInputTokens,
    autoCompactTokenLimit,
    prewarmTokenLimit,
    historyTokenBudget: Math.floor(autoCompactTokenLimit * 0.72),
    pruneTriggerTokens: Math.floor(autoCompactTokenLimit * 0.76),
    keepRecentTokens: Math.max(512, Math.min(24_000, Math.floor(usableInputTokens * 0.20))),
  };
}

function messageTokens(msg: ContextMessageLike): number {
  let tokens = 6;
  if (typeof msg.content === 'string') tokens += estimateTokens(msg.content);
  else if (Array.isArray(msg.content)) {
    for (const part of msg.content) {
      if (!isRecord(part)) continue;
      tokens += typeof part.text === 'string' ? estimateTokens(part.text) : part.type === 'image_url' ? 1024 : 0;
    }
  }
  if (Array.isArray(msg.tool_calls)) tokens += estimateTokens(JSON.stringify(msg.tool_calls));
  return tokens;
}

const sumTokens = (msgs: readonly ContextMessageLike[]) => msgs.reduce((sum, m) => sum + messageTokens(m), 0);
const toolCompactStub = (label: string, len: number) => `[Earlier output folded · ${label} · ${len} chars. Call again for details.]`;

function headEndOf(messages: readonly ContextMessageLike[]): number {
  let i = 0;
  while (i < messages.length && messages[i]!.role === 'system') i += 1;
  return i;
}

function toolCallIdsOf(msg: ContextMessageLike): string[] {
  if (msg.role !== 'assistant' || !Array.isArray(msg.tool_calls)) return [];
  const ids: string[] = [];
  for (const call of msg.tool_calls) {
    if (isRecord(call) && typeof call.id === 'string' && call.id) ids.push(call.id);
  }
  return ids;
}

function findKeepFrom(messages: readonly ContextMessageLike[], start: number, keepRecentTokens: number): number {
  let kept = 0, keepFrom = messages.length;
  for (let i = messages.length - 1; i >= start; i -= 1) {
    const t = messageTokens(messages[i]!);
    if (keepFrom < messages.length && kept + t > keepRecentTokens) break;
    kept += t;
    keepFrom = i;
  }
  // Never split assistant(tool_calls) from matching tool results, and never leave a leading orphan tool message.
  let changed = true;
  while (changed && keepFrom > start) {
    changed = false;
    while (keepFrom > start && messages[keepFrom]?.role === 'tool') {
      keepFrom -= 1;
      changed = true;
    }
    const tailToolIds = new Set<string>();
    for (let i = keepFrom; i < messages.length; i += 1) {
      const m = messages[i]!;
      if (m.role === 'tool' && typeof m.tool_call_id === 'string' && m.tool_call_id) {
        tailToolIds.add(m.tool_call_id);
      }
    }
    if (tailToolIds.size > 0) {
      for (let i = start; i < keepFrom; i += 1) {
        if (toolCallIdsOf(messages[i]!).some(id => tailToolIds.has(id))) {
          keepFrom = i;
          changed = true;
          break;
        }
      }
    }
  }
  return keepFrom;
}

function truncateToolContent(text: string, label: string, maxTokens: number): string {
  const tiny = '[Folded]', short = `[Folded · ${label} · ${text.length} chars]`, compact = toolCompactStub(label, text.length);
  if (maxTokens <= 16 || maxTokens < estimateTokens(short)) return tiny;
  if (maxTokens < estimateTokens(compact)) return short;
  if (maxTokens <= estimateTokens(compact) + 8) return compact;
  const header = `[Truncated · ${label} · ${text.length} chars]\n`;
  let keepChars = Math.max(40, Math.floor(maxTokens * 2.5));
  for (let attempt = 0; attempt < 12; attempt += 1) {
    if (keepChars >= text.length) return text;
    const headLen = Math.ceil(keepChars * 0.6), tailLen = Math.floor(keepChars * 0.4);
    const omitted = Math.max(0, text.length - headLen - tailLen);
    const candidate = `${header}${text.slice(0, headLen)}\n…[${omitted} chars omitted]…\n${text.slice(text.length - tailLen)}`;
    if (estimateTokens(candidate) <= maxTokens) return candidate;
    if (keepChars <= 40) break;
    keepChars = Math.max(40, Math.floor(keepChars * 0.65));
  }
  return estimateTokens(compact) <= maxTokens ? compact : estimateTokens(short) <= maxTokens ? short : tiny;
}

function pruneOversizedTools<T extends ContextMessageLike>(working: T[], limit: number): { pruned: number; total: number } {
  let pruned = 0, total = sumTokens(working);
  if (total <= limit) return { pruned, total };
  const candidates: Array<{ idx: number; tokens: number }> = [];
  for (let i = 0; i < working.length; i += 1) {
    const m = working[i]!;
    if (m.role !== 'tool' || typeof m.content !== 'string') continue;
    const tokens = estimateTokens(m.content);
    if (tokens > 5) candidates.push({ idx: i, tokens });
  }
  // Last-resort safeguard: shrink only the largest oversized tool payloads until within budget.
  candidates.sort((a, b) => b.tokens - a.tokens);
  for (const { idx, tokens } of candidates) {
    if (total <= limit) break;
    const excess = total - limit;
    const targetTokens = Math.max(0, tokens - excess);
    const msg = working[idx]!, content = msg.content as string;
    const label = typeof msg.name === 'string' && msg.name ? msg.name : 'tool';
    const next = truncateToolContent(content, label, targetTokens);
    if (next !== content) {
      const oldMsgTokens = messageTokens(msg);
      working[idx] = { ...msg, content: next };
      total -= Math.max(0, oldMsgTokens - messageTokens(working[idx]!));
      pruned += 1;
    }
  }
  return { pruned, total: sumTokens(working) };
}

const COMMITTED_HEADER = '[Committed context summary]';
const DETERMINISTIC_HEADER = '[上下文自动压缩摘要 · 已提交结构化检查点]';

function stripSummaryHeader(text: string): string {
  const trimmed = text.trim();
  if (trimmed.startsWith(COMMITTED_HEADER)) return trimmed.slice(COMMITTED_HEADER.length).trim();
  if (trimmed.startsWith(DETERMINISTIC_HEADER)) return trimmed.slice(DETERMINISTIC_HEADER.length).trim();
  return trimmed;
}

export function formatCommittedCompactionSummary(rawText: string): string {
  const body = stripSummaryHeader(rawText);
  return body ? `${COMMITTED_HEADER}\n${body}` : '';
}

export function buildAnchoredDeterministicSummary(
  messages: readonly ContextMessageLike[],
  maxChars = 2_400,
  previousSummary?: string,
): string {
  const prevBody = previousSummary ? stripSummaryHeader(previousSummary) : '';
  if (!prevBody) return buildDeterministicCompactionSummary(messages, maxChars);
  const prevBudget = Math.max(120, Math.floor(maxChars * 0.55));
  const clippedPrev = prevBody.length <= prevBudget ? prevBody : `${prevBody.slice(0, prevBudget - 1)}…`;
  const deltaBudget = Math.max(120, maxChars - clippedPrev.length - 48);
  const deltaBody = stripSummaryHeader(buildDeterministicCompactionSummary(messages, deltaBudget));
  const merged = `${DETERMINISTIC_HEADER}\n先前锚定摘要：\n${clippedPrev}\n新增增量进展：\n${deltaBody}`;
  return merged.length <= maxChars ? merged : `${merged.slice(0, maxChars - 1)}…`;
}

export function applyCompactionCheckpoint<T extends ContextMessageLike>(
  messages: readonly T[], checkpoint: CompactionCheckpoint | undefined,
): T[] {
  if (!checkpoint || checkpoint.compactedCount <= 0) return [...messages];
  const headEnd = headEndOf(messages);
  const cut = Math.min(messages.length, headEnd + checkpoint.compactedCount);
  if (cut <= headEnd) return [...messages];
  return [...messages.slice(0, headEnd), { role: 'user', content: checkpoint.summary } as unknown as T, ...messages.slice(cut)];
}

function summaryBudgetTokens(messages: readonly ContextMessageLike[], headEnd: number, limit: number): number {
  return Math.max(48, Math.floor((limit - sumTokens(messages.slice(0, headEnd))) * 0.25));
}

function isValidSplitBoundary(messages: readonly ContextMessageLike[], headEnd: number, cut: number): boolean {
  if (cut <= headEnd || cut >= messages.length) return false;
  if (messages[cut]?.role === 'tool') return false;
  const tailToolIds = new Set<string>();
  for (let i = cut; i < messages.length; i += 1) {
    const m = messages[i]!;
    if (m.role === 'tool' && typeof m.tool_call_id === 'string' && m.tool_call_id) {
      tailToolIds.add(m.tool_call_id);
    }
  }
  if (!tailToolIds.size) return true;
  for (let i = headEnd; i < cut; i += 1) {
    if (toolCallIdsOf(messages[i]!).some(id => tailToolIds.has(id))) return false;
  }
  return true;
}

export function digestContextMessages(messages: readonly ContextMessageLike[]): string {
  const payload = messages.map(m => [
    m.role,
    m.name ?? '',
    m.tool_call_id ?? '',
    m.content ?? null,
    m.tool_calls ?? null,
  ]);
  return sha256Hex(JSON.stringify(payload));
}

export function measureSystemHead(
  messages: readonly ContextMessageLike[],
): Readonly<{ headEnd: number; tokens: number }> {
  const headEnd = headEndOf(messages);
  return { headEnd, tokens: sumTokens(messages.slice(0, headEnd)) };
}

export function planCompactionPrewarm<T extends ContextMessageLike>(
  messages: readonly T[],
  options: {
    readonly capabilities?: Partial<ModelCapabilities>;
    readonly checkpoint?: CompactionCheckpoint;
    readonly extraSystemTokens?: number;
    readonly headEndOffset?: number;
  },
): CompactionPrewarmPlan<T> | null {
  const budget = computeContextBudget(options.capabilities);
  const working = applyCompactionCheckpoint(messages, options.checkpoint);
  const extraTokens = Math.max(0, Math.floor(options.extraSystemTokens ?? 0));
  const estimatedTokens = sumTokens(working) + extraTokens;
  if (estimatedTokens < budget.prewarmTokenLimit || estimatedTokens >= budget.autoCompactTokenLimit) return null;
  const rawHeadEnd = headEndOf(messages);
  const prevCount = options.checkpoint
    ? Math.min(Math.max(0, messages.length - rawHeadEnd), Math.max(0, options.checkpoint.compactedCount))
    : 0;
  const keepFromRaw = findKeepFrom(messages, rawHeadEnd, budget.keepRecentTokens);
  const targetCount = keepFromRaw - rawHeadEnd;
  const sysTokens = sumTokens(messages.slice(0, rawHeadEnd)) + extraTokens;
  const maxSummaryTokens = Math.max(48, Math.floor((budget.autoCompactTokenLimit - sysTokens) * 0.25));
  const shouldCompact = prevCount > 0
    ? targetCount > prevCount
    : targetCount > 1 || (targetCount === 1 && messageTokens(messages[rawHeadEnd]!) > maxSummaryTokens);
  if (!shouldCompact || !isValidSplitBoundary(messages, rawHeadEnd, keepFromRaw)) return null;
  const deltaMessages = messages.slice(rawHeadEnd + prevCount, keepFromRaw);
  if (!deltaMessages.length) return null;
  return {
    headEnd: rawHeadEnd + Math.max(0, Math.floor(options.headEndOffset ?? 0)),
    prevCompactedCount: prevCount,
    targetCount,
    deltaMessages,
    maxSummaryTokens,
    ...(prevCount > 0 && options.checkpoint?.summary ? { previousSummary: options.checkpoint.summary } : {}),
    prefixDigest: digestContextMessages(deltaMessages),
    estimatedTokens,
  };
}

export async function manageCommittedContextWindow<T extends ContextMessageLike>(
  messages: readonly T[],
  options: {
    readonly capabilities?: Partial<ModelCapabilities>;
    readonly checkpoint?: CompactionCheckpoint;
    readonly round: number;
    readonly compactor?: ContextCompactor;
    readonly forceCompact?: boolean;
    readonly maxInputTokens?: number;
    readonly prewarmed?: PrewarmedCompaction | Promise<CompactionCheckpoint | null>;
    readonly resolvePrewarmed?: (
      lookup: PrewarmedCompactionLookup,
    ) => PrewarmedCompaction | Promise<CompactionCheckpoint | null> | null | undefined;
  },
): Promise<ManagedContextResult<T>> {
  const budget = computeContextBudget(options.capabilities);
  let working = applyCompactionCheckpoint(messages, options.checkpoint);
  const initialTokens = sumTokens(working);
  const effectiveLimit = options.maxInputTokens !== undefined
    ? Math.min(budget.autoCompactTokenLimit, Math.max(2_048, Math.floor(options.maxInputTokens)))
    : options.forceCompact
      ? Math.min(budget.autoCompactTokenLimit, Math.max(2_048, Math.floor(initialTokens * 0.70)))
      : budget.autoCompactTokenLimit;
  if (!options.forceCompact && initialTokens <= effectiveLimit) {
    return {
      messages: working, prunedToolMessages: 0, compactedMessages: 0, estimatedTokens: initialTokens,
      ...(options.checkpoint ? { checkpoint: options.checkpoint } : {}),
    };
  }
  const headEnd = headEndOf(messages);
  const prevCount = options.checkpoint
    ? Math.min(Math.max(0, messages.length - headEnd), Math.max(0, options.checkpoint.compactedCount))
    : 0;
  const tailBudget = options.forceCompact
    ? Math.min(
        budget.keepRecentTokens,
        Math.floor(effectiveLimit * 0.20),
        Math.floor(sumTokens(messages.slice(headEnd + prevCount)) * 0.35),
      )
    : budget.keepRecentTokens;
  const keepFromRaw = findKeepFrom(messages, headEnd, tailBudget);
  let checkpoint = options.checkpoint, compactedMessages = 0;
  const targetCount = keepFromRaw - headEnd;
  const maxSummaryTokens = summaryBudgetTokens(messages, headEnd, effectiveLimit);
  const shouldCompact = prevCount > 0
    ? targetCount > prevCount
    : targetCount > 1 ||
      (targetCount === 1 && (options.forceCompact || messageTokens(messages[headEnd]!) > maxSummaryTokens));
  if (shouldCompact) {
    const resolvedPrewarm = options.resolvePrewarmed
      ? options.resolvePrewarmed({ headEnd, prevCompactedCount: prevCount, targetCount, effectiveLimit, messages })
      : options.prewarmed;
    let candidate: CompactionCheckpoint | null = null;
    if (resolvedPrewarm) {
      if (resolvedPrewarm instanceof Promise) {
        candidate = await resolvedPrewarm.catch(() => null);
      } else {
        const sliceEnd = headEnd + resolvedPrewarm.targetCount;
        const expectedPrefixDigest = digestContextMessages(
          messages.slice(headEnd + prevCount, sliceEnd),
        );
        const metaOk =
          resolvedPrewarm.headEnd === headEnd &&
          resolvedPrewarm.prevCompactedCount === prevCount &&
          resolvedPrewarm.targetCount > prevCount &&
          resolvedPrewarm.targetCount <= targetCount &&
          isValidSplitBoundary(messages, headEnd, sliceEnd) &&
          Boolean(resolvedPrewarm.prefixDigest) &&
          resolvedPrewarm.prefixDigest === expectedPrefixDigest;
        if (metaOk) {
          const settled = await resolvedPrewarm.promise.catch(() => null);
          if (settled && settled.compactedCount === resolvedPrewarm.targetCount) candidate = settled;
        }
      }
    }
    if (
      candidate &&
      candidate.summary.trim().length > 0 &&
      candidate.compactedCount > prevCount &&
      candidate.compactedCount <= targetCount &&
      isValidSplitBoundary(messages, headEnd, headEnd + candidate.compactedCount)
    ) {
      const adopted: CompactionCheckpoint = { ...candidate, committedAtRound: options.round };
      const applied = applyCompactionCheckpoint(messages, adopted);
      if (adopted.compactedCount === targetCount || sumTokens(applied) <= effectiveLimit) {
        checkpoint = adopted;
        working = applied;
        compactedMessages = adopted.compactedCount - prevCount;
      }
    }
    if (compactedMessages === 0) {
      const deltaMessages = messages.slice(headEnd + prevCount, keepFromRaw);
      const previousSummary = prevCount > 0 ? options.checkpoint?.summary : undefined;
      const llmText = options.compactor
        ? await options.compactor(deltaMessages, maxSummaryTokens, previousSummary).catch(() => null)
        : null;
      const formattedLlm = llmText?.trim() ? formatCommittedCompactionSummary(llmText) : '';
      const detMaxChars = Math.max(240, Math.floor(maxSummaryTokens * 2.5));
      const summary = formattedLlm
        ? formattedLlm
        : buildAnchoredDeterministicSummary(deltaMessages, detMaxChars, previousSummary);
      checkpoint = {
        compactedCount: targetCount,
        summary,
        committedAtRound: options.round,
        strategy: formattedLlm ? 'llm' : 'deterministic',
      };
      working = applyCompactionCheckpoint(messages, checkpoint);
      compactedMessages = deltaMessages.length;
    }
  }
  const postCompactTokens = sumTokens(working);
  const trimmed = postCompactTokens > effectiveLimit
    ? pruneOversizedTools(working, effectiveLimit)
    : { pruned: 0, total: postCompactTokens };
  return {
    messages: working, prunedToolMessages: trimmed.pruned, compactedMessages, estimatedTokens: trimmed.total,
    ...(checkpoint ? { checkpoint } : {}),
  };
}

export function manageAgentContextWindow<T extends ContextMessageLike>(
  messages: readonly T[], capabilities?: Partial<ModelCapabilities>,
): ManagedContextResult<T> {
  const budget = computeContextBudget(capabilities);
  let total = sumTokens(messages);
  if (total <= budget.pruneTriggerTokens) {
    return { messages: messages as T[], prunedToolMessages: 0, compactedMessages: 0, estimatedTokens: total };
  }
  let working: T[] = [...messages];
  let trailingToolStart = working.length;
  while (trailingToolStart > 0 && working[trailingToolStart - 1]!.role === 'tool') trailingToolStart -= 1;
  let prunedToolMessages = 0;
  for (let i = 0; i < Math.min(findKeepFrom(working, 0, budget.keepRecentTokens), trailingToolStart); i += 1) {
    const msg = working[i]!;
    if (msg.role !== 'tool' || typeof msg.content !== 'string' || estimateTokens(msg.content) <= 60) continue;
    const oldTokens = messageTokens(msg);
    working[i] = { ...msg, content: toolCompactStub(typeof msg.name === 'string' && msg.name ? msg.name : 'tool', msg.content.length) };
    total -= Math.max(0, oldTokens - messageTokens(working[i]!));
    prunedToolMessages += 1;
    if (total <= budget.pruneTriggerTokens) break;
  }
  if (total <= budget.autoCompactTokenLimit) return { messages: working, prunedToolMessages, compactedMessages: 0, estimatedTokens: total };
  const headEnd = headEndOf(working), keepFrom = findKeepFrom(working, headEnd, budget.keepRecentTokens);
  let compactedMessages = 0;
  if (keepFrom > headEnd + 1) {
    const slice = working.slice(headEnd, keepFrom);
    const maxSummaryTokens = summaryBudgetTokens(working, headEnd, budget.autoCompactTokenLimit);
    const summary = buildDeterministicCompactionSummary(slice, Math.max(80, Math.floor(maxSummaryTokens / 1.5)));
    working = applyCompactionCheckpoint(working, { compactedCount: slice.length, summary, committedAtRound: 0, strategy: 'deterministic' });
    compactedMessages = slice.length;
  }
  const trimmed = pruneOversizedTools(working, budget.autoCompactTokenLimit);
  return { messages: working, prunedToolMessages: prunedToolMessages + trimmed.pruned, compactedMessages, estimatedTokens: trimmed.total };
}
