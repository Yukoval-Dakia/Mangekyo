import assert from 'node:assert/strict';
import { backfillCatalog, commandId, createBusScope, eraseOriginal } from '../../../kernel/src/host-api.ts';
import { factWriter } from '../../../kernel/test/fact-writer.ts';
import { id, scope } from './profile.mjs';

const tables = ['object_head', 'object_part', 'object_edge', 'evidence_event'];
const source = id('race-source'), target = id('race-target'), doomed = id('race-erase');
const paper = id('race-paper'), late = id('race-add');
const purpose = ['storage', 'teaching'];
const create = (id, data) => ({ kind: 'create', id, data, purpose, factType: 'content.asset' });

// Only runs after the canonical output is captured in a disposable synthetic schema.
// Interleave real commits between the extraction snapshot and the next learner lock.
export async function exerciseCatalogRecovery(db) {
  const write = factWriter(db, { ...scope, purpose: 'storage' });
  const clear = async table => db.query('DELETE FROM ' + table + ' WHERE learner_id=$1', [scope.learner]);
  const dump = async table => (await db.query(
    'SELECT to_jsonb(t) AS entry FROM ' + table + ' t WHERE learner_id=$1 ORDER BY 1', [scope.learner],
  )).rows;
  const asset = { kind: 'concept', blocks: [{ id: 'stable' }] };
  await write([create(source, asset), create(target, asset), create(doomed, asset), {
    kind: 'create', id: paper, factType: 'activity.workbookPaper', purpose,
    data: { questions: [{ id: 'q', conceptIds: [target], sourceQuestionRef: { id: source, rev: 1 } }] },
  }], 50000);
  const fixedPage = () => db.snapshot(scope, async tx => {
    let trips = 0;
    let returned = 0;
    const bus = createBusScope({ ...tx, async query(...args) {
      const result = await tx.query(...args);
      trips++;
      returned += Buffer.byteLength(JSON.stringify(result.rows));
      return result;
    } }, {
      actor: 'learner', purpose: 'storage', maySend: () => true,
      defaultPreset: 'ref', presets: new Map([['ref', f => f.ref]]),
      catalog: { verify: async f => f.type === 'content.asset' },
    });
    const empty = await bus.query({ types: [], catalog: { version: 1, view: 'objects' } });
    assert(!trips && !empty.items.length);
    const page = await bus.query({
      types: ['content.asset'], limit: 40, catalog: { version: 1, view: 'objects', kinds: ['concept'] },
    });
    assert.equal(page.items.length, 40);
    assert(trips <= 4);
    const observed = { trips, returned, items: page.items };
    const opened = await bus.resolve([page.witnesses[0]], 'ref');
    assert.deepEqual(opened.items, page.items.slice(0, 1));
    await assert.rejects(bus.resolve([{ id: paper, mode: 'following' }], 'ref'));
    return observed;
  });
  const small = await fixedPage();
  await write(Array.from({ length: 128 }, (_, i) => create(id('unrelated', i), {
    kind: 'note', blocks: [{ id: 'b', body: { kind: 'text', text: 'x'.repeat(16384) } }],
  })), 51000);
  assert.deepEqual(await fixedPage(), small);
  for (const table of tables) await clear(table);
  const stop = Error('interrupted');
  let pages = 0;
  await assert.rejects(backfillCatalog({ ...db, async tx(...args) {
    if (++pages === 3) throw stop;
    return db.tx(...args);
  } }, scope, 59), error => error === stop);
  const changes = [
    () => eraseOriginal(db, scope, {
      actor: 'learner', root: doomed, expectedRev: 1, requestId: commandId(id('race-confirm')), confirmed: true,
    }, async () => ({ ids: [doomed], commandTypes: [] }), async () => {}),
    () => write([create(late, asset)], 50001),
    () => write([{ kind: 'correct', id: source, expectedRev: 1, data: { ...asset, blocks: [{ id: 'next' }] } }], 50002),
    () => write([{ kind: 'set_purpose', id: target, expectedRev: 1, purpose: ['storage'] }], 50003),
    () => write([{ kind: 'set_purpose', id: target, expectedRev: 2, purpose }], 50004),
  ];
  let batch = 0;
  const coverage = await backfillCatalog({ ...db, async tx(...args) {
    if (++batch % 2 === 0 && changes.length) await changes.shift()();
    return db.tx(...args);
  } }, scope, 71);
  assert.equal(changes.length, 0);
  assert.deepEqual(coverage.filter(row => row.gaps), []);
  const edges = () => db.snapshot(scope, async tx => {
    const bus = createBusScope(tx, {
      actor: 'learner', purpose: 'teaching', maySend: () => true,
      defaultPreset: 'ref', presets: new Map([['ref', f => f.ref]]),
      catalog: { verify: async f => [paper, source, target].includes(f.ref.id) },
    });
    const { catalog } = await bus.query({
      types: ['activity.workbookPaper'], catalog: { version: 1, view: 'edges', anchor: paper, direction: 'out' },
    });
    assert.equal(catalog.coverage, 'complete');
    return catalog.entries.map(row => [row.edge.to.id, row.edge.to.rev]);
  });
  assert.deepEqual(await edges(), [[source, 1]]);
  await write([{ kind: 'correct', id: paper, expectedRev: 1, data: { questions: [] } }], 50005);
  assert.deepEqual(await edges(), []);
  for (const table of tables) {
    const before = await dump(table);
    assert(before.length && !JSON.stringify(before).includes(doomed));
    if (table === 'object_head') assert(before.some(({ entry }) => entry.object_id === late));
    await clear(table);
    await backfillCatalog(db, scope, 251);
    assert.deepEqual(await dump(table), before);
  }
}
