// Interleaved markdown/artifact turn segmentation and anchor stripping.
import { mapOutsideCodeSpans } from './inline-citations.ts';
import { MKX_MAX_BLOCKS, mkxSummary, splitMkxSegments, stripMkxToFallback, type MkxSegment } from './mkx/index.ts';
import type { InterleavedArtifactRef, InterleavedSegment } from '@mangekyo/contracts/presentation';

const ARTIFACT_ANCHOR_RE = /\[\[artifact(?::([^\]\s]+))?\]\]/gi;
const HEADING_LINE_RE = /^#{1,6}\s/;
const STANDALONE_MATH_BLOCK_RE = /^(?:\$\$[\s\S]*\$\$|\\\[[\s\S]*\\\]|\$[^$\n]+\$)$/;
const CODE_FENCE_LINE_RE = /^\s*(?:```|~~~)/;
const DISPLAY_MATH_FENCE_RE = /^\s*\$\$\s*$/;

export const stripArtifactAnchors = (text: string): string =>
  text.replace(ARTIFACT_ANCHOR_RE, '').replace(/\n{3,}/g, '\n\n').trim();

export const companionMarkdown = (text: string) => stripArtifactAnchors(stripMkxToFallback(text));

function trimTrailingPartialAnchor(text: string): string {
  const open = text.lastIndexOf('[[');
  if (open < 0 || text.indexOf(']]', open) >= 0) return text;
  const tail = text.slice(open + 2).toLowerCase();
  return 'artifact'.startsWith(tail) || tail.startsWith('artifact:') ? text.slice(0, open) : text;
}

export function keepMountedArtifactAnchors(text: string, mounted: ReadonlySet<string>) {
  return mapOutsideCodeSpans(text, (part, last) => {
    const clean = last ? trimTrailingPartialAnchor(part) : part;
    return clean.replace(ARTIFACT_ANCHOR_RE, (tag, id?: string) =>
      (id ? mounted.has(id) : mounted.size > 0) ? tag : '');
  });
}

function splitMarkdownBlocks(text: string): string[] {
  const blocks: string[] = [];
  let buf: string[] = [];
  let inFence = false;
  let inMath = false;
  for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
    if (!inMath && CODE_FENCE_LINE_RE.test(line)) {
      inFence = !inFence;
      buf.push(line);
    } else if (!inFence && DISPLAY_MATH_FENCE_RE.test(line)) {
      inMath = !inMath;
      buf.push(line);
    } else if (!inFence && !inMath && !line.trim()) {
      if (buf.length) {
        blocks.push(buf.join('\n'));
        buf = [];
      }
    } else {
      buf.push(line);
    }
  }
  if (buf.length) blocks.push(buf.join('\n'));
  return blocks;
}

function findLeadBlockEnd(blocks: readonly string[]): number {
  if (blocks.length < 2) return -1;
  let idx = 0;
  while (idx < blocks.length - 1 && HEADING_LINE_RE.test(blocks[idx]!.trim())) idx += 1;
  if (idx >= blocks.length - 1) return -1;
  if (idx + 1 < blocks.length && STANDALONE_MATH_BLOCK_RE.test(blocks[idx + 1]!.trim())) idx += 1;
  return idx < blocks.length - 1 ? idx : -1;
}

export function splitInterleavedTurn(
  rawMessage: string,
  items: readonly InterleavedArtifactRef[],
  options?: { readonly streaming?: boolean | undefined },
): InterleavedSegment[] {
  const cleaned = options?.streaming ? trimTrailingPartialAnchor(rawMessage) : rawMessage;
  if (!items.length) {
    const stripped = stripArtifactAnchors(cleaned);
    return stripped ? [{ kind: 'text', text: stripped }] : [];
  }
  if (!cleaned.trim()) return items.map(it => ({ kind: 'artifact', key: it.key }));

  if (cleaned.search(ARTIFACT_ANCHOR_RE) >= 0) {
    return placeAnchors([{ kind: 'text', text: cleaned }], items);
  }

  const demos = items.filter(it => !it.isPractice);
  const practices = items.filter(it => it.isPractice);
  const blocks = splitMarkdownBlocks(cleaned);
  const leadEnd = demos.length > 0 ? findLeadBlockEnd(blocks) : -1;
  if (leadEnd < 0) {
    return [{ kind: 'text', text: cleaned }, ...items.map(it => ({ kind: 'artifact' as const, key: it.key }))];
  }

  const out: InterleavedSegment[] = [];
  let cursor = 0;
  let remaining = demos.length;
  for (let d = 0; d < demos.length; d++) {
    let splitAt = d === 0 ? leadEnd : cursor + Math.max(1, Math.floor((blocks.length - 1 - cursor) / (remaining + 1)));
    while (splitAt < blocks.length - 1 && HEADING_LINE_RE.test(blocks[splitAt]!.trim())) splitAt += 1;
    if (splitAt >= blocks.length - 1) {
      if (cursor < blocks.length) {
        out.push({ kind: 'text', text: blocks.slice(cursor).join('\n\n') });
        cursor = blocks.length;
      }
      for (let rest = d; rest < demos.length; rest++) out.push({ kind: 'artifact', key: demos[rest]!.key });
      break;
    }
    out.push({ kind: 'text', text: blocks.slice(cursor, splitAt + 1).join('\n\n') });
    out.push({ kind: 'artifact', key: demos[d]!.key });
    cursor = splitAt + 1;
    remaining -= 1;
  }
  if (cursor < blocks.length) out.push({ kind: 'text', text: blocks.slice(cursor).join('\n\n') });
  for (const p of practices) out.push({ kind: 'artifact', key: p.key });
  return out;
}

type CompanionSegment = InterleavedSegment | MkxSegment;

// Resolve V2 anchors once across the turn. Diagram attributes and content are opaque.
function placeAnchors<T extends MkxSegment>(parts: readonly T[], items: readonly InterleavedArtifactRef[]) {
  const out: (InterleavedSegment | T)[] = [];
  const placed = new Set<string>();
  const pick = (id?: string) => {
    const exact = id && items.find(it => !placed.has(it.key) && it.matchIds.includes(id));
    return exact || items.find(it => !placed.has(it.key) && !it.isPractice) || items.find(it => !placed.has(it.key));
  };
  for (const part of parts) {
    if (part.kind === 'mkx') {
      out.push(part);
      continue;
    }
    let cursor = 0;
    for (const match of part.text.matchAll(ARTIFACT_ANCHOR_RE)) {
      const before = part.text.slice(cursor, match.index).trim();
      if (before) out.push({ kind: 'text', text: before });
      const chosen = pick(match[1]);
      if (chosen) {
        placed.add(chosen.key);
        out.push({ kind: 'artifact', key: chosen.key });
      }
      cursor = match.index + match[0].length;
    }
    const after = part.text.slice(cursor).trim();
    if (after) out.push({ kind: 'text', text: after });
  }
  for (const it of items) {
    if (!placed.has(it.key)) out.push({ kind: 'artifact', key: it.key });
  }
  return out;
}

export function splitCompanionTurn(markdown: string, items: readonly InterleavedArtifactRef[], streaming = false): CompanionSegment[] {
  const parts = splitMkxSegments(markdown, { streaming });
  if (!parts.some(p => p.kind === 'mkx')) {
    const first = parts[0];
    return splitInterleavedTurn(first?.kind === 'text' ? first.text : '', items, { streaming });
  }
  const last = parts.at(-1);
  if (streaming && last?.kind === 'text') last.text = trimTrailingPartialAnchor(last.text);
  let count = 0;
  return placeAnchors(parts.map(part => {
    if (part.kind !== 'mkx' || ++count <= MKX_MAX_BLOCKS) return part;
    return { kind: 'text' as const, text: mkxSummary(part.fallback) ?? mkxSummary(part.title) ?? '（互动图解）' };
  }), items);
}
