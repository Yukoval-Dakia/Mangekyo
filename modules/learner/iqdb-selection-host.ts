import { factId, type EvidenceEventV1, type FactId, type ReadTransaction, type Revision, type Tick } from '@mangekyo/kernel';
import { assignSelectionEventNovelty } from './question-selection.ts';
import type { FlowGraphSnapshot } from './record-flow.ts';

export type SelectionEvidenceAttempt = {
  readonly submission: { readonly id: string; readonly rev: number };
  readonly itemId?: string | undefined;
  readonly questionId: string;
  readonly basisRefs: readonly { readonly id: string; readonly type?: string | undefined }[];
  readonly occurredAt: string;
  readonly recordedTick: Tick;
  readonly helpLevel: string;
  readonly conceptId: string;
  readonly outcome: 'correct' | 'incorrect' | 'partial' | 'unknown';
  readonly scoreNorm?: number | undefined;
  readonly errorStage?: string | undefined;
  readonly criteria?: readonly unknown[] | undefined;
  readonly [key: string]: unknown;
};

/** Map vetted controlled-attempt evidence to canonical events; unwitnessed independence becomes an omission. */
export function selectionEvidenceRows(attempts: readonly SelectionEvidenceAttempt[], snap?: FlowGraphSnapshot) {
  const groups = new Map<string, SelectionEvidenceAttempt[]>();
  for (const row of attempts) {
    const key = `${row.submission.id}:${row.submission.rev}:${row.itemId ?? row.questionId}`, held = groups.get(key);
    if (held) held.push(row); else groups.set(key, [row]);
  }
  const grouped = [...groups.values()];
  const noveltyQuestionId = (row: SelectionEvidenceAttempt) =>
    row.itemId && ['activity.workbookPaper', 'activity.retentionPaper'].includes(row.basisRefs.find(ref => ref.id === row.questionId)?.type ?? snap?.factsById.get(row.questionId)?.type ?? '')
      ? `${row.questionId}#${row.itemId}` : row.questionId;
  const novelties = assignSelectionEventNovelty(grouped.map(rows => ({ questionId: noveltyQuestionId(rows[0]!), occurredAt: rows[0]!.occurredAt, recordedTick: rows[0]!.recordedTick })), snap);
  const events: EvidenceEventV1[] = [], witnessedSubs = new Set(grouped.filter(rows => rows[0]!.helpLevel !== 'unknown').map(rows => `${rows[0]!.submission.id}:${rows[0]!.submission.rev}`));
  const omissions = new Map<string, { readonly ref: { readonly id: string; readonly rev: number }; readonly item_id?: string; readonly reason: string }>();
  grouped.forEach((rows, index) => {
    const first = rows[0]!, itemId = first.itemId ?? first.questionId;
    if (first.helpLevel === 'unknown') {
      const subKey = `${first.submission.id}:${first.submission.rev}`, omitItem = first.itemId ?? (witnessedSubs.has(subKey) ? first.questionId : undefined);
      omissions.set(`${subKey}:${omitItem ?? ''}`, { ref: { id: first.submission.id, rev: first.submission.rev }, ...(omitItem ? { item_id: omitItem } : {}), reason: 'unwitnessed-independence' });
      return;
    }
    events.push({ ref: `${first.submission.id}#${itemId}`, rev: first.submission.rev,
      fact_ref: { id: first.submission.id, rev: first.submission.rev }, item_id: itemId, occurred_at: first.occurredAt,
      concept_ids: [...new Set(rows.map(row => row.conceptId))].sort(), item_novelty: novelties[index]!,
      help_level: first.helpLevel, outcome: first.outcome, claim_ids: [],
      ...(first.scoreNorm === undefined ? {} : { score_norm: first.scoreNorm }),
      ...((first.outcome === 'incorrect' || first.outcome === 'partial') && first.errorStage !== undefined ? { error_stage: first.errorStage } : {}),
      ...(first.criteria?.length ? { criteria: first.criteria } : {}) } as EvidenceEventV1);
  });
  events.sort((left, right) => (Date.parse(left.occurred_at) - Date.parse(right.occurred_at)) || left.ref.localeCompare(right.ref));
  return { events, omissions: [...omissions.values()] };
}

export function conceptLinksFromSnap(
  snap: { factsById: ReadonlyMap<string, { id: string; rev: number; type: string; data: unknown }> },
  authorizedQuestions?: ReadonlyMap<string, number>,
  assetFactType = 'content.asset',
) {
  const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const ulid = /^[0-9A-HJKMNP-TV-Z]{26}$/, links = [];
  for (const fact of snap.factsById.values()) {
    if (fact.type !== 'content.knowledgeEdge') continue;
    const data = record(fact.data);
    if (data.kind !== 'targets_concept') continue;
    const fromUse = record(record(data.from).sourceUse), toUse = record(record(data.to).sourceUse);
    const questionId = String(fromUse.id ?? ''), questionRev = Number(fromUse.rev), conceptId = String(toUse.id ?? ''), qFact = snap.factsById.get(questionId);
    if (!ulid.test(questionId) || !ulid.test(conceptId) || !qFact || !snap.factsById.has(conceptId) || !Number.isSafeInteger(questionRev) || questionRev < 1) continue;
    if (authorizedQuestions && qFact.type === assetFactType && !authorizedQuestions.has(questionId)) continue;
    links.push({ questionId: factId(questionId), questionRev: questionRev as Revision, conceptId: factId(conceptId),
      edgeRef: { id: factId(fact.id), rev: fact.rev as Revision, type: 'content.knowledgeEdge' } });
  }
  return links;
}

export async function loadExposedQuestionIds(tx: ReadTransaction): Promise<ReadonlySet<string>> {
  const item = `COALESCE(e.help->'mount'->'item'->>'itemId',e.help->'target'->'item'->>'itemId',e.help->'answer'->'target'->'item'->>'itemId')`;
  const act = `COALESCE(e.help->'mount'->>'activityId',e.help->'target'->>'activityId',e.help->'answer'->'target'->>'activityId')`;
  const revJoin = 'FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev) '
    + 'WHERE f.learner_id=$1 AND f.retracted_rev IS NULL';
  const paperQuestions = `SELECT q->'sourceQuestionRef'->>'id' AS id FROM facts f
     JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev),
     jsonb_array_elements(COALESCE(r.data->'questions','[]'::jsonb)) q
     WHERE f.learner_id=$1 AND f.type='activity.workbookPaper' AND f.retracted_rev IS NULL`;
  const presentationQuestions = `SELECT q->'sourceQuestionRef'->>'id' AS id FROM facts f
     JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
     JOIN facts paper ON paper.learner_id=f.learner_id AND paper.id=r.data->'paper'->>'id' AND paper.retracted_rev IS NULL
     JOIN fact_revs pr ON (pr.learner_id,pr.fact_id,pr.rev)=(paper.learner_id,paper.id,pr.rev),
     jsonb_array_elements(COALESCE(pr.data->'questions','[]'::jsonb)) q
     WHERE f.learner_id=$1 AND f.type='activity.workbookPresentation' AND f.retracted_rev IS NULL
       AND r.data->>'kind'='question' AND pr.rev::text=r.data->'paper'->>'rev'
       AND COALESCE(r.data->>'phase','') <> 'permit'
       AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(COALESCE(r.data->'items','[]'::jsonb)) it(id)
         WHERE it.id=q->>'id')`;
  const { rows } = await tx.query<{ id: string }>(
    `WITH e AS (SELECT COALESCE(r.data->'paper'->'questions','[]'::jsonb) qs, NULL::jsonb help ${revJoin}
       AND f.type IN ('activity.workbookAttempt','activity.retentionPosttestSubmission')
       UNION ALL SELECT '[]'::jsonb, r.data ${revJoin} AND f.type IN ('activity.helpExposure','activity.recallSubmission'))
     SELECT DISTINCT id FROM (SELECT q->'sourceQuestionRef'->>'id' id FROM e, jsonb_array_elements(qs) q
       UNION ALL SELECT help->>'itemId' FROM e WHERE help ? 'itemId'
       UNION ALL SELECT help->'content'->>'id' FROM e WHERE help ? 'content' UNION ALL SELECT ${item} FROM e
       UNION ALL SELECT q->'sourceQuestionRef'->>'id' FROM e JOIN facts p ON p.learner_id=$1 AND p.retracted_rev IS NULL
         AND p.type='activity.workbookPaper' AND p.id=${act} JOIN fact_revs pr ON (pr.learner_id,pr.fact_id,pr.rev)=(p.learner_id,p.id,p.current_rev),
         jsonb_array_elements(COALESCE(pr.data->'questions','[]'::jsonb)) q WHERE q->>'id'=${item}
       UNION ALL ${paperQuestions} UNION ALL ${presentationQuestions}) s WHERE id IS NOT NULL`, [tx.learner]);
  return new Set(rows.map(r => r.id));
}

export type ProposalConceptCandidate = {
  readonly id: FactId;
  readonly kind: 'concept';
  readonly canonicalName: string;
  readonly aliases: readonly string[];
  readonly embedding?: unknown;
  readonly merged_into?: FactId;
};

export type ProposalEntityResolution = {
  readonly targetId?: string | null;
  readonly decision?: string;
  readonly candidates: readonly { readonly entityId: string; readonly score: number }[];
};

export function resolveProposalConceptIds(
  snap: FlowGraphSnapshot,
  input: { readonly need: string; readonly coverage: readonly string[]; readonly conceptIds?: readonly string[] },
  resolveEntity: (query: { readonly kind: 'concept'; readonly name: string }, candidates: readonly ProposalConceptCandidate[]) => ProposalEntityResolution,
  assetFactType = 'content.asset',
): readonly string[] {
  const concepts: ProposalConceptCandidate[] = [];
  for (const [id, fact] of snap.factsById) {
    if (!fact.data || typeof fact.data !== 'object') continue;
    const d = fact.data as Record<string, unknown>;
    const isConceptFact =
      fact.type === 'knowledge.concept' ||
      ((fact.type === assetFactType || fact.type === 'activity.workspaceEntry') && d.kind === 'concept');
    if (!isConceptFact) continue;
    const title = [d.title, d.canonicalName, d.canonical_name, d.name]
      .find((v): v is string => typeof v === 'string' && v.trim().length > 0)?.trim() ?? '';
    if (!title) continue;
    const aliases = Array.isArray(d.aliases) ? d.aliases.filter((a): a is string => typeof a === 'string') : [];
    const embedding = d.embedding && typeof d.embedding === 'object' ? d.embedding : undefined;
    const rawMerged = typeof d.merged_into === 'string' ? d.merged_into : typeof d.mergedInto === 'string' ? d.mergedInto : undefined;
    const mergedInto = rawMerged ? factId(rawMerged) : undefined;
    concepts.push({ id: factId(id), kind: 'concept', canonicalName: title, aliases, ...(embedding ? { embedding } : {}), ...(mergedInto ? { merged_into: mergedInto } : {}) });
  }
  const merged = new Set<string>();
  const parentById = new Map<string, string>();
  for (const c of concepts) if (c.merged_into) parentById.set(c.id, c.merged_into);
  const rootOf = (id: string): string => {
    let cur = id;
    const seen = new Set<string>([cur]);
    while (parentById.has(cur)) {
      const next = parentById.get(cur)!;
      if (seen.has(next)) break;
      seen.add(next);
      cur = next;
    }
    return cur;
  };
  const membersByRoot = new Map<string, Set<string>>();
  for (const c of concepts) {
    const root = rootOf(c.id);
    const group = membersByRoot.get(root) ?? new Set<string>([root]);
    group.add(c.id);
    membersByRoot.set(root, group);
  }
  const addWithMerged = (id: string) => {
    merged.add(id);
    for (const member of membersByRoot.get(rootOf(id)) ?? []) merged.add(member);
  };
  for (const explicitId of input.conceptIds ?? []) addWithMerged(explicitId);
  if (!concepts.length) return [...merged];
  const needFull = input.need.trim();
  const needParts = needFull.split(/[\s,，、;；/]+/).filter(t => t.length >= 2);
  const queries = [...new Set([...input.coverage, ...(needFull.length >= 2 ? [needFull] : []), ...needParts])].slice(0, 24);
  for (const query of queries) {
    const res = resolveEntity({ kind: 'concept', name: query }, concepts);
    if (res.targetId) addWithMerged(res.targetId);
    else if (res.decision === 'needs_agent_disambiguation') {
      for (const c of res.candidates) if (c.score >= 0.7) addWithMerged(c.entityId);
    }
  }
  return [...merged];
}
