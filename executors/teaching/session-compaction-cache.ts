/**
 * Ephemeral, non-authoritative background pre-compaction cache for multi-turn companion sessions.
 * Bounded LRU (64 entries) with passive 30-minute TTL (zero background timers) and fail-closed
 * authFingerprint / session invalidation so revoked or care-paused context can never leak across turns.
 */
import { createHash } from 'node:crypto';
import {
  formatCommittedCompactionSummary,
  type ContextCompactor,
  type ContextMessageLike,
} from '@mangekyo/executor-agent-platform';

const MAX_CACHE_ENTRIES = 64;
const CACHE_TTL_MS = 30 * 60 * 1_000;

export type PrewarmedSessionCheckpoint = Readonly<{
  summary: string;
  compactedThroughTurnId: string;
  strategy: 'llm' | 'deterministic';
}>;

export type SessionCompactionAuthInput = Readonly<{
  caseId: string;
  workspaceRevision?: string | undefined;
  mcpRevision?: string | undefined;
  mcpGrants?: readonly { readonly id: string; readonly url: string; readonly allowedTools: readonly string[] }[] | undefined;
  learningMemoryDigest?: string | undefined;
  memoryId?: string | undefined;
  preference?: string | undefined;
  provider: Readonly<{
    activeProviderId?: string | undefined;
    protocol?: string | undefined;
    baseUrl: string;
    model: string;
    reasoningEffort?: string | undefined;
    accountRevision?: string | undefined;
  }>;
}>;

export type ScheduleSessionCompactionParams = Readonly<{
  sessionId: string;
  anchorTurnId: string;
  parentAnchorTurnId?: string | undefined;
  authFingerprint: string;
  compactedThroughTurnId: string;
  priorCompactedThroughTurnId?: string | undefined;
  messages: readonly ContextMessageLike[];
  maxSummaryTokens: number;
  previousSummary?: string | undefined;
  compactor: ContextCompactor;
  signal?: AbortSignal | undefined;
}>;

export type TakeSessionCompactionQuery = Readonly<{
  sessionId: string;
  anchorTurnId: string;
  authFingerprint: string;
  compactedThroughTurnId: string;
  priorCompactedThroughTurnId?: string | undefined;
  overflowMessages?: readonly ContextMessageLike[] | undefined;
}>;

type CacheEntry = {
  key: string;
  readonly sessionId: string;
  anchorTurnId: string;
  readonly authFingerprint: string;
  readonly compactedThroughTurnId: string;
  readonly priorCompactedThroughTurnId: string;
  readonly messagesDigest: string;
  createdAtMs: number;
  status: 'pending' | 'ready' | 'empty';
  readonly abort: AbortController;
  readonly cleanupSignal: () => void;
  promise: Promise<PrewarmedSessionCheckpoint | null>;
};

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

const makeCacheKey = (sessionId: string, anchorTurnId: string, authFingerprint: string): string =>
  `${sessionId}\0${anchorTurnId}\0${authFingerprint}`;

function digestSessionMessages(messages: readonly ContextMessageLike[]): string {
  return sha256(JSON.stringify(messages.map(m => [m.role, m.content])));
}

export function computeSessionCompactionAuthFingerprint(input: SessionCompactionAuthInput): string {
  const normalizedGrants = [...(input.mcpGrants ?? [])]
    .map(g => ({
      id: g.id,
      url: g.url,
      allowedTools: [...g.allowedTools].sort(),
    }))
    .sort((a, b) => a.id.localeCompare(b.id) || a.url.localeCompare(b.url));
  return sha256(
    JSON.stringify({
      caseId: input.caseId,
      workspaceRevision: input.workspaceRevision ?? null,
      mcpRevision: input.mcpRevision ?? null,
      mcpGrants: normalizedGrants,
      learningMemoryDigest: input.learningMemoryDigest ?? null,
      memoryId: input.memoryId ?? null,
      preference: input.preference ?? null,
      provider: {
        activeProviderId: input.provider.activeProviderId ?? 'default',
        protocol: input.provider.protocol ?? 'openai',
        baseUrl: input.provider.baseUrl,
        model: input.provider.model,
        reasoningEffort: input.provider.reasoningEffort ?? 'high',
        accountRevision: input.provider.accountRevision ?? null,
      },
    }),
  );
}

export class SessionCompactionCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly now: () => number;

  constructor(now: () => number = () => Date.now()) {
    this.now = now;
  }

  private removeKey(key: string, abort: boolean): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    entry.cleanupSignal();
    if (abort) entry.abort.abort();
  }

  private pruneExpired(nowMs: number): void {
    for (const [key, entry] of this.entries) {
      if (nowMs - entry.createdAtMs >= CACHE_TTL_MS) {
        this.removeKey(key, true);
      }
    }
  }

  private touch(key: string, entry: CacheEntry): void {
    this.entries.delete(key);
    this.entries.set(key, entry);
  }

  invalidate(sessionId: string): void {
    this.pruneExpired(this.now());
    for (const [key, entry] of this.entries) {
      if (entry.sessionId === sessionId) {
        this.removeKey(key, true);
      }
    }
  }

  pruneMismatchedAuth(sessionId: string, authFingerprint: string): boolean {
    this.pruneExpired(this.now());
    for (const entry of this.entries.values()) {
      if (entry.sessionId === sessionId && entry.authFingerprint !== authFingerprint) {
        this.invalidate(sessionId);
        return true;
      }
    }
    return false;
  }

  schedule(params: ScheduleSessionCompactionParams): void {
    if (
      !params.sessionId ||
      !params.anchorTurnId ||
      !params.compactedThroughTurnId ||
      !params.messages.length ||
      params.signal?.aborted
    ) {
      return;
    }
    const nowMs = this.now();
    this.pruneExpired(nowMs);
    this.pruneMismatchedAuth(params.sessionId, params.authFingerprint);

    const key = makeCacheKey(params.sessionId, params.anchorTurnId, params.authFingerprint);
    const messagesDigest = digestSessionMessages(params.messages);
    const priorId = params.priorCompactedThroughTurnId ?? '';

    const existing = this.entries.get(key);
    if (existing) {
      const sameSlice =
        existing.compactedThroughTurnId === params.compactedThroughTurnId &&
        existing.priorCompactedThroughTurnId === priorId &&
        existing.messagesDigest === messagesDigest &&
        existing.status !== 'empty';
      if (sameSlice) {
        this.touch(key, existing);
        return;
      }
      this.removeKey(key, true);
    }

    if (params.parentAnchorTurnId) {
      const parentKey = makeCacheKey(params.sessionId, params.parentAnchorTurnId, params.authFingerprint);
      const parentEntry = this.entries.get(parentKey);
      const canPromote =
        parentEntry &&
        parentEntry.compactedThroughTurnId === params.compactedThroughTurnId &&
        parentEntry.priorCompactedThroughTurnId === priorId &&
        parentEntry.messagesDigest === messagesDigest &&
        parentEntry.status !== 'empty';
      if (canPromote) {
        this.entries.delete(parentKey);
        parentEntry.key = key;
        parentEntry.anchorTurnId = params.anchorTurnId;
        parentEntry.createdAtMs = nowMs;
        this.entries.set(key, parentEntry);
        return;
      }
    }

    while (this.entries.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.removeKey(oldestKey, true);
    }

    const abort = new AbortController();
    const onParentAbort = () => abort.abort();
    if (params.signal) params.signal.addEventListener('abort', onParentAbort, { once: true });
    const cleanupSignal = () => {
      params.signal?.removeEventListener('abort', onParentAbort);
    };
    const snapshot = params.messages.map(m => ({ ...m }));
    const entry: CacheEntry = {
      key,
      sessionId: params.sessionId,
      anchorTurnId: params.anchorTurnId,
      authFingerprint: params.authFingerprint,
      compactedThroughTurnId: params.compactedThroughTurnId,
      priorCompactedThroughTurnId: priorId,
      messagesDigest,
      createdAtMs: nowMs,
      status: 'pending',
      abort,
      cleanupSignal,
      promise: Promise.resolve(null),
    };
    this.entries.set(key, entry);

    entry.promise = (async () => {
      try {
        const llmText = await params.compactor(
          snapshot,
          params.maxSummaryTokens,
          params.previousSummary,
          abort.signal,
        );
        if (abort.signal.aborted || !llmText?.trim()) {
          entry.status = 'empty';
          if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key);
          return null;
        }
        const summary = formatCommittedCompactionSummary(llmText);
        if (!summary) {
          entry.status = 'empty';
          if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key);
          return null;
        }
        entry.status = 'ready';
        return {
          summary,
          compactedThroughTurnId: params.compactedThroughTurnId,
          strategy: 'llm' as const,
        };
      } catch {
        entry.status = 'empty';
        if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key);
        return null;
      } finally {
        entry.cleanupSignal();
      }
    })();
  }

  async take(query: TakeSessionCompactionQuery): Promise<PrewarmedSessionCheckpoint | null> {
    const nowMs = this.now();
    this.pruneExpired(nowMs);
    if (this.pruneMismatchedAuth(query.sessionId, query.authFingerprint)) return null;

    const key = makeCacheKey(query.sessionId, query.anchorTurnId, query.authFingerprint);
    const entry = this.entries.get(key);
    if (!entry) return null;

    const priorId = query.priorCompactedThroughTurnId ?? '';
    const digestOk =
      !query.overflowMessages ||
      entry.messagesDigest === digestSessionMessages(query.overflowMessages);
    if (
      entry.compactedThroughTurnId !== query.compactedThroughTurnId ||
      entry.priorCompactedThroughTurnId !== priorId ||
      !digestOk
    ) {
      this.removeKey(key, true);
      return null;
    }

    this.entries.delete(key);
    const checkpoint = await entry.promise.catch(() => null);
    if (!checkpoint || checkpoint.compactedThroughTurnId !== query.compactedThroughTurnId || !checkpoint.summary.trim()) {
      return null;
    }
    return checkpoint;
  }

  size(): number {
    this.pruneExpired(this.now());
    return this.entries.size;
  }
}

const defaultSessionCompactionCache = new SessionCompactionCache();

export const scheduleBackgroundSessionCompaction = (params: ScheduleSessionCompactionParams): void =>
  defaultSessionCompactionCache.schedule(params);

export const takePrewarmedSessionCompaction = (
  query: TakeSessionCompactionQuery,
): Promise<PrewarmedSessionCheckpoint | null> => defaultSessionCompactionCache.take(query);

export const invalidateSessionCompaction = (sessionId: string): void =>
  defaultSessionCompactionCache.invalidate(sessionId);

export const pruneMismatchedSessionCompaction = (sessionId: string, authFingerprint: string): boolean =>
  defaultSessionCompactionCache.pruneMismatchedAuth(sessionId, authFingerprint);
