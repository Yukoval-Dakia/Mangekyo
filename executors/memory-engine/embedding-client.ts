import type { EmbeddingProfileName, RecallDegradationCause } from '@mangekyo/contracts/recall';
import { EMBEDDING_PROFILES } from './embedding-profiles.ts';

export type EmbeddingVector = { readonly model: string; readonly vector: readonly number[] };
export type EmbeddingQueryTask = EmbeddingProfileName;
type EmbeddingFailure = { readonly cause: RecallDegradationCause; readonly detail?: string };
export type EmbeddingOutcome = { readonly embedding: EmbeddingVector } | EmbeddingFailure;

export function buildQwen3QueryInstruction(query: string, task: EmbeddingQueryTask = 'tutoring'): string {
  const cleaned = query.trim();
  if (!cleaned) return '';
  return `Instruct: ${EMBEDDING_PROFILES[task]}\nQuery: ${cleaned}`;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]', 'host.docker.internal']);

export function resolveLocalEmbeddingConfig(env: NodeJS.ProcessEnv = process.env): {
  readonly endpoint: string;
  readonly model: string;
  readonly dimensions?: number;
  readonly timeoutMs: number;
} | undefined {
  const raw = env.MANGEKYO_EMBEDDING_URL?.trim();
  if (!raw) return undefined;
  let parsed: URL;
  try { parsed = new URL(raw); } catch { return undefined; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return undefined;
  // A8-20: never serialize userinfo into the endpoint — coverage/status surfaces would leak credentials.
  if (parsed.username || parsed.password) return undefined;
  const endpoint = parsed.pathname.endsWith('/embeddings')
    ? parsed.toString()
    : new URL('/v1/embeddings', parsed.origin).toString();
  const model = env.MANGEKYO_EMBEDDING_MODEL?.trim() || 'mangekyo-stem-embed-v1';
  const dimNum = env.MANGEKYO_EMBEDDING_DIM ? Number(env.MANGEKYO_EMBEDDING_DIM) : NaN;
  const dimensions = Number.isInteger(dimNum) && dimNum >= 32 && dimNum <= 4096 ? dimNum : undefined;
  const timeoutRaw = env.MANGEKYO_EMBEDDING_TIMEOUT_MS ? Number(env.MANGEKYO_EMBEDDING_TIMEOUT_MS) : 1500;
  const timeoutMs = Number.isFinite(timeoutRaw) ? Math.max(100, Math.min(10_000, Math.round(timeoutRaw))) : 1500;
  return { endpoint, model, ...(dimensions ? { dimensions } : {}), timeoutMs };
}

export function normalizeVector(raw: unknown): number[] | undefined {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 4096) return undefined;
  if (!raw.every(value => typeof value === 'number' && Number.isFinite(value))) return undefined;
  const scale = raw.reduce((max, value: number) => Math.max(max, Math.abs(value)), 0);
  if (!scale) return undefined;
  const vector = raw.map((value: number) => value / scale);
  const norm = Math.hypot(...vector);
  return vector.map(value => value / norm);
}

type EmbeddingOptions = {
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
  readonly inputType?: 'query' | 'document';
  readonly task?: EmbeddingQueryTask;
  readonly timeoutMs?: number;
};
type TextsOutcome =
  | { readonly model: string; readonly vectors: readonly (readonly number[] | undefined)[]; readonly config: NonNullable<ReturnType<typeof resolveLocalEmbeddingConfig>> }
  | EmbeddingFailure;

async function requestEmbeddings(texts: readonly string[], options?: EmbeddingOptions): Promise<TextsOutcome> {
  if (!texts.length) return { cause: 'embedding_empty_vector' };
  const cfg = resolveLocalEmbeddingConfig(options?.env);
  if (!cfg) return { cause: 'embedding_unconfigured' };
  const indexed: Array<{ pos: number; text: string }> = [];
  for (let i = 0; i < texts.length; i += 1) {
    const trimmed = texts[i]!.trim();
    if (!trimmed) continue;
    const formatted = options?.inputType === 'query'
      ? buildQwen3QueryInstruction(trimmed, options?.task ?? 'tutoring')
      : trimmed;
    indexed.push({ pos: i, text: formatted.slice(0, 2048) });
  }
  if (!indexed.length) return { cause: 'embedding_empty_vector' };
  const controller = new AbortController();
  const timeoutMs = options?.timeoutMs ?? (indexed.length > 1 ? Math.max(cfg.timeoutMs * 4, 10_000) : cfg.timeoutMs);
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await (options?.fetchImpl ?? fetch)(cfg.endpoint, {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: cfg.model,
        input: indexed.length === 1 ? indexed[0]!.text : indexed.map(item => item.text),
        ...(options?.inputType ? { input_type: options.inputType } : {}),
        ...(cfg.dimensions ? { dimensions: cfg.dimensions } : {}),
      }),
      signal: controller.signal,
    });
    if (!res.ok) return { cause: 'embedding_unconfigured', detail: `http_${res.status}` };
    // A8-19: a rogue/compromised loopback endpoint must not buffer an unbounded JSON body into the heap.
    const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
    if (Number(res.headers.get('content-length')) > MAX_RESPONSE_BYTES) {
      await res.body?.cancel().catch(() => {});
      return { cause: 'embedding_unconfigured', detail: 'response_too_large' };
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of res.body ?? []) {
      size += chunk.byteLength;
      if (size > MAX_RESPONSE_BYTES) return { cause: 'embedding_unconfigured', detail: 'response_too_large' };
      chunks.push(chunk);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { model?: unknown; data?: Array<{ index?: unknown; embedding?: unknown }> };
    if (!Array.isArray(body?.data) || !body.data.length || body.data.length > indexed.length) {
      return { cause: 'embedding_empty_vector' };
    }
    const vectors = new Array<readonly number[] | undefined>(texts.length).fill(undefined);
    let validCount = 0;
    for (let i = 0; i < body.data.length; i += 1) {
      const entry = body.data[i];
      const slot = typeof entry?.index === 'number' && Number.isInteger(entry.index) ? entry.index : i;
      const mapped = indexed[slot];
      if (!mapped) continue;
      const vec = normalizeVector(entry?.embedding);
      if (vec) {
        vectors[mapped.pos] = vec;
        validCount += 1;
      }
    }
    if (!validCount) return { cause: 'embedding_empty_vector' };
    const model = typeof body?.model === 'string' && body.model.trim() ? body.model.trim() : cfg.model;
    return { model, vectors, config: cfg };
  } catch (error) {
    return controller.signal.aborted || (error as Error)?.name === 'AbortError'
      ? { cause: 'embedding_timeout' }
      : { cause: 'embedding_unconfigured', detail: 'request_failed' };
  } finally {
    clearTimeout(timer);
  }
}

export async function embedTextsLocal(
  texts: readonly string[],
  options?: EmbeddingOptions,
): Promise<{ readonly model: string; readonly vectors: readonly (readonly number[] | undefined)[] } | undefined> {
  const outcome = await requestEmbeddings(texts, options);
  return 'vectors' in outcome ? { model: outcome.model, vectors: outcome.vectors } : undefined;
}

export async function embedTextLocal(
  text: string,
  options?: EmbeddingOptions,
): Promise<EmbeddingVector | undefined> {
  const outcome = await embedTextOutcome(text, options);
  return 'embedding' in outcome ? outcome.embedding : undefined;
}

export async function embedTextOutcome(text: string, options?: EmbeddingOptions): Promise<EmbeddingOutcome> {
  const outcome = await requestEmbeddings([text], { ...options, inputType: options?.inputType ?? 'query' });
  if ('cause' in outcome) return outcome;
  const vector = outcome.vectors[0];
  if (!vector?.length) return { cause: 'embedding_empty_vector' };
  const { model, dimensions } = outcome.config;
  if (dimensions !== undefined && vector.length !== dimensions) return { cause: 'embedding_dim_mismatch' };
  if (outcome.model !== model) return { cause: 'embedding_unconfigured', detail: 'model_mismatch' };
  return { embedding: { model: outcome.model, vector } };
}
