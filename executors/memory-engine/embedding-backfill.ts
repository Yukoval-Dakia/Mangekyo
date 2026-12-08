/**
 * Asynchronous embedding indexer & automatic model-switch backfill for `retrieval_embeddings`.
 *
 * Reads authorized searchable text directly from `retrieval_index` (which is already
 * maintained fail-closed by kernel triggers against retractions, tombstones, and purpose
 * revocation) and populates `(learner_id, fact_id, rev, model, dim, vec)` for the active
 * local embedding model. Old model rows coexist safely under the `(..., model)` primary key.
 */
import {
  readEmbeddingCoverageRows, readPendingEmbeddingRows, upsertRetrievalEmbeddings, type DbQuery,
} from '@mangekyo/kernel';
import { embedTextsLocal, resolveLocalEmbeddingConfig } from './embedding-client.ts';

export type EmbeddingQueryDb = {
  query<Row extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<{ readonly rows: readonly Row[]; readonly rowCount: number }>;
};
const asDbQuery = (db: EmbeddingQueryDb): DbQuery => db as unknown as DbQuery;

export type EmbeddingSyncResult = {
  readonly configured: boolean;
  readonly ok: boolean;
  readonly model: string | null;
  readonly dim: number | null;
  readonly indexed: number;
  readonly remaining: number;
};

export type EmbeddingCoverage = {
  readonly configured: boolean;
  readonly endpoint: string | null;
  readonly model: string | null;
  readonly dim: number | null;
  readonly totalIndexed: number;
  readonly activeEmbedded: number;
  readonly missingForActive: number;
  readonly modelsInStore: readonly { readonly model: string; readonly dim: number; readonly count: number }[];
};

export async function readEmbeddingCoverage(
  db: EmbeddingQueryDb,
  learner: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<EmbeddingCoverage> {
  const cfg = resolveLocalEmbeddingConfig(env);
  const { totalIndexed, activeEmbedded, modelsInStore } = await readEmbeddingCoverageRows(asDbQuery(db), learner, {
    model: cfg?.model ?? null,
    dim: cfg?.dimensions ?? null,
  });
  return {
    configured: Boolean(cfg),
    endpoint: cfg?.endpoint ?? null,
    model: cfg?.model ?? null,
    dim: cfg?.dimensions ?? null,
    totalIndexed,
    activeEmbedded,
    missingForActive: cfg ? Math.max(0, totalIndexed - activeEmbedded) : 0,
    modelsInStore,
  };
}

export async function syncRetrievalEmbeddings(
  db: EmbeddingQueryDb,
  learner: string,
  options?: {
    readonly env?: NodeJS.ProcessEnv;
    readonly fetchImpl?: typeof fetch;
    readonly batchSize?: number;
    readonly maxItems?: number;
  },
): Promise<EmbeddingSyncResult> {
  const cfg = resolveLocalEmbeddingConfig(options?.env);
  if (!cfg) return { configured: false, ok: true, model: null, dim: null, indexed: 0, remaining: 0 };

  const batchSize = Math.max(1, Math.min(64, Math.round(options?.batchSize ?? 24)));
  const maxItems = Math.max(batchSize, Math.min(20_000, Math.round(options?.maxItems ?? 5000)));
  let indexed = 0;
  let actualDim: number | null = cfg.dimensions ?? null;
  let actualModel = cfg.model;

  while (indexed < maxItems) {
    const limit = Math.min(batchSize, maxItems - indexed);
    const rows = await readPendingEmbeddingRows(asDbQuery(db), learner, {
      model: actualModel,
      dim: cfg.dimensions ?? null,
      limit,
    });
    if (!rows.length) break;

    const batch = await embedTextsLocal(
      rows.map(r => r.textToEmbed),
      {
        ...(options?.env ? { env: options.env } : {}),
        ...(options?.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        inputType: 'document',
      },
    );
    if (!batch) {
      const cov = await readEmbeddingCoverage(db, learner, options?.env);
      return { configured: true, ok: false, model: actualModel, dim: actualDim, indexed, remaining: cov.missingForActive };
    }
    actualModel = batch.model;

    const toUpsert = rows.flatMap((row, i) => {
      const vec = batch.vectors[i];
      if (!vec?.length) return [];
      actualDim = vec.length;
      return [{ factId: row.factId, rev: row.rev, model: actualModel, vec }];
    });
    const batchInserted = await upsertRetrievalEmbeddings(asDbQuery(db), learner, toUpsert);
    indexed += batchInserted;
    if (rows.length < limit || batchInserted === 0) break;
  }

  const cov = await readEmbeddingCoverage(db, learner, options?.env);
  return { configured: true, ok: true, model: actualModel, dim: actualDim, indexed, remaining: cov.missingForActive };
}

export function createEmbeddingSyncScheduler(
  db: EmbeddingQueryDb,
  learner: string,
  options?: {
    readonly env?: NodeJS.ProcessEnv;
    readonly fetchImpl?: typeof fetch;
    readonly debounceMs?: number;
    readonly onSynced?: (result: EmbeddingSyncResult) => void;
  },
) {
  const debounceMs = Math.max(50, options?.debounceMs ?? 600);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let rerun = false;
  let stopped = false;

  const run = async () => {
    if (stopped || running) {
      rerun = true;
      return;
    }
    running = true;
    try {
      do {
        rerun = false;
        const result = await syncRetrievalEmbeddings(db, learner, options).catch(() => undefined);
        if (result && result.indexed > 0) options?.onSynced?.(result);
      } while (rerun && !stopped);
    } finally {
      running = false;
    }
  };

  return {
    trigger(immediate = false) {
      if (stopped || !resolveLocalEmbeddingConfig(options?.env)) return;
      if (immediate) {
        if (timer) { clearTimeout(timer); timer = undefined; }
        void run();
        return;
      }
      if (timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        void run();
      }, debounceMs);
      timer.unref?.();
    },
    stop() {
      stopped = true;
      if (timer) { clearTimeout(timer); timer = undefined; }
    },
  };
}
