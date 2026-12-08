/**
 * Fail-closed, loopback-only local embedding client for executors/memory-engine.
 *
 * Bridges Mangekyo's retrieval_embeddings & entity-resolver vector hooks to a
 * local fine-tuned STEM embedding server (e.g. mangekyo-stem-embed-v1 served via
 * research/gpu-lab/stem-embedding/serve_embed.py or any loopback OpenAI-compatible
 * /v1/embeddings endpoint). Returns undefined immediately with zero overhead when
 * MANGEKYO_EMBEDDING_URL is unset, non-loopback, or unreachable.
 */
import type { RetrievalPorts } from './retrieve.ts';

export type EmbeddingVector = { readonly model: string; readonly vector: readonly number[] };
export type EmbeddingQueryTask = 'tutoring' | 'dedup' | 'dialectic';
export type EmbedTextFn = (text: string) => Promise<EmbeddingVector | undefined>;

const QUERY_TASK_INSTRUCTIONS: Readonly<Record<EmbeddingQueryTask, string>> = {
  tutoring: 'Given a learner tutoring/memory query, retrieve relevant misconceptions, rules, verified playbooks, and prior study evidence.',
  dedup: 'Given a candidate learner memory statement, retrieve existing memories that assert the same or contradicting fact.',
  dialectic: 'Given a diagnostic question about a learner, retrieve supporting and contradicting evidence, reasoning chains, and verified playbooks.',
};

export function buildQwen3QueryInstruction(query: string, task: EmbeddingQueryTask = 'tutoring'): string {
  const cleaned = query.trim();
  if (!cleaned) return '';
  if (cleaned.startsWith('Instruct:')) return cleaned;
  return `Instruct: ${QUERY_TASK_INSTRUCTIONS[task]}\nQuery: ${cleaned}`;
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
  const vec = new Array<number>(raw.length);
  let sumSq = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const v = raw[i];
    if (typeof v !== 'number' || !Number.isFinite(v)) return undefined;
    vec[i] = v;
    sumSq += v * v;
  }
  if (sumSq <= 0) return undefined;
  const norm = Math.sqrt(sumSq);
  for (let i = 0; i < vec.length; i += 1) vec[i] = vec[i]! / norm;
  return vec;
}

export async function embedTextsLocal(
  texts: readonly string[],
  options?: {
    readonly env?: NodeJS.ProcessEnv;
    readonly fetchImpl?: typeof fetch;
    readonly inputType?: 'query' | 'document';
    readonly task?: EmbeddingQueryTask;
    readonly timeoutMs?: number;
  },
): Promise<{ readonly model: string; readonly vectors: readonly (readonly number[] | undefined)[] } | undefined> {
  if (!texts.length) return undefined;
  const cfg = resolveLocalEmbeddingConfig(options?.env);
  if (!cfg) return undefined;
  const indexed: Array<{ pos: number; text: string }> = [];
  for (let i = 0; i < texts.length; i += 1) {
    const trimmed = texts[i]!.trim();
    if (!trimmed) continue;
    const formatted = options?.inputType === 'query'
      ? buildQwen3QueryInstruction(trimmed, options?.task ?? 'tutoring')
      : trimmed;
    indexed.push({ pos: i, text: formatted.slice(0, 2048) });
  }
  if (!indexed.length) return undefined;
  const controller = new AbortController();
  const timeoutMs = options?.timeoutMs ?? (indexed.length > 1 ? Math.max(cfg.timeoutMs * 4, 10_000) : cfg.timeoutMs);
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await (options?.fetchImpl ?? fetch)(cfg.endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: cfg.model,
        input: indexed.length === 1 ? indexed[0]!.text : indexed.map(item => item.text),
        ...(options?.inputType ? { input_type: options.inputType } : {}),
        ...(cfg.dimensions ? { dimensions: cfg.dimensions } : {}),
      }),
      signal: controller.signal,
    });
    if (!res.ok) return undefined;
    // A8-19: a rogue/compromised loopback endpoint must not buffer an unbounded JSON body into the heap.
    const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
    if (Number(res.headers.get('content-length')) > MAX_RESPONSE_BYTES) {
      await res.body?.cancel().catch(() => {});
      return undefined;
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of res.body ?? []) {
      size += chunk.byteLength;
      if (size > MAX_RESPONSE_BYTES) return undefined;
      chunks.push(chunk);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { model?: unknown; data?: Array<{ index?: unknown; embedding?: unknown }> };
    if (!Array.isArray(body?.data) || !body.data.length || body.data.length > indexed.length) return undefined;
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
    if (!validCount) return undefined;
    const model = typeof body?.model === 'string' && body.model.trim() ? body.model.trim() : cfg.model;
    return { model, vectors };
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

export async function embedTextLocal(
  text: string,
  options?: { readonly env?: NodeJS.ProcessEnv; readonly fetchImpl?: typeof fetch; readonly inputType?: 'query' | 'document'; readonly task?: EmbeddingQueryTask },
): Promise<EmbeddingVector | undefined> {
  const result = await embedTextsLocal([text], { ...options, inputType: options?.inputType ?? 'query' });
  const vector = result?.vectors[0];
  return result && vector ? { model: result.model, vector } : undefined;
}

export function withOptionalQueryEmbedding<
  TTx,
  TReq extends { readonly query: string },
  TPorts extends { readonly embedding?: RetrievalPorts['embedding'] },
  TRes,
>(
  driver: (tx: TTx, req: TReq, ports: TPorts) => Promise<TRes>,
  embedFn: EmbedTextFn = embedTextLocal,
): (tx: TTx, req: TReq, ports: Omit<TPorts, 'embedding'> & { readonly embedding?: RetrievalPorts['embedding'] }) => Promise<TRes> {
  return async (tx, req, ports) => {
    const embedding = ports.embedding ?? (req.query.trim() ? await embedFn(req.query) : undefined);
    return driver(tx, req, (embedding ? { ...ports, embedding } : ports) as TPorts);
  };
}
