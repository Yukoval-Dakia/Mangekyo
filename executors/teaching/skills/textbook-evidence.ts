import {
  cleanText, defineToolSpec, evidenceLocator, expandEvidence, guidedFailure, isRecord,
  previewEvidence, sha256Hex, type EvidenceWindow, type ToolSpec,
} from '@mangekyo/executor-agent-platform';
import { AuthoringError } from '../authoring-shared.ts';
import type {
  AuthoredTextbookDraft, ConceptAuthoringContext, TextbookAuthorOptions, TextbookRequiredCondition,
} from './textbook-author-skill.ts';

export type TextbookSpan = { readonly start: number; readonly end: number };
export type TextbookEvidenceCoverage = {
  readonly readRanges: readonly {
    readonly ref: string; readonly sourceId?: string; readonly rev: number;
    readonly read: readonly TextbookSpan[]; readonly omitted: readonly TextbookSpan[]; readonly complete: boolean;
  }[];
  readonly omittedRefs: readonly string[];
  readonly gaps: readonly string[];
};
export type TextbookEvidencePurpose = 'teaching' | 'background-research';
export type TextbookEvidenceStage = 'catalog' | 'expand' | 'reopen' | 'pre_delivery';
export type TextbookEvidenceSnapshot = {
  readonly id: string; readonly rev: number; readonly accessEpoch?: string;
  readonly purposes?: readonly string[]; readonly held?: boolean; readonly retracted?: boolean;
  readonly recipientAllowed?: boolean; readonly deletionWatermark?: string;
  readonly text?: string; readonly learnerOriginal?: string;
};
export type TextbookEvidenceAuthority = {
  readonly purpose: TextbookEvidencePurpose;
  readonly recipient?: string;
  readonly expectedDeletionWatermark?: string;
  readonly checkSource: (req: {
    readonly stage: TextbookEvidenceStage; readonly id: string; readonly expectedRev: number;
    readonly expectedEpoch?: string; readonly purpose: TextbookEvidencePurpose; readonly recipient?: string;
  }) => Promise<TextbookEvidenceSnapshot | null> | TextbookEvidenceSnapshot | null;
  readonly currentDeletionWatermark?: () => Promise<string> | string;
  readonly maxOpens?: number;
  readonly maxTotalChars?: number;
  readonly maxCharsPerOpen?: number;
};
export type TextbookEvidenceKind =
  | 'source_snippet' | 'textbook_page' | 'mistake' | 'sticking_point' | 'source_question' | 'existing_prompt';
export type TextbookEvidenceCatalogEntry = {
  readonly ref: string; readonly sourceId?: string; readonly rev: number; readonly kind: TextbookEvidenceKind;
  readonly title: string; readonly originLabel?: string; readonly totalChars: number;
  readonly structure: {
    readonly hasTable: boolean; readonly hasList: boolean; readonly hasFootnotes: boolean;
    readonly hasLearnerOriginal: boolean; readonly sectionCount: number;
  };
};
export type TextbookOpenedEvidence = {
  readonly ref: string; readonly sourceId?: string; readonly rev: number; readonly chapters: readonly string[];
  readonly readRanges: readonly TextbookSpan[]; readonly omittedRanges: readonly TextbookSpan[];
  readonly readChars: number; readonly totalChars: number; readonly complete: boolean;
};
export type TextbookAuthorEvidenceReport = {
  readonly catalog: readonly TextbookEvidenceCatalogEntry[];
  readonly excludedRefs: readonly { readonly ref: string; readonly sourceId?: string; readonly reason: string }[];
  readonly opened: readonly TextbookOpenedEvidence[];
  readonly deduplicatedCount: number;
  readonly initialPromptChars: number;
  readonly totalExpandedChars: number;
  readonly totalInputChars: number;
  readonly splitTables: number;
  readonly splitLists: number;
};
export type EvidenceRecord = TextbookEvidenceCatalogEntry & {
  readonly text: string;
  readonly learnerOriginal?: string;
  readonly accessEpoch?: string;
};
export type TextbookEvidenceSession = {
  readonly catalog: readonly TextbookEvidenceCatalogEntry[];
  readonly records: ReadonlyMap<string, EvidenceRecord>;
  readonly authorizedMeta: ReadonlyMap<string, { readonly rev: number; readonly accessEpoch?: string }>;
  readonly excluded: readonly { readonly ref: string; readonly sourceId?: string; readonly reason: string }[];
  readonly excludedSourceIds: ReadonlySet<string>;
  readonly revokedOrStale: Map<string, string>;
  readonly windows: Map<string, EvidenceWindow>;
  readonly learnerWindows: Map<string, EvidenceWindow>;
  readonly openedMeta: Map<string, { chapters: Set<string>; learnerRead: boolean; learnerText?: string }>;
  readonly openedFootnotes: Map<string, TextbookRequiredCondition>;
  readonly limits: { readonly maxOpens: number; readonly maxTotalChars: number; readonly maxCharsPerOpen: number };
  readonly deduplicatedCount: number;
  readonly authority?: TextbookEvidenceAuthority;
  readonly watermark?: string;
  opens: number;
  expandedChars: number;
  initialPromptChars: number;
  verifyPreDelivery: (draft: AuthoredTextbookDraft) => Promise<void>;
  report: (draft: AuthoredTextbookDraft) => TextbookAuthorEvidenceReport;
};

type VerifyResult =
  | { readonly ok: true; readonly snapshot?: TextbookEvidenceSnapshot }
  | { readonly ok: false; readonly code: 'access_revoked' | 'basis_stale'; readonly reason: string };

export const DEFAULT_MAX_OPENS = 8;
export const DEFAULT_MAX_TOTAL_CHARS = 12_000;
export const DEFAULT_MAX_PER_OPEN = 3_000;

const clampInt = (v: number | undefined, fallback: number, min: number, max: number) =>
  typeof v === 'number' && Number.isFinite(v) ? Math.max(min, Math.min(max, Math.trunc(v))) : fallback;
export const normalizeExact = (value: unknown): string =>
  typeof value === 'string' ? value.replace(/\p{Cc}|\p{Cf}/gu, ' ').replace(/\s+/g, ' ').trim() : '';

const MAX_PREVIEW_EVIDENCE_CHARS = 8_000;

function mergedReadSpans(window: EvidenceWindow): TextbookSpan[] {
  const sorted = [...window.parts].sort((a, b) => a.start - b.start);
  const merged: TextbookSpan[] = [];
  for (const part of sorted) {
    const last = merged.at(-1);
    if (last && part.start <= last.end) {
      merged[merged.length - 1] = { start: last.start, end: Math.max(last.end, part.end) };
    } else {
      merged.push({ start: part.start, end: part.end });
    }
  }
  return merged;
}

function extractReadMarkdownFootnotes(
  text: string, window: EvidenceWindow, sourceRef: string,
): TextbookRequiredCondition[] {
  const spans = mergedReadSpans(window);
  if (!spans.length) return [];
  const out: TextbookRequiredCondition[] = [];
  for (const m of text.matchAll(/^\[\^([^\]]+)\]:\s*(.+)$/gm)) {
    const start = m.index;
    const end = start + m[0].replace(/\r$/, '').length;
    if (!spans.some(s => s.start <= start && end <= s.end)) continue;
    const label = m[1]?.trim();
    const body = normalizeExact(m[2]);
    if (label && body) {
      out.push({ id: `${sourceRef}:footnote:${label}`, text: body, sourceId: sourceRef, location: `[^${label}]` });
    }
  }
  return out;
}

export function isConditionInReadWindows(
  session: TextbookEvidenceSession | undefined, cond: TextbookRequiredCondition, needle: string,
): boolean {
  if (!session) return true;
  for (const [ref, win] of session.windows) {
    const rec = session.records.get(ref);
    if (session.revokedOrStale.has(ref) || (rec?.sourceId && session.revokedOrStale.has(rec.sourceId))) continue;
    if (cond.sourceId && rec?.sourceId !== cond.sourceId && ref !== cond.sourceId) continue;
    for (const span of mergedReadSpans(win)) {
      const slice = rec ? rec.text.slice(span.start, span.end) : win.parts.map(p => p.text).join('\n');
      if (normalizeExact(slice).includes(needle)) return true;
    }
  }
  return false;
}

function inspectStructure(text: string, hasLearnerOriginal: boolean) {
  const headings = text.match(/^#{1,6}\s+/gm)?.length ?? 0;
  return {
    hasTable: /^\|.+\|$/m.test(text),
    hasList: /^\s*(?:[-*+]|\d+[.)])\s+/m.test(text),
    hasFootnotes: /^\[\^([^\]]+)\]:\s*(.+)$/m.test(text),
    hasLearnerOriginal,
    sectionCount: Math.max(1, headings),
  };
}

function verifySnapshot(
  authority: TextbookEvidenceAuthority,
  expectedRev: number,
  expectedEpoch: string | undefined,
  expectedWatermark: string | undefined,
  snapshot: TextbookEvidenceSnapshot | null,
): VerifyResult {
  if (!snapshot) return { ok: false, code: 'access_revoked', reason: 'source_unavailable' };
  if (snapshot.retracted) return { ok: false, code: 'access_revoked', reason: 'source_retracted' };
  if (snapshot.held) return { ok: false, code: 'access_revoked', reason: 'memory_hold' };
  const recipientDenied = authority.recipient !== undefined
    ? snapshot.recipientAllowed !== true : snapshot.recipientAllowed === false;
  if (recipientDenied) return { ok: false, code: 'access_revoked', reason: 'recipient_denied' };
  if (!snapshot.purposes?.includes(authority.purpose)) {
    return { ok: false, code: 'access_revoked', reason: 'purpose_denied' };
  }
  if (snapshot.rev !== expectedRev) return { ok: false, code: 'basis_stale', reason: 'version_mismatch' };
  if (expectedEpoch !== undefined && snapshot.accessEpoch !== expectedEpoch) {
    return { ok: false, code: 'basis_stale', reason: 'epoch_mismatch' };
  }
  if (expectedWatermark !== undefined && snapshot.deletionWatermark !== expectedWatermark) {
    return { ok: false, code: 'basis_stale', reason: 'watermark_changed' };
  }
  return { ok: true, snapshot };
}

async function checkAuthoritySource(
  authority: TextbookEvidenceAuthority,
  stage: TextbookEvidenceStage,
  id: string,
  expectedRev: number,
  expectedEpoch: string | undefined,
  expectedWatermark: string | undefined,
): Promise<VerifyResult> {
  if (expectedWatermark !== undefined && authority.currentDeletionWatermark) {
    const current = await authority.currentDeletionWatermark();
    if (current !== expectedWatermark) return { ok: false, code: 'basis_stale', reason: 'watermark_changed' };
  }
  const snapshot = await authority.checkSource({
    stage, id, expectedRev, purpose: authority.purpose,
    ...(expectedEpoch ? { expectedEpoch } : {}),
    ...(authority.recipient ? { recipient: authority.recipient } : {}),
  });
  return verifySnapshot(authority, expectedRev, expectedEpoch, expectedWatermark, snapshot);
}

type RawSourceItem = {
  readonly ref: string; readonly sourceId?: string; readonly rev: number; readonly kind: TextbookEvidenceKind;
  readonly title: string; readonly originLabel?: string; readonly text: string; readonly learnerOriginal?: string;
};

function collectRawSources(context: ConceptAuthoringContext): RawSourceItem[] {
  const raw: RawSourceItem[] = [];
  const push = (item: {
    readonly refBase: string; readonly sourceId?: string; readonly rev?: number;
    readonly kind: TextbookEvidenceKind; readonly title: string; readonly originLabel?: string | null | undefined;
    readonly text: string; readonly learnerOriginal?: string;
  }) => {
    const text = item.text.trim();
    if (!text && !item.learnerOriginal) return;
    const rev = typeof item.rev === 'number' && Number.isInteger(item.rev) && item.rev >= 1 ? item.rev : 1;
    const ref = item.sourceId ? `${item.sourceId}@${rev}` : item.refBase;
    const bodyText = text || item.learnerOriginal || '';
    const title = cleanText(item.title, 120) || ref;
    const origin = cleanText(item.originLabel ?? undefined, 48);
    raw.push({
      ref, ...(item.sourceId ? { sourceId: item.sourceId } : {}), rev, kind: item.kind, title,
      ...(origin ? { originLabel: origin } : {}), text: bodyText,
      ...(item.learnerOriginal !== undefined ? { learnerOriginal: item.learnerOriginal } : {}),
    });
  };
  for (const s of context.sourceSnippets ?? []) {
    push({
      refBase: `snippet:${s.id}`, sourceId: s.id, ...(s.rev !== undefined ? { rev: s.rev } : {}),
      kind: 'source_snippet', title: s.title, originLabel: s.originLabel ?? s.kind, text: s.excerpt,
    });
  }
  for (const page of context.existingTextbookPages ?? []) {
    if (!page.excerpt) continue;
    push({
      refBase: `page:${page.id}`, sourceId: page.id, ...(page.rev !== undefined ? { rev: page.rev } : {}),
      kind: 'textbook_page', title: page.title, originLabel: '既有教材', text: page.excerpt,
    });
  }
  for (const [idx, m] of (context.mistakes ?? []).entries()) {
    const parts = [
      m.questionPrompt ? `题干：${m.questionPrompt}` : '',
      m.errorStageLabel ? `环节：${m.errorStageLabel}` : '',
      m.verdict ? `判定：${m.verdict}` : '',
      m.summary ? `错因摘要：${m.summary}` : '',
    ].filter(Boolean);
    const sid = m.attemptId ?? m.questionId ?? m.paperId;
    const hasAns = typeof m.learnerAnswer === 'string' && m.learnerAnswer.length > 0;
    push({
      refBase: `mistake:${m.attemptId ?? m.questionId ?? idx}:${m.itemId ?? idx}`,
      ...(sid ? { sourceId: sid } : {}), ...(m.rev !== undefined ? { rev: m.rev } : {}),
      kind: 'mistake', title: m.paperTitle ?? `错题记录 ${idx + 1}`,
      originLabel: '作答记录', text: parts.join('\n'), ...(hasAns ? { learnerOriginal: m.learnerAnswer! } : {}),
    });
  }
  for (const [idx, sp] of (context.stickingPoints ?? []).entries()) {
    if (typeof sp === 'string') {
      push({ refBase: `sticking:${idx}`, kind: 'sticking_point', title: `卡点 ${idx + 1}`, text: sp });
    } else {
      push({
        refBase: `sticking:${sp.id ?? idx}`, ...(sp.id ? { sourceId: sp.id } : {}),
        ...(sp.rev !== undefined ? { rev: sp.rev } : {}),
        kind: 'sticking_point', title: sp.title, originLabel: sp.kind ?? '卡点', text: sp.excerpt,
      });
    }
  }
  if (context.sourceQuestion) {
    const sq = context.sourceQuestion;
    const parts = [
      `题干：${sq.prompt}`,
      sq.answer ? `参考答案：${sq.answer}` : '',
      sq.explanation ? `解析：${sq.explanation}` : '',
      sq.mistakeSummary ? `错因：${sq.mistakeSummary}` : '',
    ].filter(Boolean);
    const hasAns = typeof sq.learnerAnswer === 'string' && sq.learnerAnswer.length > 0;
    push({
      refBase: `question:${sq.id}`, sourceId: sq.id, ...(sq.rev !== undefined ? { rev: sq.rev } : {}),
      kind: 'source_question', title: `原题 ${sq.id}`, originLabel: '题库原题', text: parts.join('\n'),
      ...(hasAns ? { learnerOriginal: sq.learnerAnswer! } : {}),
    });
  }
  for (const [idx, prompt] of (context.existingQuestionPrompts ?? []).entries()) {
    push({ refBase: `prompt:${idx}`, kind: 'existing_prompt', title: `已有题干 ${idx + 1}`, text: prompt });
  }
  return raw;
}

function deduplicateSources(items: readonly RawSourceItem[]): {
  readonly entries: readonly EvidenceRecord[];
  readonly deduplicatedCount: number;
} {
  const entries: EvidenceRecord[] = [];
  const seenRef = new Set<string>();
  const seenContent = new Set<string>();
  let deduplicatedCount = 0;
  for (const item of items) {
    const contentHash = sha256Hex(JSON.stringify([item.kind, item.text, item.learnerOriginal ?? '']));
    if (seenRef.has(item.ref) || seenContent.has(contentHash)) {
      deduplicatedCount += 1;
      continue;
    }
    seenRef.add(item.ref);
    seenContent.add(contentHash);
    entries.push({
      ref: item.ref, ...(item.sourceId ? { sourceId: item.sourceId } : {}), rev: item.rev, kind: item.kind,
      title: item.title, ...(item.originLabel ? { originLabel: item.originLabel } : {}),
      totalChars: item.text.length, structure: inspectStructure(item.text, Boolean(item.learnerOriginal)),
      text: item.text, ...(item.learnerOriginal !== undefined ? { learnerOriginal: item.learnerOriginal } : {}),
    });
  }
  return { entries, deduplicatedCount };
}

export function buildTextbookEvidenceCatalog(context: ConceptAuthoringContext) {
  return deduplicateSources(collectRawSources(context));
}

export function catalogView(entry: EvidenceRecord): TextbookEvidenceCatalogEntry {
  const { ref, sourceId, rev, kind, title, originLabel, totalChars, structure } = entry;
  return {
    ref, ...(sourceId ? { sourceId } : {}), rev, kind, title, ...(originLabel ? { originLabel } : {}),
    totalChars, structure,
  };
}

export async function createEvidenceSession(
  context: ConceptAuthoringContext,
  options: TextbookAuthorOptions = {},
): Promise<TextbookEvidenceSession> {
  const authority = options.authority;
  const limits = {
    maxOpens: clampInt(options.maxEvidenceOpens ?? authority?.maxOpens, DEFAULT_MAX_OPENS, 1, 16),
    maxTotalChars: clampInt(options.maxEvidenceChars ?? authority?.maxTotalChars, DEFAULT_MAX_TOTAL_CHARS, 256, 24_000),
    maxCharsPerOpen: clampInt(options.maxCharsPerOpen ?? authority?.maxCharsPerOpen, DEFAULT_MAX_PER_OPEN, 64, 6_000),
  };
  const rawSources = collectRawSources(context);
  const watermark = authority?.expectedDeletionWatermark ?? await authority?.currentDeletionWatermark?.();
  const excluded: { readonly ref: string; readonly sourceId?: string; readonly reason: string }[] = [];
  const excludedSourceIds = new Set<string>();
  const authorizedMeta = new Map<string, { readonly rev: number; readonly accessEpoch?: string }>();

  if (authority && watermark && authority.currentDeletionWatermark) {
    const live = await authority.currentDeletionWatermark();
    if (live !== watermark) {
      throw new AuthoringError('model_failed', '删除代次已变更，已拒绝启动教材生成。', { cause: 'watermark_changed' });
    }
  }
  if (authority && context.concept?.id) {
    const cRev = context.concept.rev ?? 1;
    const cCheck = await checkAuthoritySource(authority, 'catalog', context.concept.id, cRev, undefined, watermark);
    if (!cCheck.ok) {
      excluded.push({ ref: `${context.concept.id}@${cRev}`, sourceId: context.concept.id, reason: cCheck.reason });
      excludedSourceIds.add(context.concept.id);
      throw new AuthoringError('model_failed', '主概念未通过授权、版本或暂缓核验。', { cause: cCheck.reason });
    }
    authorizedMeta.set(context.concept.id, {
      rev: cRev, ...(cCheck.snapshot?.accessEpoch ? { accessEpoch: cCheck.snapshot.accessEpoch } : {}),
    });
  }
  if (authority) {
    for (const rc of context.relatedConcepts ?? []) {
      const rRev = rc.rev ?? 1;
      const checked = await checkAuthoritySource(authority, 'catalog', rc.id, rRev, undefined, watermark);
      if (!checked.ok) {
        excluded.push({ ref: `${rc.id}@${rRev}`, sourceId: rc.id, reason: checked.reason });
        excludedSourceIds.add(rc.id);
      } else {
        authorizedMeta.set(rc.id, {
          rev: rRev, ...(checked.snapshot?.accessEpoch ? { accessEpoch: checked.snapshot.accessEpoch } : {}),
        });
      }
    }
    for (const cq of context.candidateQuestions ?? []) {
      const checked = await checkAuthoritySource(authority, 'catalog', cq.questionId, cq.rev, undefined, watermark);
      if (!checked.ok) {
        excluded.push({ ref: `${cq.questionId}@${cq.rev}`, sourceId: cq.questionId, reason: checked.reason });
        excludedSourceIds.add(cq.questionId);
      } else {
        authorizedMeta.set(cq.questionId, {
          rev: cq.rev, ...(checked.snapshot?.accessEpoch ? { accessEpoch: checked.snapshot.accessEpoch } : {}),
        });
      }
    }
  }

  // Authorize BEFORE content deduplication so a revoked copy never shadows a valid approved copy.
  const authorizedRaw: (RawSourceItem & { readonly accessEpoch?: string })[] = [];
  for (const item of rawSources) {
    if (!authority) {
      authorizedRaw.push(item);
      continue;
    }
    if (!item.sourceId) {
      excluded.push({ ref: item.ref, reason: 'missing_source_id' });
      continue;
    }
    const checked = await checkAuthoritySource(authority, 'catalog', item.sourceId, item.rev, undefined, watermark);
    if (!checked.ok) {
      excluded.push({ ref: item.ref, sourceId: item.sourceId, reason: checked.reason });
      excludedSourceIds.add(item.sourceId);
      continue;
    }
    const text = checked.snapshot?.text ?? item.text;
    const learnerOriginal = checked.snapshot?.learnerOriginal ?? item.learnerOriginal;
    authorizedRaw.push({
      ...item, text,
      ...(learnerOriginal !== undefined ? { learnerOriginal } : {}),
      ...(checked.snapshot?.accessEpoch ? { accessEpoch: checked.snapshot.accessEpoch } : {}),
    });
  }

  const epochByRef = new Map(authorizedRaw.flatMap(r => (r.accessEpoch ? [[r.ref, r.accessEpoch] as const] : [])));
  const { entries, deduplicatedCount } = deduplicateSources(authorizedRaw);
  const records = new Map<string, EvidenceRecord>();
  for (const entry of entries) {
    const accessEpoch = epochByRef.get(entry.ref);
    records.set(entry.ref, { ...entry, ...(accessEpoch ? { accessEpoch } : {}) });
    if (entry.sourceId) {
      excludedSourceIds.delete(entry.sourceId);
      authorizedMeta.set(entry.sourceId, { rev: entry.rev, ...(accessEpoch ? { accessEpoch } : {}) });
    }
  }
  if (authority && rawSources.length > 0 && records.size === 0) {
    throw new AuthoringError('model_failed', '所有来源均未通过授权、版本或暂缓核验。', { cause: 'access_revoked' });
  }

  const revokedOrStale = new Map<string, string>();
  const windows = new Map<string, EvidenceWindow>();
  const learnerWindows = new Map<string, EvidenceWindow>();
  const openedMeta = new Map<string, { chapters: Set<string>; learnerRead: boolean; learnerText?: string }>();
  const openedFootnotes = new Map<string, TextbookRequiredCondition>();
  const catalog = [...records.values()].map(catalogView);

  const session: TextbookEvidenceSession = {
    catalog, records, authorizedMeta, excluded, excludedSourceIds, revokedOrStale, windows, learnerWindows, openedMeta,
    openedFootnotes, limits, deduplicatedCount, ...(authority ? { authority } : {}),
    ...(watermark ? { watermark } : {}), opens: 0, expandedChars: 0, initialPromptChars: 0,
    async verifyPreDelivery(draft) {
      if (!authority) return;
      if (watermark && authority.currentDeletionWatermark) {
        const live = await authority.currentDeletionWatermark();
        if (live !== watermark) {
          throw new AuthoringError('model_failed', '交付前复核发现删除代次已变更，已中止交付。', {
            cause: 'watermark_changed',
          });
        }
      }
      const toCheck = new Map<string, { id: string; rev: number; epoch?: string }>();
      const enqueueMeta = (id: string, fallbackRev = 1) => {
        const rec = [...records.values()].find(r => r.sourceId === id);
        if (rec?.sourceId) {
          toCheck.set(`${rec.sourceId}@${rec.rev}`, {
            id: rec.sourceId, rev: rec.rev, ...(rec.accessEpoch ? { epoch: rec.accessEpoch } : {}),
          });
          return;
        }
        const meta = authorizedMeta.get(id);
        if (meta) {
          toCheck.set(`${id}@${meta.rev}`, {
            id, rev: meta.rev, ...(meta.accessEpoch ? { epoch: meta.accessEpoch } : {}),
          });
          return;
        }
        toCheck.set(`${id}@${fallbackRev}`, { id, rev: fallbackRev });
      };
      if (context.concept?.id && !excludedSourceIds.has(context.concept.id)) {
        enqueueMeta(context.concept.id, context.concept.rev ?? 1);
      }
      for (const ref of new Set([...windows.keys(), ...learnerWindows.keys()])) {
        const rec = records.get(ref);
        if (rec?.sourceId) {
          toCheck.set(`${rec.sourceId}@${rec.rev}`, {
            id: rec.sourceId, rev: rec.rev, ...(rec.accessEpoch ? { epoch: rec.accessEpoch } : {}),
          });
        }
      }
      const citedIds = new Set([
        ...draft.sourceIds,
        ...draft.sections.flatMap(s => [...(s.sourceIds ?? []), ...(s.questionId ? [s.questionId] : [])]),
      ]);
      for (const id of citedIds) {
        if (excludedSourceIds.has(id) || revokedOrStale.has(id)) {
          throw new AuthoringError('model_failed', `交付前复核拒绝失效来源 ${id}。`, { cause: 'access_revoked' });
        }
        enqueueMeta(id);
      }
      for (const target of toCheck.values()) {
        const res = await checkAuthoritySource(
          authority, 'pre_delivery', target.id, target.rev, target.epoch, watermark,
        );
        if (!res.ok) {
          revokedOrStale.set(target.id, res.reason);
          throw new AuthoringError('model_failed', `交付前复核失败（${res.reason}），已中止交付。`, {
            cause: res.reason,
          });
        }
      }
    },
    report(draft) {
      const opened: TextbookOpenedEvidence[] = [];
      for (const [ref, win] of windows) {
        const rec = records.get(ref);
        const meta = openedMeta.get(ref);
        opened.push({
          ref, ...(rec?.sourceId ? { sourceId: rec.sourceId } : {}), rev: win.rev,
          chapters: meta ? [...meta.chapters] : [],
          readRanges: win.parts.map(({ start, end }) => ({ start, end })),
          omittedRanges: win.omitted,
          readChars: win.parts.reduce((sum, p) => sum + p.text.length, 0),
          totalChars: win.totalChars, complete: win.omitted.length === 0,
        });
      }
      const splitTables = draft.sections.filter(s => s.segmentMeta?.kind === 'table' && s.segmentMeta.part > 1).length;
      const splitLists = draft.sections.filter(s => s.segmentMeta?.kind === 'list' && s.segmentMeta.part > 1).length;
      return {
        catalog, excludedRefs: excluded, opened, deduplicatedCount,
        initialPromptChars: session.initialPromptChars,
        totalExpandedChars: session.expandedChars,
        totalInputChars: session.initialPromptChars + session.expandedChars,
        splitTables, splitLists,
      };
    },
  };
  return session;
}

type ReadItemArgs = {
  readonly ref: string; readonly rev: number; readonly start?: number;
  readonly query?: string; readonly length?: number; readonly chapter?: string;
  readonly includeLearnerOriginal?: boolean;
};

function parseReadRequests(args: Record<string, unknown>): ReadItemArgs[] | null {
  const rawList = Array.isArray(args.requests) ? args.requests.slice(0, 4) : [args];
  const out: ReadItemArgs[] = [];
  for (const item of rawList) {
    if (!isRecord(item) || typeof item.ref !== 'string' || !item.ref.trim()) return null;
    const rev = typeof item.rev === 'number' && Number.isInteger(item.rev) && item.rev >= 1 ? item.rev : null;
    if (rev === null) return null;
    const chapter = typeof item.chapter === 'string' && item.chapter.trim() ? cleanText(item.chapter, 80)
      : typeof args.chapter === 'string' && args.chapter.trim() ? cleanText(args.chapter, 80) : undefined;
    out.push({
      ref: item.ref.trim(), rev, ...(chapter ? { chapter } : {}),
      ...(typeof item.start === 'number' && Number.isInteger(item.start) ? { start: item.start } : {}),
      ...(typeof item.query === 'string' && item.query.trim() ? { query: item.query } : {}),
      ...(typeof item.length === 'number' && Number.isInteger(item.length) ? { length: item.length } : {}),
      ...(item.includeLearnerOriginal === true ? { includeLearnerOriginal: true } : {}),
    });
  }
  return out.length ? out : null;
}

function openLearnerOriginal(
  session: TextbookEvidenceSession, entry: EvidenceRecord,
  meta: { chapters: Set<string>; learnerRead: boolean; learnerText?: string },
) {
  if (!entry.learnerOriginal) return undefined;
  const left = session.limits.maxTotalChars - session.expandedChars;
  if (meta.learnerRead) {
    const existing = session.learnerWindows.get(entry.ref);
    return existing?.omitted.length
      ? { verbatim: true as const, reading: existing }
      : { verbatim: true as const, text: entry.learnerOriginal };
  }
  if (entry.learnerOriginal.length <= left) {
    const lWin: EvidenceWindow = {
      ref: entry.ref, rev: entry.rev, totalChars: entry.learnerOriginal.length,
      parts: [{ start: 0, end: entry.learnerOriginal.length, text: entry.learnerOriginal }], omitted: [],
    };
    session.learnerWindows.set(entry.ref, lWin);
    session.expandedChars += entry.learnerOriginal.length;
    meta.learnerRead = true;
    meta.learnerText = entry.learnerOriginal;
    return { verbatim: true as const, text: entry.learnerOriginal };
  }
  const previewCap = Math.min(left, MAX_PREVIEW_EVIDENCE_CHARS);
  if (previewCap >= 4) {
    const lWin = previewEvidence({ ref: entry.ref, rev: entry.rev }, entry.learnerOriginal, previewCap);
    session.learnerWindows.set(entry.ref, lWin);
    session.expandedChars += lWin.parts.reduce((s, p) => s + p.text.length, 0);
    meta.learnerRead = true;
    meta.learnerText = entry.learnerOriginal;
    return { verbatim: true as const, reading: lWin };
  }
  return { ok: false as const, code: 'limit_exceeded' as const };
}

export function createTextbookEvidenceReader(session: TextbookEvidenceSession): ToolSpec {
  const TOOL_NAME = 'read_textbook_evidence';
  const reqProps = {
    chapter: { type: 'string', minLength: 1, maxLength: 80 },
    ref: { type: 'string', minLength: 1, maxLength: 160 },
    rev: { type: 'integer', minimum: 1 },
    start: { type: 'integer', minimum: 0 },
    query: { type: 'string', minLength: 1, maxLength: 200 },
    length: { type: 'integer', minimum: 4, maximum: 6000 },
    includeLearnerOriginal: { type: 'boolean' },
  };
  return defineToolSpec({
    type: 'function',
    function: {
      name: TOOL_NAME,
      description:
        '按章按需只读展开获准出处目录中的材料与学生原文；每次展开和重开均复核授权、版本、暂缓与删除代次，返回 UTF-16 已读与省略区间。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ...reqProps,
          requests: {
            type: 'array', minItems: 1, maxItems: 4,
            items: { type: 'object', additionalProperties: false, required: ['ref', 'rev'], properties: reqProps },
          },
        },
      },
    },
  }, {
    label: '按章核对获准教材出处',
    access: 'read',
    discoverable: false,
    journaled: false,
    guidedErrors: true,
    async execute(args, ctx) {
      ctx.signal?.throwIfAborted();
      const reqs = parseReadRequests(args);
      if (!reqs) return guidedFailure(TOOL_NAME, 'invalid_args', 'ref');
      const results: Record<string, unknown>[] = [];
      for (const req of reqs) {
        ctx.signal?.throwIfAborted();
        if (session.opens >= session.limits.maxOpens || session.limits.maxTotalChars - session.expandedChars < 4) {
          if (!results.length) return guidedFailure(TOOL_NAME, 'limit_exceeded', 'ref');
          results.push({ ok: false, ref: req.ref, code: 'limit_exceeded' });
          break;
        }
        const entry = session.records.get(req.ref);
        if (!entry) {
          const code = session.excluded.some(e => e.ref === req.ref || e.sourceId === req.ref)
            ? 'access_revoked' : 'not_found';
          if (reqs.length === 1) return guidedFailure(TOOL_NAME, code, 'ref');
          results.push({ ok: false, ref: req.ref, code });
          continue;
        }
        if (entry.rev !== req.rev) {
          if (reqs.length === 1) return guidedFailure(TOOL_NAME, 'basis_stale', 'rev');
          results.push({ ok: false, ref: req.ref, code: 'basis_stale' });
          continue;
        }
        const prev = session.windows.get(entry.ref);
        const stage: TextbookEvidenceStage = prev ? 'reopen' : 'expand';
        if (session.authority) {
          if (!entry.sourceId) {
            if (reqs.length === 1) return guidedFailure(TOOL_NAME, 'access_revoked', 'ref');
            results.push({ ok: false, ref: req.ref, code: 'access_revoked', reason: 'missing_source_id' });
            continue;
          }
          const checked = await checkAuthoritySource(
            session.authority, stage, entry.sourceId, entry.rev, entry.accessEpoch, session.watermark,
          );
          if (!checked.ok) {
            session.revokedOrStale.set(entry.sourceId, checked.reason);
            session.revokedOrStale.set(entry.ref, checked.reason);
            if (reqs.length === 1) return guidedFailure(TOOL_NAME, checked.code, 'ref');
            results.push({ ok: false, ref: req.ref, code: checked.code, reason: checked.reason });
            continue;
          }
        }
        const remaining = session.limits.maxTotalChars - session.expandedChars;
        const perCap = Math.min(session.limits.maxCharsPerOpen, req.length ?? session.limits.maxCharsPerOpen);
        const hasLocator = req.start !== undefined || req.query !== undefined;
        let nextWindow: EvidenceWindow;
        let newlyReadChars = 0;
        if (prev && hasLocator) {
          const priorChars = prev.parts.reduce((s, p) => s + p.text.length, 0);
          const totalBudget = priorChars + Math.min(perCap, remaining);
          if (totalBudget <= priorChars) {
            if (reqs.length === 1) return guidedFailure(TOOL_NAME, 'limit_exceeded', 'length');
            results.push({ ok: false, ref: req.ref, code: 'limit_exceeded' });
            continue;
          }
          try {
            const loc = evidenceLocator({
              ref: entry.ref, rev: entry.rev,
              ...(req.query !== undefined ? { query: req.query } : { start: req.start! }),
            }, prev);
            nextWindow = expandEvidence(prev, entry.text, loc, totalBudget);
          } catch {
            if (reqs.length === 1) return guidedFailure(TOOL_NAME, 'invalid_args', req.query ? 'query' : 'start');
            results.push({ ok: false, ref: req.ref, code: 'invalid_args' });
            continue;
          }
          newlyReadChars = nextWindow.parts.reduce((s, p) => s + p.text.length, 0) - priorChars;
        } else if (prev) {
          nextWindow = prev;
        } else {
          const openLen = Math.min(entry.text.length, perCap, remaining, MAX_PREVIEW_EVIDENCE_CHARS);
          if (openLen < 4 && entry.text.length >= 4) {
            if (reqs.length === 1) return guidedFailure(TOOL_NAME, 'limit_exceeded', 'length');
            results.push({ ok: false, ref: req.ref, code: 'limit_exceeded' });
            continue;
          }
          nextWindow = entry.text.length < 4
            ? {
                ref: entry.ref, rev: entry.rev, totalChars: entry.text.length,
                parts: [{ start: 0, end: entry.text.length, text: entry.text }], omitted: [],
              }
            : previewEvidence({ ref: entry.ref, rev: entry.rev }, entry.text, openLen);
          newlyReadChars = nextWindow.parts.reduce((s, p) => s + p.text.length, 0);
        }
        session.windows.set(entry.ref, nextWindow);
        session.opens += 1;
        session.expandedChars += Math.max(0, newlyReadChars);
        const meta = session.openedMeta.get(entry.ref) ?? { chapters: new Set<string>(), learnerRead: false };
        if (req.chapter) meta.chapters.add(req.chapter);
        const learnerPayload = req.includeLearnerOriginal !== false
          ? openLearnerOriginal(session, entry, meta) : undefined;
        session.openedMeta.set(entry.ref, meta);
        for (const fn of extractReadMarkdownFootnotes(entry.text, nextWindow, entry.sourceId ?? entry.ref)) {
          session.openedFootnotes.set(fn.id, fn);
        }
        results.push({
          ok: true, ref: entry.ref, ...(entry.sourceId ? { sourceId: entry.sourceId } : {}), rev: entry.rev,
          ...(req.chapter ? { chapter: req.chapter } : {}),
          reading: nextWindow, complete: nextWindow.omitted.length === 0,
          ...(learnerPayload ? { learnerOriginal: learnerPayload } : {}),
        });
      }
      return {
        content: JSON.stringify({
          ok: results.some(r => r.ok === true),
          items: results,
          remainingOpens: Math.max(0, session.limits.maxOpens - session.opens),
          remainingChars: Math.max(0, session.limits.maxTotalChars - session.expandedChars),
        }),
      };
    },
  });
}

export function buildEvidenceCoverage(
  session: TextbookEvidenceSession | undefined, gaps: readonly string[],
): TextbookEvidenceCoverage | undefined {
  if (!session) return undefined;
  const readRanges = [...session.windows.entries()].map(([ref, win]) => {
    const rec = session.records.get(ref);
    return {
      ref, ...(rec?.sourceId ? { sourceId: rec.sourceId } : {}), rev: win.rev,
      read: win.parts.map(({ start, end }) => ({ start, end })),
      omitted: win.omitted, complete: win.omitted.length === 0,
    };
  });
  const omittedRefs = session.catalog
    .map(c => c.ref)
    .filter(ref => !session.windows.has(ref) || (session.windows.get(ref)?.omitted.length ?? 0) > 0);
  if (!readRanges.length && !omittedRefs.length && !gaps.length) return undefined;
  return { readRanges, omittedRefs, gaps };
}
