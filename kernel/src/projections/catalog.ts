import { queryOne, queryRows } from '../db/insert.ts';
import { lockLearner } from '../db/learner.ts';
import type { Db, DbTransaction, InsertRow, LearnerScope, ReadTransaction } from '../db/types.ts';
import type { FactId, Tick } from '../declarations/ids.ts';
import { extractRevision, type Anchor, type RevisionRow } from './extract.ts';

const revisionSql = `SELECT f.id,f.type,r.rev,f.current_rev AS current,r.tick,f.created_tick AS created,r.sticky,
  r.kind,r.data,l.shadow_build AS build,n.tick AS until,
  COALESCE(r.revision_epoch,CASE WHEN f.current_rev=r.rev THEN f.access_epoch END) AS epoch
  FROM facts f JOIN learners l ON f.learner_id=l.id
  JOIN fact_revs r ON (r.learner_id,r.fact_id)=(f.learner_id,f.id)
  LEFT JOIN fact_revs n ON (n.learner_id,n.fact_id,n.rev)=(f.learner_id,f.id,r.rev+1)
  WHERE f.learner_id=$1 AND NOT EXISTS
    (SELECT FROM tombstones t WHERE t.learner_id=f.learner_id AND t.kind='fact' AND t.id=f.id)`;

const address = (a: Anchor, tick: Tick) => JSON.stringify([a.id, a.rev, tick]);
type Located = { key: string; rev: number; epoch: string | null };
type EpochHistoryRow = {
  fact_id: string; rev: number; kind: string; purpose: string[] | null; write_kind: string | null;
  revision_epoch: string | null; current_rev: number; access_epoch: string;
};
const samePurposes = (a: readonly string[] | null, b: readonly string[] | null) =>
  a !== null && b !== null && a.length === b.length && a.every((value, index) => value === b[index]);

// Legacy revisions predate revision_epoch. Only derive an epoch when the recorded
// purpose/retraction/restore transitions up to the nearest known anchor sum exactly to it.
async function loadRevisionEpochs(tx: ReadTransaction, factIds: readonly string[]) {
  const result = new Map<string, Map<number, Tick | null>>();
  if (!factIds.length) return result;
  const rows = await queryRows<EpochHistoryRow>(tx,
    `SELECT r.fact_id,r.rev,r.kind,r.purpose,r.write_kind,r.revision_epoch::text,
       f.current_rev,f.access_epoch::text
     FROM fact_revs r JOIN facts f ON (f.learner_id,f.id)=(r.learner_id,r.fact_id)
     WHERE r.learner_id=$1 AND r.fact_id=ANY($2::text[]) ORDER BY r.fact_id,r.rev`,
    [tx.learner, [...new Set(factIds)]]);
  const chains = new Map<string, EpochHistoryRow[]>();
  for (const row of rows) {
    const chain = chains.get(row.fact_id) ?? [];
    chain.push(row);
    chains.set(row.fact_id, chain);
  }
  for (const [id, chain] of chains) {
    const steps: { rev: number; known: string | null; inferred: bigint }[] = [];
    let inferred = 0n;
    for (const [index, row] of chain.entries()) {
      if (index > 0) {
        const prior = chain[index - 1]!;
        if (row.kind === 'retraction' || prior.kind === 'retraction' ||
            row.write_kind === 'restore' || row.write_kind === 'set_purpose' || row.write_kind === 'retract' ||
            !samePurposes(row.purpose, prior.purpose)) inferred += 1n;
      }
      const known = row.revision_epoch ?? (row.rev === row.current_rev ? row.access_epoch : null);
      steps.push({ rev: row.rev, known, inferred });
    }
    const epochs = new Map<number, Tick | null>();
    for (const [index, step] of steps.entries()) {
      let epoch = step.known;
      if (epoch === null) {
        const anchor = steps.slice(index + 1).find(entry => entry.known !== null);
        if (anchor && BigInt(anchor.known!) === anchor.inferred) epoch = step.inferred.toString();
      }
      epochs.set(step.rev, epoch as Tick | null);
    }
    result.set(id, epochs);
  }
  return result;
}
async function locate(tx: ReadTransaction, rows: readonly RevisionRow[], extracts: ReturnType<typeof extractRevision>[]) {
  const requested = new Map<string, { key: string; id: string; rev: number | null; tick: Tick }>();
  for (const [i, row] of rows.entries()) {
    for (const { from, to } of extracts[i]!.links) {
      for (const a of [from, to]) {
        const key = address(a, row.tick);
        requested.set(key, { key, id: a.id, rev: a.rev, tick: row.tick });
      }
    }
  }
  if (!requested.size) return new Map<string, Located>();
  // Following edges retain their original endpoint. Resolution reopens the current head.
  const refs = await queryRows<Located>(tx, `SELECT a.key,r.rev,
    coalesce(r.revision_epoch,CASE WHEN r.rev=f.current_rev THEN f.access_epoch END) AS epoch
    FROM jsonb_to_recordset($2) a(key text,id text,rev int,tick bigint)
    JOIN facts f ON f.learner_id=$1 AND f.id=a.id
    CROSS JOIN LATERAL (SELECT v.rev,v.revision_epoch FROM fact_revs v
      WHERE v.learner_id=$1 AND v.fact_id=f.id AND (a.rev IS NULL OR a.rev=v.rev) AND v.tick<=a.tick
      ORDER BY v.rev DESC LIMIT 1) r
    WHERE NOT EXISTS (SELECT FROM tombstones t WHERE t.learner_id=$1 AND t.kind='fact' AND t.id=a.id)`,
  [tx.learner, JSON.stringify([...requested.values()])]);
  const unresolved = refs.filter(ref => ref.epoch === null);
  if (unresolved.length) {
    const idByKey = new Map([...requested.values()].map(entry => [entry.key, entry.id]));
    const epochs = await loadRevisionEpochs(tx, unresolved.map(ref => idByKey.get(ref.key)!));
    for (const ref of unresolved) ref.epoch = epochs.get(idByKey.get(ref.key)!)?.get(ref.rev) ?? null;
  }
  return new Map(refs.map(r => [r.key, r]));
}

async function prepare(tx: ReadTransaction, rows: readonly RevisionRow[]) {
  const missing = rows.filter(row => row.epoch === null).map(row => row.id);
  if (missing.length) {
    const epochs = await loadRevisionEpochs(tx, missing);
    for (const row of rows) if (row.epoch === null) row.epoch = epochs.get(row.id)?.get(row.rev) ?? null;
  }
  const extracts = rows.map(extractRevision);
  const refs = await locate(tx, rows, extracts);
  const heads: InsertRow[] = [], edges: InsertRow[] = [], parts: InsertRow[] = [], events: InsertRow[] = [];
  const referenced = extracts.flatMap(e => [
    ...e.links.flatMap(link => [link.from.id, link.to.id]),
    ...e.events.flatMap(o => [o.concept, o.attempt, o.activity]),
  ]).filter(x => x !== null);
  const erased = new Set(referenced.length ? (await queryRows<{ id: string }>(tx,
    "SELECT id FROM tombstones WHERE learner_id=$1 AND kind='fact' AND id=ANY($2::text[])",
    [tx.learner, [...new Set(referenced)]])).map(r => r.id) : []);
  for (const [i, row] of rows.entries()) {
    const extracted = extracts[i]!;
    const common = { learner_id: tx.learner, build_id: row.build, extractor_version: 2, changed_tick: row.tick };
    if (row.epoch === null) continue;
    for (const p of extracted.parts) parts.push({
      ...common, object_id: row.id, object_rev: row.rev, part_kind: p.kind, part_id: p.id, access_epoch: row.epoch,
      ordinal: p.ordinal, parent_part_id: p.parent, locator: p.locator, format_version: 1,
    });
    for (const { from, to, relation, explicit } of extracted.links) {
      if ((from.learner && from.learner !== tx.learner) || (to.learner && to.learner !== tx.learner)) {
        extracted.gap = true;
        continue;
      }
      if (erased.has(from.id) || erased.has(to.id)) continue;
      const a = refs.get(address(from, row.tick)), b = refs.get(address(to, row.tick));
      if (!a || !b) {
        extracted.gap = true;
        continue;
      }
      const fromEpoch = from.epoch ?? a.epoch, toEpoch = to.epoch ?? b.epoch;
      if (fromEpoch === null || toEpoch === null) continue;
      edges.push({
        ...common, edge_id: explicit ? row.id : JSON.stringify([row.id, from.kind, from.part, relation, to.id, to.part]),
        edge_rev: row.rev, relation, edge_epoch: row.epoch, basis_ref: row.id, state: explicit ? 'explicit' : 'structural',
        valid_from_tick: row.tick, valid_to_tick: row.until,
        from_id: from.id, from_rev: a.rev, from_epoch: fromEpoch, from_mode: from.mode,
        from_part: from.part, from_part_kind: from.kind,
        to_id: to.id, to_rev: b.rev, to_epoch: toEpoch, to_mode: relation === 'submission' ? 'pinned' : to.mode,
        to_part: to.part, to_part_kind: to.kind,
      });
    }
    for (const e of extracted.events) {
      if ([e.activity, e.concept, e.attempt].some(v => v && erased.has(v))) continue;
      events.push({
        ...common, event_id: JSON.stringify([row.type, row.id, row.rev, row.epoch, e.item, e.concept, e.kind]),
        source_id: row.id, source_rev: row.rev, source_epoch: row.epoch, activity_id: e.activity, item_id: e.item,
        concept_id: e.concept, event_kind: e.kind, occurred_at: e.at, order_ref: JSON.stringify([row.id, e.item]),
        help_level: e.help, independence: e.track, basis_ref: e.attempt ?? row.id,
        eligible: e.track === 'independent' && row.until === null,
        grade_ref: e.kind === 'grade' ? row.id : null, grade_rev: e.kind === 'grade' ? row.rev : null,
        grade_epoch: e.kind === 'grade' ? row.epoch : null,
      });
    }
    if (row.rev === row.current) heads.push({
      ...common, object_id: row.id, fact_type: row.type, kind: row.type, subkind: extracted.subkind,
      current_rev: row.rev, access_epoch: row.epoch, sticky: row.sticky, created_tick: row.created,
      lifecycle: row.kind === 'retraction' ? 'retracted' : extracted.gap ? 'gap' : 'indexed',
      authority_ref: JSON.stringify([row.id, row.rev, row.epoch]),
    });
  }
  return { heads, parts, edges, events };
}

async function persist(tx: DbTransaction, rows: readonly RevisionRow[], data: Awaited<ReturnType<typeof prepare>>) {
  const changed = rows.filter(r => r.rev > 1 && r.rev === r.current);
  if (!data.edges.length && !data.events.length) {
    await tx.query(
      `WITH revisions AS (SELECT * FROM unnest($3::text[],$4::int[],$5::bigint[]) AS x(id,rev,tick)),
        retired_edges AS (UPDATE object_edge e SET valid_to_tick=x.tick FROM revisions x
          WHERE e.learner_id=$1 AND e.build_id=$2 AND e.basis_ref=x.id AND e.edge_rev<x.rev AND e.valid_to_tick IS NULL),
        retired_events AS (UPDATE evidence_event v SET eligible=false FROM revisions x
          WHERE v.learner_id=$1 AND v.build_id=$2 AND v.source_id=x.id AND v.source_rev<x.rev AND v.eligible),
        heads AS (INSERT INTO object_head SELECT * FROM jsonb_populate_recordset(NULL::object_head,$6)
          ON CONFLICT (learner_id,build_id,object_id) DO UPDATE SET
            current_rev=excluded.current_rev, access_epoch=excluded.access_epoch, lifecycle=excluded.lifecycle,
            changed_tick=excluded.changed_tick, sticky=excluded.sticky, authority_ref=excluded.authority_ref,
            extractor_version=excluded.extractor_version, kind=excluded.kind, subkind=excluded.subkind
          WHERE object_head.current_rev<=excluded.current_rev AND object_head IS DISTINCT FROM excluded),
        parts AS (INSERT INTO object_part SELECT * FROM jsonb_populate_recordset(NULL::object_part,$7)
          ON CONFLICT DO NOTHING)
      SELECT 1`,
      [tx.learner, changed[0]?.build ?? (rows[0]?.build ?? '1'), changed.map(r => r.id), changed.map(r => r.rev),
        changed.map(r => r.tick), JSON.stringify(data.heads), JSON.stringify(data.parts)],
    );
    return;
  }
  if (changed.length) {
    await tx.query(`WITH revisions AS (SELECT * FROM unnest($3::text[],$4::int[],$5::bigint[]) AS x(id,rev,tick)),
      retired AS (UPDATE object_edge e SET valid_to_tick=x.tick FROM revisions x
        WHERE e.learner_id=$1 AND e.build_id=$2 AND e.basis_ref=x.id AND e.edge_rev<x.rev AND e.valid_to_tick IS NULL)
      UPDATE evidence_event v SET eligible=false FROM revisions x
        WHERE v.learner_id=$1 AND v.build_id=$2 AND v.source_id=x.id AND v.source_rev<x.rev AND v.eligible`,
    [tx.learner, changed[0]!.build, changed.map(r => r.id), changed.map(r => r.rev), changed.map(r => r.tick)]);
  }
  if (data.heads.length) await tx.query(`INSERT INTO object_head SELECT * FROM jsonb_populate_recordset(NULL::object_head,$1)
    ON CONFLICT (learner_id,build_id,object_id) DO UPDATE SET
      current_rev=excluded.current_rev, access_epoch=excluded.access_epoch, lifecycle=excluded.lifecycle,
      changed_tick=excluded.changed_tick, sticky=excluded.sticky, authority_ref=excluded.authority_ref,
      extractor_version=excluded.extractor_version, kind=excluded.kind, subkind=excluded.subkind
    WHERE object_head.current_rev<=excluded.current_rev AND object_head IS DISTINCT FROM excluded`, [JSON.stringify(data.heads)]);
  await tx.insert('object_part', data.parts, { ignoreConflict: true });
  await tx.insert('object_edge', data.edges, { ignoreConflict: true });
  await tx.insert('evidence_event', data.events, { ignoreConflict: true });
}

export async function indexFactWrites(tx: DbTransaction, ids: readonly FactId[]) {
  if (!ids.length) return;
  const rows = await queryRows<RevisionRow>(tx, revisionSql + ' AND f.id=ANY($2::text[]) AND r.rev=f.current_rev', [tx.learner, ids]);
  await persist(tx, rows, await prepare(tx, rows));
}

export async function catalogCoverage(tx: ReadTransaction) {
  return queryRows<{ type: string; total: number; gaps: number }>(tx,
    `SELECT f.type,count(*)::int AS total,count(*) FILTER (WHERE h.lifecycle IS DISTINCT FROM 'indexed')::int AS gaps
     FROM facts f JOIN learners l ON l.id=f.learner_id LEFT JOIN object_head h
       ON (h.learner_id,h.build_id,h.object_id,h.current_rev,h.access_epoch)=(f.learner_id,l.shadow_build,f.id,f.current_rev,f.access_epoch)
     WHERE f.learner_id=$1 AND f.retracted_rev IS NULL GROUP BY f.type ORDER BY f.type`, [tx.learner]);
}

// Source-key walk followed by ordered change-set catch-up. The persisted checkpoint has no object IDs.
// Losing a process can repeat an idempotent page, never skip an uncommitted one.
export async function backfillCatalog(db: Db, scope: LearnerScope, batch = 128) {
  if (!Number.isSafeInteger(batch) || batch < 1 || batch > 512) throw Error('Invalid catalog batch');
  let after = '', rev = 0, build = '', floor = '', start = '';
  let cursor: { tick: string; ordinal: string } | undefined;
  for (;;) {
    const page = await db.snapshot(scope, async tx => {
      const state = await queryOne<{ clock: string; build: string; floor: string }>(tx,
        'SELECT clock,shadow_build AS build,projection_floor AS floor FROM learners WHERE id=$1', [tx.learner]);
      if (!state) return;
      if (build !== state.build || floor !== state.floor) {
        build = state.build;
        floor = state.floor;
        start = state.clock;
        cursor = undefined;
        after = '';
        rev = 0;
      }
      if (!cursor) {
        const rows = await queryRows<RevisionRow>(tx, revisionSql +
          ' AND (r.fact_id,r.rev)>($2,$3) AND r.tick<=$4 ORDER BY r.fact_id,r.rev LIMIT $5',
        [tx.learner, after, rev, start, batch]);
        return { state, rows, data: await prepare(tx, rows), last: undefined };
      }
      const changes = await queryRows<{ tick: string; ordinal: string; id: string; rev: string }>(tx,
        `SELECT tick,ordinal,source_key AS id,new_version AS rev FROM change_set
          WHERE learner_id=$1 AND build_id=$2 AND tick>$3 AND (tick,ordinal)>($4,$5) AND source_kind='fact'
          ORDER BY tick,ordinal LIMIT $6`, [tx.learner, build, start, cursor.tick, cursor.ordinal, batch]);
      const rows = changes.length ? await queryRows<RevisionRow>(tx, revisionSql +
        ' AND (r.fact_id,r.rev) IN (SELECT id,rev FROM jsonb_to_recordset($2) x(id text,rev integer))',
      [tx.learner, JSON.stringify(changes)]) : [];
      return { state, rows, data: await prepare(tx, rows), last: changes.at(-1) };
    });
    if (!page) return;
    const complete = await db.tx(scope, async tx => {
      await lockLearner(tx, tx.learner);
      const { rows, state } = page;
      // An unrelated write must not starve the walk. Recheck this page's source
      // heads on clock drift. Referenced revisions are immutable at the original tick.
      // Fence the final checkpoint against *any* drift so the tail cannot be skipped.
      const locked = await queryOne<{ clock: string }>(tx,
        'SELECT clock FROM learners WHERE id=$1 AND shadow_build=$2 AND projection_floor=$3', [tx.learner, build, floor]);
      if (!locked) return false;
      if (locked.clock !== state.clock) {
        if (!rows.length) return false;
        const changed = await queryOne(tx, `SELECT 1 FROM unnest($2::text[],$3::int[]) AS x(id,rev)
          LEFT JOIN facts f ON f.learner_id=$1 AND f.id=x.id WHERE f.current_rev IS DISTINCT FROM x.rev LIMIT 1`,
        [tx.learner, rows.map(row => row.id), rows.map(row => row.current)]);
        if (changed) return false;
      }
      if (rows.length) await persist(tx, rows, page.data);
      if (!cursor) {
        const last = rows.at(-1);
        if (last) {
          after = last.id;
          rev = last.rev;
        }
        if (rows.length < batch) cursor = { tick: start, ordinal: '0' };
        return false;
      }
      if (page.last) {
        cursor = page.last;
        return false;
      }
      await tx.query(`UPDATE work SET spec=coalesce(spec,'{}')||
        jsonb_build_object('catalog',jsonb_build_object('through',$2::text,
        'build',$3::text,'floor',$4::text)) WHERE learner_id=$1 AND family='projection'`, [tx.learner, state.clock, build, floor]);
      return true;
    });
    if (complete) return db.snapshot(scope, catalogCoverage);
  }
}
