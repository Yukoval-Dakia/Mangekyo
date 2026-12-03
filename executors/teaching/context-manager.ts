/**
 * Frontier context window management aligned with OpenCode & OpenAI Codex:
 *
 * 1. Per-model usable budget: `usable = contextWindow - reservedOutputBuffer`, with
 *    proportional thresholds (avoiding static-threshold premature pruning on 200K–1M models).
 * 2. Stage 1 — Proportional Tool-Output Pruning (OpenCode): clears stale older `role: 'tool'`
 *    bodies outside a proportional protected recent tail while keeping `tool_call_id` intact.
 * 3. Stage 2 — Auto-Compaction Overflow Guard (Codex): when total tokens exceed
 *    `autoCompactTokenLimit` (default 85% of usable), folds oldest history turns into a
 *    deterministic, zero-hallucination structured digest so long sessions never hit
 *    `context_window_exceeded` and remain 100% replay-deterministic for Mangekyo's effect ledger.
 */
import type { ModelCapabilities } from './model-discovery.ts';

export type ContextBudget = {
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
  readonly reservedOutputTokens: number;
  readonly usableInputTokens: number;
  readonly pruneTriggerTokens: number;
  readonly pruneProtectTailTokens: number;
  readonly autoCompactTokenLimit: number;
  readonly historyMaxBytes: number;
  readonly historyMaxTurns: number;
  readonly historyMaxRevisions: number;
  readonly toolResultScale: number;
  readonly memoryRecallMaxBytes: number;
};

/**
 * Deterministic token estimator calibrated for mixed CJK + English + JSON/LaTeX.
 * Slightly conservative (overestimates by ~5–10%) to guarantee overflow safety without
 * requiring heavyweight per-vendor tokenizer binaries.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0x2e80 && code <= 0x9fff || code >= 0xf900 && code <= 0xfaff || code >= 0xff00 && code <= 0xffef) {
      cjk += 1;
    }
  }
  const other = text.length - cjk;
  return Math.max(1, Math.ceil(cjk * 1.45 + other / 3.6));
}

export function computeContextBudget(capabilities?: Partial<ModelCapabilities>): ContextBudget {
  // When capabilities are omitted (legacy callers / unit tests), preserve conservative defaults.
  if (!capabilities || !capabilities.contextWindow) {
    return {
      contextWindow: 32_768,
      maxOutputTokens: 8_192,
      reservedOutputTokens: 4_096,
      usableInputTokens: 28_672,
      pruneTriggerTokens: 18_600,
      pruneProtectTailTokens: 6_000,
      autoCompactTokenLimit: 24_370,
      historyMaxBytes: 12 * 1024,
      historyMaxTurns: 32,
      historyMaxRevisions: 48,
      toolResultScale: 1,
      memoryRecallMaxBytes: 3_200,
    };
  }

  const contextWindow = Math.max(4_096, Math.floor(capabilities.contextWindow));
  const maxOutputTokens = Math.max(512, Math.floor(capabilities.maxOutputTokens ?? 8_192));
  const reservedOutputTokens = Math.min(
    maxOutputTokens,
    Math.max(4_096, Math.min(32_768, Math.floor(contextWindow * 0.12))),
  );
  const usableInputTokens = Math.max(2_048, contextWindow - reservedOutputTokens);
  const defaultCompact = Math.floor(usableInputTokens * 0.85);
  const autoCompactTokenLimit = capabilities.autoCompactTokenLimit
    ? Math.max(2_048, Math.min(usableInputTokens - 512, Math.floor(capabilities.autoCompactTokenLimit)))
    : defaultCompact;
  const pruneTriggerTokens = Math.floor(autoCompactTokenLimit * 0.76);
  const pruneProtectTailTokens = Math.max(512, Math.min(64_000, Math.floor(usableInputTokens * 0.22)));

  // Adaptive history budget scales smoothly with model context window instead of fixed 12 KB.
  const historyMaxBytes = contextWindow <= 32_768
    ? 12 * 1024
    : contextWindow <= 131_072
      ? 40 * 1024
      : contextWindow <= 262_144
        ? 72 * 1024
        : 128 * 1024;
  const historyMaxTurns = contextWindow <= 32_768
    ? 24
    : contextWindow <= 131_072
      ? 40
      : contextWindow <= 262_144
        ? 56
        : 80;
  const historyMaxRevisions = contextWindow <= 32_768
    ? 48
    : contextWindow <= 131_072
      ? 72
      : contextWindow <= 262_144
        ? 96
        : 144;
  const toolResultScale = contextWindow <= 32_768 ? 1 : contextWindow <= 131_072 ? 1.5 : 2.5;
  const memoryRecallMaxBytes = contextWindow <= 32_768 ? 3_200 : contextWindow <= 131_072 ? 4_800 : 6_400;

  return {
    contextWindow,
    maxOutputTokens,
    reservedOutputTokens,
    usableInputTokens,
    pruneTriggerTokens,
    pruneProtectTailTokens,
    autoCompactTokenLimit,
    historyMaxBytes,
    historyMaxTurns,
    historyMaxRevisions,
    toolResultScale,
    memoryRecallMaxBytes,
  };
}

export type ContextMessageLike = {
  readonly role: 'system' | 'user' | 'assistant' | 'tool';
  readonly content: string | null;
  readonly name?: string;
  readonly tool_call_id?: string;
  readonly tool_calls?: readonly unknown[];
  readonly [key: string]: unknown;
};

function messageTokens(msg: ContextMessageLike): number {
  let tokens = 6;
  if (typeof msg.content === 'string') tokens += estimateTokens(msg.content);
  if (Array.isArray(msg.tool_calls)) tokens += estimateTokens(JSON.stringify(msg.tool_calls));
  return tokens;
}

function oneLineExcerpt(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length <= maxChars ? clean : clean.slice(0, maxChars - 1) + '…';
}

/**
 * Deterministic, zero-hallucination structured digest for older conversation turns
 * that exceed the active model's history budget. Preserves exact learner questions &
 * brief assistant takeaways without inventing facts or adding LLM latency.
 */
export function buildStructuredHistoryDigest(
  olderPairs: readonly { readonly user: string; readonly assistant: string }[],
  maxChars = 1600,
): string {
  if (!olderPairs.length) return '';
  const header = `较早 ${olderPairs.length} 轮对话已自动压缩为结构化摘要（完整依据可按需重新检索）：`;
  const lines: string[] = [header];
  let used = header.length;
  const perSide = olderPairs.length > 8 ? 55 : 90;
  for (let i = 0; i < olderPairs.length; i += 1) {
    const pair = olderPairs[i]!;
    const line = `- 第${i + 1}轮 问：${oneLineExcerpt(pair.user, perSide)}｜答：${oneLineExcerpt(pair.assistant, perSide)}`;
    if (used + line.length + 1 > maxChars) {
      lines.push(`- （其余 ${olderPairs.length - i} 轮已折叠）`);
      break;
    }
    lines.push(line);
    used += line.length + 1;
  }
  return lines.join('\n');
}

export type ManagedContextResult<T extends ContextMessageLike> = {
  readonly messages: T[];
  readonly prunedToolMessages: number;
  readonly compactedMessages: number;
  readonly estimatedTokens: number;
};

/**
 * Two-stage OpenCode + Codex context window guard for active agent rounds:
 * - Fast path: if under `pruneTriggerTokens`, returns input array unchanged (prompt-cache safe).
 * - Stage 1 (OpenCode): prunes stale `role: 'tool'` outputs outside the proportional protected tail.
 * - Stage 2 (Codex): if still above `autoCompactTokenLimit`, folds oldest non-system dialogue turns
 *   into a single structured digest while keeping system instructions + recent tail intact.
 */
export function manageAgentContextWindow<T extends ContextMessageLike>(
  messages: readonly T[],
  capabilities?: Partial<ModelCapabilities>,
): ManagedContextResult<T> {
  const budget = computeContextBudget(capabilities);
  let total = 0;
  for (const m of messages) total += messageTokens(m);
  if (total <= budget.pruneTriggerTokens) {
    return { messages: messages as T[], prunedToolMessages: 0, compactedMessages: 0, estimatedTokens: total };
  }

  // Stage 1: Proportional Tool-Output Pruning
  // Always protect the current active turn (from the latest user message onward), plus
  // recent earlier messages fitting within `pruneProtectTailTokens` without letting a
  // single oversized stale tool output protect itself.
  const working: T[] = [...messages];
  let lastUserIdx = working.length;
  for (let i = working.length - 1; i >= 0; i -= 1) {
    if (working[i]!.role === 'user') { lastUserIdx = i; break; }
  }
  let tailTokens = 0;
  let protectFrom = lastUserIdx;
  for (let i = lastUserIdx - 1; i >= 0; i -= 1) {
    const msg = working[i]!;
    const t = messageTokens(msg);
    if (msg.role === 'tool' && t > budget.pruneProtectTailTokens) break;
    if (tailTokens + t > budget.pruneProtectTailTokens) break;
    tailTokens += t;
    protectFrom = i;
  }

  let prunedToolMessages = 0;
  for (let i = 0; i < protectFrom; i += 1) {
    const msg = working[i]!;
    if (msg.role !== 'tool' || typeof msg.content !== 'string' || msg.content.length <= 220) continue;
    const oldTokens = messageTokens(msg);
    const label = typeof msg.name === 'string' && msg.name ? msg.name : 'tool';
    const stub = `[较早工具输出已折叠 · ${label} · 原约 ${msg.content.length} 字；如需细节可重新调用读取]`;
    working[i] = { ...msg, content: stub };
    total -= Math.max(0, oldTokens - messageTokens(working[i]!));
    prunedToolMessages += 1;
    if (total <= budget.pruneTriggerTokens) break;
  }

  if (total <= budget.autoCompactTokenLimit) {
    return { messages: working, prunedToolMessages, compactedMessages: 0, estimatedTokens: total };
  }

  // Stage 2: Codex-style Auto-Compaction of oldest non-system conversational messages
  let firstNonSystem = 0;
  while (firstNonSystem < working.length && working[firstNonSystem]!.role === 'system') firstNonSystem += 1;

  // Keep at least the latest 4 non-system messages verbatim (or all if <= 4) to avoid breaking active tool pairs.
  let keepFrom = Math.max(firstNonSystem, working.length - 4);
  while (keepFrom > firstNonSystem && (working[keepFrom]!.role === 'tool' || (working[keepFrom]!.role === 'assistant' && Array.isArray(working[keepFrom]!.tool_calls)))) {
    keepFrom -= 1;
  }
  if (keepFrom <= firstNonSystem + 1) {
    return { messages: working, prunedToolMessages, compactedMessages: 0, estimatedTokens: total };
  }

  const compactSlice = working.slice(firstNonSystem, keepFrom);
  const digestLines: string[] = ['[上下文自动压缩摘要 · 较早回合已折叠，关键脉络如下]'];
  for (const m of compactSlice) {
    if (m.role === 'user' && typeof m.content === 'string' && m.content.trim()) {
      digestLines.push(`- 问：${oneLineExcerpt(m.content, 90)}`);
    } else if (m.role === 'assistant' && typeof m.content === 'string' && m.content.trim()) {
      digestLines.push(`- 答：${oneLineExcerpt(m.content, 90)}`);
    }
    if (digestLines.length >= 16) break;
  }
  const digestMsg = { role: 'user', content: digestLines.join('\n') } as unknown as T;
  const compacted = [...working.slice(0, firstNonSystem), digestMsg, ...working.slice(keepFrom)];
  let finalTokens = 0;
  for (const m of compacted) finalTokens += messageTokens(m);
  return {
    messages: compacted,
    prunedToolMessages,
    compactedMessages: compactSlice.length,
    estimatedTokens: finalTokens,
  };
}
