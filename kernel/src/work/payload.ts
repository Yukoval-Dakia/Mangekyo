import { queryOne } from '../db/insert.ts';
import { lockLearner } from '../db/learner.ts';
import type { DbTransaction, ReadTransaction } from '../db/types.ts';
import type { FactId } from '../declarations/ids.ts';
import { assertUnburned } from '../lifecycle.ts';
import type { WorkRef } from './demand.ts';
import type { WorkPublication } from './payload-contract.ts';

export async function bindSessionPayloadSources(tx: DbTransaction, ref: WorkRef, ids: readonly FactId[]) {
  if (tx.learner !== ref.learner) throw new Error('Work payload learner mismatch');
  if (!ids.length) return;
  await lockLearner(tx, tx.learner);
  await assertUnburned(tx, 'fact', ids);
  const target = [tx.learner, ref.workId, ref.generation, ids] as const;
  const hit = await queryOne(tx, `SELECT 1 FROM work WHERE learner_id=$1 AND id=$2 AND generation=$3
    AND family='derivation' AND state='ready' AND NOT COALESCE(payload_sources @> $4::text[],false)`, target);
  if (hit) {
    await tx.withLearnerWrite(() => tx.query(`UPDATE work
      SET payload_sources=ARRAY(SELECT DISTINCT unnest(COALESCE(payload_sources,'{}') || $4::text[]))
      WHERE learner_id=$1 AND id=$2 AND generation=$3`, target));
  }
}
export async function bindWorkPayload(tx: DbTransaction, ref: WorkRef, ids: readonly FactId[], publication: WorkPublication) {
  const sources = [...new Set(ids)].sort();
  if (!sources.length || ref.learner !== tx.learner) throw new Error('Invalid work payload inputs');
  await lockLearner(tx, tx.learner);
  await assertUnburned(tx, 'fact', sources);
  if (!await publicationAvailable(tx, publication)) return false;
  const params = [tx.learner, ref.workId, ref.generation, sources, publication.factId, publication.commandId] as const;
  const work = await queryOne<{ bound: boolean; matches: boolean }>(tx, `SELECT publication_fact_id IS NOT NULL AS bound,
    (payload_sources IS NULL OR payload_sources=$4::text[]) AND
    (publication_fact_id IS NULL OR (publication_fact_id,publication_command_id)=($5,$6)) AS matches
    FROM work WHERE learner_id=$1 AND id=$2 AND generation=$3 AND family='todo' AND state='ready'`, params);
  if (!work?.matches) return false;
  if (!work.bound) {
    await tx.withLearnerWrite(() => tx.query(
      'UPDATE work SET payload_sources=$4,publication_fact_id=$5,publication_command_id=$6 WHERE learner_id=$1 AND id=$2 AND generation=$3',
      params,
    ));
  }
  return true;
}
const publicationAvailable = async (tx: ReadTransaction, pub: WorkPublication) => !(await queryOne(
  tx, `SELECT 1 FROM facts WHERE learner_id=$1 AND id=$2 UNION ALL SELECT 1 FROM commands WHERE learner_id=$1 AND id=$3
    UNION ALL SELECT 1 FROM tombstones WHERE learner_id=$1 AND ((kind='fact' AND id=$2) OR (kind='command' AND id=$3)) LIMIT 1`,
  [tx.learner, pub.factId, pub.commandId],
));
export async function resolveWorkPublication(
  tx: ReadTransaction, first: FactId,
  identify: (id: FactId) => WorkPublication, successor: (id: FactId, generation: string) => FactId,
) {
  for (let id = first; ;) {
    const publication = identify(id);
    const row = await queryOne<{ generation: string }>(tx, `SELECT generation::text FROM tombstones WHERE learner_id=$1
      AND ((kind='fact' AND id=$2) OR (kind='command' AND id=$3)) ORDER BY tombstones.generation DESC LIMIT 1`,
    [tx.learner, publication.factId, publication.commandId]);
    if (!row) return publication;
    id = successor(id, row.generation);
  }
}
export async function assertPayloadWork(tx: ReadTransaction, work: WorkRef) {
  if (tx.learner !== work.learner) throw new Error('Work payload learner mismatch');
  const publication = await queryOne<WorkPublication>(tx, `SELECT publication_fact_id AS "factId",
    publication_command_id AS "commandId" FROM work WHERE learner_id=$1 AND id=$2
    AND generation=$3 AND state='ready' AND publication_fact_id IS NOT NULL`, [tx.learner, work.workId, work.generation]);
  if (!publication || !await publicationAvailable(tx, publication)) throw new Error('Work payload is no longer active');
}
