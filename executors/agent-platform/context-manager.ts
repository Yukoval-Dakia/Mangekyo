/**
 * Pure token-window context management aligned with OpenCode v2 & OpenAI Codex:
 * Stage 1 — Proportional Tool-Output Pruning outside `keepRecentTokens`.
 * Stage 2 — Overflow Auto-Compaction preserving system prompts, `tool_calls`/`tool` pairs,
 * and the recent tail verbatim.
 */
import type { ModelCapabilities } from '@mangekyo/executor-llm-transport/discovery';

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

/** Deterministic token estimator calibrated for mixed CJK + English + JSON/LaTeX. */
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
  readonly content: string | readonly unknown[] | null;
  readonly name?: string;
  readonly tool_call_id?: string;
  readonly tool_calls?: readonly unknown[];
  readonly [key: string]: unknown;
};

function messageTokens(msg: ContextMessageLike): number {
  let tokens = 6;
  if (typeof msg.content === 'string') {
    tokens += estimateTokens(msg.content);
  } else if (Array.isArray(msg.content)) {
    for (const part of msg.content) {
      if (part && typeof part === 'object') {
        const rec = part as { type?: unknown; text?: unknown };
        if (typeof rec.text === 'string') tokens += estimateTokens(rec.text);
        else if (rec.type === 'image_url') tokens += 1024;
      }
    }
  }
  if (Array.isArray(msg.tool_calls)) tokens += estimateTokens(JSON.stringify(msg.tool_calls));
  return tokens;
}

function oneLineExcerpt(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length <= maxChars ? clean : clean.slice(0, maxChars - 1) + '…';
}

function truncateToolContent(text: string, label: string, maxTokens: number): string {
  const tinyStub = '[已折叠]';
  const shortStub = `[已折叠 · ${label} · ${text.length}字]`;
  const compactStub = `[较早工具输出已折叠 · ${label} · 原约 ${text.length} 字；如需细节可重新调用读取]`;
  if (maxTokens <= 16 || maxTokens < estimateTokens(shortStub)) return tinyStub;
  if (maxTokens < estimateTokens(compactStub)) return shortStub;
  if (maxTokens <= estimateTokens(compactStub) + 8) return compactStub;
  const header = `[工具输出过长已截断 · ${label} · 原约 ${text.length} 字]\n`;
  let keepChars = Math.max(40, Math.floor(maxTokens * 2.5));
  for (let attempt = 0; attempt < 12; attempt += 1) {
    if (keepChars >= text.length) return text;
    const headLen = Math.ceil(keepChars * 0.6);
    const tailLen = Math.floor(keepChars * 0.4);
    const omitted = Math.max(0, text.length - headLen - tailLen);
    const candidate = `${header}${text.slice(0, headLen)}\n…[已省略 ${omitted} 字]…\n${text.slice(text.length - tailLen)}`;
    if (estimateTokens(candidate) <= maxTokens) return candidate;
    if (keepChars <= 40) break;
    keepChars = Math.max(40, Math.floor(keepChars * 0.65));
  }
  return estimateTokens(compactStub) <= maxTokens ? compactStub : estimateTokens(shortStub) <= maxTokens ? shortStub : tinyStub;
}

export type ManagedContextResult<T extends ContextMessageLike> = {
  readonly messages: T[];
  readonly prunedToolMessages: number;
  readonly compactedMessages: number;
  readonly estimatedTokens: number;
};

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

  let working: T[] = [...messages];
  let trailingToolStart = working.length;
  while (trailingToolStart > 0 && working[trailingToolStart - 1]!.role === 'tool') {
    trailingToolStart -= 1;
  }

  let tailTokens = 0;
  let protectFrom = working.length;
  for (let i = working.length - 1; i >= 0; i -= 1) {
    const msg = working[i]!;
    if (msg.role === 'system') break;
    const t = messageTokens(msg);
    if (msg.role === 'tool' && t > budget.keepRecentTokens) break;
    if (tailTokens + t > budget.keepRecentTokens) break;
    tailTokens += t;
    protectFrom = i;
  }

  let prunedToolMessages = 0;
  const pruneLimit = Math.min(protectFrom, trailingToolStart);
  for (let i = 0; i < pruneLimit; i += 1) {
    const msg = working[i]!;
    if (msg.role !== 'tool' || typeof msg.content !== 'string' || estimateTokens(msg.content) <= 60) continue;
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

  let firstNonSystem = 0;
  while (firstNonSystem < working.length && working[firstNonSystem]!.role === 'system') firstNonSystem += 1;

  let keptTokens = 0;
  let keepFrom = working.length;
  for (let i = working.length - 1; i >= firstNonSystem; i -= 1) {
    const t = messageTokens(working[i]!);
    if (keepFrom < working.length && keptTokens + t > budget.keepRecentTokens) break;
    keptTokens += t;
    keepFrom = i;
  }
  while (keepFrom > firstNonSystem && working[keepFrom]!.role === 'tool') {
    keepFrom -= 1;
  }

  let compactedMessages = 0;
  if (keepFrom > firstNonSystem + 1) {
    const compactSlice = working.slice(firstNonSystem, keepFrom);
    let systemTokens = 0;
    for (let i = 0; i < firstNonSystem; i += 1) systemTokens += messageTokens(working[i]!);
    const maxDigestTokens = Math.max(48, Math.floor((budget.autoCompactTokenLimit - systemTokens) * 0.25));
    const digestLines: string[] = ['[上下文自动压缩摘要 · 较早回合已折叠，保留近期对话原文]'];
    for (const m of compactSlice) {
      let line: string | null = null;
      if (m.role === 'user' && typeof m.content === 'string' && m.content.trim()) {
        line = `- 问：${oneLineExcerpt(m.content, 90)}`;
      } else if (m.role === 'assistant' && typeof m.content === 'string' && m.content.trim()) {
        line = `- 答：${oneLineExcerpt(m.content, 90)}`;
      }
      if (line) {
        if (estimateTokens(`${digestLines.join('\n')}\n${line}`) > maxDigestTokens) break;
        digestLines.push(line);
      }
      if (digestLines.length >= 20) break;
    }
    const digestMsg = { role: 'user', content: digestLines.join('\n') } as unknown as T;
    working = [...working.slice(0, firstNonSystem), digestMsg, ...working.slice(keepFrom)];
    compactedMessages = compactSlice.length;
    total = 0;
    for (const m of working) total += messageTokens(m);
  }

  if (total > budget.autoCompactTokenLimit) {
    const oversizedIndices: number[] = [];
    let fixedTokens = 0;
    for (let i = 0; i < working.length; i += 1) {
      const m = working[i]!;
      if (m.role === 'tool' && typeof m.content === 'string' && estimateTokens(m.content) > 5) {
        oversizedIndices.push(i);
        fixedTokens += 6;
      } else {
        fixedTokens += messageTokens(m);
      }
    }
    if (oversizedIndices.length > 0) {
      const perToolTokens = Math.max(0, Math.floor((budget.autoCompactTokenLimit - fixedTokens) / oversizedIndices.length));
      for (const idx of oversizedIndices) {
        const msg = working[idx]!;
        const content = msg.content as string;
        if (estimateTokens(content) <= perToolTokens) continue;
        const label = typeof msg.name === 'string' && msg.name ? msg.name : 'tool';
        const nextContent = truncateToolContent(content, label, perToolTokens);
        if (nextContent !== content) {
          working[idx] = { ...msg, content: nextContent };
          prunedToolMessages += 1;
        }
      }
      total = 0;
      for (const m of working) total += messageTokens(m);
    }
  }

  return {
    messages: working,
    prunedToolMessages,
    compactedMessages,
    estimatedTokens: total,
  };
}
