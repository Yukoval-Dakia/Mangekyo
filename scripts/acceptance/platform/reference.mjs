import assert from 'node:assert/strict';
import { backfillCatalog, createBusScope, isFactUnavailable, deletionWatermark } from '../../../kernel/src/host-api.ts';
import { factWriter } from '../../../kernel/test/fact-writer.ts';
import { readConceptAttemptEvidence } from '../../../modules/activity/views/concept-evidence.ts';
import { readAuthorizedKnowledgeGraph } from '../../../modules/content/views/knowledge-graph-overview.ts';
import { openWorkbook } from '../../../runtime/host/classroom-workbook/workbook.ts';
import { studioTestCommands } from '../../../runtime/host/companion/test/modules.ts';
import { studioHost } from '../../../runtime/host/core/identity.ts';
import { openMasteryEvidence } from '../../../runtime/host/knowledge/graph-mastery-read.ts';
import { createKnowledgeGraphAccess } from '../../../runtime/host/knowledge/source-read.ts';
import { exerciseCatalogRecovery } from './catalog-recovery.mjs';
import { asOf, id, scope, seed } from './profile.mjs';

const purpose = ['storage', 'teaching'];
const hot = id('shared');
const other = id('second');
const concept = i => id('historical', i);
const concepts = Array.from({ length: 513 }, (_, i) => concept(i));
const sources = [hot, other];
const blocks = [{ id: 'a', parentId: null, body: { kind: 'text', text: 'P0' } }];
const pair = (q, c) => id('edge', q, c);
const order = (a, b) => a < b ? -1 : a > b ? 1 : 0;

async function graphFixture(db) {
  const write = factWriter(db, { ...scope, purpose: 'storage' });
  const rows = [];
  const add = (id, factType, data) => rows.push({ kind: 'create', id, factType, data, purpose });
  for (const c of concepts) add(c, 'content.asset', { kind: 'concept', title: c, blocks });
  for (const q of sources) {
    add(q, 'content.asset', { kind: 'question', title: 'P0', blocks, promptBlockId: 'a' });
    for (const c of concepts) {
      const sourceUses = [q, c].map(id => ({ id, rev: 1, accessEpoch: '0' }));
      add(pair(q, c), 'content.knowledgeEdge', {
        kind: 'targets_concept', scope: seed, sourceUses,
        from: { kind: 'question', sourceUse: sourceUses[0] }, to: { kind: 'concept', sourceUse: sourceUses[1] },
      });
    }
  }
  await write(rows, 1);
  return (expectedRev, purpose) => write([{ kind: 'set_purpose', id: hot, expectedRev, purpose }], expectedRev + 1);
}

// Independent, exhaustive join over the two sources and every concept in this closed world.
// No cursor, retrieval score or production candidate window determines the expected set.
async function pages(next) {
  const results = [];
  let cursor;
  let asOf;
  do {
    const { catalog } = await next(cursor);
    asOf ??= catalog.asOf;
    assert.equal(catalog.asOf, asOf);
    assert.equal(catalog.coverage, catalog.nextCursor ? 'partial' : 'complete');
    results.push(...catalog.entries);
    cursor = catalog.nextCursor;
  } while (cursor);
  return results;
}

async function compareGraph(host, phase, allowed, held = new Set()) {
  return host.snapshot(async tx => {
    const read = host.read(tx, 'teaching');
    const access = createKnowledgeGraphAccess(tx, read, 'teaching', undefined, undefined, held);
    const graph = await readAuthorizedKnowledgeGraph(tx, access);
    const expected = [];
    for (const q of allowed) {
      for (const c of concepts) {
        if (held.has(c) || held.has(q)) continue;
        expected.push([q, 1, c, pair(q, c), 1]);
      }
    }
    const actual = graph.questionConceptLinks.map(link =>
      [link.questionId, link.questionRev, link.conceptId, link.edgeRef.id, link.edgeRef.rev]);
    const byEdge = (a, b) => order(a[3], b[3]);
    assert.deepEqual(actual.sort(byEdge), expected.sort(byEdge));
    assert.deepEqual(graph.nodes.map(n => n.id).sort(), concepts.filter(c => !held.has(c)).sort());
    const bus = createBusScope(tx, {
      actor: 'learner', purpose: 'teaching', maySend: f => !held.has(f.ref.id),
      defaultPreset: 'ref', presets: new Map([['ref', f => f.ref]]),
      catalog: { verify: async f => ['content.asset', 'content.knowledgeEdge'].includes(f.type) },
    });
    const scan = (types, query) => pages(cursor => bus.query({
      types, limit: 73, catalog: { version: 1, ...query, ...(cursor && { cursor }) },
    }));
    const nodes = await scan(['content.asset'], { view: 'objects', kinds: ['concept'] });
    assert.deepEqual(nodes.map(n => n.source.id), graph.nodes.map(n => n.id).sort());
    const links = (anchor, direction) => scan(['content.knowledgeEdge'], { view: 'edges', anchor, direction });
    const outbound = [];
    for (const q of sources) outbound.push(...await links(q, 'out'));
    const tuple = ({ source, edge }) => [edge.from.id, edge.from.rev, edge.to.id, source.id, source.rev];
    assert.deepEqual(outbound.map(tuple).sort(byEdge), expected);
    const incoming = await links(concept(512), 'in');
    assert.deepEqual(incoming.map(tuple).sort(byEdge), expected.filter(row => row[2] === concept(512)));
    const candidates = graph.nodes.map((node, ordinal) => {
      const links = graph.questionConceptLinks.filter(link => link.conceptId === node.id);
      const actions = node.questions.map(q => ({ kind: 'openQuestion', id: q.id }));
      assert.deepEqual(actions.map(a => a.id).sort(), allowed.filter(q => !held.has(q)).sort());
      assert.equal(node.rev, 1);
      assert.equal(node.counts.questions, links.length);
      return {
        ordinal, id: node.id, rev: node.rev, actions,
        support: links.map(({ questionId, questionRev, edgeRef }) => ({
          questionId, questionRev, edgeRef, sourceEpoch: '0',
        })),
        counterEvidence: [],
      };
    });
    // The audit side records the excluded fixture keys. They must never enter the recipient's candidates.
    const rejected = [];
    for (const question of sources) {
      if (allowed.includes(question) && !held.has(question)) continue;
      for (const c of concepts) {
        rejected.push({ id: pair(question, c), rev: 1, reason: phase, actions: [] });
      }
    }
    return { phase, purpose: 'teaching', candidates, rejected, visibleLinks: actual.length };
  });
}

async function checkHistory(db, modules, host) {
  const workbook = openWorkbook(db, modules[0]);
  const { send } = studioTestCommands(db, modules, seed + '-history', 'storage');
  const paper = id('original');
  const distractor = id('later');
  const attempt = id('old');
  const itemId = 'q1';
  const target = concept(512);
  const save = (key, conceptIds) => send('activity.saveWorkbookPaper', key, {
    id: key, data: {
      title: 'P0', materialId: null, savedAt: '2026-12-15T00:00:00.000Z',
      questions: [{ id: itemId, kind: 'exact', prompt: '1+1', answers: ['2'], selfCheck: false, conceptIds }],
    },
  });
  const submit = (paperId, key) => send('activity.submitWorkbookAttempt', key, {
    id: key, data: { paperId, requestId: key, submittedAt: asOf, answers: { [itemId]: '1' } },
  });
  await save(paper, [target]);
  const display = { paper: { id: paper, rev: 1 }, kind: 'question', items: [itemId] };
  const { permit } = await workbook.recordPresentation(paper, { ...display, phase: 'permit' });
  await workbook.recordPresentation(paper, { ...display, phase: 'displayed', permit });
  await submit(paper, attempt);
  const correction = await workbook.correct(paper, attempt, {
    itemId, attemptRev: 1, answer: '2', note: 'P0',
  }, await host.snapshot(deletionWatermark));
  await save(distractor, []);
  for (let i = 0; i < 256; i++) await submit(distractor, id('later', i));
  return host.snapshot(async tx => {
    const { rows: [{ n }] } = await tx.query('SELECT count(*)::int n FROM facts WHERE learner_id=$1', [scope.learner]);
    const evidence = (purpose, limit) => readConceptAttemptEvidence(
      tx, host.read(tx, purpose), [], isFactUnavailable, { purpose, limit },
    );
    const all = await evidence('storage', n);
    assert.deepEqual((await evidence('storage')).attempts, all.attempts);
    const query = openMasteryEvidence(tx, 'storage', all.attempts);
    const indexed = await pages(cursor => query(target, 1, cursor));
    assert.deepEqual(indexed.map(({ source, event }) =>
      [source.id, source.rev, event.kind, event.itemId, event.conceptId, event.track, event.outcome]).sort(), [
      [attempt, 1, 'attempt', itemId, target, 'independent', 'incorrect'],
      [correction.id, 1, 'correction', itemId, target, 'assisted', 'correct'],
    ].sort());
    const limited = await evidence('storage', 256);
    const denied = await evidence('teaching', n);
    const actual = all.attempts.map(row => [
      row.submission.id, row.submission.rev, row.questionId, row.questionRev, row.itemId, row.conceptId,
      row.evidenceKind ?? 'attempt', row.outcome, row.exposure, row.occurredAt,
      row.basisRefs.map(ref => [ref.id, ref.rev]),
    ]);
    assert.deepEqual(actual, [
      [attempt, 1, paper, 1, itemId, target, 'attempt', 'incorrect', 'independent', asOf, [[paper, 1], [target, 1]]],
      [correction.id, 1, paper, 1, itemId, target, 'correction', 'correct', 'exposed', asOf,
        [[paper, 1], [attempt, 1], [target, 1]]],
    ]);
    assert(!all.windowTruncated && limited.windowTruncated);
    assert.equal(denied.attempts.length, 0);
    const events = all.attempts.map((row, ordinal) => ({
      ordinal, submission: row.submission, questionId: row.questionId, questionRev: row.questionRev,
      itemId: row.itemId, conceptId: row.conceptId, kind: row.evidenceKind ?? 'attempt',
      occurredAt: row.occurredAt, recordedTick: row.recordedTick, outcome: row.outcome,
      exposure: row.exposure, helpLevel: row.helpLevel, basis: row.basisRefs,
      actions: [{ kind: 'openEvidence', id: row.submission.id, rev: row.submission.rev }],
    }));
    return {
      purpose: 'storage', events, target,
      support: events.filter(event => event.outcome === 'correct').map(event => event.ordinal),
      counterEvidence: events.filter(event => event.outcome === 'incorrect').map(event => event.ordinal),
      limited: limited.attempts.length,
      teaching: {
        candidates: denied.attempts,
        rejected: events.map(event => ({ submission: event.submission, reason: 'storage-only', actions: [] })),
      },
    };
  });
}

async function recovery(db, modules, host) {
  const tick = async tx => (await tx.query('SELECT clock FROM learners WHERE id=$1', [scope.learner])).rows[0].clock;
  const before = await host.snapshot(tick);
  const abort = new Error('interrupted');
  await assert.rejects(db.tx(scope, tx => tx.withLearnerWrite(() => { throw abort; })), e => e === abort);
  assert.equal(await host.snapshot(tick), before);
  const commit = () => studioTestCommands(db, modules, seed + '-background', 'storage').send(
    'plan.saveRule', 'once', { id: id('rule'), expectedRev: null,
      data: { kind: 'exam', date: '2026-12-18', scope: ['P0'], weights: [] } },
  );
  await host.snapshot(async tx => {
    assert.equal(await tick(tx), before);
    await commit();
    assert.equal(await tick(tx), before);
  });
  const after = await host.snapshot(tick);
  assert.equal(BigInt(after), BigInt(before) + 1n);
  await commit();
  assert.equal(await host.snapshot(tick), after);
  return { rollback: true, snapshotIsolated: true, committedTicks: 1 };
}

export async function reference(db, modules) {
  const host = studioHost(db);
  const grant = await graphFixture(db);
  const shared = await compareGraph(host, 'initial', sources);
  for (const table of ['object_head', 'object_edge', 'object_part', 'evidence_event']) {
    await db.query('DELETE FROM ' + table + ' WHERE learner_id=$1', [scope.learner]);
  }
  const coverage = await backfillCatalog(db, scope, 97);
  assert(coverage.every(row => row.gaps === 0));
  assert.deepEqual(await compareGraph(host, 'initial', sources), shared);
  const held = await compareGraph(host, 'held', sources, new Set([hot]));
  await grant(1, ['storage']);
  const revoked = await compareGraph(host, 'revoked', [other]);
  await grant(2, purpose);
  const regranted = await compareGraph(host, 'stale-after-regrant', [other]);
  const history = await checkHistory(db, modules, host);
  const recovered = await recovery(db, modules, host);
  await exerciseCatalogRecovery(db);
  return {
    version: 1, seed, asOf, subject: scope.learner, recipient: scope.learner,
    graph: [shared, held, revoked, regranted], history, recovery: recovered,
  };
}
