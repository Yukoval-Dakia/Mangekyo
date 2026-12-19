// Resolve holds in the same snapshot before selecting candidates or granting a background task.
export const liveHoldTargets = `ARRAY(SELECT hr.data->>'target' FROM facts h JOIN fact_revs hr
    ON (hr.learner_id,hr.fact_id,hr.rev)=(h.learner_id,h.id,h.current_rev)
    WHERE h.learner_id=$1 AND h.type='companion.memoryHold' AND h.retracted_rev IS NULL
      AND hr.data->>'held'='true' AND NOT EXISTS (
        SELECT 1 FROM tombstones t WHERE t.learner_id=h.learner_id AND t.kind='fact' AND t.id=h.id))`;
