import { expect, it } from 'vitest';
import { factWriter } from '../../test/fact-writer.ts';
import { testDatabaseUrl, withLearnerDatabase } from '../../test/learner-database.ts';
import { createBusScope } from '../bus.ts';
import type { ReadTransaction } from '../db/types.ts';
import { factId, learnerId, type Revision } from '../declarations/ids.ts';
import type { FactSnapshot } from '../declarations/types.ts';
import { newUlid } from '../work/identity.ts';
import { backfillCatalog } from './catalog.ts';

const learner = learnerId(newUlid());
it.skipIf(!testDatabaseUrl)('keeps pinned parts, fences cursors and catches a concurrent edit during catalog recovery', () =>
  withLearnerDatabase(learner, async db => {
    const write = factWriter(db, { learner, purpose: 'storage' });
    const asset = factId(newUlid()), paper = factId(newUlid());
    const type = 'content.asset';
    const scope = (tx: ReadTransaction, allow = true, purpose = 'storage') => createBusScope(tx, {
      actor: 'learner', purpose, maySend: f => allow || f.ref.id !== asset,
      defaultPreset: 'ref', presets: new Map([['ref', (f: FactSnapshot) => f.ref]]),
      catalog: { verify: async () => true },
    });
    await write([
      { kind: 'create', id: asset, factType: type, data: { blocks: [{ id: 'a' }, { id: 'b' }] }, purpose: ['storage'] },
      { kind: 'create', id: paper, factType: 'activity.workbookPaper', purpose: ['storage'],
        data: { questions: [{ id: 'q', sourceQuestionRef: { id: asset, rev: 1 },
          intakeBasis: [{ id: asset, rev: 1, epoch: '0', type: 'content.asset' }] }] } },
    ], 1);
    const parts = { version: 1, view: 'parts', objectId: asset, rev: 1 as Revision } as const;
    const inspect = () => db.snapshot({ learner }, async tx => {
      const bus = scope(tx);
      const page = (cursor?: string) => ({ types: [type], limit: 1, catalog: { ...parts, ...(cursor && { cursor }) } });
      const first = (await bus.query(page())).catalog!;
      expect(first.entries[0]?.part?.id).toBe('a');
      expect(first.coverage).toBe('partial');
      await expect(scope(tx).query(page(first.nextCursor))).rejects.toThrow();
      const next = (await bus.query(page(first.nextCursor))).catalog!;
      expect(next.entries[0]?.part?.id).toBe('b');
      expect(next.asOf).toBe(first.asOf);
      const edge = (direction: 'in' | 'out', allow = true) => scope(tx, allow).query({
        types: ['activity.workbookPaper'],
        catalog: { version: 1, view: 'edges', direction, anchor: direction === 'in' ? asset : paper },
      });
      const forward = (await edge('out')).catalog!.entries;
      expect(forward[0]?.edge?.to).toMatchObject({ id: asset, rev: 1, mode: 'pinned' });
      expect(forward.map(entry => entry.edge?.relation)).toContain('source');
      expect((await edge('in')).catalog!.entries).toEqual(forward);
      expect((await edge('out', false)).items).toEqual([]);
      return forward;
    });
    const before = await inspect();
    for (const table of ['object_head', 'object_part', 'object_edge']) await db.query('DELETE FROM ' + table);
    let edited = false;
    const coverage = await backfillCatalog({ ...db, async tx(scope, run) {
      if (!edited) {
        edited = true;
        await write([{ kind: 'correct', id: asset, expectedRev: 1 as Revision, data: { blocks: [{ id: 'c' }] } }], 2);
      }
      return db.tx(scope, run);
    } }, { learner }, 1);
    expect(coverage?.map(row => row.gaps)).toEqual([0, 0]);
    expect(await inspect()).toEqual(before);
    expect((await db.query('SELECT current_rev FROM object_head WHERE object_id=$1', [asset])).rows).toEqual([{ current_rev: 2 }]);
    const historical = (objectId = asset, rev = 1, purpose = 'storage', allow = true) =>
      db.snapshot({ learner }, tx => scope(tx, allow, purpose).query({
        types: [type], catalog: { version: 1, view: 'parts', objectId, rev: rev as Revision },
      }));
    await db.query("UPDATE work SET spec=spec-'catalog' WHERE learner_id=$1", [learner]);
    expect((await historical()).catalog?.coverage).toBe('pending');
    await backfillCatalog(db, { learner });
    await db.query('UPDATE fact_revs SET revision_epoch=NULL WHERE learner_id=$1 AND fact_id=$2 AND rev=1', [learner, asset]);
    expect((await historical()).catalog?.coverage).toBe('complete');
    expect((await historical()).catalog?.entries.map(entry => entry.part?.id)).toEqual(['a', 'b']);
    expect((await historical(factId(newUlid()))).catalog).toMatchObject({ coverage: 'complete', entries: [] });
    expect((await historical(asset, 3)).catalog).toMatchObject({ coverage: 'complete', entries: [] });
    expect((await historical(asset, 1, 'teaching')).catalog).toMatchObject({ coverage: 'complete', entries: [] });
    expect((await historical(asset, 1, 'storage', false)).catalog).toMatchObject({ coverage: 'complete', entries: [] });
    const help = factId(newUlid()), correction = factId(newUlid());
    await write([
      { kind: 'create', id: help, factType: 'activity.helpExposure', purpose: ['storage'],
        data: { mount: { activityId: asset, item: { itemId: 'a' } }, alsoAppliesTo: [{ itemId: 'a-b' }], step: { kind: 'hint' } } },
      { kind: 'create', id: correction, factType: 'activity.workbookCorrection', purpose: ['storage'],
        data: { paperId: asset, itemId: 'q', correctedAt: '2026-12-17T03:00:00.000Z' } },
    ], 3);
    const evidence = await db.snapshot({ learner }, tx => createBusScope(tx, {
      actor: 'learner', purpose: 'storage', maySend: () => true,
      defaultPreset: 'ref', presets: new Map([['ref', (f: FactSnapshot) => f.ref]]),
      catalog: { verify: async () => true, qualify: async (_f, e) => ({ track: e.track, helpLevel: e.helpLevel }) },
    }).query({ types: ['activity.helpExposure', 'activity.workbookCorrection'],
      catalog: { version: 1, view: 'evidence', activityId: asset } }));
    expect(evidence.catalog?.coverage).toBe('complete');
    expect(evidence.catalog?.entries.map(entry => entry.event?.itemId)).toEqual(['a', 'a-b', 'q']);
  }));
