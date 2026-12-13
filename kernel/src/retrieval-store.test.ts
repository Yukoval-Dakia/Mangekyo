import { describe, expect, it } from 'vitest';
import { withLearnerDatabase } from '../test/learner-database.ts';
import { learnerId, type Tick } from './declarations/ids.ts';
import {
  ensureDatabaseSchema, ensureLearnerRow, hasAuditMentionBeforeTick, hasPostgresExtension, listErasureRequestsRows,
  listSlotStates, listTombstonedIds, readCommandsLog, readFactRevHistory, readFactsWithRevs, readLatestSchemaMigration,
  readLearnerRow, readPostgresExtensionSchema, readSlotDerivations, searchFactsLexical,
} from './commands/fact-queries.ts';
import {
  detectPgVectorSupport, enableHnswIterativeScan, hasVectorExtension, pruneStaleRetrievalEmbeddings,
  queryLinkEmbeddingCandidates, queryRetrievalEmbeddings, queryRetrievalIndexText, readCoRetrievalNeighbors,
  readEmbeddingCoverageRows, readPendingEmbeddingRows, readReasoningChainBatch, readRetrievalMaxTick,
  readRetrievalStalenessState, recordRetrievalUseInDb, upsertRetrievalEmbeddings, vectorLiteral,
} from './retrieval-store.ts';
import {
  acquireAdvisoryXactLock, deleteTurnStreamByTurns, deleteWorkOutboxForWork, ensureTurnStreamTable, hasTurnStreamTable,
  listEffectRows, listWorkRows, pruneTurnStream, readFactWatermarkState, readTurnStreamEvents, sendPgNotify,
  upsertTurnStreamState,
} from './work/work-queries.ts';

const learner = learnerId('01KFS4BBB00000000000000000');
const otherLearner = learnerId('01KFS4BBB00000000000000001');

describe('typed kernel query and store primitives', () => {
  it('covers fact, revision, command, slot, erasure, schema, and lexical primitives', { timeout: 25_000 }, () =>
    withLearnerDatabase(learner, async db => {
      await ensureLearnerRow(db, otherLearner);
      await ensureLearnerRow(db, otherLearner);
      expect((await readLearnerRow(db, otherLearner))?.id).toBe(otherLearner);
      expect(await readLatestSchemaMigration(db)).toBeGreaterThan(0);
      expect(await hasPostgresExtension(db, 'plpgsql')).toBe(true);
      expect(await readPostgresExtensionSchema(db, 'nonexistent_ext_xyz')).toBeNull();
      await ensureDatabaseSchema(db, 'test_custom_schema_check');
      await expect(ensureDatabaseSchema(db, 'bad; DROP TABLE facts')).rejects.toThrow(/Invalid database schema name/);

      let writeTick = '0' as Tick;
      await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
        writeTick = tick;
        await tx.insert('commands', [
          {
            learner_id: learner, id: 'cmd-1', type: 'activity.recordNote',
            input: JSON.stringify({ note: 'alpha needle' }), state: 'done', receipt: JSON.stringify({ ok: true }), tick,
          },
          {
            learner_id: learner, id: 'cmd-2', type: 'content.save',
            input: JSON.stringify({ title: 'beta' }), state: 'proposed', receipt: JSON.stringify({ ok: true }), tick,
          },
        ]);
        await tx.insert('facts', [
          {
            learner_id: learner, id: 'f-1', type: 'activity.note', current_rev: 2,
            purpose: ['teaching', 'storage'], sticky: true, retracted_rev: null, created_tick: tick, changed_tick: tick,
          },
          {
            learner_id: learner, id: 'f-2', type: 'content.asset', current_rev: 1,
            purpose: ['storage'], sticky: false, retracted_rev: 1, created_tick: tick, changed_tick: tick,
          },
        ]);
        await tx.insert('fact_revs', [
          {
            learner_id: learner, fact_id: 'f-1', rev: 1, data: JSON.stringify({ title: '微积分基础', tags: ['math'] }),
            purpose: ['teaching', 'storage'], sticky: false, kind: 'value', author: 'companion', command_id: 'cmd-1',
            tick, corrects_rev: null,
          },
          {
            learner_id: learner, fact_id: 'f-1', rev: 2,
            data: JSON.stringify({ title: '微积分基础', body: '导数与极限 alpha needle', tags: ['math'] }),
            purpose: ['teaching', 'storage'], sticky: true, kind: 'value', author: 'learner', command_id: 'cmd-1',
            tick, corrects_rev: 1,
          },
          {
            learner_id: learner, fact_id: 'f-2', rev: 1, data: JSON.stringify({ title: 'retracted' }),
            purpose: ['storage'], sticky: false, kind: 'retraction', author: 'learner', command_id: 'cmd-2',
            tick, corrects_rev: null,
          },
        ]);
        await tx.insert('tombstones', { learner_id: learner, id: 'f-gone', kind: 'fact', generation: '7' });
        await tx.insert('erasure_requests', {
          learner_id: learner, request_id: 'er-1', root_id: 'f-gone', expected_rev: 1, generation: '7',
        });
        await tx.insert('derivations', [
          {
            learner_id: learner, id: 'd-1', slot_type: 'predict.forecast', slot_key: 'k-1', deriver: 'plan/v1',
            scope_keys: JSON.stringify({ a: 1 }), value: JSON.stringify({ kind: 'value', value: { score: 1 } }),
            lifecycle: 'effective', freshness: 'current', is_shadow: false, gather_tick: tick, effective_tick: tick,
            manifest: JSON.stringify({ version: 1, learner, purpose: 'teaching', gatherTick: tick, inputs: [] }),
          },
          {
            learner_id: learner, id: 'd-shadow', slot_type: 'predict.forecast', slot_key: 'k-1', deriver: 'shadow/v1',
            scope_keys: '{}', value: JSON.stringify({ kind: 'value', value: { score: 2 } }),
            lifecycle: 'effective', freshness: 'current', is_shadow: true, gather_tick: tick, effective_tick: tick,
            manifest: JSON.stringify({ version: 1, learner, purpose: 'teaching', gatherTick: tick, inputs: [] }),
          },
        ]);
        await tx.insert('slot_state', {
          learner_id: learner, slot_type: 'predict.forecast', slot_key: 'k-1', current_id: 'd-1', last_id: 'd-1',
          pending: 'none', scope_keys: JSON.stringify({ a: 1 }), changed_tick: tick,
        });
      }));

      await db.snapshot({ learner }, async tx => {
        const live = await readFactsWithRevs(tx, { types: ['activity.note'], includeAnyLearnerRev: true });
        expect(live).toHaveLength(1);
        expect(live[0]).toMatchObject({ id: 'f-1', currentRev: 2, sticky: true, anyLearnerRev: true, tombstoned: false });
        expect(await readFactsWithRevs(tx, { ids: [] })).toEqual([]);
        const withRetracted = await readFactsWithRevs(tx, { includeRetracted: true });
        expect(withRetracted.map(r => r.id).sort()).toEqual(['f-1', 'f-2']);

        const revs = await readFactRevHistory(tx, { factIds: ['f-1'], order: 'rev_asc' });
        expect(revs.map(r => [r.rev, r.author])).toEqual([[1, 'companion'], [2, 'learner']]);
        expect(await readFactRevHistory(tx, { factIds: [] })).toEqual([]);

        const cmds = await readCommandsLog(tx, { states: ['done'] });
        expect(cmds.map(c => c.id)).toEqual(['cmd-1']);

        const derivs = await readSlotDerivations(tx, {
          slotTypes: ['predict.forecast'], currentOnly: true, deriverPrefix: 'plan/', isShadow: false, onlyLive: true,
        });
        expect(derivs.map(d => d.id)).toEqual(['d-1']);
        const shadows = await readSlotDerivations(tx, { slotTypes: ['predict.forecast'], isShadow: true });
        expect(shadows.map(d => d.id)).toEqual(['d-shadow']);

        const states = await listSlotStates(tx, { slotTypes: ['predict.forecast'], slotKeyPrefix: 'k-', onlyEffective: true });
        expect(states).toHaveLength(1);
        expect(states[0]?.currentId).toBe('d-1');

        expect([...(await listTombstonedIds(tx, 'fact', ['f-1', 'f-gone']))]).toEqual(['f-gone']);
        expect((await listErasureRequestsRows(tx)).map(r => r.rootId)).toEqual(['f-gone']);
        expect(await hasAuditMentionBeforeTick(tx, { needle: 'alpha needle', maxTick: writeTick })).toBe(true);
        expect(await hasAuditMentionBeforeTick(tx, { needle: 'missing_xyz', maxTick: writeTick })).toBe(false);

        const search = await searchFactsLexical(tx, {
          types: ['activity.note'], query: '微积分', purpose: 'teaching', tags: ['math'], includeOriginAuthor: true, limit: 10,
        });
        expect(search.rows.map(r => [r.id, r.author, r.fts])).toEqual([['f-1', 'companion', true]]);
      });
    }, { postgres: false }));

  it('covers retrieval index, embeddings, utilization, and co-retrieval primitives', { timeout: 25_000 }, () =>
    withLearnerDatabase(learner, async db => {
      expect(vectorLiteral([1, Number.NaN, -0.5])).toBe('[1,0,-0.5]');
      const probe = await detectPgVectorSupport(db);
      expect(probe.hasEmbeddingsTable).toBe(true);
      expect(typeof (await hasVectorExtension(db))).toBe('boolean');
      await enableHnswIterativeScan(db, true);

      const now = new Date();
      const earlier = new Date(now.getTime() - 2 * 86_400_000);
      await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
        await tx.insert('facts', [
          {
            learner_id: learner, id: 'turn-1', type: 'activity.studyTurn', current_rev: 1,
            purpose: ['teaching', 'storage'], sticky: false, created_tick: tick, changed_tick: tick,
          },
          {
            learner_id: learner, id: 'f-mem', type: 'companion.memoryAssertion', current_rev: 1,
            purpose: ['teaching', 'storage'], sticky: false, created_tick: tick, changed_tick: tick,
          },
          {
            learner_id: learner, id: 'f-pb', type: 'learner.playbook', current_rev: 1,
            purpose: ['teaching', 'storage'], sticky: false, created_tick: tick, changed_tick: tick,
          },
        ]);
        await tx.insert('fact_revs', [
          {
            learner_id: learner, fact_id: 'f-mem', rev: 1,
            data: JSON.stringify({ version: '1', claim: 'gradient descent steps' }),
            purpose: ['teaching', 'storage'], sticky: false, kind: 'value', author: 'companion', command_id: 'c-1', tick,
          },
          {
            learner_id: learner, fact_id: 'f-pb', rev: 1,
            data: JSON.stringify({ version: '1', title: 'playbook alpha' }),
            purpose: ['teaching', 'storage'], sticky: false, kind: 'value', author: 'learner', command_id: 'c-2', tick,
          },
        ]);
        await tx.insert('retrieval_index', [
          {
            learner_id: learner, fact_id: 'f-mem', rev: 1, fact_type: 'companion.memoryAssertion', tier: 'hot',
            concept_ids: ['c-grad'], tag_terms: ['ml'], alias_text: 'gradient descent steps',
            embed_text: 'gradient descent steps', search_tsv: 'gradient:1 descent:2 steps:3',
            occurred_at: earlier, valid_at: earlier, recorded_tick: tick,
            importance_floor: 0.5, basis_ids: [], source_ids: ['f-pb'], source_max_tick: tick,
            conclusion_tier: 'inductive', cognitive_state: 'active',
          },
          {
            learner_id: learner, fact_id: 'f-pb', rev: 1, fact_type: 'learner.playbook', tier: 'warm',
            concept_ids: ['c-grad'], tag_terms: ['ml'], alias_text: 'playbook alpha',
            embed_text: 'playbook alpha', search_tsv: 'playbook:1 alpha:2',
            occurred_at: earlier, valid_at: earlier, recorded_tick: tick,
            importance_floor: 0.4, basis_ids: [], source_ids: [], source_max_tick: tick,
            conclusion_tier: 'explicit', cognitive_state: 'active',
          },
        ]);
      }));

      const beforeCov = await readEmbeddingCoverageRows(db, learner, { model: 'embed-v1', dim: 4 });
      expect(beforeCov).toMatchObject({ totalIndexed: 2, activeEmbedded: 0 });
      const pending = await readPendingEmbeddingRows(db, learner, { model: 'embed-v1', dim: 4, limit: 10 });
      expect(pending.map(p => p.factId).sort()).toEqual(['f-mem', 'f-pb']);

      const inserted = await upsertRetrievalEmbeddings(db, learner, [
        { factId: 'f-mem', rev: 1, model: 'embed-v1', vec: [1, 0, 0, 0] },
        { factId: 'f-mem', rev: 1, model: 'old-model', vec: [0, 1, 0, 0] },
        { factId: 'f-pb', rev: 1, model: 'embed-v1', vec: [0.8, 0.2, 0, 0] },
      ]);
      expect(inserted).toBe(3);
      expect((await readEmbeddingCoverageRows(db, learner, { model: 'embed-v1', dim: 4 })).activeEmbedded).toBe(2);
      expect(await pruneStaleRetrievalEmbeddings(db, learner, 'embed-v1')).toBe(1);

      await db.tx({ learner }, async tx => {
        await recordRetrievalUseInDb(tx, [
          { factId: 'f-mem', rev: 1, eventSource: 'turn-1', scene: 'companion_turn', feedback: 'used', eventId: 'ev-1' },
          { factId: 'f-pb', rev: 1, eventSource: 'turn-1', scene: 'companion_turn', feedback: 'used', eventId: 'ev-2' },
        ]);
      });

      await db.snapshot({ learner }, async tx => {
        const wm = await readRetrievalMaxTick(tx, 'companion.memoryAssertion');
        expect(wm).toMatchObject({ edgeTick: '1', tombstoneCount: 0 });

        const chain = await readReasoningChainBatch(tx, ['f-mem'], ['teaching', 'all']);
        expect(chain).toHaveLength(1);
        expect(chain[0]).toMatchObject({ id: 'f-mem', conclusionTier: 'inductive', sourceIds: ['f-pb'] });

        const emb = await queryRetrievalEmbeddings(tx, { now, held: [], model: 'embed-v1', vector: [1, 0, 0, 0] });
        expect(emb.hnswUsed).toBe(false);
        expect(emb.rows.map(r => r.id).sort()).toEqual(['f-mem', 'f-pb']);

        const link = await queryLinkEmbeddingCandidates(tx, {
          factTypes: ['companion.memoryAssertion'], model: 'embed-v1', vector: [1, 0, 0, 0],
        });
        expect(link.rows.map(r => r.id)).toEqual(['f-mem']);

        const lex = await queryRetrievalIndexText(tx, { mode: 'lexical', now, held: [], tsQuery: 'gradient', rawQuery: 'gradient' });
        expect(lex.map(r => r.id)).toEqual(['f-mem']);
        const trgm = await queryRetrievalIndexText(tx, { mode: 'trgm', now, held: [], rawQuery: 'gradient' });
        expect(Array.isArray(trgm)).toBe(true);
        const graph = await queryRetrievalIndexText(tx, { mode: 'graph', now, held: [], nodeIds: ['c-grad'] });
        expect(graph.map(r => r.id).sort()).toEqual(['f-mem', 'f-pb']);
        const temp = await queryRetrievalIndexText(tx, { mode: 'temporal', now, held: [] });
        expect(temp.map(r => r.id)).toContain('f-mem');
        const raw = await queryRetrievalIndexText(tx, {
          mode: 'raw_fallback', now, held: [], afterTick: '0', factTypes: ['companion.memoryAssertion'],
        });
        expect(raw.map(r => r.id)).toEqual(['f-mem']);

        const stale = await readRetrievalStalenessState(tx);
        expect(BigInt(stale.consolidatedTick)).toBeGreaterThan(0n);

        const co = await readCoRetrievalNeighbors(tx, {
          factId: 'f-mem', version: '1', asOf: '2030-01-01T00:00:00.000Z', minAgeDays: 0,
        });
        expect(co).toHaveLength(1);
        expect(co[0]).toMatchObject({ factId: 'f-mem', eventSource: 'turn-1', coExposureCount: 1 });
      });

      // Co-exposing a second playbook on the same turn freezes coExposureCount = 2 even if the peer is later cleared.
      await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
        await tx.insert('facts', {
          learner_id: learner, id: 'f-pb2', type: 'learner.playbook', current_rev: 1,
          purpose: ['teaching', 'storage'], sticky: false, created_tick: tick, changed_tick: tick,
        });
        await tx.insert('fact_revs', {
          learner_id: learner, fact_id: 'f-pb2', rev: 1,
          data: JSON.stringify({ version: '1', title: 'playbook beta' }),
          purpose: ['teaching', 'storage'], sticky: false, kind: 'value', author: 'learner', command_id: 'c-3', tick,
        });
        await tx.insert('retrieval_index', {
          learner_id: learner, fact_id: 'f-pb2', rev: 1, fact_type: 'learner.playbook', tier: 'warm',
          concept_ids: ['c-grad'], tag_terms: ['ml'], alias_text: 'playbook beta',
          embed_text: 'playbook beta', search_tsv: 'playbook:1 beta:2',
          occurred_at: earlier, valid_at: earlier, recorded_tick: tick,
          importance_floor: 0.4, basis_ids: [], source_ids: [], source_max_tick: tick,
          conclusion_tier: 'explicit', cognitive_state: 'active',
        });
        await recordRetrievalUseInDb(tx, [
          { factId: 'f-pb2', rev: 1, eventSource: 'turn-1', scene: 'companion_turn', feedback: 'used', eventId: 'ev-3' },
        ]);
      }));
      await db.tx({ learner }, async tx => {
        await tx.query("DELETE FROM retrieval_index WHERE learner_id=$1 AND fact_id='f-pb2'", [learner]);
      });
      await db.snapshot({ learner }, async tx => {
        const coPb = await readCoRetrievalNeighbors(tx, {
          factId: 'f-pb', version: '1', asOf: '2030-01-01T00:00:00.000Z', minAgeDays: 0,
        });
        expect(coPb).toHaveLength(1);
        expect(coPb[0]).toMatchObject({ factId: 'f-pb', eventSource: 'turn-1', coExposureCount: 2 });
      });
    }, { postgres: false }));

  it('covers work, effect, outbox, watermark, lock/notify, and turn stream primitives', { timeout: 25_000 }, () =>
    withLearnerDatabase(learner, async db => {
      expect(await hasTurnStreamTable(db)).toBe(false);
      expect(await readTurnStreamEvents(db, { learnerId: learner, ifTableMissing: 'empty' })).toEqual([]);
      await db.schemaTransaction(tx => ensureTurnStreamTable(tx));
      expect(await hasTurnStreamTable(db)).toBe(true);
      await expect(acquireAdvisoryXactLock(db, 1.5)).rejects.toThrow(/safe integer/);
      await expect(sendPgNotify(db, 'BAD-CHANNEL!', 'x')).rejects.toThrow(/Invalid pg_notify channel/);

      await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
        await tx.insert('facts', [
          {
            learner_id: learner, id: 'turn-1', type: 'activity.studyTurn', current_rev: 1,
            purpose: ['storage'], sticky: false, created_tick: tick, changed_tick: tick,
          },
          {
            learner_id: learner, id: 'turn-2', type: 'activity.studyTurn', current_rev: 1,
            purpose: ['storage'], sticky: false, created_tick: tick, changed_tick: tick,
          },
        ]);
        await tx.insert('slot_state', {
          learner_id: learner, slot_type: 'activity.teaching', slot_key: 'turn-1', scope_keys: '{}', pending: 'queued', changed_tick: tick,
        });
        await tx.insert('work', {
          learner_id: learner, id: 'w-1', family: 'derivation', slot_type: 'activity.teaching', slot_key: 'turn-1',
          deriver: 'activity/teach-v1', state: 'ready', generation: '1', requested_tick: tick, execution_ref: 'intent-1',
        });
        await tx.insert('work_outbox', {
          learner_id: learner, intent_id: 'intent-1', work_id: 'w-1', generation: '1', state: 'pending',
        });
        await tx.insert('effects', [
          {
            learner_id: learner, owner_kind: 'session', owner_id: 'turn-1', step_key: 's-1', label: 'llm:reply',
            input_digest: 'h1', provider_effect_id: 'pe-1', state: 'done', started_tick: tick, ended_tick: tick,
            result: JSON.stringify({ ok: true }),
          },
          {
            learner_id: learner, owner_kind: 'session', owner_id: 'turn-1', step_key: 's-2', label: 'local:read',
            input_digest: 'h2', provider_effect_id: 'pe-2', state: 'done', started_tick: tick, ended_tick: tick,
            result: JSON.stringify({ ok: true }),
          },
        ]);
        expect(await upsertTurnStreamState(tx, {
          turnId: 'turn-1', phase: 'thinking', message: 'step 1', manifestJson: '{}',
        })).toBe(true);
        expect(await upsertTurnStreamState(tx, {
          turnId: 'turn-1', phase: 'thinking', message: 'step 1', manifestJson: '{}',
        })).toBe(false);
        expect(await upsertTurnStreamState(tx, {
          turnId: 'turn-2', phase: 'replying', message: 'step 2', manifestJson: '{}',
        })).toBe(true);
        await sendPgNotify(tx, 'studio_turn_stream', 'ping');
        await sendPgNotify(tx, 'work_outbox_ready_', 'ping', { scopedToStore: true });
      }));

      await db.snapshot({ learner }, async tx => {
        const works = await listWorkRows(tx, { deriverPrefix: 'activity/', outboxState: 'pending' });
        expect(works.map(w => [w.id, w.slotPending])).toEqual([['w-1', 'queued']]);

        const llmEffects = await listEffectRows(tx, { labelPrefix: 'llm:', excludeLabelPrefix: 'local:' });
        expect(llmEffects.map(e => [e.stepKey, e.providerEffectId])).toEqual([['s-1', 'pe-1']]);

        const wm = await readFactWatermarkState(tx);
        expect(BigInt(wm.observed)).toBeGreaterThan(0n);
        expect(wm.reviewed).toBe('0');

        const evs = await readTurnStreamEvents(tx, { turnId: 'turn-1' });
        expect(evs).toHaveLength(1);
        expect(evs[0]).toMatchObject({ turnId: 'turn-1', phase: 'thinking', revision: 1, message: 'step 1' });
      });

      await db.tx({ learner }, async tx => {
        expect(await deleteWorkOutboxForWork(tx, [{ workId: 'w-1', generation: '1' }])).toBe(1);
        expect(await deleteTurnStreamByTurns(tx, ['turn-1'])).toBe(1);
        expect(await pruneTurnStream(tx, { keepTurnIds: ['turn-2'] })).toBe(0);
        expect(await pruneTurnStream(tx)).toBe(1);
      });
    }, { postgres: false }));
});
