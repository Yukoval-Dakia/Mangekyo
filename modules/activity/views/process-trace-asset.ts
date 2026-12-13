import { isRecord } from '@mangekyo/kernel';
import type { StudioProject } from '@mangekyo/module-content/views/critique-project';
import { allowsPurpose, isInt32Revision, isUlid } from './validation.ts';

export const PROCESS_TRACE_ANCHOR_TAG = 'process-trace-anchor';

type Source = { readonly id: string; readonly rev: number };
export type StrokeHotspotRef = Source & {
  readonly kind: 'stroke_hotspot'; readonly runId: string; readonly issuanceId: string; readonly index: number;
};
export type CodeTraceFrameRef = Source & {
  readonly kind: 'code_trace_frame'; readonly itemId: string; readonly index: number; readonly caseId: string; readonly line: number;
};
export type CritiqueRevisionPairRef = Source & {
  readonly kind: 'critique_revision_pair'; readonly noteId: string;
};
export type ProcessTraceRef = StrokeHotspotRef | CodeTraceFrameRef | CritiqueRevisionPairRef;

const restricted = new Set(['save_only', 'turn_only', 'ephemeral_24h', 'save-only', 'turn-only', 'ephemeral-24h']);
export function isProcessTracePurposeAllowed(purpose: unknown): purpose is readonly string[] {
  return Array.isArray(purpose) && purpose.every(p => typeof p === 'string' && !restricted.has(p))
    && allowsPurpose(purpose, 'teaching');
}

const indexOfTrace = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const identifier = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && v.length <= 240;
export function processTraceRef(raw: unknown): ProcessTraceRef | undefined {
  if (!isRecord(raw)) return;
  const { kind, id, rev, index, itemId, caseId, line, issuanceId, runId, noteId } = raw;
  if (!isInt32Revision(rev)) return;
  const keys = Object.keys(raw).length;
  if (kind === 'critique_revision_pair' && keys === 4 && identifier(id) && identifier(noteId))
    return Object.freeze({ kind, id, rev, noteId });
  if (!isUlid(id) || !indexOfTrace(index)) return;
  if (kind === 'stroke_hotspot' && keys === 6 && isUlid(issuanceId) && isUlid(runId))
    return Object.freeze({ kind, id, rev, index, issuanceId, runId });
  if (kind === 'code_trace_frame' && keys === 7 && identifier(itemId) && identifier(caseId) && isInt32Revision(line))
    return Object.freeze({ kind, id, rev, index, itemId, caseId, line });
  return undefined;
}

type Evidence =
  | { ref: StrokeHotspotRef; page: number; slotId: string; action: 'erase' | 'pause'; count: number; durationMs: number;
      bbox: readonly number[] }
  | { ref: CodeTraceFrameRef; minimalInput: string; changedVars: Readonly<Record<string, string>> }
  | { ref: CritiqueRevisionPairRef; weakQuote: string; revisedExcerpt: string };

const compact = (s: string, n = 96) => Array.from(s.trim().replace(/\s+/gu, ' ')).slice(0, n).join('');
export function normalizeProcessTraceAsset(input: Evidence, purpose: readonly string[]) {
  if (!isProcessTracePurposeAllowed(purpose) || !processTraceRef(input.ref)) return;
  const ref = Object.freeze({ ...input.ref });
  if ('bbox' in input) {
    const { page, slotId, count, durationMs, action, bbox } = input;
    if (ref.kind !== 'stroke_hotspot' || !isInt32Revision(page) || !identifier(slotId) || !isInt32Revision(count)
      || !Number.isFinite(durationMs) || durationMs < 0 || bbox.length !== 4 || !bbox.every(x => x >= 0 && x <= 1)
      || bbox[0]! >= bbox[2]! || bbox[1]! >= bbox[3]!) return;
    const label = action === 'erase' ? `反复擦除 ${count} 次` : `停顿 ${Number((durationMs / 1000).toFixed(1))} 秒`;
    const pointer = Object.freeze({ ...ref, page, slotId, action, count, durationMs, bbox: Object.freeze([...bbox]) });
    return { pointer, summary: `第 ${page} 页 · ${slotId}：${label}，提交前再核对这一步的符号与边界。` };
  }
  if ('minimalInput' in input) {
    if (ref.kind !== 'code_trace_frame') return;
    const changedVars = Object.freeze({ ...input.changedVars });
    const vars = Object.entries(changedVars).slice(0, 4).map(([k, v]) => `${compact(k, 24)}=${compact(v, 36)}`).join('，');
    const pointer = Object.freeze({ ...ref, minimalInput: input.minimalInput, changedVars });
    const label = `反例 ${compact(ref.caseId, 48)} · 输入 ${compact(input.minimalInput, 48) || '（空）'} · 第 ${ref.line} 行`;
    return { pointer, summary: vars ? `${label} · ${vars}` : label };
  }
  const weakQuote = compact(input.weakQuote), revisedExcerpt = compact(input.revisedExcerpt);
  if (ref.kind !== 'critique_revision_pair' || !weakQuote || !revisedExcerpt || weakQuote === revisedExcerpt) return;
  const pointer = Object.freeze({ ...ref, weakQuote, revisedExcerpt });
  return { pointer, summary: `原句「${weakQuote}」→ 改后「${revisedExcerpt}」` };
}

// Only match a real annotation to a single changed sentence between adjacent saved drafts.
export function critiqueRevisionPairs(project: StudioProject, revision: number) {
  const prior = project.drafts[revision - 2], next = project.drafts[revision - 1];
  if (!prior || !next || next.version !== prior.version + 1 || next.version + 1 !== revision) return [];
  const split = (body: string) => body.split(/(?<=[。！？!?])|\r?\n/u).map(s => s.trim()).filter(Boolean);
  const before = split(prior.body), after = split(next.body);
  if (before.length !== after.length) return [];
  return prior.annotations.flatMap(note => {
    const i = before.findIndex(sentence => sentence.includes(note.quote));
    if (i < 0 || prior.body.indexOf(note.quote) !== prior.body.lastIndexOf(note.quote) || next.body.includes(note.quote)
      || prior.annotations.filter(n => n.id === note.id).length !== 1
      || before.includes(after[i]!)) return [];
    const ref = { kind: 'critique_revision_pair' as const, id: project.id, rev: revision, noteId: note.id };
    const asset = normalizeProcessTraceAsset({ ref, weakQuote: note.quote, revisedExcerpt: after[i]! }, project.purpose);
    return asset ? [{ ref, summary: asset.summary }] : [];
  });
}

export function projectProcessTracePreSubmitChecks(
  items: readonly { itemId: string; number: number; conceptIds: readonly string[] }[], concepts: ReadonlySet<string>,
) {
  const anchors = items.filter(item => item.conceptIds.some(id => concepts.has(id))).map(({ itemId, number }) => ({ itemId, number }));
  return anchors.length ? [{
    text: '代码自检：用最小反例单步走过边界，变量跳变符合预期吗？', anchors, showBeforeAnswer: true as const,
  }] : [];
}
