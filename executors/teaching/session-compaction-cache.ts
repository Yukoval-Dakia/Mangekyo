/**
 * Ephemeral, non-authoritative background pre-compaction coordinator for multi-turn companion sessions.
 * Explicitly injected per host lifecycle (zero module-level global mutable state; ADR-0051).
 * Bounded LRU (64 entries) with passive 30-minute TTL and fail-closed authFingerprint / learnerScope
 * invalidation so revoked, deleted, or care-paused context can never leak across turns.
 */
import { createHash } from 'node:crypto';
import {
  formatCommittedCompactionSummary,
  type ContextCompactor,
  type ContextMessageLike,
} from '@mangekyo/executor-agent-platform';

const MAX_CACHE_ENTRIES = 64;
const CACHE_TTL_MS = 30 * 60 * 1_000;

export type SessionCompactionMcpGrant = Readonly<{
  readonly id: string;
  readonly url: string;
  readonly allowedTools: readonly string[];
}>;

export type PrewarmedSessionCheckpoint = Readonly<{
  summary: string;
  compactedThroughTurnId: string;
  strategy: 'llm' | 'deterministic';
  authFingerprint: string;
}>;

export type SessionCompactionAuthInput = Readonly<{
  learnerScope?: string | undefined;
  caseId: string;
  workspaceRevision?: string | undefined;
  mcpRevision?: string | undefined;
  mcpGrants?: readonly SessionCompactionMcpGrant[] | undefined;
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
  learnerScope?: string | undefined;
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
  learnerScope?: string | undefined;
  sessionId: string;
  anchorTurnId: string;
  authFingerprint: string;
  compactedThroughTurnId: string;
  priorCompactedThroughTurnId?: string | undefined;
  overflowMessages?: readonly ContextMessageLike[] | undefined;
}>;

type CacheEntry = {
  key: string;
  readonly learnerScope: string;
  readonly sessionId: string;
  anchorTurnId: string;
  readonly authFingerprint: string;
  readonly compactedThroughTurnId: string;
  readonly priorCompactedThroughTurnId: string;
  readonly messagesDigest: string;
  createdAtMs: number;
  status: 'pending' | 'ready' | 'empty';
  invalidated: boolean;
  readonly abort: AbortController;
  readonly cleanupSignal: () => void;
  promise: Promise<PrewarmedSessionCheckpoint | null>;
};

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

const normalizeScope = (learnerScope?: string): string => {
  const trimmed = learnerScope?.trim();
  return trimmed ? trimmed : 'default';
};

const makeCacheKey = (
  learnerScope: string,
  sessionId: string,
  anchorTurnId: string,
  authFingerprint: string,
): string => `${learnerScope}\0${sessionId}\0${anchorTurnId}\0${authFingerprint}`;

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
      learnerScope: normalizeScope(input.learnerScope),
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

export class SessionCompactionPrewarmer {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly now: () => number;

  constructor(now: () => number = () => Date.now()) {
    this.now = now;
  }

  private removeKey(key: string, abort: boolean): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    if (abort) {
      entry.invalidated = true;
      entry.status = 'empty';
      entry.abort.abort();
    }
    entry.cleanupSignal();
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

  invalidate(sessionId: string, learnerScope?: string): void {
    this.pruneExpired(this.now());
    const scoped = learnerScope !== undefined ? normalizeScope(learnerScope) : undefined;
    for (const [key, entry] of this.entries) {
      if (entry.sessionId === sessionId && (scoped === undefined || entry.learnerScope === scoped)) {
        this.removeKey(key, true);
      }
    }
  }

  invalidateAll(): void {
    for (const key of [...this.entries.keys()]) {
      this.removeKey(key, true);
    }
  }

  pruneMismatchedAuth(sessionId: string, authFingerprint: string, learnerScope?: string): boolean {
    this.pruneExpired(this.now());
    const scope = normalizeScope(learnerScope);
    for (const entry of this.entries.values()) {
      if (
        entry.sessionId === sessionId &&
        entry.learnerScope === scope &&
        entry.authFingerprint !== authFingerprint
      ) {
        this.invalidate(sessionId, scope);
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
      !params.authFingerprint ||
      !params.messages.length ||
      params.signal?.aborted
    ) {
      return;
    }
    const scope = normalizeScope(params.learnerScope);
    const nowMs = this.now();
    this.pruneExpired(nowMs);
    this.pruneMismatchedAuth(params.sessionId, params.authFingerprint, scope);

    const key = makeCacheKey(scope, params.sessionId, params.anchorTurnId, params.authFingerprint);
    const messagesDigest = digestSessionMessages(params.messages);
    const priorId = params.priorCompactedThroughTurnId ?? '';

    const existing = this.entries.get(key);
    if (existing) {
      const sameSlice =
        !existing.invalidated &&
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
      const parentKey = makeCacheKey(
        scope,
        params.sessionId,
        params.parentAnchorTurnId,
        params.authFingerprint,
      );
      const parentEntry = this.entries.get(parentKey);
      const canPromote =
        parentEntry &&
        !parentEntry.invalidated &&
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
      learnerScope: scope,
      sessionId: params.sessionId,
      anchorTurnId: params.anchorTurnId,
      authFingerprint: params.authFingerprint,
      compactedThroughTurnId: params.compactedThroughTurnId,
      priorCompactedThroughTurnId: priorId,
      messagesDigest,
      createdAtMs: nowMs,
      status: 'pending',
      invalidated: false,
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
        if (entry.invalidated || abort.signal.aborted || !llmText?.trim()) {
          entry.status = 'empty';
          if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key);
          return null;
        }
        const summary = formatCommittedCompactionSummary(llmText);
        if (!summary || entry.invalidated || abort.signal.aborted) {
          entry.status = 'empty';
          if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key);
          return null;
        }
        entry.status = 'ready';
        return {
          summary,
          compactedThroughTurnId: params.compactedThroughTurnId,
          strategy: 'llm' as const,
          authFingerprint: params.authFingerprint,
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
    const scope = normalizeScope(query.learnerScope);
    const nowMs = this.now();
    this.pruneExpired(nowMs);
    if (this.pruneMismatchedAuth(query.sessionId, query.authFingerprint, scope)) return null;

    const key = makeCacheKey(scope, query.sessionId, query.anchorTurnId, query.authFingerprint);
    const entry = this.entries.get(key);
    if (!entry || entry.invalidated || entry.status === 'empty') return null;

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

    // Keep entry mapped while awaiting so concurrent invalidation / auth-prune can abort it.
    const result = await entry.promise.catch(() => null);
    const expired = this.now() - entry.createdAtMs >= CACHE_TTL_MS;
    const stillLive = this.entries.get(key) === entry;
    const valid =
      !entry.invalidated &&
      !entry.abort.signal.aborted &&
      !expired &&
      stillLive &&
      entry.authFingerprint === query.authFingerprint &&
      result !== null &&
      result.summary.trim().length > 0 &&
      result.compactedThroughTurnId === query.compactedThroughTurnId &&
      result.authFingerprint === query.authFingerprint;
    if (stillLive) this.entries.delete(key);
    return valid ? result : null;
  }

  size(): number {
    this.pruneExpired(this.now());
    return this.entries.size;
  }
}

export function createSessionCompactionPrewarmer(
  now?: () => number,
): SessionCompactionPrewarmer {
  return new SessionCompactionPrewarmer(now);
}
