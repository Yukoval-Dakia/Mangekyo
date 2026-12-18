import type { AgentTurnMessage } from '@mangekyo/executor-agent-platform';
import { isRecord } from '@mangekyo/kernel';
import { EXACT_ULID_PATTERN, extractCitedIds, stripCitationsText } from '@mangekyo/presentation-runtime/inline-citations';

// A run of copied text is a reason to ask the author to double-check attribution.
// It can never grant access or generate a citation on the author's behalf.
const span = 12;

function fields(field: unknown): string[] {
  if (typeof field === 'string') return [field];
  if (!isRecord(field) || !Array.isArray(field.parts)) return [];
  return field.parts.flatMap(part => isRecord(part) && typeof part.text === 'string' ? [part.text] : []);
}

function submissions(message: AgentTurnMessage) {
  if (message.role !== 'tool' || message.name !== 'open_learning' || message.is_error) return [];
  try {
    const output: unknown = JSON.parse(message.content);
    if (isRecord(output) && output.ok === true && isRecord(output.data) && Array.isArray(output.data.items))
      return output.data.items.filter(isRecord);
  } catch {
    // Truncated tools, archive handles and previews cannot certify a quotation.
  }
  return [];
}

function* spans(text: string) {
  const chars = Array.from(stripCitationsText(text));
  for (let i = 0; i + span <= chars.length; i++) {
    const value = chars.slice(i, i + span).join('');
    if (value.trim().length === value.length && !value.includes('\n')) yield value;
  }
}

export function submissionAttribution(
  messages: readonly AgentTurnMessage[],
  allowed: ReadonlySet<string>,
  basis: readonly { id: string; rev: number }[],
  learnerMessages: readonly string[],
) {
  if (!allowed.size || !basis.length) return;
  const sources = new Map<string, string[]>();
  for (const item of messages.flatMap(submissions)) {
    const { id, rev, sourceRef } = item;
    if (typeof id !== 'string' || !EXACT_ULID_PATTERN.test(id) || !allowed.has(id) ||
        !basis.some(entry => entry.id === id && entry.rev === rev) || item.error || item.ok === false ||
        item.scope !== 'submission_only' || item.kind !== 'attempt' || item.lens !== 'raw') continue;
    if (item.ok !== true && !(isRecord(sourceRef) && isRecord(sourceRef.fact) &&
        sourceRef.fact.id === id && sourceRef.fact.rev === rev)) continue;
    const parts = [item.content, item.question, item.answer].flatMap(fields).filter(text => text.length >= span);
    if (!parts.length) continue;
    const bucket = sources.get(id) ?? [];
    bucket.push(...parts);
    sources.set(id, bucket);
  }
  if (!sources.size) return;

  return (reply: string) => {
    const marked = new Set(extractCitedIds(reply));
    if ([...sources.keys()].every(id => marked.has(id))) return [];
    // Attribute only spans unique to one opened submission. Keep windows separate
    // across omitted text and never send the copied words back in a review hint.
    const copied = new Map<string, string | null>();
    for (const [id, parts] of sources) for (const part of parts) {
      for (const key of spans(part)) {
        if (!copied.has(key)) copied.set(key, id);
        else if (copied.get(key) !== id) copied.set(key, null);
      }
    }
    const missing = new Set<string>();
    for (const key of spans(reply)) {
      const id = copied.get(key);
      if (id && !marked.has(id) && !missing.has(id) && !learnerMessages.some(input => input.includes(key))) missing.add(id);
    }
    return [...missing];
  };
}
