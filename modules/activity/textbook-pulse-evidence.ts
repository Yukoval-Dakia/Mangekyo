import {
  factId, isFactUnavailable, listFactIds, listFactsStatus, readCurrentFactValues,
  type BusWitness, type FactId, type FactSnapshot, type LearnerId, type ReadContext,
  type ReadTransaction, type Revision, type Tick,
} from '@mangekyo/kernel';
import {
  KnowledgeEdgeBasisError, knowledgeEdgeType, knowledgeEndpointKind, openKnowledgeEdgeRevision,
} from '@mangekyo/module-content/views/knowledge-edge';
import type { KnowledgeReadAccess } from '@mangekyo/module-content/views/knowledge-reads';
import {
  readTextbookBlockConcepts, readTextbookPulseHistory, readTextbookPulseQuestion,
  type TextbookPulseBlockProof, type TextbookPulseObservation,
} from '@mangekyo/module-content/views/textbook-mastery-pulse';
import type { CognitionOutput } from '@mangekyo/module-learner/views/retention';
import type { projectTextbookMastery } from '@mangekyo/module-learner/views/textbook-mastery';
import {
  readActivitySubmissionBirth, workbookLinkCandidates, workbookWitnessesBy,
  type ActivityEvidenceReadScope,
} from './evidence-read.ts';
import { posttestIssuanceType, posttestSubmissionType } from './views/retention-posttest.ts';
import { sourceReference } from './source-values.ts';
import { allowsPurpose, busWitnessOf, isInt32Revision, isTick, isUlid, optionalRecord, tryOr } from './validation.ts';
import { activityEvidenceSlice, type ActivityEvidenceObservation } from './views/evidence.ts';
import { workbookWitnessReader } from './workbook-backtrace-values.ts';
import type { workbookEvidenceReader } from './workbook-evidence-reader.ts';
import { workbookAttempt, workbookAttemptType, workbookPaperType, workbookRequestId } from './views/workbook-values.ts';

type PulseConceptAccess = Omit<KnowledgeReadAccess, 'reopenLegacyQuestion'> & {
  readonly reopenLegacyQuestion?: (pin: { id: string; rev: number }) => Promise<boolean>;
};
type PulseObservation = Omit<TextbookPulseObservation, 'priorStable'> & {
  priorStable?: NonNullable<TextbookPulseObservation['priorStable']>;
};
type PulseEvidenceAnchor = {
  readonly submission: BusWitness; readonly question: BusWitness;
  readonly itemId: string; readonly href: string; readonly recordedAt: Tick; readonly expiresAt?: string;
  readonly basis: readonly BusWitness[];
  readonly priorStable?: { readonly conceptIds: readonly string[]; readonly basis: readonly [BusWitness, ...BusWitness[]] };
};
type PulseBacktrace = (input: { paper: { id: string; rev: number }; itemId: string; question: { id: string; rev: number } }) =>
  Promise<readonly { content: { id: string; rev: number }; witnesses: readonly BusWitness[] }[] | null>;
type PulseMasteryView = {
  readonly asOf: string;
  readonly blocks: readonly {
    readonly page: { readonly id: string; readonly rev: number; readonly accessEpoch: string };
    readonly blockId: string;
    readonly concepts: readonly ({ readonly conceptId: string } & (
      | { readonly state: 'unknown'; readonly reason?: string }
      | { readonly state: 'steady' | 'decaying' | 'fragile' }
    ))[];
  }[];
};

class PulseReadDenied extends Error {}
export const isTextbookPulseUnavailable = (error: unknown) =>
  isFactUnavailable(error) || error instanceof PulseReadDenied || error instanceof KnowledgeEdgeBasisError ||
  (error instanceof Error && error.name === 'FactReadDeniedError');

async function pulseSourcePaper(
  tx: ActivityEvidenceReadScope, attempt: ReturnType<typeof workbookAttempt>, controlled: boolean,
) {
  if (!controlled) {
    const [paper] = await listFactsStatus(tx as unknown as ReadTransaction, [attempt.paperId], workbookPaperType);
    return paper && paper.retractedRev === null ? { id: attempt.paperId as FactId, rev: paper.currentRev } : undefined;
  }
  const { rows: [issuance] } = await tx.query<{ id: string; rev: number }>(
    `SELECT i.data->'paper'->>'id' AS id,(i.data->'paper'->>'rev')::int AS rev
     FROM fact_revs i JOIN facts f ON (f.learner_id,f.id)=(i.learner_id,i.fact_id)
     WHERE i.learner_id=$1 AND i.fact_id=$2 AND i.rev=1 AND i.kind='value' AND f.type=$3`,
    [tx.learner, attempt.paperId, posttestIssuanceType],
  );
  return issuance && { id: issuance.id as FactId, rev: issuance.rev };
}

async function gatherTextbookPulseEvidence(
  tx: ActivityEvidenceReadScope, read: Pick<ReadContext, 'fact'>,
  scope: { readonly clockWatermark: Tick; readonly asOf: string; readonly purpose: string },
  limit: number, evidence: ReturnType<typeof workbookEvidenceReader<ActivityEvidenceReadScope>>,
  concepts: ReadonlySet<FactId>, questionHref: (question: FactSnapshot) => string, backtrace: PulseBacktrace,
) {
  const { rows: inventory } = await tx.query<{ id: FactId; rev: number; type: string; granted: boolean }>(
    `SELECT f.id,f.current_rev AS rev,f.type,(f.purpose && ARRAY[$3,'all']::text[]) AS granted
     FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
     WHERE f.learner_id=$1 AND f.type=ANY($2::text[]) AND f.retracted_rev IS NULL AND f.changed_tick<=$4::bigint
       AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.learner_id=f.learner_id AND t.kind='fact' AND t.id=f.id)
     ORDER BY f.created_tick,f.id`,
    [tx.learner, [workbookAttemptType, posttestSubmissionType], scope.purpose, scope.clockWatermark],
  );
  if (inventory.length > limit) return null;
  const events: ActivityEvidenceObservation[] = [];
  const anchors: PulseEvidenceAnchor[] = [];
  const observations: PulseObservation[] = [];
  const omissions: { ref: { id: FactId; rev: number }; reason: string }[] = [];
  const omit = (ref: { id: FactId; rev: number }, reason: string) => omissions.push({ ref, reason });
  for (const row of inventory) {
    if (!row.granted) {
      omit({ id: row.id, rev: row.rev }, 'unavailable-process-witness');
      continue;
    }
    try {
      const fact = await read.fact(row.id, { mode: 'following' });
      const attempt = workbookAttempt(fact.value);
      if (fact.type !== row.type || attempt.paper.questions.length !== 1) {
        omit(fact.ref, 'unresolved-item-identity');
        continue;
      }
      const item = attempt.paper.questions[0]!;
      const birth = await readActivitySubmissionBirth(tx, fact.ref, row.type as 'activity.workbookAttempt');
      if (!birth) {
        omit(fact.ref, 'unwitnessed-submission');
        continue;
      }
      const controlled = row.type === posttestSubmissionType;
      const openedControlled = controlled ? await evidence.openControlledSubmission(tx, read, attempt, birth.tick) : undefined;
      const opened = await evidence.openRetentionTarget(tx, read, (openedControlled?.source.ref.id ?? attempt.paperId) as FactId, item.id);
      const observed = await evidence.readWorkbookEvidence(tx, read, opened, fact.ref.id);
      if (BigInt(observed.recordedAt) > BigInt(scope.clockWatermark) || observed.observation.submittedAt > scope.asOf) {
        omit(fact.ref, 'outside-evidence-window');
        continue;
      }
      const dimensionBasis: BusWitness[] = [];
      const dimensions: FactId[] = [];
      if (item.sourceQuestionRef) {
        for (const { id: edgeId } of await workbookLinkCandidates(tx, knowledgeEdgeType, item.sourceQuestionRef, birth.tick, ['targets_concept'])) {
          const traced = workbookWitnessReader(read, tx);
          try {
            const { edge } = await openKnowledgeEdgeRevision({ learner: tx.learner, read: traced.read }, edgeId, { mode: 'following' });
            const openedWitnesses = traced.witnesses();
            if (edge.kind !== 'targets_concept' || edge.from.blockId !== undefined || edge.to.blockId !== undefined || edge.to.kind !== 'concept') continue;
            if (!await workbookWitnessesBy(tx, openedWitnesses.map(({ id, rev }) => ({ id, rev })), birth.tick)) continue;
            dimensionBasis.push(...openedWitnesses);
            dimensions.push(edge.to.sourceUse.id);
          } catch (error) {
            if (!isTextbookPulseUnavailable(error)) throw error;
          }
        }
      }
      const allDimensions = [...new Set(dimensions)];
      const relevant = allDimensions.filter(id => concepts.has(id));
      const question = item.sourceQuestionRef
        ? await read.fact(item.sourceQuestionRef.id as FactId, { mode: 'pinned', rev: item.sourceQuestionRef.rev })
        : undefined;
      if (!question) {
        omit(fact.ref, 'unresolved-item-identity');
        continue;
      }
      events.push({
        submission: { id: fact.ref.id, rev: fact.ref.rev }, occurredAt: observed.observation.submittedAt,
        concepts: relevant.length ? allDimensions : [], novelty: 'same',
        helpLevel: observed.process.helpLevel, result: observed.observation.result,
        ...(observed.duration === undefined ? {} : { duration: observed.duration }),
      });
      let priorStable: PulseObservation['priorStable'];
      if (observed.observation.result === 'correct' && observed.process.helpLevel === 'independent') {
        const paper = await pulseSourcePaper(tx, attempt, controlled);
        const proofs = paper ? await backtrace({ paper, itemId: item.id, question: { id: question.ref.id, rev: question.ref.rev } }) : null;
        const stable = proofs?.find(proof => proof.content.id === question.ref.id && proof.content.rev === question.ref.rev);
        if (stable?.witnesses.length) priorStable = { conceptIds: relevant, basis: stable.witnesses as [BusWitness, ...BusWitness[]] };
      }
      const { admittedAt, submittedAt, result, exposure } = observed.observation;
      observations.push({
        conceptIds: relevant, itemId: item.id, submissionAccessEpoch: fact.accessEpoch,
        question: { id: question.ref.id, rev: question.ref.rev, accessEpoch: question.accessEpoch },
        observation: { submission: fact.ref, admittedAt, submittedAt, result, exposure },
        process: { helpLevel: observed.process.helpLevel }, ...(priorStable ? { priorStable } : {}),
      });
      anchors.push({
        submission: busWitnessOf(fact), question: busWitnessOf(question, 'pinned'), itemId: item.id,
        href: questionHref(question), recordedAt: admittedAt, basis: dimensionBasis, ...(priorStable ? { priorStable } : {}),
      });
    } catch (error) {
      if (!isTextbookPulseUnavailable(error)) throw error;
      omit({ id: row.id, rev: 1 }, 'unavailable-process-witness');
    }
  }
  return { events, anchors, observations, omissions, complete: omissions.length === 0 };
}

async function observedUpperMs(
  tx: ActivityEvidenceReadScope, candidateId: FactId, watermark: Tick, asOf: string, purpose: string,
) {
  const { rows: [row] } = await tx.query<{ upperMs: number | null }>(
    `WITH direct AS (
       SELECT $2::text AS id, NULL::text AS family_id
       UNION
       SELECT CASE WHEN r.data#>>'{from,sourceUse,id}'=$2 THEN r.data#>>'{to,sourceUse,id}' ELSE r.data#>>'{from,sourceUse,id}' END,
         r.data#>>'{variant,familyId}'
       FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
       WHERE f.learner_id=$1 AND f.type='content.knowledgeEdge' AND f.retracted_rev IS NULL
         AND f.purpose && ARRAY[$6,'all']::text[] AND r.data->>'kind'='variant_of' AND f.changed_tick<=$3::bigint
         AND (r.data#>>'{from,sourceUse,id}'=$2 OR r.data#>>'{to,sourceUse,id}'=$2)
     ), family AS (
       SELECT id FROM direct
       UNION
       SELECT endpoint FROM direct d
       JOIN facts f ON f.learner_id=$1 AND f.type='content.knowledgeEdge' AND f.retracted_rev IS NULL
         AND f.purpose && ARRAY[$6,'all']::text[] AND f.changed_tick<=$3::bigint
       JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
         AND r.data->>'kind'='variant_of' AND r.data#>>'{variant,familyId}'=d.family_id
       CROSS JOIN LATERAL (VALUES (r.data#>>'{from,sourceUse,id}'), (r.data#>>'{to,sourceUse,id}')) AS e(endpoint)
       WHERE d.family_id IS NOT NULL
     ), attempts AS (
       SELECT r.data FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
       JOIN family ON EXISTS (SELECT 1 FROM jsonb_array_elements(r.data->'paper'->'questions') q WHERE q->'sourceQuestionRef'->>'id'=family.id)
       WHERE f.learner_id=$1 AND f.type=ANY($4::text[]) AND f.retracted_rev IS NULL AND f.purpose && ARRAY[$6,'all']::text[]
         AND f.changed_tick<=$3::bigint AND r.data->>'submittedAt'<=$5
         AND jsonb_array_length(r.data->'paper'->'questions')=1 AND (r.data->>'effectiveDurationMs')~'^[1-9][0-9]*$'
     )
     SELECT max((data->>'effectiveDurationMs')::bigint)::int AS "upperMs" FROM attempts`,
    [tx.learner, candidateId, watermark, [workbookAttemptType, posttestSubmissionType], asOf, purpose],
  );
  const upperMs = row?.upperMs;
  return typeof upperMs === 'number' && Number.isSafeInteger(upperMs) && upperMs > 0 && upperMs <= 120_000 ? upperMs : undefined;
}

async function textbookPulseExposed(tx: ActivityEvidenceReadScope, candidateId: FactId, watermark: Tick) {
  const { rows: [hit] } = await tx.query(
    `SELECT 1 FROM fact_revs r JOIN facts f ON (f.learner_id,f.id)=(r.learner_id,r.fact_id)
       WHERE r.learner_id=$1 AND f.type LIKE 'activity.%' AND r.tick<=$3::bigint AND r.data::text LIKE '%' || $2 || '%'
     UNION ALL
     SELECT 1 FROM commands WHERE learner_id=$1 AND type LIKE 'activity.%'
       AND (tick IS NULL OR tick<=$3::bigint) AND (input::text LIKE '%' || $2 || '%' OR receipt::text LIKE '%' || $2 || '%')
     UNION ALL
     SELECT 1 FROM effects WHERE learner_id=$1 AND ended_tick<=$3::bigint AND result::text LIKE '%' || $2 || '%' LIMIT 1`,
    [tx.learner, candidateId, watermark],
  );
  return hit ? 'exposed' as const : 'unexposed' as const;
}

export async function textbookPulseKnowledgeEdges(tx: ActivityEvidenceReadScope, purpose: string) {
  const readTx = tx as unknown as ReadTransaction;
  const ids = await listFactIds(readTx, { types: [knowledgeEdgeType], purpose, order: 'id' });
  const byId = new Map((await readCurrentFactValues(readTx, ids)).map(row => [row.id, String(optionalRecord(row.value)?.kind ?? '')]));
  return ids.map(id => ({ id, kind: byId.get(id) ?? '' }));
}

export const parseTextbookPulseClaim = (claim: Record<string, unknown>, pageId: string) => {
  if (typeof claim.requestId !== 'string' || !claim.requestId) throw new Error('领取请求无效。');
  const requestId = workbookRequestId(claim.requestId);
  const target = typeof claim.key === 'string' && claim.key ? tryOr(() => JSON.parse(claim.key as string)) : undefined;
  if (!Array.isArray(target) || target.length !== 4 || target[0] !== pageId || !isUlid(target[2]) || !isInt32Revision(target[3])) {
    throw new Error('快检题目无效。');
  }
  if (!isTick(claim.deletionWatermark)) throw new Error('删除水位无效。');
  return { requestId, key: claim.key as string, id: factId(target[2]), rev: target[3] as Revision, deletionWatermark: claim.deletionWatermark };
};

export function textbookPulseClaimMatches(view: unknown, claim: { readonly key: string }) {
  const blocks = optionalRecord(optionalRecord(view)?.masteryPulse)?.blocks;
  return Array.isArray(blocks) && blocks.some(block => Array.isArray(block?.concepts) &&
    (block.concepts as readonly { candidate?: { key?: unknown } }[]).some(concept => concept?.candidate?.key === claim.key));
}

export const bindPulseReader = <Reader extends { fact(...args: Parameters<ReadContext['fact']>): Promise<FactSnapshot> }>(
  reader: Reader, checkFact: (fact: FactSnapshot) => Promise<void>,
): Reader => Object.assign(Object.create(Object.getPrototypeOf(reader)), reader, {
  async fact(...args: Parameters<ReadContext['fact']>) {
    const fact = await reader.fact(...args);
    await checkFact(fact);
    return fact;
  },
});

export async function reopenPulseWitnesses(
  refs: readonly BusWitness[], reopen: (ref: BusWitness) => Promise<BusWitness | undefined>,
) {
  const verified: BusWitness[] = [];
  for (const ref of refs) {
    try { if (await reopen(ref)) verified.push(ref); }
    catch (error) { if (!isTextbookPulseUnavailable(error)) throw error; }
  }
  return verified;
}

export async function projectTextbookPulse(input: {
  readonly tx: ActivityEvidenceReadScope;
  readonly page: {
    readonly id: string; readonly rev: number; readonly accessEpoch: string; readonly purpose: readonly string[];
    readonly blocks: readonly { readonly id: string }[]; readonly archived?: boolean;
  };
  readonly access: PulseConceptAccess; readonly read: Pick<ReadContext, 'fact'>;
  readonly reopen: (scope: { learner: LearnerId; purpose: string; recipientId: string; asOf: string; clockWatermark: Tick },
    refs: readonly BusWitness[]) => Promise<readonly BusWitness[]>;
  readonly resolveLegacyQuestion: (pin: { id: string; rev: number }) => Promise<boolean>;
  readonly slot: ReadContext['slot'];
  readonly evidence: ReturnType<typeof workbookEvidenceReader<ActivityEvidenceReadScope>>;
  readonly backtrace: PulseBacktrace;
  readonly derive: (deriver: string, payload: unknown, refs: readonly BusWitness[]) => Promise<unknown>;
  readonly limit: number; readonly project: (...args: Parameters<typeof projectTextbookMastery>) => Promise<PulseMasteryView>;
}): Promise<{ masteryPulse: unknown } | Record<string, never>> {
  const { tx, page, access, read, reopen, resolveLegacyQuestion, slot, evidence, backtrace, derive, limit, project } = input;
  const teaching = 'teaching';
  if (page.archived || !allowsPurpose(page.purpose, teaching)) return {};
  const questionHref = (question: FactSnapshot) => `/materials/records/${question.ref.id}?` +
    new URLSearchParams({ ref: JSON.stringify(sourceReference(question, { kind: 'question', itemId: 'question' })) });
  const pagePin = { id: factId(page.id), rev: page.rev as Revision, accessEpoch: page.accessEpoch as Tick };
  const edgeRows = await textbookPulseKnowledgeEdges(tx, teaching);
  const edgeIds = (...kinds: string[]) => edgeRows.filter(row => kinds.includes(row.kind)).map(row => row.id);
  const proofs: TextbookPulseBlockProof[] = [];
  for (const block of page.blocks) {
    await readTextbookBlockConcepts(access, {
      block: { ...pagePin, blockId: block.id },
      edges: { complete: true, edgeIds: edgeIds('explains', 'maps_to_chapter') },
    }, proof => proofs.push(proof));
  }
  if (!proofs.length) return {};
  const { rows: [clock] } = await tx.query<{ clock: string }>(
    'SELECT max(changed_tick)::text AS clock FROM facts WHERE learner_id=$1', [tx.learner],
  );
  const scope = {
    learner: tx.learner, purpose: teaching, recipientId: tx.learner,
    asOf: new Date().toISOString(), clockWatermark: (clock?.clock ?? '0') as Tick,
  };
  const conceptIds = new Set(proofs.flatMap(proof => proof.concepts.map(link => link.conceptId)));
  const gathered = await gatherTextbookPulseEvidence(tx, read, scope, limit, evidence, conceptIds, questionHref, backtrace);
  const slice = gathered ? activityEvidenceSlice(scope.clockWatermark, scope.asOf, undefined, gathered.events) : null;
  const unwitnessed = new Set(gathered?.events.flatMap(event => event.helpLevel === 'unknown' ? event.concepts : []) ?? []);
  const completeConceptIds = gathered?.complete ? [...conceptIds].filter(id => !unwitnessed.has(id)) : undefined;
  const mastery = await project({
    ...scope,
    blocks: proofs.map(({ blockId, page: blockPage, basis, concepts }) => ({ blockId, page: blockPage, basis, concepts })),
  }, {
    readEvidence: async () => !slice || !gathered ? null : {
      slice: { ...slice, omissions: [...(slice.omissions ?? []), ...gathered.omissions] },
      anchors: gathered.anchors, ...(completeConceptIds ? { completeConceptIds } : {}),
    },
    derive: async (deriveScope: typeof scope, method: { deriver: string }, payload: unknown, refs: readonly BusWitness[]) =>
      (await reopen(deriveScope, refs)).length === refs.length ? await derive(method.deriver, payload, refs) as CognitionOutput | null : null,
    reopen,
  });
  const observations = gathered?.observations ?? [];
  const historyAccess = { ...access, reopenLegacyQuestion: resolveLegacyQuestion };
  const targetEdges = { complete: true as const, edgeIds: edgeIds('targets_concept') };
  const candidateReader = {
    ...access, releaseUses: ['practice'] as const, read: { fact: read.fact, slot },
    readDuration: async (w: Parameters<Parameters<typeof readTextbookPulseQuestion>[0]['readDuration']>[0]) => {
      const fact = await read.fact(w.id, { mode: 'pinned', rev: w.rev });
      if (fact.accessEpoch !== w.accessEpoch || knowledgeEndpointKind(fact) !== 'question') return;
      const upperMs = await observedUpperMs(tx, w.id, scope.clockWatermark, scope.asOf, access.purpose);
      return upperMs ? { question: w, upperMs } : undefined;
    },
    readExposure: async ({ candidate }: { candidate: { id: FactId } }) => ({
      kind: await textbookPulseExposed(tx, candidate.id, scope.clockWatermark),
    }),
  };
  const blocks = await Promise.all(mastery.blocks.map(async block => ({
    page: block.page, blockId: block.blockId,
    concepts: await Promise.all(block.concepts.map(async concept => {
      if (concept.state === 'unknown') {
        return { conceptId: concept.conceptId, state: concept.state, ...(concept.reason === undefined ? {} : { reason: concept.reason }) };
      }
      const conceptId = factId(concept.conceptId);
      const history = await readTextbookPulseHistory(historyAccess, {
        conceptId, targetEdges, asOf: scope.asOf, recentErrorSince: new Date(0).toISOString(),
        activity: { complete: gathered?.complete === true && !unwitnessed.has(concept.conceptId), observations },
      });
      const question = history ? await read.fact(factId(history.question.id), { mode: 'pinned', rev: history.question.rev }) : undefined;
      const candidate = await readTextbookPulseQuestion(candidateReader, {
        conceptId, targetEdges, complete: true,
        variantEdgeIds: edgeIds('variant_of'), archetypeEdgeIds: edgeIds('instance_of'),
      });
      return {
        conceptId: concept.conceptId, state: concept.state,
        ...(history && question ? { anchor: { kind: history.kind === 'recent-error' ? 'recent-error' : 'prior-stable', href: questionHref(question) } } : {}),
        ...(candidate ? { candidate: { key: JSON.stringify([page.id, concept.conceptId, candidate.id, candidate.rev]) } } : {}),
      };
    })),
  })));
  return { masteryPulse: { asOf: scope.asOf, blocks } };
}
