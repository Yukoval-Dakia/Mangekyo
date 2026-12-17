import assert from 'node:assert/strict';
import { stableId, studioLearner, studioHost } from '../../../runtime/host/core/identity.ts';
import { studioTestCommands } from '../../../runtime/host/companion/test/modules.ts';
import { questionMetaDraftId, questionStateId } from '../../../modules/content/views/question-state.ts';
import { vocabDeckChunkId } from '../../../modules/content/views/vocab-deck.ts';
import { contributionId } from '../../../modules/learner/views/misconception.ts';
import { interactiveCheck, interactiveEvents } from '../../../modules/activity/views/interactive-check.ts';
import { isFactUnavailable } from '../../../kernel/src/host-api.ts';
import { readConceptAttemptEvidence, visibleConceptEvidence } from '../../../modules/activity/views/concept-evidence.ts';
import { listMemoryHolds } from '../../../runtime/host/knowledge/memory-holds.ts';
import { seedExternal, seedHistory } from './scenarios.mjs';

export const asOf = '2026-12-17T03:00:00.000Z';
export const seed = 'MAN-637-v1';
export const id = (...parts) => stableId(seed, ...parts.map(String));
export const scope = { learner: studioLearner };
const both = ['storage', 'teaching'];
const local = ['storage'];
const block = text => [{ id: 'a', parentId: null, body: { kind: 'text', text } }];

// Only used in a freshly created synthetic schema. Load canonical heads and revisions together.
async function batch(tx, tick, rows) {
  await tx.query(`WITH input AS (
    SELECT * FROM jsonb_to_recordset($3) AS x(id text, type text, data jsonb, purpose text[])
  ), heads AS (
    INSERT INTO facts(learner_id,id,type,current_rev,created_tick,changed_tick,purpose,sticky)
    SELECT $1,id,type,1,$2,$2,purpose,false FROM input RETURNING id
  )
  INSERT INTO fact_revs(learner_id,fact_id,rev,kind,author,command_id,tick,data,purpose,sticky)
  SELECT $1,id,1,'value','learner',id,$2,data,purpose,false FROM input JOIN heads USING(id)`,
  [studioLearner, tick, JSON.stringify(rows)]);
}

export async function seedProfile(db, modules, size, tail) {
  const { send } = studioTestCommands(db, modules, seed + '-commands', 'storage');
  // The historical workbook adds one genuine storage-only misconception.
  const mistakes = size === 9401 ? 1503 : 1458;
  const rows = [];
  const add = (id, type, data, purpose = both) => rows.push({ id, type, data, purpose });
  const deckId = id('deck');
  const entries = Array.from({ length: 40 }, (_, i) => ({
    head: 'term' + i, lang: 'en', gloss: 'gloss' + i, mediaKeys: [], tags: [],
  }));
  add(deckId, 'content.vocabDeck', {
    title: 'P0', lang: 'en', enabled: true, entryCount: entries.length,
    mediaCount: 0, mediaManifest: [], importedAt: '2026-11-01T00:00:00.000Z',
  }, local);
  add(vocabDeckChunkId(deckId, 0), 'content.vocabDeckChunk', { deckId, entries, index: 0 }, local);
  for (let i = 0; i < 40; i++) {
    add(id('concept', i), 'content.asset', { kind: 'concept', title: 'C' + i, blocks: block('C' + i) });
  }
  for (let i = 0; i < 667; i++) {
    const q = id('q', i);
    const grant = i % 2 ? both : local;
    add(q, 'content.asset', { kind: 'question', title: 'Q' + i, promptBlockId: 'a', blocks: block('Q' + i) }, grant);
    add(await questionStateId(q), 'content.questionState', {
      questionId: q, restrictions: [], last: null, recheck: 0,
    }, grant);
    add(await questionMetaDraftId({ id: q, rev: 1 }), 'content.questionMetaDraft', {
      id: q, expectedRev: 1, append_metadata: null, basis: [], sticky: false,
    }, local);
    const sourceUses = [q, id('concept', i % 40)].map(id => ({ id, rev: 1, accessEpoch: '0' }));
    add(id('edge', i), 'content.knowledgeEdge', {
      scope: seed, kind: 'targets_concept', sourceUses, from: { kind: 'question', sourceUse: sourceUses[0] },
      to: { kind: 'concept', sourceUse: sourceUses[1] },
    }, grant);
  }
  for (let i = 0; i < mistakes; i++) {
    const checkId = id('check', i);
    const conceptId = id('concept', i % 3 ? 1 : 2 + i % 38);
    const source = { id: checkId, rev: 1, accessEpoch: '0' };
    const pointer = { source, origin: 'activity.interactiveCheck', itemId: checkId, conceptId };
    const purpose = i < 652 ? both : local;
    add(checkId, pointer.origin, interactiveCheck({
      checkId, conceptIds: [conceptId], intent: 'diagnose', promptSummary: 'P0', response: { answers: [] },
      occurredAt: new Date(Date.parse(asOf) - (i + 1) * 3600000).toISOString(),
      outcome: 'incorrect', errorStage: 'execution', evidenceTier: 'assisted',
    }), purpose);
    add(contributionId(pointer), 'learner.misconception', pointer, purpose);
  }
  const questions = Array.from({ length: 8 }, (_, i) => ({
    id: 'q' + i, kind: 'exact', prompt: '1+1', answers: ['2'], selfCheck: false, conceptIds: [id('concept', 1)],
  }));
  add(id('paper'), 'activity.workbookPaper', {
    title: 'P0', materialId: null, savedAt: '2026-12-15T00:00:00.000Z', questions,
  });
  await db.tx(scope, tx => tx.withLearnerWrite(tick => batch(tx, tick, rows)));
  for (let i = 0; i < 30; i++) {
    await send('content.createTextbookPage', 'page' + i, {
      id: id('page', i), clientEditSeq: 0, purpose: both, page: { title: 'P' + i, blocks: block('P' + i) },
    }, 'teaching');
  }
  await send('plan.saveRule', 'exam', {
    id: id('exam'), expectedRev: null, data: { kind: 'exam', date: '2026-12-18', scope: ['C1'], weights: [] },
  });
  await seedHistory(db, modules);
  const source = await seedExternal(db, modules);
  const { rows: [{ n: start }] } = await db.query('SELECT count(*)::int n FROM facts WHERE learner_id=$1', [studioLearner]);
  assert(start < size);
  // A growing, unrelated storage-only tail. Never counted as independent evidence.
  await db.tx(scope, tx => tx.withLearnerWrite(async tick => {
    for (let i = start; i < size; i += 4000) {
      const items = Array.from({ length: Math.min(size - i, 4000) }, (_, j) => {
        const key = id('tail', i + j);
        if (tail !== 'checks' && i + j >= 10000 && (i + j) % 100 !== 0) {
          if (tail === 'mixed' && (i + j) % 100 !== 1) {
            return {
              id: key, type: 'activity.calcArtifact', purpose: local,
              data: {
                kind: 'calc_artifact', turnId: id('offline'), name: 'P0', handle: '@calc_' + key,
                mediaKind: 'table_json', mediaType: 'application/json', content: '[]', previewSummary: 'P0',
              },
            };
          }
          if (tail === 'notes' && (i + j) % 100 !== 1) {
            return {
              id: key, type: 'activity.organizerNote', purpose: local,
              data: { title: 'P0', markdown: 'P0', source: null },
            };
          }
          return {
            id: key, type: 'activity.workspaceEntry', purpose: local,
            data: { kind: 'page', title: 'P0', body: 'P0', tags: [], links: [], basis: [] },
          };
        }
        return {
          id: key, type: 'activity.interactiveCheck', purpose: local,
          data: { checkId: key, intent: 'self_check', conceptIds: [], promptSummary: 'P0',
            response: { skipped: true }, evidenceTier: 'self_report', outcome: 'skipped', occurredAt: asOf },
        };
      });
      await batch(tx, tick, items);
    }
  }));
  await db.query('ANALYZE facts');
  await db.query('ANALYZE fact_revs');
  return source;
}

export async function inventory(db) {
  const { rows: [row] } = await db.query(`SELECT count(*)::int facts,
    count(*) FILTER (WHERE f.type='learner.misconception')::int mistakes,
    count(*) FILTER (WHERE f.type='learner.misconception' AND 'teaching'=ANY(f.purpose))::int teaching_mistakes,
    count(*) FILTER (WHERE f.current_rev>1)::int revised,
    max(f.current_rev) max_rev,
    count(*) FILTER (WHERE f.access_epoch>0)::int epoch_changed,
    count(*) FILTER (WHERE f.type='capture.source' AND r.data ? 'sourceSelectionId')::int external_sources,
    count(*) FILTER (WHERE f.type='activity.workbookCorrection')::int corrections,
    coalesce(sum(jsonb_array_length(r.data->'questions')) FILTER (WHERE f.type='activity.workbookPaper'),0)::int slots,
    count(*) FILTER (WHERE f.type='content.knowledgeEdge')::int edges,
    count(*) FILTER (WHERE f.type='companion.memoryHold' AND r.data->>'held'='true')::int held,
    count(*) FILTER (WHERE f.purpose=ARRAY['storage']::text[])::int storage_only,
    (SELECT count(*)::int FROM fact_revs WHERE learner_id=$1) revisions,
    (SELECT clock::text FROM learners WHERE id=$1) tick,
    pg_indexes_size('facts')+pg_indexes_size('fact_revs') AS index_bytes
    FROM facts f JOIN fact_revs r ON (f.learner_id,f.id,f.current_rev)=(r.learner_id,r.fact_id,r.rev)
    WHERE f.learner_id=$1 AND f.retracted_rev IS NULL AND r.kind='value'`, [studioLearner]);
  const { rows: [dependencies] } = await db.query(`WITH fanout AS (
    SELECT input->>'id', count(DISTINCT d.id)::int n
    FROM derivations d CROSS JOIN LATERAL jsonb_array_elements(d.manifest->'inputs') input
    WHERE d.learner_id=$1 AND d.lifecycle='effective' AND input->>'kind'='fact'
    GROUP BY input->>'id'
  ) SELECT coalesce(max(n),0) max_fanout, coalesce(sum(n),0)::int fact_dependencies FROM fanout`, [studioLearner]);
  const host = studioHost(db);
  const events = await host.snapshot(async tx => {
    const held = await listMemoryHolds(tx);
    const read = host.read(tx, 'storage');
    const evidence = await readConceptAttemptEvidence(tx, read, [], isFactUnavailable, {
      purpose: 'storage', held, limit: Math.max(1, row.revisions),
    });
    assert(!evidence.windowTruncated);
    const attempts = visibleConceptEvidence(evidence.attempts, held);
    const checks = await tx.query(`SELECT f.id, f.current_rev rev, r.data value
      FROM facts f JOIN fact_revs r ON (f.learner_id,f.id,f.current_rev)=(r.learner_id,r.fact_id,r.rev)
      WHERE f.learner_id=$1 AND f.retracted_rev IS NULL AND f.type='activity.interactiveCheck'
        AND 'storage'=ANY(f.purpose) AND r.data->>'outcome' IN ('incorrect','correct')`, [studioLearner]);
    let effective = attempts.length;
    for (const { id, rev, value } of checks.rows) {
      if (held.has(id)) continue;
      const items = interactiveEvents({ ref: { id, rev }, value });
      effective += items.filter(event => !held.has(event.concept_ids[0])).length;
    }
    return { effective, workbook_events: attempts.length };
  });
  return { ...row, ...dependencies, ...events, revised_ratio: row.revised / row.facts, held_ratio: row.held / row.facts };
}
