/**
 * Pure token-window context management aligned with OpenCode v2 & OpenAI Codex:
 *
 * Zero arbitrary turn-count caps, fixed 12 KB byte limits, or revision-count ceilings.
 * Every threshold is derived strictly from the active model's `contextWindow`,
 * `maxOutputTokens`, and optional `autoCompactTokenLimit`:
 *
 * 1. `usableInputTokens = contextWindow - reservedOutputTokens`
 * 2. `autoCompactTokenLimit = configured ?? floor(usableInputTokens * 0.85)`
 * 3. `keepRecentTokens` (OpenCode v2 `compaction.keep.tokens`): proportional recent tail
 *    preserved verbatim during both tool pruning and compaction.
 * 4. Stage 1 — Proportional Tool-Output Pruning: clears stale older `role: 'tool'` bodies
 *    outside the active turn + `keepRecentTokens` tail while preserving `tool_call_id`.
 * 5. Stage 2 — Overflow Auto-Compaction: folds oldest non-system history turns into a
 *    deterministic, zero-hallucination structured digest while keeping system instructions
 *    and the `keepRecentTokens` tail verbatim.
 */
import type { ModelCapabilities } from './model-discovery.ts';

export type ContextBudget = {
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
  readonly reservedOutputTokens: number;
  readonly usableInputTokens: number;
  readonly autoCompactTokenLimit: number;
  readonly historyTokenBudget: number;
  readonly pruneTriggerTokens: number;
  readonly keepRecentTokens: number;
};

/**
 * Deterministic token estimator calibrated for mixed CJK + English + JSON/LaTeX.
 * Slightly conservative (+5–10%) to guarantee overflow safety without vendor binaries.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if ((code >= 0x2e80 && code <= 0x9fff) || (code >= 0xf900 && code <= 0xfaff) || (code >= 0xff00 && code <= 0xffef)) {
      cjk += 1;
    }
  }
  const other = text.length - cjk;
  return Math.max(1, Math.ceil(cjk * 1.45 + other / 3.6));
}

export function computeContextBudget(capabilities?: Partial<ModelCapabilities>): ContextBudget {
  const contextWindow = Math.max(4_096, Math.floor(capabilities?.contextWindow ?? 128_000));
  const maxOutputTokens = Math.max(512, Math.floor(capabilities?.maxOutputTokens ?? 8_192));
  const reservedOutputTokens = Math.min(
    maxOutputTokens,
    Math.max(2_048, Math.min(32_768, Math.floor(contextWindow * 0.12))),
  );
  const usableInputTokens = Math.max(2_048, contextWindow - reservedOutputTokens);
  const autoCompactTokenLimit = capabilities?.autoCompactTokenLimit
    ? Math.max(2_048, Math.min(usableInputTokens - 512, Math.floor(capabilities.autoCompactTokenLimit)))
    : Math.floor(usableInputTokens * 0.85);
  const historyTokenBudget = Math.floor(autoCompactTokenLimit * 0.72);
  const pruneTriggerTokens = Math.floor(autoCompactTokenLimit * 0.76);
  // OpenCode v2 `compaction.keep.tokens`: scales smoothly with model window (min 512, max 48K).
  const keepRecentTokens = Math.max(512, Math.min(48_000, Math.floor(usableInputTokens * 0.20)));

  return {
    contextWindow,
    maxOutputTokens,
    reservedOutputTokens,
    usableInputTokens,
    autoCompactTokenLimit,
    historyTokenBudget,
    pruneTriggerTokens,
    keepRecentTokens,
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

export type ManagedContextResult<T extends ContextMessageLike> = {
  readonly messages: T[];
  readonly prunedToolMessages: number;
  readonly compactedMessages: number;
  readonly estimatedTokens: number;
};

/**
 * Two-stage OpenCode v2 + Codex context window guard for active agent rounds:
 * - Fast path: if under `pruneTriggerTokens`, returns input array unchanged (prompt-cache safe).
 * - Stage 1 (Tool-Output Pruning): clears stale older `role: 'tool'` outputs outside the
 *   current active turn + `keepRecentTokens` protected tail.
 * - Stage 2 (Auto-Compaction): if still above `autoCompactTokenLimit`, preserves system prompts
 *   and the `keepRecentTokens` recent tail verbatim while folding older turns into a concise,
 *   deterministic structured digest (supporting incremental re-compaction).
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
    if (msg.role === 'tool' && t > budget.keepRecentTokens) break;
    if (tailTokens + t > budget.keepRecentTokens) break;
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

  // Stage 2: OpenCode v2 `keep.tokens` + Codex Auto-Compaction
  let firstNonSystem = 0;
  while (firstNonSystem < working.length && working[firstNonSystem]!.role === 'system') firstNonSystem += 1;

  // Preserve the recent tail fitting within `keepRecentTokens` (always keeping the latest turn intact).
  let keptTokens = 0;
  let keepFrom = Math.max(firstNonSystem, lastUserIdx);
  for (let i = working.length - 1; i >= keepFrom; i -= 1) keptTokens += messageTokens(working[i]!);
  for (let i = keepFrom - 1; i >= firstNonSystem; i -= 1) {
    const t = messageTokens(working[i]!);
    if (keptTokens + t > budget.keepRecentTokens) break;
    keptTokens += t;
    keepFrom = i;
  }
  // Never split an assistant tool_calls / tool result pair at the compaction boundary.
  while (keepFrom > firstNonSystem && (working[keepFrom]!.role === 'tool' || (working[keepFrom]!.role === 'assistant' && Array.isArray(working[keepFrom]!.tool_calls)))) {
    keepFrom -= 1;
  }
  if (keepFrom <= firstNonSystem + 1) {
    return { messages: working, prunedToolMessages, compactedMessages: 0, estimatedTokens: total };
  }

  const compactSlice = working.slice(firstNonSystem, keepFrom);
  const digestLines: string[] = ['[上下文自动压缩摘要 · 较早回合已折叠，保留近期对话原文]'];
  for (const m of compactSlice) {
    if (m.role === 'user' && typeof m.content === 'string' && m.content.trim()) {
      digestLines.push(`- 问：${oneLineExcerpt(m.content, 90)}`);
    } else if (m.role === 'assistant' && typeof m.content === 'string' && m.content.trim()) {
      digestLines.push(`- 答：${oneLineExcerpt(m.content, 90)}`);
    }
    if (digestLines.length >= 20) break;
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
