// The general history check also serves personal storage, where an intervening
// withdrawal is meaningful history. Only a pin continuation requires strict growth.
export function grantChainSql(learner: string, id: string, before: string, after: string, expanding = false) {
  const growth = expanding ? `
      AND r.write_kind='set_purpose' AND r.sticky=p.sticky
      AND NOT ('all'=ANY(p.purpose))
      AND ('all'=ANY(r.purpose) OR (r.purpose @> p.purpose AND NOT p.purpose @> r.purpose))` : '';
  return `SELECT count(*) FILTER (WHERE r.kind='value' AND r.data=base.data AND r.corrects_rev=p.rev
      AND r.purpose IS DISTINCT FROM p.purpose${growth})=(${after}-${before}) AS unchanged
    FROM fact_revs base JOIN fact_revs r ON (r.learner_id,r.fact_id)=(base.learner_id,base.fact_id)
    JOIN fact_revs p ON (p.learner_id,p.fact_id,p.rev)=(r.learner_id,r.fact_id,r.rev-1)
    WHERE base.learner_id=${learner} AND base.fact_id=${id} AND base.rev=${before} AND base.kind='value'
      AND r.rev>${before} AND r.rev<=${after}`;
}

export const followingRevisionFloor = (fact: string, purpose: string) => `CASE WHEN ${fact}.current_rev=1 THEN 1 ELSE (
  WITH RECURSIVE equivalent(rev) AS (SELECT ${fact}.current_rev UNION ALL
    SELECT equivalent.rev-1 FROM equivalent
    JOIN fact_revs revision ON (revision.learner_id,revision.fact_id,revision.rev)=(${fact}.learner_id,${fact}.id,equivalent.rev)
    JOIN commands command ON (command.learner_id,command.id)=(revision.learner_id,revision.command_id)
    WHERE equivalent.rev>1 AND command.state='done' AND EXISTS (
      SELECT 1 FROM jsonb_array_elements(command.receipt->'scopedPurposeChanges') AS entry(change)
      WHERE entry.change @> jsonb_build_object('id',revision.fact_id,'rev',revision.rev)
        AND entry.change->>'purpose' <> ${purpose})
  ) SELECT min(rev) FROM equivalent) END`;

export const followingWitnessMatches = (fact: string, floor: string, rev: string, epoch: string) => `(CASE
  WHEN ${rev} = ${fact}.current_rev THEN ${fact}.access_epoch::text = ${epoch}
  WHEN ${rev} < ${fact}.current_rev AND (${fact}.access_epoch - (${fact}.current_rev - ${rev}))::text = ${epoch}
    THEN ${rev} >= ${floor} ELSE false END)`;
