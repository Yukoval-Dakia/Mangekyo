/**
 * Asynchronous embedding indexer & automatic model-switch backfill for `retrieval_embeddings`.
 *
 * Reads authorized searchable text directly from `retrieval_index` (which is already
 * maintained fail-closed by kernel triggers against retractions, tombstones, and purpose
 * revocation) and populates `(learner_id, fact_id, rev, model, dim, vec)` for the active
 * local embedding model. Old model rows coexist safely under the `(..., model)` primary key.
 */
import { embedTextsLocal, resolveLocalEmbeddingConfig } from './embedding-client.ts';

export type EmbeddingQueryDb = {
  query<Row extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<{ readonly rows: readonly Row[]; readonly rowCount: number }>;
};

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

type MissingRow = {
  readonly fact_id: string;
  readonly rev: number;
  readonly text_to_embed: string;
};

export async function readEmbeddingCoverage(
  db: EmbeddingQueryDb,
  learner: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<EmbeddingCoverage> {
  const cfg = resolveLocalEmbeddingConfig(env);
  const [totalRes, modelsRes, activeRes] = await Promise.all([
    db.query<{ total: number }>(
      `SELECT count(*)::int AS total FROM retrieval_index WHERE learner_id=$1 AND length(btrim(COALESCE(NULLIF(btrim(embed_text), ''), alias_text)))>0`,
      [learner],
    ),
    db.query<{ model: string; dim: number; count: number }>(
      `SELECT model, dim, count(*)::int AS count FROM retrieval_embeddings WHERE learner_id=$1 GROUP BY model, dim ORDER BY count DESC, model`,
      [learner],
    ),
    cfg
      ? db.query<{ count: number }>(
        `SELECT count(*)::int AS count
         FROM retrieval_index i
         JOIN retrieval_embeddings e ON (e.learner_id,e.fact_id,e.rev)=(i.learner_id,i.fact_id,i.rev)
         WHERE i.learner_id=$1 AND length(btrim(COALESCE(NULLIF(btrim(i.embed_text), ''), i.alias_text)))>0 AND e.model=$2 AND ($3::int IS NULL OR e.dim=$3)`,
        [learner, cfg.model, cfg.dimensions ?? null],
      )
      : Promise.resolve({ rows: [{ count: 0 }] }),
  ]);
  const totalIndexed = totalRes.rows[0]?.total ?? 0;
  const activeEmbedded = activeRes.rows[0]?.count ?? 0;
  return {
    configured: Boolean(cfg),
    endpoint: cfg?.endpoint ?? null,
    model: cfg?.model ?? null,
    dim: cfg?.dimensions ?? null,
    totalIndexed,
    activeEmbedded,
    missingForActive: cfg ? Math.max(0, totalIndexed - activeEmbedded) : 0,
    modelsInStore: modelsRes.rows,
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
    const { rows } = await db.query<MissingRow>(
      `SELECT i.fact_id, i.rev, COALESCE(NULLIF(btrim(i.embed_text), ''), i.alias_text) AS text_to_embed
       FROM retrieval_index i
       WHERE i.learner_id=$1 AND length(btrim(COALESCE(NULLIF(btrim(i.embed_text), ''), i.alias_text)))>0
         AND NOT EXISTS (
           SELECT 1 FROM retrieval_embeddings e
           WHERE e.learner_id=i.learner_id AND e.fact_id=i.fact_id AND e.rev=i.rev
             AND e.model=$2 AND ($3::int IS NULL OR e.dim=$3)
         )
       ORDER BY i.occurred_at DESC, i.recorded_tick DESC, i.fact_id
       LIMIT $4`,
      [learner, actualModel, cfg.dimensions ?? null, limit],
    );
    if (!rows.length) break;

    const batch = await embedTextsLocal(
      rows.map(r => r.text_to_embed),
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

    let batchInserted = 0;
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i]!;
      const vec = batch.vectors[i];
      if (!vec?.length) continue;
      actualDim = vec.length;
      const inserted = await db.query(
        `INSERT INTO retrieval_embeddings (learner_id, fact_id, rev, model, dim, vec)
         SELECT i.learner_id, i.fact_id, i.rev, $4::text, $5::int, $6::real[]
         FROM retrieval_index i
         WHERE i.learner_id=$1 AND i.fact_id=$2 AND i.rev=$3
         ON CONFLICT (learner_id, fact_id, rev, model)
         DO UPDATE SET dim=EXCLUDED.dim, vec=EXCLUDED.vec`,
        [learner, row.fact_id, row.rev, actualModel, vec.length, [...vec]],
      );
      if (inserted.rowCount > 0) batchInserted += 1;
    }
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
