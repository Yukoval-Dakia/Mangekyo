import { learningPythonReadLabel } from '../../executors/teaching/question-read-receipts.ts';
import { learnerId } from '../../kernel/src/index.ts';
import type { SessionErasure } from '../../kernel/src/work/session-erasure.ts';
import { calcArtifactFactType } from '../../modules/content/calc-artifact-binding.ts';
import { slotType } from './identity.ts';
import { completeTurnStreamState as completeTurnStream } from './stream-kit.ts';

export const teachingErasure: SessionErasure = {
  slotType,
  readLabels: [
    'local:open_learning', 'local:read_workspace', 'local:search_workspace', 'local:read_learner_radar',
    'local:python_attempts', learningPythonReadLabel, 'local:learning-memory', 'local:first-turn-jit',
  ],
  async open(tx, learner, roots) {
    const { rows } = await tx.query<{ id: string }>(`
      SELECT DISTINCT f.id FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
      JOIN fact_revs origin ON (origin.learner_id,origin.fact_id,origin.rev)=(r.learner_id,r.data->>'sessionId',1)
      WHERE f.learner_id=$1 AND f.type='activity.studyTurn' AND origin.data#>>'{attachment,id}'=ANY($2::text[])`, [learner, roots]);
    const { rows: [store] } = await tx.query<{ present: boolean }>("SELECT to_regclass('studio_turn_stream') IS NOT NULL AS present");
    const drafts = store?.present ? (await tx.query<{ turn: string; manifest: unknown }>(
      'SELECT turn_id AS turn,manifest FROM studio_turn_stream WHERE learner_id=$1', [learner])).rows : [];
    return { turns: rows.map(row => row.id), drafts };
  },
  async clearDrafts(tx, learner, turns) {
    const { rows: [store] } = await tx.query<{ present: boolean }>("SELECT to_regclass('studio_turn_stream') IS NOT NULL AS present");
    if (store?.present) for (const turn of turns) await completeTurnStream({ ...tx, learner: learnerId(learner) }, turn);
  },
  // Mounted artifacts and calc artifacts are direct command products, not work payloads: register them (and learner observations pinned to them).
  async dependents(tx, learner, _roots, erased, owners) {
    await tx.query(`DELETE FROM effects WHERE learner_id=$1 AND owner_kind='session' AND label='bus-passage-annotation'
      AND COALESCE(result->>'sourceId',input->>'sourceId')=ANY($2::text[])`, [learner, erased]);
    const ownerAndErased = [...new Set([...erased, ...owners])];
    const { rows } = await tx.query<{ id: string }>(`WITH RECURSIVE
      affected_turns(id) AS (
        SELECT unnest($2::text[])
        UNION
        SELECT f.id FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
        WHERE f.learner_id=$1 AND f.type='activity.studyTurn'
          AND (r.data#>>'{attachment,id}'=ANY($3::text[]) OR r.data->>'sessionId'=ANY($2::text[]))
      ),
      mounts(id) AS (
        SELECT r.fact_id FROM fact_revs r JOIN facts f ON (f.learner_id,f.id)=(r.learner_id,r.fact_id)
        WHERE r.learner_id=$1 AND r.rev=1 AND f.type='content.mountedArtifact'
          AND (r.data->>'turnId' IN (SELECT id FROM affected_turns) OR EXISTS (
            SELECT FROM jsonb_array_elements(COALESCE(r.data#>'{manifest,inputs}','[]'::jsonb)) i
            WHERE i->>'kind'='fact' AND i->>'id'=ANY($3::text[])
          ))
        UNION
        SELECT r.fact_id FROM fact_revs r JOIN facts f ON (f.learner_id,f.id)=(r.learner_id,r.fact_id)
        JOIN mounts m ON r.data->>'mountId'=m.id
        WHERE r.learner_id=$1 AND f.type='activity.shadowObservation' AND r.rev=1
      )
      SELECT id FROM mounts
      UNION
      SELECT id FROM affected_turns WHERE id <> ALL($2::text[])
      UNION
      SELECT f.id FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,1)
      WHERE f.learner_id=$1 AND f.type='activity.passageAnnotation'
        AND (r.data->>'sourceId'=ANY($3::text[]) OR EXISTS (
          SELECT 1 FROM jsonb_array_elements(r.data->'basis') w WHERE w->>'id'=ANY($3::text[])
        ))
      UNION
      SELECT f.id FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
      WHERE f.learner_id=$1 AND f.type IN ($4, 'content.calcArtifact')
        AND (
          r.data->>'turnId' IN (SELECT id FROM affected_turns)
          OR r.data->>'sourceId'=ANY($3::text[])
          OR (jsonb_typeof(r.data->'sourceIds')='array' AND EXISTS (
            SELECT 1 FROM jsonb_array_elements_text(r.data->'sourceIds') s(id) WHERE s.id=ANY($3::text[])
          ))
          OR (jsonb_typeof(r.data->'basis')='array' AND EXISTS (
            SELECT 1 FROM jsonb_array_elements(r.data->'basis') w WHERE w->>'id'=ANY($3::text[])
          ))
          OR EXISTS (
            SELECT 1 FROM mounts m
            JOIN fact_revs mr ON (mr.learner_id,mr.fact_id,mr.rev)=($1,m.id,1)
            CROSS JOIN LATERAL jsonb_array_elements(COALESCE(mr.data->'calcBindings','[]'::jsonb)) cb
            WHERE cb->>'artifactId'=f.id
          )
        )`,
      [learner, ownerAndErased, erased, calcArtifactFactType]);
    return rows.map(row => row.id);
  },
};
