import { queryLinkEmbeddingCandidates } from '@mangekyo/kernel';
import { expect, it } from 'vitest';
import { commandId, factId, learnerId, type Revision } from '../../../kernel/src/declarations/ids.ts';
import { factWriter } from '../../../kernel/test/fact-writer.ts';
import { testDatabaseUrl, withLearnerDatabase } from '../../../kernel/test/learner-database.ts';
import { eraseOriginal } from '../../../kernel/src/lifecycle.ts';
import { evaluateLinkBeforeCreate, readLinkCandidates } from '../link-before-create.ts';
import { utilizationPrior } from '../ranking.ts';
import { recallGraph } from '../retrieval-graph.ts';
import { recallStudyCandidates } from '../retrieve.ts';

const learner = learnerId('00000000000000000000000021');

it.skipIf(!testDatabaseUrl)('MAN-674 filters link inputs before invoking the judge', () =>
  withLearnerDatabase(learner, async db => {
    const other = learnerId('00000000000000000000000022');
    await db.query('INSERT INTO learners (id) VALUES ($1)', [other]);
    const write = factWriter(db, { learner, purpose: 'storage' });
    const id = factId('00000000000000000000000023');
    const control = factId('00000000000000000000000024');
    const embedding = { model: 'fixture', vector: [1, 1, 1] };
    const text = '我偏好晨间背单词';
    const data = { category: 'preference', scope: { kind: 'general' }, authority: 'directive', text, embedding };
    const factType = 'companion.claim';
    await write([{ kind: 'create', id, factType, data, purpose: ['teaching', 'storage'] }], 1);
    const check = (who = learner, blocked = true) => db.snapshot({ learner: who }, tx =>
      evaluateLinkBeforeCreate(tx, {
        text, embedding, incomingTier: 'explicit', factTypes: [factType], generalPreference: true,
        ...(blocked ? { judge: () => { throw Error('Unauthorized link candidate'); } } : {}),
      }));
    const candidates = () => db.snapshot({ learner }, tx => readLinkCandidates(tx, [factType], embedding));
    await expect(candidates()).resolves.toMatchObject([{ id, similarity: 1 }]);
    await expect(check(learner, false)).resolves.toMatchObject({ decision: 'merge', targetId: id });
    await expect(check(other)).resolves.toMatchObject({ decision: 'create' });
    await write([{
      kind: 'create', id: control, factType: 'companion.memoryHold', data: { target: id, held: true },
    }], 2);
    await expect(candidates()).resolves.toEqual([]);
    await expect(check()).resolves.toMatchObject({ decision: 'create', similarity: 0 });
    await write([{ kind: 'retract', id: control, expectedRev: 1 as Revision }], 3);
    await expect(check(learner, false)).resolves.toMatchObject({ decision: 'merge' });
    await write([{ kind: 'retract', id, expectedRev: 1 as Revision }], 4);
    await expect(check()).resolves.toMatchObject({ decision: 'create' });
  }));

it.skipIf(!testDatabaseUrl).each([512, 2])('MAN-674 skips held neighbors before limiting (%i dimensions)', dim =>
  withLearnerDatabase(learner, async db => {
    const write = factWriter(db, { learner, purpose: 'storage' });
    const offsets = [0, 0, 0, 0, 0, 0.1, 0.2];
    const ids = offsets.map((_, i) => factId(String(30 + i).padStart(26, '0')));
    const factType = 'learner.playbook', text = '先画图';
    const embed = (offset: number) => ({ model: 'fixture', vector: [1, offset, ...Array(dim - 2).fill(0)] });
    const embedding = embed(0), factTypes = [factType];
    await write(ids.map((id, i) => ({
      kind: 'create', id, factType, purpose: ['teaching', 'storage'],
      data: {
        strategy_steps: [text], embedding: embed(offsets[i]!),
        basis: i === 6 ? [{ id: ids[0]! }] : [],
      },
    })), 1);
    await write(ids.slice(0, 5).map((target, i) => ({
      kind: 'create', id: factId(String(40 + i).padStart(26, '0')), factType: 'companion.memoryHold',
      data: { target, held: true },
    })), 2);
    await db.snapshot({ learner }, async tx => {
      const check = (incomingSourceIds: string[]) => evaluateLinkBeforeCreate(tx, {
        text, embedding, factTypes, incomingTier: 'explicit', incomingSourceIds,
      });
      await expect(check([])).resolves.toMatchObject({ decision: 'merge', targetId: ids[5] });
      await expect(check([ids[0]!])).resolves.toMatchObject({ decision: 'create', similarity: 0 });
      const result = await queryLinkEmbeddingCandidates(tx, { ...embedding, factTypes });
      expect(result.hnswUsed).toBe(dim === 512);
      expect(result.rows.map(row => row.id)).toEqual([ids[5]]);
    });
  }));

it.skipIf(!testDatabaseUrl)('clears direct and transitive retrieval rows in the source transaction', () =>
  withLearnerDatabase(learner, async db => {
    for (const change of ['save_only', 'retract', 'erase']) {
      await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
        const sourceId = `origin-${change}`, conceptId = `concept-${change}`, aliasId = `name-${change}`;
        for (const [id, type, data] of [
          [sourceId, 'activity.organizerNote', { markdown: '这段原文不得复制' }],
          [
            conceptId,
            'content.asset',
            {
              kind: 'concept',
              title: '链式法则',
              blocks: [],
              basis: [{ id: sourceId, rev: 1, epoch: '0', type: 'activity.organizerNote' }],
              embedding: { model: 'fixture', vector: [0.25, 0.75] },
            },
          ],
          [aliasId, 'content.knowledgeName', { kind: 'concept', normalized: '复合求导', entityId: conceptId }],
        ] as const) {
          await tx.insert('facts', {
            learner_id: learner,
            id,
            type,
            current_rev: 1,
            purpose: ['teaching', 'storage'],
            created_tick: tick,
            changed_tick: tick,
          });
          await tx.insert('fact_revs', {
            learner_id: learner,
            fact_id: id,
            rev: 1,
            data: JSON.stringify(data),
            purpose: ['teaching', 'storage'],
            sticky: false,
            kind: 'value',
            author: 'learner',
            command_id: id,
            tick,
          });
        }
        const count = async (table: 'retrieval_index' | 'retrieval_embeddings' | 'memory_utilization') =>
          (await tx.query<{ count: number }>(`SELECT count(*)::int FROM ${table} WHERE learner_id=$1 AND fact_id=ANY($2)`,
            [learner, [conceptId, aliasId]])).rows[0]!.count;
        expect(await count('retrieval_index')).toBe(2);
        expect(await count('retrieval_embeddings')).toBe(1);
        if (change === 'save_only') {
          const opened: string[] = [], expanded: string[] = [];
          await recallStudyCandidates(tx, { query: '微分', anchors: [] }, {
            held: new Set(), requireRelevance: true, embedding: { model: 'fixture', vector: [0.25, 0.75] },
            async openCandidate(row) { opened.push(row.id); return undefined; },
            async openNode(id) { expanded.push(id); return undefined; },
            async openEdge() { return undefined; },
          });
          expect(opened).toContain(conceptId);
          expect(expanded).toEqual([]);
          const write = (event: string, feedback: string) => tx.query('SELECT record_retrieval_use($1,$2,1,$3,$4,$5,NULL)',
            [learner, conceptId, event, 'companion_turn', feedback]);
          for (let index = 0; index < 5; index++) await write(String(index), 'unused');
          await write('4', 'unused');
          const score = async () => {
            const { rows: [row] } = await tx.query<{ hits: number; misses: number; streak: number }>(
              `SELECT utilization_hits AS hits, utilization_misses AS misses, miss_streak AS streak
               FROM retrieval_index WHERE learner_id=$1 AND fact_id=$2`,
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

it.skipIf(!testDatabaseUrl)('MAN-642 reopens two-way links past a denied page in the current learner snapshot', () =>
  withLearnerDatabase(learner, async db => {
    const write = factWriter(db, { learner, purpose: 'teaching' });
    const key = (n: number) => factId(String(n).padStart(26, '0'));
    const witness = (id: string) => ({ id, rev: 1, epoch: '0', type: 'content.asset' });
    const endpoint = (id: string) => ({ sourceUse: { id, rev: 1, accessEpoch: '0' } });
    const purpose = ['storage', 'teaching'];
    const root = key(50), middle = key(51), leaf = key(52);
    await write([root, middle, leaf].map(id => ({
      kind: 'create', id, purpose, factType: 'content.asset', data: { kind: 'concept' },
    })), 1);
    await write(Array.from({ length: 26 }, (_, i) => ({
      kind: 'create', id: key(100 + i), purpose, factType: 'content.knowledgeEdge',
      data: { kind: 'prereq_of', from: endpoint(middle), to: endpoint(i === 25 ? leaf : root) },
    })), 2);
    const other = learnerId(key(99));
    await db.query('INSERT INTO learners (id) VALUES ($1)', [other]);
    const graph = (who = learner) => db.snapshot({ learner: who }, tx => recallGraph(tx, [root], {
      openNode: async id => ({ id, label: 'x', concept: true, witnesses: [witness(id)] }),
      openEdge: async id => id < key(124) ? undefined : [witness(id)],
    }));
    expect((await graph()).clues.map(c => c.id).sort()).toEqual([key(124), key(125)]);
    expect((await graph(other)).clues).toEqual([]);
    await write([{
      kind: 'create', id: key(300), factType: 'companion.memoryHold', data: { target: middle, held: true },
    }], 3);
    expect((await graph()).clues).toEqual([]);
    await write([{ kind: 'retract', id: key(300), expectedRev: 1 as Revision }], 4);
    expect((await graph()).clues).toHaveLength(2);
    await write([{ kind: 'set_purpose', id: leaf, expectedRev: 1 as Revision, purpose: ['storage'] }], 5);
    expect((await graph()).clues.map(c => c.id)).toEqual([key(124)]);
    await write([{ kind: 'set_purpose', id: key(124), expectedRev: 1 as Revision, purpose: ['storage'] }], 6);
    expect((await graph()).clues).toEqual([]);
  }));

it.skipIf(!testDatabaseUrl)('MAN-642 falls back to the ledger after erasure and rebuild before catalog catch-up', () =>
  withLearnerDatabase(learner, async db => {
    const write = factWriter(db, { learner, purpose: 'teaching' });
    const key = (n: number) => factId(String(n).padStart(26, '0'));
    const witness = (id: string) => ({ id, rev: 1, epoch: '0', type: 'content.asset' });
    const endpoint = (id: string) => ({ sourceUse: { id, rev: 1, accessEpoch: '0' } });
    const purpose = ['storage', 'teaching'];
    const root = key(60), middle = key(61), leaf = key(62), erased = key(63);
    await write([root, middle, leaf, erased].map(id => ({
      kind: 'create', id, purpose, factType: 'content.asset', data: { kind: 'concept' },
    })), 1);
    const edge = (n: number, from: string, to: string) => ({
      kind: 'create' as const, id: key(n), purpose, factType: 'content.knowledgeEdge',
      data: { kind: 'prereq_of', from: endpoint(from), to: endpoint(to) },
    });
    await write([edge(150, root, middle), edge(151, middle, leaf), edge(152, root, erased)], 2);
    const graph = (who = learner) => db.snapshot({ learner: who }, tx => recallGraph(tx, [root], {
      openNode: async id => ({ id, label: 'x', concept: true, witnesses: [witness(id)] }),
      openEdge: async id => [witness(id)],
    }));
    const keys = async (who = learner) => (await graph(who)).clues.map(c => c.id).sort();
    expect(await keys()).toEqual([key(150), key(151), key(152)]);
    await eraseOriginal(db, { learner }, {
      actor: 'learner', confirmed: true, requestId: commandId(key(900)), root: erased, expectedRev: 1,
    }, async () => ({ ids: [erased], commandTypes: [], hasObject: false }), async () => {});
    const objects = (await db.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM object_edge WHERE learner_id=$1', [learner])).rows[0]!.count;
    expect(objects).toBe(0);
    expect(await keys()).toEqual([key(150), key(151)]);
    const other = learnerId(key(199));
    await db.query('INSERT INTO learners (id) VALUES ($1)', [other]);
    expect(await keys(other)).toEqual([]);
    await write([{
      kind: 'create', id: key(300), factType: 'companion.memoryHold', data: { target: middle, held: true },
    }], 3);
    expect(await keys()).toEqual([]);
    await write([{ kind: 'retract', id: key(300), expectedRev: 1 as Revision }], 4);
    expect(await keys()).toEqual([key(150), key(151)]);
    await write([{ kind: 'set_purpose', id: leaf, expectedRev: 1 as Revision, purpose: ['storage'] }], 5);
    expect(await keys()).toEqual([key(150)]);
    await db.query('SELECT shadow_queue($1, clock) FROM learners WHERE id=$1', [learner]);
    const work = (await db.query<{ id: string; generation: string }>(
      `SELECT id, generation::text FROM work WHERE learner_id=$1
        AND slot_type='kernel.projectionShadow' AND state='ready'
        ORDER BY generation DESC LIMIT 1`, [learner])).rows[0]!;
    const rebuilt = (await db.query<{ ok: boolean }>('SELECT rebuild_shadow($1,$2,$3) ok',
      [learner, work.id, work.generation])).rows[0]!;
    expect(rebuilt.ok).toBe(true);
    expect((await db.query<{ build: string }>(
      'SELECT shadow_build::text AS build FROM learners WHERE id=$1', [learner])).rows[0]!.build).toBe('2');
    expect(await keys()).toEqual([key(150)]);
  }));
