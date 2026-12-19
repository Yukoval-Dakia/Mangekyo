import type { RecallItem, RecallPacket, RecallWitness } from '@mangekyo/contracts/recall';
import { intakeFactType } from '@mangekyo/module-capture/views/intake-document';
import { assetType, textbookPageType } from '@mangekyo/module-content/views/asset-contract';
import { readLearnerClock, rrfFuse, searchFactsLexical, type FactSnapshot } from '@mangekyo/kernel';
import type { ActivityEvidenceReadScope } from './evidence-read.ts';
import { isSourceFactId } from './source-values.ts';
import { asReadTx, isStorable } from './validation.ts';
import { legacyWorkspaceKinds, sourceSearchExcerpt, workspaceOccurredAt, workspaceRecordKind, workspaceRecordKinds } from './workspace.ts';
import { workbookAttemptType, workbookPaperType } from './workbook-values.ts';
import passageAnnotation from '../facts/passage-annotation.ts';
import { workspaceEntryKinds, workspaceTagLimit } from './workspace-catalog.ts';
import { workspaceEntryType, workspaceShareableTypes } from './workspace-entry-values.ts';
import type { LearningOverviewWitness } from './workspace-values.ts';

export { workspaceOccurredAt, workspaceRecordKind, workspaceRecordKinds } from './workspace.ts';
export const candidateLimit = 256;
// A learning "page" can be a native entry, a textbook asset or a saved textbook
// page. Both recall channels must consider the same eligible source types.
const additionalTypes: Readonly<Record<string, readonly string[]>> = {
  page: [textbookPageType, assetType], question: [assetType], concept: [assetType], material: [intakeFactType],
  note: [passageAnnotation.type],
};
const searchableTypes = new Set([...workspaceShareableTypes, ...Object.values(additionalTypes).flat()]);

export type WorkspaceCandidate = { learner: string } & LearningOverviewWitness;
export type WorkspaceCandidateChannel = { matched: 'semantic'; candidates: readonly WorkspaceCandidate[] };
type WorkspaceRecall = WorkspaceCandidateChannel & { recall: Pick<RecallPacket, 'receipt' | 'degraded' | 'omissions'> };
type LexicalCandidate = WorkspaceCandidate & { fts: boolean; trgm: boolean };
type Match = 'fts' | 'trgm' | 'semantic';
export type SearchFilters = { kinds: readonly string[]; tags: readonly string[]; since: string | null; before?: string;
  exposureFilter: 'exposed' | 'unexposed' | 'unknown' | null };
export type SearchQuery = SearchFilters & { query: string; related?: string; cursor?: string };
export type SearchableWorkspaceSource<Ref> = {
  readonly scope?: unknown;
  readonly kind?: string | undefined; readonly title: string; readonly content: string | number | null;
  readonly tags?: readonly string[] | undefined; readonly links?: readonly string[] | undefined; readonly sourceRef: Ref;
};

export class WorkspaceSearchError extends Error {
  constructor(message: string, readonly field?: string, readonly code: 'invalid_args' | 'basis_stale' = 'invalid_args') { super(message); }
}

export function queryStrings(value: unknown, field: string, allowed?: readonly string[]) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 32 || value.some(item =>
    typeof item !== 'string' || !item.trim() || item.length > workspaceTagLimit || !isStorable(item) ||
    (allowed && !allowed.includes(item)))) {
    throw new WorkspaceSearchError(`${field} 含无效值。`);
  }
  return [...new Set<string>(value)];
}

function parseSince(value: unknown) {
  if (value === undefined) return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value)) {
    throw new WorkspaceSearchError('since 需为 ISO 日期或带时区的 ISO 时间。');
  }
  const [day, time] = [new Date(value.slice(0, 10)), new Date(value)];
  if (Number.isNaN(time.valueOf()) || Number.isNaN(day.valueOf()) || day.toISOString().slice(0, 10) !== value.slice(0, 10))
    throw new WorkspaceSearchError('since 时间无效。');
  return time.toISOString();
}

function submissionDay(value: unknown, kinds: readonly string[]) {
  const date = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(value) ? new Date(value) : undefined;
  if (!date || !Number.isFinite(date.valueOf()) || value !== date.toISOString().slice(0, 10) ||
      date.getUTCFullYear() < 1 || date.getUTCFullYear() >= 9999 || kinds.some(k => k !== 'attempt'))
    throw new WorkspaceSearchError('submittedOn 仅用于交卷，传 UTC 日 YYYY-MM-DD。', 'submittedOn');
  const since = date.toISOString();
  date.setUTCDate(date.getUTCDate() + 1);
  return { kinds: ['attempt'], since, before: date.toISOString() };
}

export function parseWorkspaceSearch(args: Record<string, unknown>): SearchQuery {
  const { query = '', related, cursor, exposureFilter = null } = args;
  if (typeof query !== 'string' || query.length > 300 || !isStorable(query)) throw new WorkspaceSearchError('query 请传不超过 300 字的纯文本关键词。');
  if (related !== undefined && !isSourceFactId(related)) throw new WorkspaceSearchError('related 需要记录 id。');
  if (cursor !== undefined && (typeof cursor !== 'string' || !/^[a-f0-9]{24}:[a-f0-9]{24}$/.test(cursor)))
    throw new WorkspaceSearchError('请使用上次结果中的 cursor。', 'cursor');
  if (args.kind !== undefined && args.kinds !== undefined) throw new WorkspaceSearchError('请选择 kind 或 kinds。');
  const kinds = queryStrings(args.kind === undefined ? args.kinds : [args.kind], 'kinds', workspaceRecordKinds);
  if (exposureFilter !== null && exposureFilter !== 'exposed' && exposureFilter !== 'unexposed' && exposureFilter !== 'unknown') {
    throw new WorkspaceSearchError('exposureFilter 只能是 exposed、unexposed 或 unknown。');
  }
  if (args.submittedOn !== undefined && (args.since !== undefined || args.conceptId !== undefined))
    throw new WorkspaceSearchError('submittedOn 不能与 since 或概念图查询混用。', 'submittedOn');
  const period = args.submittedOn === undefined ? { kinds, since: parseSince(args.since) } : submissionDay(args.submittedOn, kinds);
  return {
    query: query.trim(), ...period, tags: queryStrings(args.tags, 'tags'), exposureFilter,
    ...(related ? { related } : {}), ...(cursor ? { cursor } : {}),
  };
}

export const unappliedWorkspaceFilters = (filters: SearchFilters) => [
  ...(filters.exposureFilter === 'unexposed' || filters.exposureFilter === 'exposed'
    ? [{ field: 'exposureFilter', reason: 'coverage_unknown', message: '缺少实际展示覆盖，无法确认已曝光或可靠未曝光。' }] : []),
  ...(filters.since && (!filters.kinds.length || filters.kinds.some(kind => kind !== 'paper'))
    ? [{ field: 'since', reason: 'undated_records_excluded', message: '没有可用发生时间的记录不参加 since 筛选。' }] : []),
];

export async function lexicalCandidates(
  tx: ActivityEvidenceReadScope, criteria: SearchQuery, purpose: string, excluded: readonly string[], outgoing: readonly string[],
) {
  const native = workspaceEntryKinds.filter(kind => criteria.kinds.includes(kind));
  const types = criteria.kinds.length
    ? new Set(criteria.kinds.flatMap(kind => [...(legacyWorkspaceKinds[kind] ?? []), ...(additionalTypes[kind] ?? [])]))
    : new Set(searchableTypes);
  if (native.length) types.add(workspaceEntryType);
  return searchFactsLexical(asReadTx(tx), {
    types: [...types], query: criteria.query, purpose, excludedIds: excluded, limit: candidateLimit + 1,
    ...(native.length ? { entryKindFilter: { type: workspaceEntryType, kinds: native } } : {}),
    ...(criteria.tags.length ? { tags: criteria.tags } : {}),
    ...(criteria.related ? { related: { id: criteria.related, outgoingIds: outgoing } } : {}),
    ...(criteria.since ? { since: {
      iso: criteria.since, ...(criteria.before && { before: criteria.before }),
      attemptType: workbookAttemptType, paperType: workbookPaperType,
    } } : {}),
  });
}

export const candidateKey = (c: WorkspaceCandidate): string => JSON.stringify([c.learner, c.id, c.type, c.rev, c.accessEpoch]);

type RankedItem = Pick<RecallItem, 'witnesses' | 'channels'> & { point: Pick<RecallItem, 'factRef'> };

export function projectWorkspaceRecall(learner: string, input: {
  items: readonly RankedItem[]; vectorMatches: readonly RecallWitness[]; packet: RecallPacket;
}): WorkspaceRecall {
  const { receipt, degraded, omissions } = input.packet;
  const candidates = input.items.flatMap(({ point: { factRef }, channels, witnesses }) => {
    // R3 also ranks n-grams. Only admit the direct witness after ranking and budget allocation.
    if (!factRef || !channels.includes('R3') || receipt.embedding.status !== 'used') return [];
    const direct = witnesses.find(w => w.id === factRef.id && w.rev === factRef.rev);
    if (!direct || !searchableTypes.has(direct.type)) return [];
    const { id, rev, type, epoch } = direct;
    if (!input.vectorMatches.some(w => w.id === id && w.rev === rev && w.type === type && w.epoch === epoch)) return [];
    return [{ learner, id, rev, type, accessEpoch: epoch }];
  });
  return { matched: 'semantic', candidates, recall: { receipt, degraded, omissions } };
}

export function fuseWorkspaceCandidates(lexical: readonly LexicalCandidate[], semantic?: WorkspaceCandidateChannel) {
  const merged = new Map<string, { candidate: WorkspaceCandidate; matched: Set<Match> }>();
  const add = (candidate: WorkspaceCandidate, matches: readonly Match[]) => {
    const key = candidateKey(candidate);
    const existing = merged.get(key) ?? { candidate, matched: new Set<Match>() };
    for (const match of matches) existing.matched.add(match);
    merged.set(key, existing);
    return key;
  };
  const text = lexical.slice(0, candidateLimit).map(c =>
    add(c, [...(c.fts ? ['fts' as const] : []), ...(c.trgm ? ['trgm' as const] : [])]),
  );
  const vectors = semantic?.candidates.slice(0, candidateLimit).map(candidate => add(candidate, [semantic.matched]));
  const ranks = rrfFuse([[...new Set(text)], [...new Set(vectors)]]);
  return [...ranks].map(([key, rank]) => ({ ...merged.get(key)!, rank })).sort((left, right) => right.rank - left.rank);
}

export function projectWorkspaceSearchResult<Ref>(
  source: SearchableWorkspaceSource<Ref>, fact: FactSnapshot, filters: SearchFilters,
  excerptOf = sourceSearchExcerpt,
) {
  const kind = source.kind ?? (fact.type === intakeFactType ? 'material' : workspaceRecordKind(fact.type)) ?? fact.type;
  const tags = source.tags ?? [];
  const time = workspaceOccurredAt(fact);
  if ((filters.kinds.length && !filters.kinds.includes(kind)) || !filters.tags.every(tag => tags.includes(tag)) ||
      (filters.since && (!time || time < filters.since)) || (filters.before && (!time || time >= filters.before)) ||
      (filters.exposureFilter && (filters.exposureFilter !== 'unknown' || kind !== 'question'))) return;
  return {
    id: fact.ref.id, rev: fact.ref.rev, kind, title: source.title,
    excerpt: source.scope === 'submission_only' ? '' : fact.type === assetType && kind === 'question' && typeof source.content === 'string'
      ? source.content.slice(0, 240).toWellFormed() : excerptOf(fact, source.content),
    occurredAt: time, tags, sourceRef: source.sourceRef, ...(kind === 'question' ? { exposure: 'unknown' as const } : {}),
  };
}

async function shortSha256Hex(value: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
  return Array.from(bytes.slice(0, 12), b => b.toString(16).padStart(2, '0')).join('');
}

export async function runWorkspaceSearch<Source extends SearchableWorkspaceSource<Source['sourceRef']>, Witness>(
  tx: ActivityEvidenceReadScope,
  criteria: SearchQuery,
  options: { readonly purpose: string; readonly recipient: string; readonly syntheticIds: readonly string[]; readonly pageSize?: number },
  resolve: (id: string) => Promise<{
    readonly source: Source; readonly fact?: FactSnapshot; readonly opened: readonly Witness[]
  } | undefined>,
  related: Source | undefined,
  semantic: WorkspaceRecall | undefined,
) {
  const pageSize = options.pageSize ?? 8;
  const { cursor, ...query } = criteria;
  if (criteria.related && !related) return;
  const watermarkTick = await readLearnerClock(asReadTx(tx)).catch(() => undefined);
  const { rows, trigramUnavailable } = await lexicalCandidates(tx, criteria, options.purpose, options.syntheticIds, related?.links ?? []);
  const fingerprint = await shortSha256Hex(
    JSON.stringify([tx.learner, options.purpose, options.recipient, watermarkTick, query, trigramUnavailable,
      semantic?.candidates.length ? semantic.candidates.slice(0, candidateLimit) : undefined]),
  );
  const results = [];
  const witnesses: Witness[] = [];
  const returned = new Set<string>();
  let afterCursor = cursor === undefined;
  let nextCursor: string | undefined;
  let lastCursor: string | undefined;
  for (const { candidate, matched } of fuseWorkspaceCandidates(rows, semantic)) {
    if (returned.has(candidate.id) || candidate.learner !== tx.learner ||
        !isSourceFactId(candidate.id) || !searchableTypes.has(candidate.type)) continue;
    const opened = await resolve(candidate.id);
    if (!opened?.source || !opened.fact || opened.fact.type !== candidate.type ||
        opened.fact.ref.rev !== candidate.rev || opened.fact.accessEpoch !== candidate.accessEpoch ||
        (criteria.related && !related?.links?.includes(candidate.id) && !opened.source.links?.includes(criteria.related))) continue;
    if (opened.source.scope === 'submission_only' && criteria.query) continue;
    const result = projectWorkspaceSearchResult<Source['sourceRef']>(opened.source, opened.fact, criteria);
    if (!result) continue;
    const position = `${fingerprint}:${await shortSha256Hex(candidateKey(candidate))}`;
    if (!afterCursor) {
      afterCursor = position === cursor;
      if (afterCursor) returned.add(candidate.id);
      continue;
    }
    if (results.length === pageSize) {
      nextCursor = lastCursor;
      break;
    }
    witnesses.push(...opened.opened);
    results.push({ ...result, matched: [...matched] });
    returned.add(candidate.id);
    lastCursor = position;
  }
  if (!afterCursor) throw new WorkspaceSearchError('查询或记录已变化，请去掉 cursor 重查。', 'cursor', 'basis_stale');
  return {
    results, witnesses, ...(nextCursor ? { cursor: nextCursor } : {}),
    candidateWindow: candidateLimit, unappliedFilters: unappliedWorkspaceFilters(criteria),
    ...(semantic ? { recall: semantic.recall } : {}),
    ...(trigramUnavailable ? { retrievalWarnings: ['pg_trgm_unavailable'] } : {}),
  };
}
