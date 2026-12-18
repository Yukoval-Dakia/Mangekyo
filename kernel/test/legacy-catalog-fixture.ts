import { createBusScope } from '../src/bus.ts';
import type { Db, ReadTransaction } from '../src/db/types.ts';
import { factId, learnerId, type LearnerId, type Revision } from '../src/declarations/ids.ts';
import type { FactSnapshot } from '../src/declarations/types.ts';
import { applyKernelSchema } from '../src/schema.ts';
import { backfillCatalog } from '../src/projections/catalog.ts';
import { newUlid } from '../src/work/identity.ts';

function catalogScope(tx: ReadTransaction) {
  return createBusScope(tx, {
    actor: 'learner', purpose: 'storage', maySend: () => true, defaultPreset: 'ref',
    presets: new Map([['ref', (fact: FactSnapshot) => fact.ref]]),
    catalog: { verify: async () => true, qualify: async (_fact, event) => ({ track: event.track, helpLevel: event.helpLevel }) },
  });
}
export type LegacyCatalogRequest = Parameters<ReturnType<typeof catalogScope>['query']>[0];
export const queryLegacyCatalog = (db: Db, learner: LearnerId, request: LegacyCatalogRequest) =>
  db.snapshot({ learner }, tx => catalogScope(tx).query(request));
export const catalogObjects = (db: Db, learner: LearnerId, type: string) =>
  queryLegacyCatalog(db, learner, { types: [type], catalog: { version: 1, view: 'objects' } });
export const catalogEvidence = (db: Db, learner: LearnerId, type: string, conceptId: string) =>
  queryLegacyCatalog(db, learner, { types: [type], catalog: { version: 1, view: 'evidence', conceptId: conceptId as FactSnapshot['ref']['id'] } });
export const catalogEdges = (db: Db, learner: LearnerId, type: string, anchor: string) =>
  queryLegacyCatalog(db, learner, { types: [type], catalog: { version: 1, view: 'edges', direction: 'out', anchor: anchor as FactSnapshot['ref']['id'] } });
export const catalogParts = (db: Db, learner: LearnerId, type: string, objectId: string, rev: number) =>
  queryLegacyCatalog(db, learner, { types: [type], catalog: { version: 1, view: 'parts', objectId: objectId as FactSnapshot['ref']['id'], rev: rev as Revision } });

/** Seed a realistic pre-v25 (v24) database at the migration boundary for catalog upgrade tests. */
export async function seedLegacyV24Catalog(db: Db) {
  const legacy = learnerId(newUlid()), paper = factId(newUlid()), attempt = factId(newUlid());
  const restricted = factId(newUlid()), edited = factId(newUlid()), live = factId(newUlid());
  const paperErased = factId(newUlid()), attemptErased = factId(newUlid()), erased = factId(newUlid());
  const badPage = factId(newUlid()), ambiguous = factId(newUlid()), ambiguousEdge = factId(newUlid());
  const paperData = { questions: [{ id: 'q1', kind: 'exact', prompt: '1+1', answers: ['2'], conceptIds: [] }] };
  const erasedData = { questions: [{ id: 'q2', kind: 'exact', prompt: '2+2', answers: ['4'], conceptIds: [erased, live] }] };
  const attemptData = (paperId: string, data: object) => ({ paperId, paperRev: 1, submittedAt: '2026-10-01T00:00:00.000Z', paper: data });
  const concept = (blocks: string[]) => ({ kind: 'concept', title: 'C', blocks: blocks.map(id => ({ id })) });
  const lit = (value: string) => `'${value.replaceAll("'", "''")}'`;
  const arr = (values: string[]) => lit('{' + values.join(',') + '}');
  const facts: [string, string, number, number, string[], number, number][] = [
    [paper, 'activity.workbookPaper', 2, 1, ['storage', 'teaching'], 1, 3],
    [attempt, 'activity.workbookAttempt', 1, 0, ['storage'], 2, 2],
    [restricted, 'content.asset', 3, 2, ['storage', 'teaching'], 1, 3],
    [edited, 'content.asset', 2, 0, ['storage'], 1, 2],
    [live, 'content.asset', 1, 0, ['storage'], 4, 4],
    [paperErased, 'activity.workbookPaper', 1, 0, ['storage'], 5, 5],
    [attemptErased, 'activity.workbookAttempt', 1, 0, ['storage'], 6, 6],
    [badPage, 'content.textbookPage', 1, 0, ['storage'], 6, 6],
    [ambiguous, 'content.asset', 2, 1, ['storage'], 1, 2],
    [ambiguousEdge, 'content.knowledgeEdge', 1, 0, ['storage'], 5, 5],
  ];
  const revisions: [string, number, object, string[], number][] = [
    [paper, 1, paperData, ['storage'], 1], [paper, 2, paperData, ['storage', 'teaching'], 3],
    [attempt, 1, attemptData(paper, paperData), ['storage'], 2],
    [restricted, 1, concept(['b1']), ['storage', 'teaching'], 1],
    [restricted, 2, concept(['b1']), ['storage'], 2], [restricted, 3, concept(['b1']), ['storage', 'teaching'], 3],
    [edited, 1, concept(['old']), ['storage'], 1], [edited, 2, concept(['new']), ['storage'], 2],
    [live, 1, concept(['lb']), ['storage'], 4],
    [paperErased, 1, erasedData, ['storage'], 5], [attemptErased, 1, attemptData(paperErased, erasedData), ['storage'], 6],
    [badPage, 1, { ...concept(['bb']), basis: [{ id: live, rev: 1, epoch: '0', learner: newUlid() }] }, ['storage'], 6],
    [ambiguous, 1, concept(['amb1']), ['storage'], 1], [ambiguous, 2, concept(['amb2']), ['storage'], 2],
    [ambiguousEdge, 1, { kind: 'targets_concept', from: { id: ambiguous, rev: 1 }, to: { id: live, rev: 1 } }, ['storage'], 5],
  ];
  await db.query('CREATE TABLE kernel_schema_migrations (version integer PRIMARY KEY CHECK (version > 0))');
  await db.query(`CREATE FUNCTION seed_v24() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO learners(id,clock) VALUES (${lit(legacy)},6);
      INSERT INTO tombstones(learner_id,id,kind,generation) VALUES (${lit(legacy)},${lit(erased)},'fact',6);
      INSERT INTO facts(learner_id,id,type,current_rev,access_epoch,purpose,created_tick,changed_tick) VALUES
        ${facts.map(row => `(${lit(legacy)},${lit(row[0])},${lit(row[1])},${row[2]},${row[3]},${arr(row[4])},${row[5]},${row[6]})`).join(',')};
      INSERT INTO fact_revs(learner_id,fact_id,rev,data,purpose,sticky,kind,author,command_id,tick,corrects_rev) VALUES
        ${revisions.map((row, i) => `(${lit(legacy)},${lit(row[0])},${row[1]},${lit(JSON.stringify(row[2]))},${arr(row[3])},false,'value','learner','c${i}',${row[4]},${row[1] > 1 ? row[1] - 1 : 'NULL'})`).join(',')};
      RETURN NULL;
    END $$`);
  await db.query(`CREATE TRIGGER seed_legacy AFTER INSERT ON kernel_schema_migrations
    FOR EACH ROW WHEN (NEW.version=24) EXECUTE FUNCTION seed_v24()`);
  await applyKernelSchema(db);
  return { legacy, live, edited, restricted, paperErased, erased, ambiguous, ambiguousEdge };
}

export async function seedAndBackfillLegacyCatalog(db: Db) {
  const ids = await seedLegacyV24Catalog(db);
  const coverage = await backfillCatalog(db, { learner: ids.legacy });
  return { ids, coverage };
}
