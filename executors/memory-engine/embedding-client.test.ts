import { describe, expect, it } from 'vitest';
import { embedTextLocal, normalizeVector, resolveLocalEmbeddingConfig, withOptionalQueryEmbedding } from './embedding-client.ts';

describe('memory-engine local STEM embedding client', () => {
  it('enforces loopback-only URLs and fails closed when unset or remote', () => {
    expect(resolveLocalEmbeddingConfig({})).toBeUndefined();
    expect(resolveLocalEmbeddingConfig({ MANGEKYO_EMBEDDING_URL: 'https://evil.example.com/v1/embeddings' })).toBeUndefined();
    expect(resolveLocalEmbeddingConfig({ MANGEKYO_EMBEDDING_URL: 'http://127.0.0.1:4391', MANGEKYO_EMBEDDING_DIM: '256' })).toMatchObject({
      endpoint: 'http://127.0.0.1:4391/v1/embeddings',
      model: 'mangekyo-stem-embed-v1',
      dimensions: 256,
    });
    expect(resolveLocalEmbeddingConfig({ MANGEKYO_EMBEDDING_URL: 'http://host.docker.internal:4391' })?.endpoint).toBe(
      'http://host.docker.internal:4391/v1/embeddings',
    );
  });

  it('normalizes valid OpenAI-compatible embeddings and injects them into retrieval drivers', async () => {
    expect(normalizeVector([3, 4])).toEqual([0.6, 0.8]);
    expect(normalizeVector([0, 0])).toBeUndefined();
    const res = await embedTextLocal('等价无穷小替换', {
      env: { MANGEKYO_EMBEDDING_URL: 'http://127.0.0.1:4391' },
      fetchImpl: (async () => new Response(JSON.stringify({ model: 'mangekyo-stem-embed-v1', data: [{ embedding: [3, 4] }] }), { status: 200 })) as typeof fetch,
    });
    expect(res).toEqual({ model: 'mangekyo-stem-embed-v1', vector: [0.6, 0.8] });

    let captured: unknown;
    const wrapped = withOptionalQueryEmbedding(async (_tx: null, _req: { query: string }, ports: { embedding?: { model: string; vector: readonly number[] } }) => {
      captured = ports.embedding;
      return 'ok';
    }, async () => res);
    expect(await wrapped(null, { query: '极限' }, {})).toBe('ok');
    expect(captured).toEqual(res);
  });
});
