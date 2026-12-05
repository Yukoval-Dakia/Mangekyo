import { describe, expect, it } from 'vitest';
import { embedTextLocal, embedTextsLocal, normalizeVector, resolveLocalEmbeddingConfig, withOptionalQueryEmbedding } from './embedding-client.ts';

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
      fetchImpl: (async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        expect(body.input_type).toBe('query');
        expect(body.input).toContain('Instruct:');
        expect(body.input).toContain('Query: 等价无穷小替换');
        return new Response(JSON.stringify({ model: 'mangekyo-stem-embed-v1', data: [{ index: 0, embedding: [3, 4] }] }), { status: 200 });
      }) as typeof fetch,
    });
    expect(res).toEqual({ model: 'mangekyo-stem-embed-v1', vector: [0.6, 0.8] });

    const batch = await embedTextsLocal(['链式法则', '   ', '洛必达法则'], {
      env: { MANGEKYO_EMBEDDING_URL: 'http://127.0.0.1:4391', MANGEKYO_EMBEDDING_MODEL: 'mangekyo-stem-embed-qwen3-06b' },
      inputType: 'document',
      fetchImpl: (async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        expect(body).toMatchObject({ input: ['链式法则', '洛必达法则'], input_type: 'document' });
        return new Response(JSON.stringify({ model: 'mangekyo-stem-embed-qwen3-06b', data: [{ index: 0, embedding: [1, 0] }, { index: 1, embedding: [0, 2] }] }), { status: 200 });
      }) as typeof fetch,
    });
    expect(batch).toEqual({ model: 'mangekyo-stem-embed-qwen3-06b', vectors: [[1, 0], undefined, [0, 1]] });

    let captured: unknown;
    const wrapped = withOptionalQueryEmbedding(async (_tx: null, _req: { query: string }, ports: { embedding?: { model: string; vector: readonly number[] } }) => {
      captured = ports.embedding;
      return 'ok';
    }, async () => res);
    expect(await wrapped(null, { query: '极限' }, {})).toBe('ok');
    expect(captured).toEqual(res);
  });
});
