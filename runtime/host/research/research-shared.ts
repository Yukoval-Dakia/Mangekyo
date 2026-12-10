import {
  requestCompletion, TeachingError, type CompletionTransport, type ProviderHooks, type TeachingProvider,
} from '@mangekyo/executor-llm-transport';
import { isLocalZeroCostProvider } from '@mangekyo/teaching/authoring-shared';
import {
  createAuthorizedFactReader,
  isFactUnavailable,
  listFactIds,
  listFactsStatus,
  readAvailable,
  readCurrentFactValues,
  type Db,
  type FactId,
  type FactIdsQuery,
  type FactSnapshot,
  type Json,
  type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import type { createExternalSourceGuard, ExternalSourceRecipient } from '../core/context.ts';
import { RequestError, runConfirmedEndpointEffect } from '../core/endpoint-kit.ts';
import { stableId, studioHost } from '../core/identity.ts';
import { trySync } from '../core/read-support.ts';
import { resolveSource } from '../knowledge/source-read.ts';

export function facultyModelBudget(usd: number) {
  let remaining = Math.floor(usd * 1_000_000);
  return (routeId: string, authorize: () => Promise<void>): CompletionTransport => {
    const transport: CompletionTransport = async (
      endpoint: string, body: string, key: string | undefined, requestId: string,
      hooks: ProviderHooks, provider: TeachingProvider, signal?: AbortSignal,
    ) => {
      const rates = JSON.parse(process.env.MANGEKYO_FACULTY_MODEL_RATES ?? '{}') as Record<
        string,
        { model: string; inputPerMillion: number; outputPerMillion: number }
      >;
      const rate =
        rates[routeId] ??
        (isLocalZeroCostProvider(provider) ? { model: provider.model, inputPerMillion: 0, outputPerMillion: 0 } : undefined);
      if (
        !rate ||
        rate.model !== provider.model ||
        ![rate.inputPerMillion, rate.outputPerMillion].every(v => Number.isFinite(v) && v >= 0)
      ) {
        throw new TeachingError('provider_configuration', '教研模型缺少可核对的价格上限。');
      }
      const { max_tokens, messages } = JSON.parse(body) as { max_tokens: number; messages: unknown[] };
      const maximum = Math.ceil(
        (Buffer.byteLength(body) + 64 * messages.length + 256) * rate.inputPerMillion + max_tokens * rate.outputPerMillion,
      );
      let reserved = 0;
      const response = await requestCompletion(
        endpoint,
        body,
        key,
        requestId,
        {
          ...hooks,
          async dispatchRequest(send) {
            if (!Number.isSafeInteger(maximum) || maximum > remaining)
              throw new TeachingError('evidence_limit', '本次教研模型调用超出剩余支出。');
            await authorize();
            remaining -= maximum;
            reserved += maximum;
            return hooks.dispatchRequest ? hooks.dispatchRequest(send) : send();
          },
        },
        provider,
        signal,
      );
      if (!('rejectedHttpStatus' in response)) {
        const input = response.usage?.cache_total_input_tokens ?? response.usage?.prompt_tokens;
        const output = response.usage?.completion_tokens;
        if (input !== undefined && output !== undefined && input >= 0 && output >= 0) {
          const actual = Math.ceil(input * rate.inputPerMillion + output * rate.outputPerMillion);
          if (Number.isSafeInteger(actual) && reserved) remaining += maximum - actual;
        }
      }
      return response;
    };
    // requestCompletion already watches each attempt; retries sleep between those attempts.
    return Object.assign(transport, { ownsWatchdog: true });
  };
}

export const MS_PER_DAY = 86_400_000;
export type LiveFactRow = { readonly id: FactId; readonly rev: number; readonly value: unknown };

export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
export const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));
export const purposeAllows = (purposes: readonly string[], required: string) => purposes.includes(required) || purposes.includes('all');
export const finiteProbability = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
export const isResearchUnavailable = (error: unknown, statuses?: readonly number[]): boolean =>
  isFactUnavailable(error) || (error instanceof RequestError && (!statuses || statuses.includes(error.status)));

export { trySync } from '../core/read-support.ts';

export const safeInstant = (value: string): number => {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : Number.NaN;
};

export const canonicalInstant = (value: string, message = '实证时刻无效。'): number => {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new Error(message);
  return ms;
};

export async function listLiveFacts(tx: ReadTransaction, q: FactIdsQuery): Promise<LiveFactRow[]> {
  const ids = await listFactIds(tx, q);
  if (!ids.length) return [];
  const [statuses, values] = await Promise.all([listFactsStatus(tx, ids), readCurrentFactValues(tx, ids)]);
  const revById = new Map(statuses.map(r => [r.id, r.currentRev]));
  const valById = new Map(values.map(r => [r.id, r.value]));
  return ids.flatMap(id => {
    const rev = revById.get(id);
    return rev !== undefined && valById.has(id) ? [{ id, rev, value: valById.get(id) }] : [];
  });
}

export async function parseLiveFacts<T>(
  tx: ReadTransaction,
  q: FactIdsQuery,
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
  const [status] = await listFactsStatus(tx, [id], type);
  if (!status || status.retractedRev !== null) return null;
  const [row] = await readCurrentFactValues(tx, [id]);
  return row ? { id: status.id, rev: status.currentRev, value: row.value } : null;
}

export const factExists = async (tx: ReadTransaction, id: FactId): Promise<boolean> => (await listFactsStatus(tx, [id])).length > 0;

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
  const read = createAuthorizedFactReader(tx, purpose, maySend);
  for (const original of facts) {
    const current = await read.fact(original.ref.id, { mode: 'following' });
    if (current.ref.rev !== original.ref.rev || current.accessEpoch !== original.accessEpoch) {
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
    readonly sourceGuard?: ReturnType<typeof createExternalSourceGuard>;
    readonly missing: () => Error;
  },
  invoke: (requestId: string, transport: ReturnType<ReturnType<typeof facultyModelBudget>>) => Promise<T>,
) {
  const authorize = async () => {
    await opts.route.authorize?.();
    await studioHost(db).snapshot(async tx => {
      await opts.checkActive(tx);
      await recheckFactBasis(
        tx,
        opts.purpose,
        opts.facts.values(),
        opts.route.maySend,
        opts.staleMessage ? { message: opts.staleMessage } : undefined,
      );
    });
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
      const output = await invoke(requestId, opts.budget(opts.route.provider.activeProviderId, authorize));
      return { ...output, servedModelAudit: opts.audit(output.usage.reportedModel) };
    },
  );
}
