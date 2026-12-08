/**
 * Asynchronous embedding indexer for `retrieval_embeddings`: reads authorized searchable text from
 * `retrieval_index` (maintained fail-closed by kernel triggers) and populates
 * `(learner_id, fact_id, rev, model, dim, vec)` for the active local model; old model rows coexist.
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
  const actualModel = cfg.model;

  const finish = async (ok: boolean) => ({
    configured: true, ok, model: actualModel, dim: actualDim, indexed,
    remaining: (await readEmbeddingCoverage(db, learner, options?.env)).missingForActive,
  });
  while (indexed < maxItems) {
    const limit = Math.min(batchSize, maxItems - indexed);
    const rows = await readPendingEmbeddingRows(asDbQuery(db), learner, {
      model: cfg.model,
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
    // A8-18: pin storage/lookup to the configured model & dimension — a provider reporting a
    // different model/length must not mint rows that stay pending and re-embed forever.
    if (!batch || batch.model !== cfg.model) return finish(false);
    const batchDim = batch.vectors.find(vec => vec?.length)?.length;
    const toUpsert = rows.flatMap((row, i) => {
      const vec = batch.vectors[i];
      if (!vec?.length || vec.length !== batchDim || (cfg.dimensions !== undefined && vec.length !== cfg.dimensions)) return [];
      actualDim = vec.length;
      return [{ factId: row.factId, rev: row.rev, model: actualModel, vec }];
    });
    const batchInserted = await upsertRetrievalEmbeddings(asDbQuery(db), learner, toUpsert);
    indexed += batchInserted;
    if (rows.length < limit || batchInserted === 0) break;
  }

  return finish(true);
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
  let running = false, rerun = false, stopped = false;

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
