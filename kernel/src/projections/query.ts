import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { readAvailable } from '../commands/errors.ts';
import { InvalidReadRequestError, snapshotFactReaders, type FactAccessActor, type FactAccessRef } from '../commands/reads.ts';
import { queryOne, queryRows } from '../db/insert.ts';
import type { ReadTransaction, SqlValue } from '../db/types.ts';
import type { FactId, Revision, Tick } from '../declarations/ids.ts';
import type { FactSnapshot } from '../declarations/types.ts';
import type {
  BusQuery, BusReadResult, BusWitness, CatalogEntry, CatalogObservation, CatalogPart, CatalogRequest,
} from '../pipeline-contracts.ts';
import { loadRevisionEpochs } from './revision-epoch.ts';

const identifier = z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/);
const key = z.string().min(1).max(256);
const base = { version: z.literal(1), cursor: z.string().uuid().optional() };
const request = z.discriminatedUnion('view', [
  z.strictObject({ ...base, view: z.literal('objects'), kinds: z.array(key).max(64).optional() }),
  z.strictObject({ ...base, view: z.literal('parts'), objectId: identifier, rev: z.number().int().positive().max(2147483647).optional(),
    part: z.strictObject({ kind: z.enum(['item', 'block', 'region']), id: key }).optional() }),
  z.strictObject({ ...base, view: z.literal('edges'), anchor: identifier, direction: z.enum(['in', 'out']),
    relations: z.array(key).max(64).optional() }),
  z.strictObject({ ...base, view: z.literal('evidence'), conceptId: identifier.optional(), activityId: identifier.optional(),
    itemId: key.optional(), since: z.iso.datetime({ offset: true }).optional(), through: z.iso.datetime({ offset: true }).optional() }),
]);

// Only the host can supply the original domain checks. A structural hit is never an access decision.
export type CatalogPolicy = {
  readonly verify: (fact: FactSnapshot, mode: BusWitness['mode']) => Promise<boolean>;
  readonly qualify?: (fact: FactSnapshot, candidate: CatalogObservation) => Promise<Pick<CatalogObservation,
    'track' | 'outcome' | 'helpLevel'> | undefined>;
};
type Edge = {
  from_id: FactId; from_rev: Revision; from_epoch: Tick; from_mode: BusWitness['mode'];
  to_id: FactId; to_rev: Revision; to_epoch: Tick; to_mode: BusWitness['mode'];
  from_part: string | null; to_part: string | null;
  from_part_kind: CatalogPart['kind']; to_part_kind: CatalogPart['kind'];
  relation: string; state: string;
};
type Row = {
  k: string; id: FactId; rev: Revision; epoch: Tick; part_id?: string; part_kind?: CatalogPart['kind'];
  edge?: Edge; activity_id?: FactId; item_id?: string; concept_id?: FactId; event_kind?: string;
  occurred_at?: Date; help_level?: string; basis_ref?: FactId;
};
type EdgeRef = FactAccessRef & { rev: number; accessEpoch: Tick };
type ParseEdge = (snapshot: FactSnapshot) => {
  fromId: FactId; toId: FactId; kind: string; witnesses: readonly EdgeRef[];
} | undefined;

function scan(tx: ReadTransaction, build: string, types: readonly string[], q: CatalogRequest, after: string, size: number) {
  const params: SqlValue[] = [tx.learner, build, types, after, size];
  const arg = (value: SqlValue) => '$' + params.push(value);
  let columns = '', join = '', order = 'h.object_id', rev = 'h.current_rev';
  const clauses = ["h.learner_id=$1 AND h.build_id=$2 AND h.fact_type=ANY($3) AND h.lifecycle='indexed'"];
  if (q.view === 'objects') {
    if (q.kinds) clauses.push('h.subkind=ANY(' + arg(q.kinds) + ')');
  } else if (q.view === 'parts') {
    rev = q.rev ? arg(q.rev) + '::int' : rev;
    join = `JOIN object_part p ON (p.learner_id,p.build_id,p.object_id,p.object_rev)=(h.learner_id,h.build_id,h.object_id,${rev})`;
    clauses.push('h.object_id=' + arg(q.objectId), 'p.access_epoch=h.access_epoch');
    if (q.part) clauses.push('p.part_kind=' + arg(q.part.kind), 'p.part_id=' + arg(q.part.id));
    columns = ',p.part_kind,p.part_id';
    order = "p.part_kind||':'||lpad(p.ordinal::text,10,'0')||':'||p.part_id";
  } else if (q.view === 'edges') {
    join = `JOIN object_edge e ON (e.learner_id,e.build_id,e.basis_ref,e.edge_rev,e.edge_epoch)
      =(h.learner_id,h.build_id,h.object_id,h.current_rev,h.access_epoch)`;
    clauses.push('e.valid_to_tick IS NULL', (q.direction === 'in' ? 'e.to_id=' : 'e.from_id=') + arg(q.anchor));
    if (q.relations) clauses.push('e.relation=ANY(' + arg(q.relations) + ')');
    columns = `,to_jsonb(e)||jsonb_build_object('from_epoch',e.from_epoch::text,'to_epoch',e.to_epoch::text) AS edge`;
    order = 'e.edge_id';
  } else {
    join = `JOIN evidence_event v ON (v.learner_id,v.build_id,v.source_id,v.source_rev,v.source_epoch)
      =(h.learner_id,h.build_id,h.object_id,h.current_rev,h.access_epoch)`;
    if (q.activityId) clauses.push('v.activity_id=' + arg(q.activityId));
    if (q.itemId) clauses.push('v.item_id=' + arg(q.itemId));
    if (q.since) clauses.push('v.occurred_at>=' + arg(q.since));
    if (q.through) clauses.push('v.occurred_at<=' + arg(q.through));
    let concept = 'v.concept_id';
    if (q.conceptId) {
      concept = arg(q.conceptId) + '::text';
      // A frozen bank item may be linked by an edge created after submission. This is
      // deliberately a superset. The domain qualifier must prove the actual attribution.
      // A mounted question can have several declared concepts. Pick one representative
      // per observation when its attribution is being supplied by the domain.
      clauses.push(`(v.concept_id=${concept} OR (v.event_kind IN ('attempt','grade','correction','appeal','help') AND
        (v.concept_id IS NULL OR (EXISTS (SELECT FROM object_edge x WHERE x.learner_id=$1 AND x.build_id=$2
          AND x.from_id=v.basis_ref AND x.from_part=v.item_id AND x.relation='frozen_question' AND x.valid_to_tick IS NULL)
          AND NOT EXISTS (SELECT FROM evidence_event alt WHERE alt.learner_id=$1 AND alt.build_id=$2
            AND alt.source_id=v.source_id AND alt.source_rev=v.source_rev AND alt.item_id=v.item_id
            AND alt.event_kind=v.event_kind AND (alt.concept_id=${concept} OR alt.event_id<v.event_id))))))`);
    }
    columns = `,v.activity_id,v.item_id,${concept} AS concept_id,v.event_kind,v.occurred_at,v.help_level,v.basis_ref`;
    order = `((CASE WHEN v.occurred_at='-infinity'::timestamptz THEN '0' ELSE '1'||to_char(v.occurred_at AT TIME ZONE 'UTC','YYYYMMDDHH24MISSUS') END)||'|'||v.order_ref||'|'||v.event_id) COLLATE "C"`;
  }
  return queryRows<Row>(tx, `SELECT h.object_id AS id,${rev} AS rev,h.access_epoch AS epoch,
    ${order} AS k${columns} FROM object_head h ${join} WHERE ${clauses.join(' AND ')}
    AND (${order})>$4 ORDER BY k LIMIT $5`, params);
}

const endpoint = (edge: Edge, side: 'from' | 'to') => ({
  id: edge[`${side}_id`], rev: edge[`${side}_rev`], accessEpoch: String(edge[`${side}_epoch`]) as Tick,
  mode: edge[`${side}_mode`], part: edge[`${side}_part`], kind: edge[`${side}_part_kind`],
});
const witness = (fact: FactSnapshot, mode: BusWitness['mode']): BusWitness =>
  ({ ...fact.ref, type: fact.type, accessEpoch: fact.accessEpoch, mode });

export function catalogReader<T>(tx: ReadTransaction, actor: FactAccessActor & { catalog?: CatalogPolicy }, parse: ParseEdge) {
  // The cursor lives only on this snapshot/actor instance. No raw positions or counts leave the kernel.
  const snapshotTime = actor.catalog ? new Date().toISOString() : '';
  const cursors = new Map<string, { query: string; after: string }>();
  return async (filter: BusQuery, limit: number, project: (f: FactSnapshot) => T | undefined): Promise<BusReadResult<T>> => {
    const q = filter.catalog!, policy = actor.catalog;
    if (!policy || !request.safeParse(q).success || filter.types.length > 64 ||
        Object.keys(filter).some(k => !['types', 'limit', 'catalog'].includes(k))) {
      throw new InvalidReadRequestError('Invalid catalog request or missing domain authority');
    }
    const { cursor, ...criteria } = q;
    const query = JSON.stringify([filter.types, criteria, limit, actor.purpose]);
    const resume = cursor && cursors.get(cursor);
    if (cursor && (!resume || resume.query !== query)) throw new InvalidReadRequestError('Expired catalog cursor');
    const asOf = snapshotTime;
    const entries: CatalogEntry[] = [], items: T[] = [], witnesses: BusWitness[] = [], expandedWitnesses: BusWitness[] = [];
    const finish = (coverage: 'complete' | 'partial' | 'pending' | 'unverified', nextCursor?: string): BusReadResult<T> =>
      ({ items, witnesses, expandedWitnesses, catalog: { version: 1, entries, asOf, coverage,
        freshness: coverage === 'pending' || coverage === 'unverified' ? 'waiting' : 'current', ...(nextCursor && { nextCursor }) } });
    if (!filter.types.length || (q.view === 'objects' && !q.kinds?.length && q.kinds !== undefined) ||
        (q.view === 'edges' && q.relations?.length === 0) || (q.view === 'evidence' && !q.activityId && !q.conceptId)) {
      return finish('complete');
    }
    if (q.view === 'evidence' && !policy.qualify) return finish('unverified');
    const oldPart = q.view === 'parts' && q.rev !== undefined ? { id: q.objectId, rev: q.rev } : null;
    const state = await queryOne<{ build: string; missing: boolean; stalePart: boolean; missingEpoch: boolean }>(tx,
      `SELECT l.shadow_build AS build,EXISTS (SELECT FROM facts f LEFT JOIN object_head h
         ON (h.learner_id,h.build_id,h.object_id,h.current_rev,h.access_epoch)=(l.id,l.shadow_build,f.id,f.current_rev,f.access_epoch)
         WHERE f.learner_id=l.id AND f.type=ANY($2) AND f.retracted_rev IS NULL AND h.lifecycle IS DISTINCT FROM 'indexed'
           AND f.purpose && ARRAY[$3,'all']::text[]) AS missing,
         ($4::text IS NOT NULL AND EXISTS (SELECT FROM facts f JOIN fact_revs r
             ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,$5::int)
           WHERE f.learner_id=l.id AND f.id=$4 AND f.type=ANY($2) AND f.retracted_rev IS NULL
             AND f.purpose && ARRAY[$3,'all']::text[]
             AND r.kind='value' AND r.purpose && ARRAY[$3,'all']::text[]
             AND f.current_rev>$5::int
             AND NOT EXISTS (SELECT FROM work w
               WHERE w.learner_id=l.id AND w.family='projection'
                 AND w.spec->'catalog'->>'build'=l.shadow_build::text
                 AND w.spec->'catalog'->>'floor'=l.projection_floor::text))) AS "stalePart",
         ($4::text IS NOT NULL AND EXISTS (SELECT FROM facts f JOIN fact_revs r
             ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,$5::int)
           WHERE f.learner_id=l.id AND f.id=$4 AND f.type=ANY($2) AND f.retracted_rev IS NULL
             AND f.purpose && ARRAY[$3,'all']::text[]
             AND r.kind='value' AND r.purpose && ARRAY[$3,'all']::text[]
             AND f.current_rev>$5::int AND r.revision_epoch IS NULL)) AS "missingEpoch"
       FROM learners l WHERE l.id=$1`,
    [tx.learner, filter.types, actor.purpose, oldPart?.id ?? null, oldPart?.rev ?? null]);
    if (!state || state.missing) return finish('pending');
    if (!state.stalePart && state.missingEpoch && oldPart &&
        (await loadRevisionEpochs(tx, [oldPart.id])).get(oldPart.id)?.get(oldPart.rev) == null) state.stalePart = true;
    const held = new Set((await queryRows<{ id: string }>(tx,
      `SELECT r.data->>'target' AS id FROM facts f JOIN fact_revs r
        ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
        WHERE f.learner_id=$1 AND f.type='companion.memoryHold' AND f.retracted_rev IS NULL AND r.data->'held'='true'`,
    [tx.learner])).map(r => r.id));
    const verify = async (f: FactSnapshot, mode: BusWitness['mode']) =>
      !held.has(f.ref.id) && await policy.verify(f, mode);
    if (state.stalePart) {
      const reader = snapshotFactReaders(tx)(actor.purpose, actor.maySend);
      const old = oldPart && await readAvailable(() =>
        reader.fact(oldPart.id, { mode: 'pinned', rev: oldPart.rev }));
      if (old && await readAvailable(() => verify(old, 'pinned'))) return finish('pending');
      return finish('complete');
    }
    let after = resume ? resume.after : '';
    const size = limit + 1;
    for (;;) {
      const rows = await scan(tx, state.build, filter.types, q, after, size);
      const reader = snapshotFactReaders(tx)(actor.purpose, actor.maySend);
      await reader.preloadFollowing(rows.map(r => r.id));
      if (q.view === 'parts' && q.rev) await reader.preloadPinned(rows);
      const sources = new Map<string, FactSnapshot>(), pins: EdgeRef[] = [];
      const following = new Set<FactId>();
      for (const r of rows) {
        const mode = q.view === 'parts' && q.rev ? 'pinned' : 'following';
        const f = await readAvailable(() => reader.reopen({ id: r.id, rev: r.rev, accessEpoch: r.epoch, mode }));
        if (!f || !filter.types.includes(f.type) || !await readAvailable(() => verify(f, mode))) continue;
        sources.set(r.k, f);
        if (r.edge) {
          following.add(r.edge.from_id);
          following.add(r.edge.to_id);
          pins.push(endpoint(r.edge, 'from'), endpoint(r.edge, 'to'));
          for (const ref of parse(f)?.witnesses ?? []) {
            following.add(ref.id);
            pins.push(ref);
          }
        }
        for (const id of [r.activity_id, r.concept_id, r.basis_ref]) if (id) following.add(id);
      }
      await reader.preloadFollowing([...following]);
      await reader.preloadPinned(pins);
      for (const r of rows) {
        const f = sources.get(r.k);
        if (!f) continue;
        const extra: BusWitness[] = [];
        const entry = await readAvailable(async (): Promise<CatalogEntry | undefined> => {
          const source = witness(f, q.view === 'parts' && q.rev ? 'pinned' : 'following');
          const base = { source, availableActions: ['resolve'] as const };
          if (r.edge) {
            const edge = r.edge, parsed = parse(f);
            if (edge.state === 'explicit' && (!parsed || parsed.fromId !== edge.from_id ||
                parsed.toId !== edge.to_id || parsed.kind !== edge.relation)) return;
            const ends = [];
            for (const side of ['from', 'to'] as const) {
              const ref = endpoint(edge, side);
              const latest = await reader.fact(ref.id, { mode: 'following' });
              if (latest.accessEpoch !== ref.accessEpoch || !await verify(latest, 'following')) return;
              const target = ref.mode === 'following' ? latest : await reader.reopen(ref);
              if (!await verify(target, ref.mode)) return;
              ends.push({ ...witness(target, ref.mode), ...(ref.part && { part: { id: ref.part, kind: ref.kind } }) });
            }
            for (const ref of parsed?.witnesses ?? []) {
              const basis = await reader.reopen(ref);
              if (!await verify(basis, ref.mode)) return;
              extra.push(witness(basis, ref.mode));
            }
            extra.push(...ends);
            return { ...base, edge: { relation: edge.relation, from: ends[0]!, to: ends[1]! } };
          }
          if (r.item_id && r.activity_id && r.event_kind) {
            for (const id of new Set([r.activity_id, r.concept_id, r.basis_ref])) {
              if (!id || id === r.id) continue;
              const ref = await reader.fact(id, { mode: 'following' });
              if (!await verify(ref, 'following')) return;
              extra.push(witness(ref, 'following'));
            }
            const event: CatalogObservation = {
              kind: r.event_kind, activityId: r.activity_id, itemId: r.item_id,
              ...(r.concept_id && { conceptId: r.concept_id }),
              ...(r.occurred_at instanceof Date && { occurredAt: r.occurred_at.toISOString() }),
              track: 'context', helpLevel: r.help_level ?? 'unknown',
            };
            const verdict = await policy.qualify!(f, event);
            if (!verdict) return;
            return { source, event: { ...event, ...verdict }, availableActions: ['openEvidence'] };
          }
          return r.part_id && r.part_kind ? { ...base, part: { kind: r.part_kind, id: r.part_id } } : base;
        });
        if (!entry) continue;
        const item = project(f);
        if (item === undefined) continue;
        if (entries.length === limit) {
          const token = randomUUID();
          cursors.set(token, { query, after });
          return finish('partial', token);
        }
        entries.push(entry);
        witnesses.push(entry.source);
        expandedWitnesses.push(...extra);
        items.push(item);
        after = r.k;
      }
      if (rows.length < size) return finish('complete');
      after = rows.at(-1)!.k;
    }
  };
}
