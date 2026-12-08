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

  it('rejects userinfo URLs, caps response size, and drops inconsistent provider models (A8-18/19/20)', async () => {
    // A8-20: credentials in the URL must never reach the status/coverage endpoint surface.
    expect(resolveLocalEmbeddingConfig({ MANGEKYO_EMBEDDING_URL: 'http://user:secret-pass@127.0.0.1:4391/v1/embeddings' })).toBeUndefined();
    // A8-19: oversized content-length is rejected without buffering.
    const oversized = await embedTextsLocal(['x'], {
      env: { MANGEKYO_EMBEDDING_URL: 'http://127.0.0.1:4391' },
      fetchImpl: (async () => new Response('{"data":[]}', { status: 200, headers: { 'content-length': String(8 * 1024 * 1024) } })) as typeof fetch,
    });
    expect(oversized).toBeUndefined();
    // A8-19: bodies streaming past the cap are rejected too.
    const huge = 'x'.repeat(5 * 1024 * 1024);
    const streamed = await embedTextsLocal(['x'], {
      env: { MANGEKYO_EMBEDDING_URL: 'http://127.0.0.1:4391' },
      fetchImpl: (async () => new Response(new Blob([huge]), { status: 200 })) as typeof fetch,
    });
    expect(streamed).toBeUndefined();
    // A8-19: more entries than requested inputs is a malformed response.
    const extra = await embedTextsLocal(['x'], {
      env: { MANGEKYO_EMBEDDING_URL: 'http://127.0.0.1:4391' },
      fetchImpl: (async () => new Response(JSON.stringify({
        model: 'mangekyo-stem-embed-v1', data: [{ index: 0, embedding: [1, 0] }, { index: 1, embedding: [0, 1] }],
      }), { status: 200 })) as typeof fetch,
    });
    expect(extra).toBeUndefined();
  });

  it('pins backfill to the configured model/dimension instead of re-embedding mismatched rows forever (A8-18)', async () => {
    const { syncRetrievalEmbeddings } = await import('./embedding-backfill.ts');
    const queries: { sql: string; params?: readonly unknown[] | undefined }[] = [];
    let stored = false;
    const db = {
      async query(sql: string, params?: readonly unknown[]) {
        queries.push(params === undefined ? { sql } : { sql, params });
        if (sql.includes('INSERT INTO retrieval_embeddings')) { stored = true; return { rows: [], rowCount: 1 }; }
        if (sql.includes('textToEmbed')) {
          // A freshly stored row must not be re-selected as pending on the next batch read.
          return stored ? { rows: [], rowCount: 0 } : { rows: [{ factId: 'f1', rev: 1, textToEmbed: 'text' }], rowCount: 1 };
        }
        return { rows: [{ total: 0, active: 0 }], rowCount: 1 };
      },
    };
    // Provider reports a DIFFERENT model name — rows must not be stored under it, and sync reports not-ok.
    const mismatch = await syncRetrievalEmbeddings(db as never, 'learner', {
      env: { MANGEKYO_EMBEDDING_URL: 'http://127.0.0.1:4391', MANGEKYO_EMBEDDING_MODEL: 'pinned-model' },
      fetchImpl: (async () => new Response(JSON.stringify({
        model: 'aliased-other-model', data: [{ index: 0, embedding: [1, 0] }],
      }), { status: 200 })) as typeof fetch,
    });
    expect(mismatch.ok).toBe(false);
    expect(queries.some(q => q.sql.includes('INSERT INTO retrieval_embeddings'))).toBe(false);
    // Matching model + consistent dims store under the configured model.
    queries.length = 0;
    stored = false;
    const pinned = await syncRetrievalEmbeddings(db as never, 'learner', {
      env: { MANGEKYO_EMBEDDING_URL: 'http://127.0.0.1:4391', MANGEKYO_EMBEDDING_MODEL: 'pinned-model', MANGEKYO_EMBEDDING_DIM: '64' },
      fetchImpl: (async () => new Response(JSON.stringify({
        model: 'pinned-model', data: [{ index: 0, embedding: Array.from({ length: 64 }, (_, i) => (i === 0 ? 1 : 0)) }],
      }), { status: 200 })) as typeof fetch,
    });
    expect(queries.some(q => q.sql.includes('INSERT INTO retrieval_embeddings') && q.params?.[3] === 'pinned-model')).toBe(true);
    expect(pinned.indexed).toBe(1);
    // Dimension mismatch against configured dim is dropped, never re-minting inconsistent rows.
    queries.length = 0;
    stored = false;
    const dimShift = await syncRetrievalEmbeddings(db as never, 'learner', {
      env: { MANGEKYO_EMBEDDING_URL: 'http://127.0.0.1:4391', MANGEKYO_EMBEDDING_MODEL: 'pinned-model', MANGEKYO_EMBEDDING_DIM: '512' },
      fetchImpl: (async () => new Response(JSON.stringify({
        model: 'pinned-model', data: [{ index: 0, embedding: [1, 0] }],
      }), { status: 200 })) as typeof fetch,
    });
    expect(queries.some(q => q.sql.includes('INSERT INTO retrieval_embeddings'))).toBe(false);
    expect(dimShift.indexed).toBe(0);
  });
});
