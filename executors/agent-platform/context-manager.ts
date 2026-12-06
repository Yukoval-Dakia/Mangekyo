/**
 * Pure token-window context management:
 * Stage 1 — Proportional Tool-Output Pruning outside `keepRecentTokens`.
 * Stage 2 — Overflow Auto-Compaction preserving system prompts, `tool_calls`/`tool` pairs,
 * and the recent tail verbatim.
 */
import { isRecord } from '@mangekyo/kernel';
import type { ModelCapabilities } from '@mangekyo/executor-llm-transport/discovery';

export type ContextBudget = Readonly<{
  contextWindow: number; maxOutputTokens: number; reservedOutputTokens: number; usableInputTokens: number;
  autoCompactTokenLimit: number; historyTokenBudget: number; pruneTriggerTokens: number; keepRecentTokens: number;
}>;

/** Deterministic token estimator calibrated for mixed CJK + English + JSON/LaTeX. */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if ((c >= 0x2e80 && c <= 0x9fff) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xff00 && c <= 0xffef)) cjk += 1;
  }
  return Math.max(1, Math.ceil(cjk * 1.45 + (text.length - cjk) / 3.6));
}

export function computeContextBudget(capabilities?: Partial<ModelCapabilities>): ContextBudget {
  const contextWindow = Math.max(4_096, Math.floor(capabilities?.contextWindow ?? 128_000));
  const maxOutputTokens = Math.max(512, Math.floor(capabilities?.maxOutputTokens ?? 8_192));
  const reservedOutputTokens = Math.min(maxOutputTokens, Math.max(2_048, Math.min(32_768, Math.floor(contextWindow * 0.12))));
  const usableInputTokens = Math.max(2_048, contextWindow - reservedOutputTokens);
  const autoCompactTokenLimit = capabilities?.autoCompactTokenLimit
    ? Math.max(2_048, Math.min(usableInputTokens - 512, Math.floor(capabilities.autoCompactTokenLimit)))
    : Math.floor(usableInputTokens * 0.85);
  return {
    contextWindow, maxOutputTokens, reservedOutputTokens, usableInputTokens, autoCompactTokenLimit,
    historyTokenBudget: Math.floor(autoCompactTokenLimit * 0.72),
    pruneTriggerTokens: Math.floor(autoCompactTokenLimit * 0.76),
    keepRecentTokens: Math.max(512, Math.min(48_000, Math.floor(usableInputTokens * 0.20))),
  };
}

export type ContextMessageLike = {
  readonly role: 'system' | 'user' | 'assistant' | 'tool';
  readonly content: string | readonly unknown[] | null;
  readonly name?: string; readonly tool_call_id?: string; readonly tool_calls?: readonly unknown[];
  readonly [key: string]: unknown;
};

function messageTokens(msg: ContextMessageLike): number {
  let tokens = 6;
  if (typeof msg.content === 'string') tokens += estimateTokens(msg.content);
  else if (Array.isArray(msg.content)) {
    for (const part of msg.content) {
      if (!isRecord(part)) continue;
      if (typeof part.text === 'string') tokens += estimateTokens(part.text);
      else if (part.type === 'image_url') tokens += 1024;
    }
  }
  if (Array.isArray(msg.tool_calls)) tokens += estimateTokens(JSON.stringify(msg.tool_calls));
  return tokens;
}

const sumTokens = (msgs: readonly ContextMessageLike[]) => msgs.reduce((sum, m) => sum + messageTokens(m), 0);
const toolCompactStub = (label: string, len: number) => `[较早工具输出已折叠 · ${label} · 原约 ${len} 字；如需细节可重新调用读取]`;
const oneLineExcerpt = (text: string, maxChars: number) => {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length <= maxChars ? clean : `${clean.slice(0, maxChars - 1)}…`;
};

function truncateToolContent(text: string, label: string, maxTokens: number): string {
  const tinyStub = '[已折叠]', shortStub = `[已折叠 · ${label} · ${text.length}字]`, compactStub = toolCompactStub(label, text.length);
  if (maxTokens <= 16 || maxTokens < estimateTokens(shortStub)) return tinyStub;
  if (maxTokens < estimateTokens(compactStub)) return shortStub;
  if (maxTokens <= estimateTokens(compactStub) + 8) return compactStub;
  const header = `[工具输出过长已截断 · ${label} · 原约 ${text.length} 字]\n`;
  let keepChars = Math.max(40, Math.floor(maxTokens * 2.5));
  for (let attempt = 0; attempt < 12; attempt += 1) {
    if (keepChars >= text.length) return text;
    const headLen = Math.ceil(keepChars * 0.6), tailLen = Math.floor(keepChars * 0.4);
    const candidate = `${header}${text.slice(0, headLen)}\n…[已省略 ${Math.max(0, text.length - headLen - tailLen)} 字]…\n${text.slice(text.length - tailLen)}`;
    if (estimateTokens(candidate) <= maxTokens) return candidate;
    if (keepChars <= 40) break;
    keepChars = Math.max(40, Math.floor(keepChars * 0.65));
  }
  return estimateTokens(compactStub) <= maxTokens ? compactStub : estimateTokens(shortStub) <= maxTokens ? shortStub : tinyStub;
}

export type ManagedContextResult<T extends ContextMessageLike> = Readonly<{
  messages: T[]; prunedToolMessages: number; compactedMessages: number; estimatedTokens: number;
}>;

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

  let tailTokens = 0, protectFrom = working.length;
  for (let i = working.length - 1; i >= 0; i -= 1) {
    const msg = working[i]!, t = messageTokens(msg);
    if (msg.role === 'system' || (msg.role === 'tool' && t > budget.keepRecentTokens) || tailTokens + t > budget.keepRecentTokens) break;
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
    working[i] = { ...msg, content: toolCompactStub(label, msg.content.length) };
    total -= Math.max(0, oldTokens - messageTokens(working[i]!));
    prunedToolMessages += 1;
    if (total <= budget.pruneTriggerTokens) break;
  }
  if (total <= budget.autoCompactTokenLimit) {
    return { messages: working, prunedToolMessages, compactedMessages: 0, estimatedTokens: total };
  }

  let firstNonSystem = 0;
  while (firstNonSystem < working.length && working[firstNonSystem]!.role === 'system') firstNonSystem += 1;
  let keptTokens = 0, keepFrom = working.length;
  for (let i = working.length - 1; i >= firstNonSystem; i -= 1) {
    const t = messageTokens(working[i]!);
    if (keepFrom < working.length && keptTokens + t > budget.keepRecentTokens) break;
    keptTokens += t;
    keepFrom = i;
  }
  while (keepFrom > firstNonSystem && working[keepFrom]!.role === 'tool') keepFrom -= 1;

  let compactedMessages = 0;
  if (keepFrom > firstNonSystem + 1) {
    const compactSlice = working.slice(firstNonSystem, keepFrom);
    const maxDigestTokens = Math.max(48, Math.floor((budget.autoCompactTokenLimit - sumTokens(working.slice(0, firstNonSystem))) * 0.25));
    const digestLines: string[] = ['[上下文自动压缩摘要 · 较早回合已折叠，保留近期对话原文]'];
    for (const m of compactSlice) {
      const prefix = m.role === 'user' ? '- 问：' : m.role === 'assistant' ? '- 答：' : '';
      if (prefix && typeof m.content === 'string' && m.content.trim()) {
        const line = `${prefix}${oneLineExcerpt(m.content, 90)}`;
        if (estimateTokens(`${digestLines.join('\n')}\n${line}`) > maxDigestTokens) break;
        digestLines.push(line);
      }
      if (digestLines.length >= 20) break;
    }
    working = [...working.slice(0, firstNonSystem), { role: 'user', content: digestLines.join('\n') } as unknown as T, ...working.slice(keepFrom)];
    compactedMessages = compactSlice.length;
    total = sumTokens(working);
  }

  if (total > budget.autoCompactTokenLimit) {
    const oversizedIndices: number[] = [];
    let fixedTokens = 0;
    for (let i = 0; i < working.length; i += 1) {
      const m = working[i]!;
      if (m.role === 'tool' && typeof m.content === 'string' && estimateTokens(m.content) > 5) {
        oversizedIndices.push(i);
        fixedTokens += 6;
      } else fixedTokens += messageTokens(m);
    }
    if (oversizedIndices.length > 0) {
      const perToolTokens = Math.max(0, Math.floor((budget.autoCompactTokenLimit - fixedTokens) / oversizedIndices.length));
      for (const idx of oversizedIndices) {
        const msg = working[idx]!, content = msg.content as string;
        if (estimateTokens(content) <= perToolTokens) continue;
        const nextContent = truncateToolContent(content, typeof msg.name === 'string' && msg.name ? msg.name : 'tool', perToolTokens);
        if (nextContent !== content) {
          working[idx] = { ...msg, content: nextContent };
          prunedToolMessages += 1;
        }
      }
      total = sumTokens(working);
    }
  }
  return { messages: working, prunedToolMessages, compactedMessages, estimatedTokens: total };
}
