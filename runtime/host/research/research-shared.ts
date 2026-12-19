import {
  createAuthorizedFactReader,
  isFactUnavailable,
  listLiveFactRows,
  readAvailable,
  type Db,
  type FactId,
  type FactIdsQuery,
  type FactSnapshot,
  type Json,
  type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { agentSources, schedule_agent_job } from './schedule-agent-job.ts';
import type { ExternalSourceGuardPort, ExternalSourceRecipient } from '../core/context.ts';
import { RequestError, runConfirmedEndpointEffect } from '../core/endpoint-kit.ts';
import { stableId, studioHost } from '../core/identity.ts';
import { listMemoryHolds } from '../knowledge/memory-holds.ts';
import { trySync } from '../core/read-support.ts';
import { resolveSource } from '../knowledge/source-read.ts';
import { facultyModelBudget } from '../core/faculty-model-budget.ts';

export { facultyModelBudget };

export const MS_PER_DAY = 86_400_000;
export type LiveFactRow = { readonly id: FactId; readonly rev: number; readonly value: unknown };

export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
export const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));
export { purposeAllows } from '../core/read-support.ts';
export const finiteProbability = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
export const isResearchUnavailable = (error: unknown, statuses?: readonly number[]): boolean =>
  isFactUnavailable(error) || (error instanceof RequestError && (!statuses || statuses.includes(error.status)));

export { trySync } from '../core/read-support.ts';

export const safeInstant = (value: string): number => Date.parse(value);

export const canonicalInstant = (value: string, message = '实证时刻无效。'): number => {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new Error(message);
  return ms;
};

type LiveFilter = Omit<FactIdsQuery, 'includeRetracted' | 'matchHistoricalRevisions'>;
const liveRow = (row: { id: FactId; currentRev: number; data: unknown }): LiveFactRow =>
  ({ id: row.id, rev: row.currentRev, value: row.data });

export async function listLiveFacts(tx: ReadTransaction, q: LiveFilter) {
  return (await listLiveFactRows(tx, { order: 'id', ...q })).map(liveRow);
}

export async function parseLiveFacts<T>(
  tx: ReadTransaction,
  q: LiveFilter,
  parse: (value: unknown) => T,
  opts?: { reverse?: boolean; limit?: number },
): Promise<{ readonly id: FactId; readonly rev: number; readonly parsed: T }[]> {
  let rows = await listLiveFacts(tx, q);
  if (opts?.reverse) rows = rows.reverse();
  if (opts?.limit !== undefined) rows = rows.slice(0, opts.limit);
  return rows.flatMap(row => {
    const parsed = trySync(() => parse(row.value));
    return parsed === undefined ? [] : [{ id: row.id, rev: row.rev, parsed }];
  });
}

export async function readLiveFact(tx: ReadTransaction, id: FactId, type?: string): Promise<LiveFactRow | null> {
  const [row] = await listLiveFactRows(tx, { ids: [id], ...(type !== undefined && { types: [type] }) });
  return row ? liveRow(row) : null;
}

export async function recheckFactBasis(
  tx: ReadTransaction,
  purpose: string,
  facts: Iterable<FactSnapshot>,
  maySend: (fact: FactSnapshot) => boolean,
  options?: {
    readonly message?: string;
    readonly check?: (read: ReturnType<typeof createAuthorizedFactReader>, current: FactSnapshot) => Promise<void>;
  },
) {
  const held = await listMemoryHolds(tx);
  const read = createAuthorizedFactReader(tx, purpose, fact => !held.has(fact.ref.id) && maySend(fact));
  for (const original of facts) {
    let current: FactSnapshot;
    try {
      current = await read.fact(original.ref.id, { mode: 'following' });
    } catch (error) {
      if (held.has(original.ref.id) || isFactUnavailable(error)) {
        throw new RequestError(409, options?.message ?? '教研依据已变更。', 'basis_stale');
      }
      throw error;
    }
    if (held.has(current.ref.id) || current.ref.rev !== original.ref.rev || current.accessEpoch !== original.accessEpoch) {
      throw new RequestError(409, options?.message ?? '教研依据已变更。', 'basis_stale');
    }
    if (options?.check) await options.check(read, current);
  }
  return read;
}

export const openTrackedSource = (
  tx: ReadTransaction,
  id: string,
  purpose: string,
  maySend: ExternalSourceRecipient,
  track: (fact: FactSnapshot) => void,
) => readAvailable(() => resolveSource(tx, id, { recipient: 'workspace', purpose, maySend, track }, 'following'));

export function runBudgetedFacultyEffect<T extends { readonly usage: { readonly reportedModel?: string } }>(
  db: Db,
  opts: {
    readonly scope: string;
    readonly key: string;
    readonly input: Json;
    readonly facts: ReadonlyMap<string, FactSnapshot>;
    readonly purpose: string;
    readonly signal: AbortSignal;
    readonly budget: ReturnType<typeof facultyModelBudget>;
    readonly route: {
      readonly provider: { readonly activeProviderId: string };
      readonly workspaceRevision: string;
      readonly maySend: ExternalSourceRecipient;
      readonly authorize?: () => Promise<void>;
    };
    readonly audit: (reportedModel?: string) => unknown;
    readonly checkActive: (tx: ReadTransaction) => Promise<void>;
    readonly staleMessage?: string;
    readonly sourceGuard?: ExternalSourceGuardPort;
    readonly missing: () => Error;
  },
  invoke: (requestId: string, transport: ReturnType<ReturnType<typeof facultyModelBudget>>, signal: AbortSignal) => Promise<T>,
) {
  // The endpoint already holds a transaction. Transport dispatches recheck in a fresh snapshot.
  const authorize = async (tx: ReadTransaction) => {
    await opts.route.authorize?.();
    await opts.checkActive(tx);
    await recheckFactBasis(
      tx,
      opts.purpose,
      opts.facts.values(),
      opts.route.maySend,
      opts.staleMessage ? { message: opts.staleMessage } : undefined,
    );
  };
  return runConfirmedEndpointEffect(
    db,
    {
      scope: opts.scope,
      requestId: stableId(opts.key, opts.route.provider.activeProviderId, opts.route.workspaceRevision),
      facts: opts.facts,
      signal: opts.signal,
      purpose: opts.purpose,
      maySend: opts.route.maySend,
      ...(opts.sourceGuard ? { sourceGuard: opts.sourceGuard } : {}),
      authorize,
      missing: opts.missing,
      input: opts.input,
    },
    async requestId => {
      const transport = opts.budget(opts.route.provider.activeProviderId, () => studioHost(db).snapshot(authorize));
      const sources = agentSources(opts.facts.values());
      const output = await schedule_agent_job.execute(db, {
        skillId: opts.scope, sources, signal: opts.signal, check: opts.checkActive,
        basisDigest: stableId(JSON.stringify(sources), JSON.stringify(opts.input)),
      }, signal => invoke(requestId, transport, signal));
      return { ...output, servedModelAudit: opts.audit(output.usage.reportedModel) };
    },
  );
}
