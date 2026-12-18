import type { AgentTurnMessage } from '@mangekyo/executor-agent-platform';
import { CODE_SPAN_SPLIT_PATTERN, INLINE_CITE_ID_PATTERN } from '@mangekyo/presentation-runtime/inline-citations';
import type { TurnWorkspaceWitness } from './turn-witness.ts';

export type RecallExposure = TurnWorkspaceWitness & {
  // Ephemeral. Only the id, rev and aggregate decision reach the utilization log.
  readonly quotation?: { readonly start: number; readonly end: number; readonly text: string };
};

const key = (w: TurnWorkspaceWitness) => JSON.stringify([w.id, w.rev, w.epoch]);
const delimiters = new Map([['”', '“'], ['」', '「'], ['»', '«'], ['"', '"'], ['』', '『']]);

// Peel only paired presentation delimiters around a single contiguous
// substring. Preserve offsets into the original message for the final check.
function matchExcerpt(prefix: string, sources: readonly string[], inspect?: (text: string) => void) {
  const exact = sources.find(text => prefix.endsWith(text));
  if (exact) return { text: exact, end: prefix.length };
  const emphasis = ['**', '__', '*', '_'];
  let start = 0, end = prefix.length, quoted = false;
  for (let layer = 0; layer < 3; layer++) {
    const fragment = prefix.slice(start, end);
    const close = emphasis.find(mark => fragment.endsWith(mark)) ?? fragment.at(-1);
    if (!close) return;
    const open = delimiters.get(close) ?? (emphasis.includes(close) ? close : undefined);
    if (!open) return;
    end -= close.length;
    const index = prefix.lastIndexOf(open, end - open.length);
    if (index < start || (layer > 0 && index !== start) || prefix[index - 1] === '\\') return;
    start = index + open.length;
    quoted ||= delimiters.has(close);
    const text = prefix.slice(start, end);
    if (quoted) inspect?.(text);
    if (sources.some(s => s === text || (quoted && s.includes(text) && s.indexOf(text) === s.lastIndexOf(text))))
      return { text, end };
  }
  return;
}

/** A navigable link is not evidence of use. Match a whole delivered excerpt or
 * a unique, visibly quoted part directly before a citation, outside code. */
function* adjacentCitations(message: string, texts: ReadonlyMap<string, readonly string[]>) {
  let offset = 0;
  for (const [i, part] of message.split(CODE_SPAN_SPLIT_PATTERN).entries()) {
    if (i % 2 === 0) for (const marker of part.matchAll(INLINE_CITE_ID_PATTERN)) {
      const id = marker[1]!, sources = texts.get(id);
      if (!sources?.length) continue;
      const prefix = part.slice(0, marker.index).trimEnd();
      yield { id, sources, prefix, offset };
    }
    offset += part.length;
  }
}

// A source can be correctly linked while a putative direct quotation
// differs from the original. Ask for a review, never edit or credit it.
export function checkQuotations(
  message: string, texts: ReadonlyMap<string, readonly string[]>, titles?: ReadonlyMap<string, string>,
) {
  const inaccurate = new Set<string>(), separated = new Set<string>();
  for (const { id, sources, prefix } of adjacentCitations(message, texts)) {
    let quoted = '';
    const exact = matchExcerpt(prefix, sources, span => { quoted = span; });
    if (exact) continue;
    // An intervening stop can separate a genuine quote from its link.
    // Offer a chance to fix the placement. This never earns credit itself.
    if (!quoted && /[。！？,.，!?]$/u.test(prefix)) {
      const before = prefix.slice(0, -1).trimEnd();
      if (matchExcerpt(before, sources, span => { quoted = span; }) && quoted) {
        separated.add(id);
        continue;
      }
    }
    // A learner can name a method in quotation marks. Its delivered name
    // is a valid label, never proof that a step was quoted or adopted.
    if (quoted !== titles?.get(id) && quoted.length <= 500 && Array.from(quoted.trim()).length >= 4 &&
        !sources.some(s => s.includes(quoted))) inaccurate.add(id);
  }
  return { inaccurate, separated };
}

function quotations(message: string, texts: ReadonlyMap<string, readonly string[]>, titles: ReadonlyMap<string, string>) {
  const found = new Map<string, NonNullable<RecallExposure['quotation']>>();
  for (const { id, sources, prefix, offset } of adjacentCitations(message, texts)) {
    if (found.has(id)) continue;
    const match = matchExcerpt(prefix, sources);
    if (!match || match.text === titles.get(id) || match.text.length > 500 || Array.from(match.text.trim()).length < 4) continue;
    const end = offset + match.end;
    found.set(id, { start: end - match.text.length, end, text: match.text });
  }
  return found;
}

export function recalledEvidence(turnId: string) {
  const sent = new Map<string, TurnWorkspaceWitness>();
  const sources = new Map<string, Set<string>>();
  const titles = new Map<string, string>();
  const staged: { ref: TurnWorkspaceWitness; texts: readonly string[]; envelope: string; title?: string }[] = [];
  let inFlight: TurnWorkspaceWitness[] = [];
  const matching = (messages: readonly AgentTurnMessage[]) => {
    const visible = messages.flatMap(m =>
      (m.role === 'system' || m.role === 'user') && typeof m.content === 'string' ? [m.content] : []);
    return staged.filter(({ envelope }) => visible.some(body => body.includes(envelope)));
  };
  const deliver = (ref: TurnWorkspaceWitness, texts: readonly string[] = [], title?: string) => {
    if (ref.id === turnId) return;
    const k = key(ref);
    sent.set(k, ref);
    if (title) titles.set(k, title);
    const visible = sources.get(k) ?? new Set<string>();
    for (const text of texts) if (text.trim()) visible.add(text);
    sources.set(k, visible);
  };
  return {
    sent,
    deliver,
    stage(ref: TurnWorkspaceWitness, texts: readonly string[], envelope: string, title?: string) {
      if (envelope && ref.id !== turnId) staged.push({ ref, texts, envelope, ...(title && { title }) });
    },
    prepare(messages: readonly AgentTurnMessage[]) {
      inFlight = matching(messages).map(entry => entry.ref);
    },
    citationBasis: () => [...sent.values(), ...inFlight],
    accept(messages: readonly AgentTurnMessage[]) {
      for (const { ref, texts, title } of matching(messages)) deliver(ref, texts, title);
      inFlight = [];
    },
    restore(refs: readonly TurnWorkspaceWitness[]) {
      inFlight = [];
      sent.clear();
      const saved = new Set(refs.map(key));
      for (const k of sources.keys()) if (!saved.has(k)) sources.delete(k);
      for (const k of titles.keys()) if (!saved.has(k)) titles.delete(k);
      for (const ref of refs) deliver(ref);
    },
    settle(message: string, basis: readonly Pick<TurnWorkspaceWitness, 'id' | 'rev' | 'epoch'>[]): RecallExposure[] {
      const grouped = Map.groupBy([...sent.values(), ...basis], w => w.id);
      const exposures = [...sent.values()].filter(w =>
        grouped.get(w.id)!.every(other => other.rev === w.rev && other.epoch === w.epoch));
      const fragments = new Map(exposures.map(ref => [ref.id, [...sources.get(key(ref)) ?? []]]));
      const labels = new Map(exposures.flatMap(ref => {
        const title = titles.get(key(ref));
        return title ? [[ref.id, title] as const] : [];
      }));
      const verified = quotations(message, fragments, labels);
      return exposures.map(w => {
        const quotation = verified.get(w.id);
        return quotation ? { ...w, quotation } : w;
      });
    },
  };
}
