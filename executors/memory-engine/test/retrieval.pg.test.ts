import { expect, it } from 'vitest';
import { learnerId } from '../../../kernel/src/declarations/ids.ts';
import { testDatabaseUrl, withLearnerDatabase } from '../../../kernel/test/learner-database.ts';
import { utilizationPrior } from '../ranking.ts';
import { readEmbeddingCoverage, syncRetrievalEmbeddings } from '../embedding-backfill.ts';
import { recallStudyCandidates } from '../retrieve.ts';

const learner = learnerId('00000000000000000000000021');

it.skipIf(!testDatabaseUrl)('clears direct and transitive retrieval rows in the source transaction', () =>
  withLearnerDatabase(learner, async db => {
    for (const change of ['save_only', 'retract', 'erase']) {
      await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
        const sourceId = `origin-${change}`, conceptId = `concept-${change}`, aliasId = `name-${change}`;
        for (const [id, type, data] of [
          [sourceId, 'activity.organizerNote', { markdown: '这段原文不得复制' }],
          [conceptId, 'content.asset', { kind: 'concept', title: '链式法则', blocks: [],
            basis: [{ id: sourceId, rev: 1, epoch: '0', type: 'activity.organizerNote' }], embedding: { model: 'fixture', vector: [0.25, 0.75] } }],
          [aliasId, 'content.knowledgeName', { kind: 'concept', normalized: '复合求导', entityId: conceptId }],
        ] as const) {
          await tx.insert('facts', { learner_id: learner, id, type, current_rev: 1, purpose: ['teaching','storage'], created_tick: tick, changed_tick: tick });
          await tx.insert('fact_revs', { learner_id: learner, fact_id: id, rev: 1, data: JSON.stringify(data), purpose: ['teaching','storage'],
            sticky: false, kind: 'value', author: 'learner', command_id: id, tick });
        }
        const count = async (table: 'retrieval_index' | 'retrieval_embeddings' | 'memory_utilization') =>
          (await tx.query<{ count: number }>(`SELECT count(*)::int FROM ${table} WHERE learner_id=$1 AND fact_id=ANY($2)`,
            [learner, [conceptId, aliasId]])).rows[0]!.count;
        expect(await count('retrieval_index')).toBe(2);
        expect(await count('retrieval_embeddings')).toBe(1);
        if (change === 'save_only') {
          const write = (event: string, feedback: string) => tx.query('SELECT record_retrieval_use($1,$2,1,$3,$4,$5,NULL)',
            [learner, conceptId, event, 'companion_turn', feedback]);
          for (let index = 0; index < 5; index++) await write(String(index), 'unused');
          await write('4', 'unused');
          const score = async () => {
            const { rows: [row] } = await tx.query<{ hits: number; misses: number; streak: number }>(
              'SELECT utilization_hits AS hits, utilization_misses AS misses, miss_streak AS streak FROM retrieval_index WHERE learner_id=$1 AND fact_id=$2',
              [learner, conceptId]);
            return utilizationPrior(row!.hits, row!.misses, row!.streak);
          };
          expect(await count('memory_utilization')).toBe(5);
          const cooled = await score();
          expect(cooled).toBeLessThan(utilizationPrior(0, 5, 4));
          await write('hit', 'used');
          expect(await score()).toBeGreaterThan(cooled);
          await tx.query("UPDATE facts SET purpose=ARRAY['storage'],access_epoch=1 WHERE learner_id=$1 AND id=$2", [learner, sourceId]);
        } else if (change === 'retract') {
          await tx.query('UPDATE facts SET retracted_rev=1,access_epoch=1 WHERE learner_id=$1 AND id=$2', [learner, sourceId]);
        } else {
          await tx.insert('tombstones', { learner_id: learner, id: sourceId, kind: 'fact', generation: tick });
          await tx.query('DELETE FROM fact_revs WHERE learner_id=$1 AND fact_id=$2', [learner, sourceId]);
          await tx.query('DELETE FROM facts WHERE learner_id=$1 AND id=$2', [learner, sourceId]);
        }
        expect(await count('retrieval_index')).toBe(0);
        expect(await count('retrieval_embeddings')).toBe(0);
        expect(await count('memory_utilization')).toBe(0);
        await tx.query('SELECT rebuild_retrieval_fact($1,$2)', [learner, conceptId]);
        expect(await count('retrieval_index')).toBe(0);
        const result = await recallStudyCandidates(tx, { query: '链式法则', anchors: [] }, {
          held: new Set(), async openNode() { return undefined; }, async openEdge() { return undefined; },
          async openCandidate() { throw new Error('Withdrawn candidate reached the reader'); },
        });
        expect(result.items).toEqual([]);
      }));
    }
  }));

it.skipIf(!testDatabaseUrl)('backfills missing retrieval_embeddings and supports dual-model coexistence on model switch', () =>
  withLearnerDatabase(learner, async db => {
    await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
      for (const [id, type, data] of [
        ['src-bf', 'activity.organizerNote', { markdown: '导数笔记' }],
        ['c-bf', 'content.asset', { kind: 'concept', title: '洛必达法则', blocks: [], basis: [{ id: 'src-bf', rev: 1, epoch: '0', type: 'activity.organizerNote' }] }],
      ] as const) {
        await tx.insert('facts', { learner_id: learner, id, type, current_rev: 1, purpose: ['teaching', 'storage'], created_tick: tick, changed_tick: tick });
        await tx.insert('fact_revs', { learner_id: learner, fact_id: id, rev: 1, data: JSON.stringify(data), purpose: ['teaching', 'storage'],
          sticky: false, kind: 'value', author: 'learner', command_id: id, tick });
      }
    }));
    const mockFetch = (model: string, vec: number[]): typeof fetch => (async () =>
      new Response(JSON.stringify({ model, data: [{ index: 0, embedding: vec }] }), { status: 200 })) as typeof fetch;
    const envA = { MANGEKYO_EMBEDDING_URL: 'http://127.0.0.1:4391', MANGEKYO_EMBEDDING_MODEL: 'embed-a', MANGEKYO_EMBEDDING_DIM: '32' };
    const envB = { MANGEKYO_EMBEDDING_URL: 'http://127.0.0.1:4391', MANGEKYO_EMBEDDING_MODEL: 'embed-b', MANGEKYO_EMBEDDING_DIM: '64' };
    const vec32 = Array.from({ length: 32 }, (_, i) => (i === 0 ? 1 : 0));
    const vec64 = Array.from({ length: 64 }, (_, i) => (i === 1 ? 1 : 0));
    expect(await syncRetrievalEmbeddings(db, learner, { env: envA, fetchImpl: mockFetch('embed-a', vec32) })).toMatchObject({ ok: true, model: 'embed-a', dim: 32, indexed: 1, remaining: 0 });
    expect(await syncRetrievalEmbeddings(db, learner, { env: envB, fetchImpl: mockFetch('embed-b', vec64) })).toMatchObject({ ok: true, model: 'embed-b', dim: 64, indexed: 1, remaining: 0 });
    const cov = await readEmbeddingCoverage(db, learner, envB);
    expect(cov).toMatchObject({ configured: true, model: 'embed-b', dim: 64, totalIndexed: 1, activeEmbedded: 1, missingForActive: 0 });
    expect(cov.modelsInStore).toEqual([{ model: 'embed-a', dim: 32, count: 1 }, { model: 'embed-b', dim: 64, count: 1 }]);
  }));
