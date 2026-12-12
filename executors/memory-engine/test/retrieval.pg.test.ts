import { expect, it } from 'vitest';
import { learnerId } from '../../../kernel/src/declarations/ids.ts';
import { testDatabaseUrl, withLearnerDatabase } from '../../../kernel/test/learner-database.ts';
import { utilizationPrior } from '../ranking.ts';
import { readEmbeddingCoverage, syncRetrievalEmbeddings } from '../embedding-backfill.ts';
import { evaluateLinkBeforeCreate } from '../link-before-create.ts';
import { queryLearnerModel } from '../dialectic.ts';
import { recallStudyCandidates, type IndexCandidate } from '../retrieve.ts';

const learner = learnerId('00000000000000000000000021');

function retrievalFixture(vector: readonly number[], deep = false) {
  return {
    embedding: { model: 'stem-512', vector },
    async openNode() { return undefined; },
    async openEdge() { return undefined; },
    async openCandidate(row: IndexCandidate) {
      return {
        pedagogy: 0.9,
        witnesses: [{ id: row.id, rev: row.rev, epoch: row.epoch, type: row.type, mode: 'following' as const }],
        point: {
          lane: 'soft' as const, topic: deep || row.type === 'learner.playbook' ? 'context' as const : 'misconception' as const,
          text: row.terms.slice(0, 60), state: 'active' as const, why: deep ? 'dialectic' : 'pg18-test',
          sourceRefs: [{ id: row.id, rev: row.rev }], factRef: { id: row.id, rev: row.rev }, priority: 0, truncated: false,
        },
      };
    },
  };
}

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

it.skipIf(!testDatabaseUrl)('uses pgvector halfvec(512) HNSW index, splits posttest_positive polarity, and indexes playbooks/directives untruncated', () =>
  withLearnerDatabase(learner, async db => {
    const vec512 = Array.from({ length: 512 }, (_, i) => (i === 0 ? 1 : 0));
    const longText = '在求复合函数导数时容易忘记乘以内层导数链式因子，尤其是在三角函数与指数函数嵌套求导的步骤里必须逐层剥离并显式写出内层导数。';
    await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
      for (const [id, type, data] of [
        ['src-v24', 'activity.organizerNote', { markdown: 'source note' }],
        ['pitfall-1', 'companion.memoryAssertion', {
          kind: 'misconception', text: longText,
          evidence_refs: [{ id: 'src-v24', rev: 1 }],
          embedding: { model: 'stem-512', vector: vec512 },
        }],
        ['pb-1', 'learner.playbook', {
          strategyId: 'chain-rule-peel', status: 'verified',
          strategy_steps: ['先标出外层与内层函数', '逐层写出内层导数再相乘'],
          reflection: { rationale: '避免漏乘内层导数', evidence_refs: [{ id: 'src-v24', rev: 1 }] },
          embedding: { model: 'stem-512', vector: vec512 },
        }],
        ['dir-1', 'companion.claim', {
          authority: 'directive', category: 'preference',
          text: '讲解微积分概念时先给几何直觉再给严格证明，不要一开始直接丢公式定义。',
        }],
      ] as const) {
        await tx.insert('facts', { learner_id: learner, id, type, current_rev: 1, purpose: ['teaching', 'storage'], created_tick: tick, changed_tick: tick });
        await tx.insert('fact_revs', { learner_id: learner, fact_id: id, rev: 1, data: JSON.stringify(data), purpose: ['teaching', 'storage'],
          sticky: false, kind: 'value', author: 'learner', command_id: id, tick });
      }
      // Verify untruncated indexing (>60 chars) + source_max_tick > 0 + conclusion_tier
      const { rows: idxRows } = await tx.query<{ fact_id: string; alias_text: string; embed_text: string; conclusion_tier: string; source_max_tick: string; procedure_kind: string | null }>(
        "SELECT fact_id, alias_text, embed_text, conclusion_tier, source_max_tick::text, procedure_kind FROM retrieval_index WHERE learner_id=$1 AND fact_id IN ('pitfall-1','pb-1','dir-1') ORDER BY fact_id",
        [learner],
      );
      expect(idxRows.map(r => r.fact_id)).toEqual(['dir-1', 'pb-1', 'pitfall-1']);
      const pitRow = idxRows.find(r => r.fact_id === 'pitfall-1')!;
      expect(pitRow.alias_text.length).toBeGreaterThan(60);
      expect(pitRow.embed_text).toBe(longText);
      expect(pitRow.conclusion_tier).toBe('inductive');
      expect(Number(pitRow.source_max_tick)).toBeGreaterThan(0);
      expect(idxRows.find(r => r.fact_id === 'pb-1')!.procedure_kind).toBe('verified_playbook');

      // Verify posttest_positive polarity split: pitfall resolves (hits=0), playbook increments hits (hits=1)
      await tx.query("SELECT record_retrieval_use($1,'pitfall-1',1,'pt-1','today_plan','posttest_positive',NULL)", [learner]);
      await tx.query("SELECT record_retrieval_use($1,'pb-1',1,'pt-2','today_plan','posttest_positive',NULL)", [learner]);
      const { rows: polRows } = await tx.query<{ fact_id: string; hits: number; state: string; resolved: boolean }>(
        "SELECT fact_id, utilization_hits AS hits, cognitive_state AS state, resolved_at IS NOT NULL AS resolved FROM retrieval_index WHERE learner_id=$1 AND fact_id IN ('pitfall-1','pb-1') ORDER BY fact_id",
        [learner],
      );
      expect(polRows).toEqual([
        { fact_id: 'pb-1', hits: 1, state: 'active', resolved: false },
        { fact_id: 'pitfall-1', hits: 0, state: 'resolved', resolved: true },
      ]);
      // Resolved pitfall immediately demotes to cold pool
      await tx.query('SELECT reclassify_retrieval_tiers($1, now(), $2)', [learner, []]);
      const { rows: [pitTier] } = await tx.query<{ tier: string }>(
        "SELECT tier FROM retrieval_index WHERE learner_id=$1 AND fact_id='pitfall-1'", [learner],
      );
      expect(pitTier?.tier).toBe('cold');

      // Verify pgvector halfvec(512) auto-sync + HNSW index EXPLAIN scan
      const { rows: [ext] } = await tx.query<{ nspname: string }>(
        "SELECT n.nspname FROM pg_extension e JOIN pg_namespace n ON n.oid=e.extnamespace WHERE e.extname='vector'",
      );
      expect(ext?.nspname).toBeTruthy();
      const { rows: [hv] } = await tx.query<{ cnt: number }>(
        "SELECT count(*)::int AS cnt FROM retrieval_embeddings WHERE learner_id=$1 AND vec_half IS NOT NULL", [learner],
      );
      expect(hv?.cnt).toBe(2);
      await tx.query('SET LOCAL enable_seqscan = off');
      const vecLit = `[${vec512.join(',')}]`;
      const { rows: planRows } = await tx.query<{ 'QUERY PLAN': string }>(
        `EXPLAIN SELECT fact_id FROM retrieval_embeddings ORDER BY vec_half OPERATOR(${ext!.nspname}.<=>) $1::${ext!.nspname}.halfvec(512) LIMIT 5`,
        [vecLit],
      );
      const planText = planRows.map(r => r['QUERY PLAN']).join('\n');
      expect(planText).toContain('retrieval_embeddings_hnsw_idx');

      // Verify native Filtered HNSW + 15-step row-stochastic PPR + Staleness-Aware + zero ghost pitfalls + Link-Before-Create + Dialectic query
      const recalled = await recallStudyCandidates(
        tx,
        { query: '链式法则 内层导数', anchors: [] },
        { ...retrievalFixture(vec512), held: new Set() },
      );
      expect(recalled.hnswUsed).toBe(true);
      expect(recalled.vectorMatches).toEqual([
        expect.objectContaining({ id: 'pb-1', rev: 1, epoch: '0', type: 'learner.playbook' }),
      ]);
      const query = { query: '内层导数', anchors: ['pb-1'] };
      const fixture = retrievalFixture(vec512);
      for (const embedding of [
        { model: 'not-indexed', vector: vec512 },
        { model: 'stem-512', vector: vec512.map(x => -x) },
      ]) {
        const fallback = await recallStudyCandidates(tx, query, { ...fixture, embedding, held: new Set() });
        expect(fallback.items.some(entry => entry.point.factRef?.id === 'pb-1')).toBe(true);
        expect(fallback.vectorMatches).toEqual([]);
      }
      for (const change of [{ epoch: '1' }, { rev: 2 }, { type: 'other' }]) {
        const changed = await recallStudyCandidates(tx, query, {
          ...fixture, held: new Set(),
          async openCandidate(row) {
            const item = await fixture.openCandidate(row);
            return { ...item, witnesses: item.witnesses.map(w => ({ ...w, ...change })) };
          },
        });
        expect(changed.vectorMatches).toEqual([]);
      }
      const held = await recallStudyCandidates(tx, query, { ...fixture, held: new Set(['pb-1']) });
      expect(held.vectorMatches).toEqual([]);
      expect(recalled.items.map(i => i.point.factRef?.id)).not.toContain('pitfall-1'); // resolved ghost pitfall excluded!
      expect(recalled.items.map(i => i.point.factRef?.id)).toContain('pb-1');

      // Link-Before-Create on live pgvector halfvec(512): identical vector -> merge (>=0.88), opposite polarity -> supersede_win
      const mergeRes = await evaluateLinkBeforeCreate(tx, {
        text: '先标出外层与内层函数，逐层写出内层导数再相乘',
        factTypes: ['learner.playbook'],
        incomingTier: 'deductive',
        incomingSourceIds: ['src-v24-new'],
        embedding: { model: 'stem-512', vector: vec512 },
      });
      expect(mergeRes.decision).toBe('merge');
      const winRes = await evaluateLinkBeforeCreate(tx, {
        text: '不要再标出外层与内层函数',
        factTypes: ['learner.playbook'],
        incomingTier: 'explicit',
        embedding: { model: 'stem-512', vector: vec512 },
      });
      expect(winRes.decision).toBe('supersede_win');

      // Dialectic query_learner_model deep traversal respects held set
      const deepRes = await queryLearnerModel(
        tx,
        { question: '链式法则怎么讲有效', depth: 'deep' },
        { ...retrievalFixture(vec512, true), held: new Set(['pb-1']) },
      );
      expect(deepRes.depth).toBe('deep');
      expect(deepRes.items.some(i => i.id === 'pb-1')).toBe(false); // held item strictly excluded!
    }));
  }));
