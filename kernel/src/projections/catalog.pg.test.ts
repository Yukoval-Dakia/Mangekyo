import { expect, it } from 'vitest';
import { factWriter } from '../../test/fact-writer.ts';
import { testDatabaseUrl, withLearnerDatabase } from '../../test/learner-database.ts';
import { createBusScope } from '../bus.ts';
import type { ReadTransaction } from '../db/types.ts';
import { factId, learnerId, type Revision } from '../declarations/ids.ts';
import type { FactSnapshot } from '../declarations/types.ts';
import { newUlid } from '../work/identity.ts';
import { backfillCatalog } from './catalog.ts';
import { catalogCovers } from './directory.ts';
import { readFlowDirectory } from './frontier.ts';

const learner = learnerId(newUlid()), asset = factId(newUlid()), paper = factId(newUlid());
const type = 'content.asset';
const workbook = (purpose: string[]) => {
  const sourceQuestionRef = { id: asset, rev: 1 };
  const intakeBasis = [{ ...sourceQuestionRef, epoch: '0', type }];
  const questions = [{ id: 'q', sourceQuestionRef, intakeBasis }];
  const data = { kind: 'question', blocks: [{ id: 'a' }, { id: 'b' }] };
  return [
    { kind: 'create', id: asset, factType: type, data, purpose },
    { kind: 'create', id: paper, factType: 'activity.workbookPaper', data: { questions }, purpose },
  ] as const;
};

it.skipIf(!testDatabaseUrl)('MAN-649 reopens linked attempts once per records page within its current purpose', () =>
  withLearnerDatabase(learner, async db => {
    const write = factWriter(db, { learner, purpose: 'storage' });
    const attempt = factId(newUlid()), record = factId(newUlid());
    const purpose = ['storage', 'teaching'];
    await write([
      ...workbook(purpose),
      { kind: 'create', id: record, factType: 'activity.studyRecord', data: { links: [asset] }, purpose },
      { kind: 'create', id: attempt, factType: 'activity.workbookAttempt', purpose,
        data: { paperId: paper, paperRev: 1, submittedAt: '2026-10-01T00:00:00.000Z' } },
      { kind: 'create', id: factId(newUlid()), factType: 'content.asset', data: { kind: 'question' }, purpose },
    ], 1);
    const page = (records: typeof asset[]) => db.snapshot({ learner }, async tx => {
      expect(await catalogCovers(tx, { purposes: ['teaching'] })).toBe(true);
      return (await readFlowDirectory(tx, { records }, 'teaching')).map(row => row.id).sort();
    });
    expect(await page([])).toEqual([]);
    // Start one link before the question so a direct submission lookup cannot supply the attempt.
    expect(await page([record, record])).toEqual([record, asset, paper, attempt].sort());
    expect(await page([asset, asset])).toEqual([asset, paper, attempt].sort());
    await write([{ kind: 'set_purpose', id: attempt, expectedRev: 1 as Revision, purpose: ['storage'] }], 2);
    expect(await page([asset, paper])).toEqual([asset, paper].sort());
    expect(await page([record])).toEqual([record, asset, paper].sort());
  }));

it.skipIf(!testDatabaseUrl)('keeps pinned parts and cursor isolation across concurrent catalog recovery', () =>
  withLearnerDatabase(learner, async db => {
    const write = factWriter(db, { learner, purpose: 'storage' });
    await write(workbook(['storage']), 1);
    const scope = (tx: ReadTransaction, allow = true, purpose = 'storage') => createBusScope(tx, {
      actor: 'learner', purpose, maySend: f => allow || f.ref.id !== asset,
      defaultPreset: 'ref', presets: new Map([['ref', (f: FactSnapshot) => f.ref]]),
      catalog: { verify: async () => true, qualify: async (_f, e) => ({ track: e.track, helpLevel: e.helpLevel }) },
    });
    const parts = { version: 1, view: 'parts', objectId: asset, rev: 1 as Revision } as const;
    const inspect = () => db.snapshot({ learner }, async tx => {
      const bus = scope(tx);
      const page = (cursor?: string) => ({ types: [type], limit: 1, catalog: { ...parts, ...(cursor && { cursor }) } });
      const first = (await bus.query(page())).catalog!;
      expect(first.entries[0]?.part?.id).toBe('a');
      expect(first.coverage).toBe('partial');
      await expect(scope(tx).query(page(first.nextCursor))).rejects.toThrow('Expired catalog cursor');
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
    const heads = await db.query('SELECT current_rev FROM object_head WHERE object_id=$1', [asset]);
    expect(heads.rows).toEqual([{ current_rev: 2 }]);
    const historical = (objectId = asset, rev = 1, purpose = 'storage', allow = true) =>
      db.snapshot({ learner }, tx => scope(tx, allow, purpose).query({
        types: [type], catalog: { version: 1, view: 'parts', objectId, rev: rev as Revision },
      }));
    await db.query("UPDATE work SET spec=spec-'catalog' WHERE learner_id=$1", [learner]);
    expect((await historical()).catalog?.coverage).toBe('pending');
    await backfillCatalog(db, { learner });
    await db.query('UPDATE fact_revs SET revision_epoch=NULL WHERE learner_id=$1 AND fact_id=$2 AND rev=1',
      [learner, asset]);
    expect((await historical()).catalog).toMatchObject({
      coverage: 'complete', entries: [{ part: { id: 'a' } }, { part: { id: 'b' } }],
    });
    const missing = [[factId(newUlid())], [asset, 3], [asset, 1, 'teaching'], [asset, 1, 'storage', false]] as const;
    for (const [id, rev, purpose, allowed] of missing) {
      const result = await historical(id, rev, purpose, allowed);
      expect(result.catalog, [id, rev, purpose, allowed].join('/'))
        .toMatchObject({ coverage: 'complete', entries: [] });
    }
    const help = factId(newUlid()), correction = factId(newUlid());
    await write([
      { kind: 'create', id: help, factType: 'activity.helpExposure', purpose: ['storage'],
        data: { mount: { activityId: asset, item: { itemId: 'a' } },
          alsoAppliesTo: [{ itemId: 'a-b' }], step: { kind: 'hint' } } },
      { kind: 'create', id: correction, factType: 'activity.workbookCorrection', purpose: ['storage'],
        data: { paperId: asset, itemId: 'q', correctedAt: '2026-12-17T03:00:00.000Z' } },
    ], 3);
    const evidence = await db.snapshot({ learner }, tx => scope(tx).query({
      types: ['activity.helpExposure', 'activity.workbookCorrection'],
      catalog: { version: 1, view: 'evidence', activityId: asset },
    }));
    expect(evidence.catalog?.coverage).toBe('complete');
    expect(evidence.catalog?.entries.map(entry => entry.event?.itemId)).toEqual(['a', 'a-b', 'q']);
  }));
