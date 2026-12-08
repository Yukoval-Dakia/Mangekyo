import {
  factId, hasAuditMentionBeforeTick, isFactUnavailable, listFactIds, listFactsStatus, listLiveFactRows,
  readCurrentFactValues, readLearnerClock,
  type BusWitness, type FactId, type FactSnapshot, type ReadContext, type Revision, type Tick,
} from '@mangekyo/kernel';
import { assetType } from '@mangekyo/module-content/views/asset-contract';
import { KnowledgeEdgeBasisError, knowledgeEdgeType, knowledgeEndpointKind, openKnowledgeEdgeRevision, workspaceEntryType } from '@mangekyo/module-content/views/knowledge-edge';
import type { KnowledgeReadAccess } from '@mangekyo/module-content/views/knowledge-reads';
import { readTextbookBlockConcepts, readTextbookPulseHistory, readTextbookPulseQuestion, type TextbookPulseBlockProof, type TextbookPulseObservation } from '@mangekyo/module-content/views/textbook-mastery-pulse';
import {
  projectTextbookMastery, type TextbookMasteryEvaluator, type TextbookMasteryView,
} from '@mangekyo/module-learner/views/textbook-mastery';
import { readActivitySubmissionBirth, readRevisionData, workbookLinkCandidates, workbookWitnessesBy, type ActivityEvidenceReadScope } from './evidence-read.ts';
import { posttestIssuanceType, posttestSubmissionType } from './views/retention-posttest.ts';
import { sourceReference } from './source-values.ts';
import { allowsPurpose, asReadTx, busWitnessOf, compareCreatedId, isInt32Revision, isTick, isUlid, optionalRecord, recordAt, tryOr } from './validation.ts';
import { activityEvidenceSlice, type ActivityEvidenceObservation } from './views/evidence.ts';
import { workbookWitnessReader } from './workbook-backtrace-values.ts';
import {
  openControlledSubmission, openRetentionTarget, readWorkbookEvidence,
  type WorkbookFormalAssessmentReader, type WorkbookSourceResolver,
} from './workbook-evidence-reader.ts';
import { workbookAttempt, workbookAttemptType, workbookPaperType, workbookRequestId } from './views/workbook-values.ts';

type PulseConceptAccess = Omit<KnowledgeReadAccess, 'reopenLegacyQuestion'> & { readonly reopenLegacyQuestion?: (pin: { id: string; rev: number }) => Promise<boolean> };
type PulseObservation = Omit<TextbookPulseObservation, 'priorStable'> & { priorStable?: NonNullable<TextbookPulseObservation['priorStable']> };
type PulseEvidenceAnchor = {
  readonly submission: BusWitness; readonly question: BusWitness; readonly itemId: string; readonly href: string;
  readonly recordedAt: Tick; readonly expiresAt?: string; readonly basis: readonly BusWitness[];
  readonly priorStable?: { readonly conceptIds: readonly string[]; readonly basis: readonly [BusWitness, ...BusWitness[]] };
};
type PulseBacktrace = (input: { paper: { id: string; rev: number }; itemId: string; question: { id: string; rev: number } }) =>
  Promise<readonly { content: { id: string; rev: number }; witnesses: readonly BusWitness[] }[] | null>;
type PulseMasteryView = Omit<TextbookMasteryView, 'blocks'> & {
  readonly blocks: readonly (Omit<TextbookMasteryView['blocks'][number], 'concepts'> & {
    readonly concepts: readonly (Exclude<TextbookMasteryView['blocks'][number]['concepts'][number], { state: 'unknown' }>
      | { readonly conceptId: string; readonly state: 'unknown'; readonly reason?: string })[];
  })[];
};

class PulseReadDenied extends Error {}
export const isTextbookPulseUnavailable = (error: unknown) =>
  isFactUnavailable(error) || error instanceof PulseReadDenied || error instanceof KnowledgeEdgeBasisError ||
  (error instanceof Error && error.name === 'FactReadDeniedError');

async function pulseSourcePaper(tx: ActivityEvidenceReadScope, attempt: ReturnType<typeof workbookAttempt>, controlled: boolean) {
  const readTx = asReadTx(tx);
  const [status] = await listFactsStatus(readTx, [attempt.paperId], controlled ? posttestIssuanceType : workbookPaperType);
  if (!status) return undefined;
  if (!controlled) return status.retractedRev === null ? { id: attempt.paperId as FactId, rev: status.currentRev } : undefined;
  const data = await readRevisionData(readTx, status.id, 1 as Revision, status.currentRev, status.retractedRev);
  const paper = recordAt(data, 'paper');
  return typeof paper?.id === 'string' && typeof paper.rev === 'number' ? { id: paper.id as FactId, rev: paper.rev } : undefined;
}

const pulseQuestionTypes = [workspaceEntryType, assetType] as const;

async function gatherTextbookPulseEvidence(
  tx: ActivityEvidenceReadScope, read: Pick<ReadContext, 'fact'>,
  scope: { readonly clockWatermark: Tick; readonly asOf: string; readonly purpose: string },
  limit: number, resolveSource: WorkbookSourceResolver<ActivityEvidenceReadScope>,
  readFormalAssessment: WorkbookFormalAssessmentReader<ActivityEvidenceReadScope> | undefined,
  concepts: ReadonlySet<FactId>, questionHref: (question: FactSnapshot) => string, backtrace: PulseBacktrace,
) {
  const watermark = BigInt(scope.clockWatermark);
  const inventory = (await listLiveFactRows(asReadTx(tx), { types: [workbookAttemptType, posttestSubmissionType] }))
    .filter(row => BigInt(row.changedTick) <= watermark).sort(compareCreatedId);
  if (inventory.length > limit) return null;
  const events: ActivityEvidenceObservation[] = [];
  const anchors: PulseEvidenceAnchor[] = [];
  const observations: PulseObservation[] = [];
  const omissions: { ref: { id: FactId; rev: number }; reason: string }[] = [];
  for (const row of inventory) {
    if (!allowsPurpose(row.purpose, scope.purpose)) {
      omissions.push({ ref: { id: row.id, rev: row.currentRev }, reason: 'unavailable-process-witness' });
      continue;
    }
    try {
      const fact = await read.fact(row.id, { mode: 'following' });
      const attempt = workbookAttempt(fact.value);
      const item = fact.type === row.type && attempt.paper.questions.length === 1 ? attempt.paper.questions[0] : undefined;
      if (!item) {
        omissions.push({ ref: fact.ref, reason: 'unresolved-item-identity' });
        continue;
      }
      const birth = await readActivitySubmissionBirth(tx, fact.ref, row.type as 'activity.workbookAttempt');
      if (!birth) {
        omissions.push({ ref: fact.ref, reason: 'unwitnessed-submission' });
        continue;
      }
      const controlled = row.type === posttestSubmissionType;
      const openedControlled = controlled
        ? await openControlledSubmission(tx, read, attempt, birth.tick, resolveSource, pulseQuestionTypes)
        : undefined;
      const opened = await openRetentionTarget(
        tx, read, (openedControlled?.source.ref.id ?? attempt.paperId) as FactId, item.id, resolveSource, pulseQuestionTypes,
      );
      const observed = await readWorkbookEvidence(
        tx, read, scope.purpose, opened, fact.ref.id, resolveSource, pulseQuestionTypes, readFormalAssessment,
      );
      if (BigInt(observed.recordedAt) > watermark || observed.observation.submittedAt > scope.asOf) {
        omissions.push({ ref: fact.ref, reason: 'outside-evidence-window' });
        continue;
      }
      const dimensionBasis: BusWitness[] = [];
      const dimensions: FactId[] = [];
      if (item.sourceQuestionRef) {
        for (const { id: edgeId } of await workbookLinkCandidates(tx, knowledgeEdgeType, item.sourceQuestionRef, birth.tick, ['targets_concept'])) {
          const traced = workbookWitnessReader(read, tx);
          try {
            const { edge } = await openKnowledgeEdgeRevision({ learner: tx.learner, read: traced.read }, edgeId, { mode: 'following' });
            const w = traced.witnesses();
            if (edge.kind !== 'targets_concept' || edge.from.blockId !== undefined || edge.to.blockId !== undefined || edge.to.kind !== 'concept' ||
                !await workbookWitnessesBy(tx, w.map(({ id, rev }) => ({ id, rev })), birth.tick)) continue;
            dimensionBasis.push(...w);
            dimensions.push(edge.to.sourceUse.id);
          } catch (error) {
            if (!isTextbookPulseUnavailable(error)) throw error;
          }
        }
      }
      const allDimensions = [...new Set(dimensions)];
      const relevant = allDimensions.filter(id => concepts.has(id));
      const question = item.sourceQuestionRef ? await read.fact(item.sourceQuestionRef.id as FactId, { mode: 'pinned', rev: item.sourceQuestionRef.rev }) : undefined;
      if (!question) {
        omissions.push({ ref: fact.ref, reason: 'unresolved-item-identity' });
        continue;
      }
      const { admittedAt, submittedAt, result, exposure } = observed.observation;
      events.push({
        submission: { id: fact.ref.id, rev: fact.ref.rev }, occurredAt: submittedAt,
        concepts: relevant.length ? allDimensions : [], novelty: 'same', helpLevel: observed.process.helpLevel, result,
        ...(observed.duration === undefined ? {} : { duration: observed.duration }),
      });
      let priorStable: PulseObservation['priorStable'];
      if (result === 'correct' && observed.process.helpLevel === 'independent') {
        const paper = await pulseSourcePaper(tx, attempt, controlled);
        const proofs = paper ? await backtrace({ paper, itemId: item.id, question: { id: question.ref.id, rev: question.ref.rev } }) : null;
        const stable = proofs?.find(proof => proof.content.id === question.ref.id && proof.content.rev === question.ref.rev);
        if (stable?.witnesses.length) priorStable = { conceptIds: relevant, basis: stable.witnesses as [BusWitness, ...BusWitness[]] };
      }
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
      omissions.push({ ref: { id: row.id, rev: 1 }, reason: 'unavailable-process-witness' });
    }
  }
  return { events, anchors, observations, omissions, complete: omissions.length === 0 };
}

async function observedUpperMs(tx: ActivityEvidenceReadScope, candidateId: FactId, watermark: Tick, asOf: string, purpose: string) {
  const limitTick = BigInt(watermark);
  const live = (await listLiveFactRows(asReadTx(tx), { types: [knowledgeEdgeType, workbookAttemptType, posttestSubmissionType], purposes: [purpose] }))
    .filter(row => BigInt(row.changedTick) <= limitTick);
  const variants = live.flatMap(row => {
    const data = row.type === knowledgeEdgeType ? optionalRecord(row.data) : undefined;
    if (data?.kind !== 'variant_of') return [];
    const [fromId, toId, familyId] = [recordAt(data, 'from', 'sourceUse')?.id, recordAt(data, 'to', 'sourceUse')?.id, recordAt(data, 'variant')?.familyId];
    return [{ fromId: typeof fromId === 'string' ? fromId : undefined, toId: typeof toId === 'string' ? toId : undefined, familyId: typeof familyId === 'string' ? familyId : undefined }];
  });
  const familyIds = new Set<string>([candidateId]);
  const familyNames = new Set<string>();
  for (const e of variants) {
    if (e.fromId !== candidateId && e.toId !== candidateId) continue;
    const other = e.fromId === candidateId ? e.toId : e.fromId;
    if (other) familyIds.add(other);
    if (e.familyId) familyNames.add(e.familyId);
  }
  for (const e of variants) {
    if (e.familyId && familyNames.has(e.familyId)) {
      if (e.fromId) familyIds.add(e.fromId);
      if (e.toId) familyIds.add(e.toId);
    }
  }
  let upperMs: number | undefined;
  for (const row of live) {
    if (row.type !== workbookAttemptType && row.type !== posttestSubmissionType) continue;
    const data = optionalRecord(row.data);
    const questions = recordAt(data, 'paper')?.questions;
    const durationText = data?.effectiveDurationMs == null ? '' : String(data.effectiveDurationMs);
    if (!data || typeof data.submittedAt !== 'string' || data.submittedAt > asOf || !Array.isArray(questions) || questions.length !== 1 || !/^[1-9][0-9]*$/.test(durationText)) continue;
    const qSourceId = recordAt(questions[0], 'sourceQuestionRef')?.id;
    const ms = Number(durationText);
    if (typeof qSourceId === 'string' && familyIds.has(qSourceId) && (upperMs === undefined || ms > upperMs)) upperMs = ms;
  }
  return upperMs !== undefined && Number.isSafeInteger(upperMs) && upperMs > 0 && upperMs <= 120_000 ? upperMs : undefined;
}

async function textbookPulseExposed(tx: ActivityEvidenceReadScope, candidateId: FactId, watermark: Tick) {
  const hit = await hasAuditMentionBeforeTick(asReadTx(tx), { needle: candidateId, maxTick: watermark });
  return hit ? ('exposed' as const) : ('unexposed' as const);
}

export async function textbookPulseKnowledgeEdges(tx: ActivityEvidenceReadScope, purpose: string) {
  const readTx = asReadTx(tx);
  const ids = await listFactIds(readTx, { types: [knowledgeEdgeType], purpose, order: 'id' });
  const byId = new Map((await readCurrentFactValues(readTx, ids)).map(row => [row.id, String(optionalRecord(row.value)?.kind ?? '')]));
  return ids.map(id => ({ id, kind: byId.get(id) ?? '' }));
}

export const parseTextbookPulseClaim = (claim: Record<string, unknown>, pageId: string) => {
  if (typeof claim.requestId !== 'string' || !claim.requestId) throw new Error('领取请求无效。');
  const target = typeof claim.key === 'string' && claim.key ? tryOr(() => JSON.parse(claim.key as string)) : undefined;
  if (!Array.isArray(target) || target.length !== 4 || target[0] !== pageId || !isUlid(target[2]) || !isInt32Revision(target[3])) throw new Error('快检题目无效。');
  if (!isTick(claim.deletionWatermark)) throw new Error('删除水位无效。');
  return { requestId: workbookRequestId(claim.requestId), key: claim.key as string, id: factId(target[2]), rev: target[3] as Revision, deletionWatermark: claim.deletionWatermark };
};

export const textbookPulseClaimMatches = (view: unknown, claim: { readonly key: string }) => {
  const blocks = recordAt(view, 'masteryPulse')?.blocks;
  return Array.isArray(blocks) && blocks.some(block => Array.isArray(block?.concepts) &&
    (block.concepts as readonly { candidate?: { key?: unknown } }[]).some(concept => concept?.candidate?.key === claim.key));
};

export const bindPulseReader = <Reader extends { fact(...args: Parameters<ReadContext['fact']>): Promise<FactSnapshot> }>(
  reader: Reader, checkFact: (fact: FactSnapshot) => Promise<void>,
): Reader => Object.assign(Object.create(Object.getPrototypeOf(reader)), reader, {
  async fact(...args: Parameters<ReadContext['fact']>) {
    const fact = await reader.fact(...args);
    await checkFact(fact);
    return fact;
  },
});

export async function reopenPulseWitnesses(refs: readonly BusWitness[], reopen: (ref: BusWitness) => Promise<BusWitness | undefined>) {
  const verified: BusWitness[] = [];
  for (const ref of refs) {
    try { if (await reopen(ref)) verified.push(ref); }
    catch (error) { if (!isTextbookPulseUnavailable(error)) throw error; }
  }
  return verified;
}

export async function enrichTextbookPulseBlocks(input: {
  readonly tx: ActivityEvidenceReadScope;
  readonly pageId: string;
  readonly scope: { readonly clockWatermark: Tick; readonly asOf: string };
  readonly access: PulseConceptAccess;
  readonly read: Pick<ReadContext, 'fact'>;
  readonly slot: ReadContext['slot'];
  readonly edgeRows: readonly { readonly id: FactId; readonly kind: string }[];
  readonly observations: readonly PulseObservation[];
  readonly complete: boolean;
  readonly unwitnessed: ReadonlySet<string>;
  readonly mastery: PulseMasteryView;
}): Promise<{ masteryPulse: { asOf: string; blocks: unknown[] } }> {
  const { tx, pageId, scope, access, read, slot, edgeRows, observations, complete, unwitnessed, mastery } = input;
  const questionHref = (q: FactSnapshot) =>
    `/materials/records/${q.ref.id}?${new URLSearchParams({ ref: JSON.stringify(sourceReference(q, { kind: 'question', itemId: 'question' })) })}`;
  const edgeIds = (...kinds: string[]) => edgeRows.filter(row => kinds.includes(row.kind)).map(row => row.id);
  const targetEdges = { complete: true as const, edgeIds: edgeIds('targets_concept') };
  const candidateReader = {
    ...access, releaseUses: ['practice'] as const, read: { fact: read.fact, slot },
    readDuration: async (w: Parameters<Parameters<typeof readTextbookPulseQuestion>[0]['readDuration']>[0]) => {
      const fact = await read.fact(w.id, { mode: 'pinned', rev: w.rev });
      if (fact.accessEpoch !== w.accessEpoch || knowledgeEndpointKind(fact) !== 'question') return;
      const upperMs = await observedUpperMs(tx, w.id, scope.clockWatermark, scope.asOf, access.purpose);
      return upperMs ? { question: w, upperMs } : undefined;
    },
    readExposure: async ({ candidate }: { candidate: { id: FactId } }) => ({ kind: await textbookPulseExposed(tx, candidate.id, scope.clockWatermark) }),
  };
  const blocks = await Promise.all(mastery.blocks.map(async block => ({
    page: block.page, blockId: block.blockId,
    concepts: await Promise.all(block.concepts.map(async concept => {
      if (concept.state === 'unknown') return { conceptId: concept.conceptId, state: concept.state, ...(concept.reason === undefined ? {} : { reason: concept.reason }) };
      const conceptId = factId(concept.conceptId);
      const history = await readTextbookPulseHistory(access, {
        conceptId, targetEdges, asOf: scope.asOf, recentErrorSince: new Date(0).toISOString(),
        activity: { complete: complete && !unwitnessed.has(concept.conceptId), observations },
      });
      const question = history ? await read.fact(factId(history.question.id), { mode: 'pinned', rev: history.question.rev }) : undefined;
      const candidate = await readTextbookPulseQuestion(candidateReader, {
        conceptId, targetEdges, complete: true, variantEdgeIds: edgeIds('variant_of'), archetypeEdgeIds: edgeIds('instance_of'),
      });
      const { envPolicy, crossingAt, retrievability, canonicalOrigin } = concept;
      return {
        conceptId: concept.conceptId, state: concept.state,
        ...(envPolicy !== undefined ? { envPolicy } : {}), ...(crossingAt !== undefined ? { crossingAt } : {}),
        ...(retrievability !== undefined ? { retrievability } : {}), ...(canonicalOrigin !== undefined ? { canonicalOrigin } : {}),
        ...(history && question
          ? { anchor: { kind: history.kind === 'recent-error' ? 'recent-error' : 'prior-stable', href: questionHref(question) } } : {}),
        ...(candidate ? { candidate: { key: JSON.stringify([pageId, concept.conceptId, candidate.id, candidate.rev]) } } : {}),
      };
    })),
  })));
  return { masteryPulse: { asOf: scope.asOf, blocks } };
}

export async function projectTextbookPulse(
  context: {
    readonly tx: ActivityEvidenceReadScope;
    readonly page: {
      readonly id: string; readonly rev: number; readonly accessEpoch: string;
      readonly purpose: readonly string[]; readonly blocks: readonly { readonly id: string }[]; readonly archived?: boolean;
    };
    readonly access: PulseConceptAccess;
    readonly read: Pick<ReadContext, 'fact'>;
    readonly slot: ReadContext['slot'];
    readonly resolveSource: WorkbookSourceResolver<ActivityEvidenceReadScope>;
    readonly readFormalAssessment?: WorkbookFormalAssessmentReader<ActivityEvidenceReadScope>;
    readonly limit: number;
  },
  evaluate: TextbookMasteryEvaluator,
  backtrace: PulseBacktrace,
): Promise<{ masteryPulse: unknown } | Record<string, never>> {
  const { tx, page, access, read, slot, resolveSource, readFormalAssessment, limit } = context;
  const teaching = 'teaching';
  if (page.archived || !allowsPurpose(page.purpose, teaching)) return {};
  const questionHref = (q: FactSnapshot) =>
    `/materials/records/${q.ref.id}?${new URLSearchParams({ ref: JSON.stringify(sourceReference(q, { kind: 'question', itemId: 'question' })) })}`;
  const pagePin = { id: factId(page.id), rev: page.rev as Revision, accessEpoch: page.accessEpoch as Tick };
  const edgeRows = await textbookPulseKnowledgeEdges(tx, teaching);
  const edgeIds = (...kinds: string[]) => edgeRows.filter(row => kinds.includes(row.kind)).map(row => row.id);
  const proofs: TextbookPulseBlockProof[] = [];
  for (const block of page.blocks) {
    await readTextbookBlockConcepts(access, { block: { ...pagePin, blockId: block.id }, edges: { complete: true, edgeIds: edgeIds('explains', 'maps_to_chapter') } }, proof => proofs.push(proof));
  }
  if (!proofs.length) return {};
  const readTx = asReadTx(tx);
  const [learnerClock, [latestFact]] = await Promise.all([readLearnerClock(readTx).catch(() => '0' as Tick), listLiveFactRows(readTx, { order: 'changed_desc', limit: 1 })]);
  const scope = {
    learner: tx.learner, purpose: teaching, recipientId: tx.learner, asOf: new Date().toISOString(),
    clockWatermark: (latestFact && BigInt(latestFact.changedTick) > BigInt(learnerClock) ? latestFact.changedTick : learnerClock) as Tick,
  };
  const conceptIds = new Set(proofs.flatMap(proof => proof.concepts.map(link => link.conceptId)));
  const gathered = await gatherTextbookPulseEvidence(
    tx, read, scope, limit, resolveSource, readFormalAssessment, conceptIds, questionHref, backtrace,
  );
  const slice = gathered ? activityEvidenceSlice(scope.clockWatermark, scope.asOf, undefined, gathered.events) : null;
  const unwitnessed = new Set(gathered?.events.flatMap(event => event.helpLevel === 'unknown' ? event.concepts : []) ?? []);
  const completeConceptIds = gathered?.complete ? [...conceptIds].filter(id => !unwitnessed.has(id)) : undefined;
  const evidenceBatch = !slice || !gathered ? null : {
    slice: { ...slice, omissions: [...(slice.omissions ?? []), ...gathered.omissions] },
    anchors: gathered.anchors, ...(completeConceptIds ? { completeConceptIds } : {}),
  };
  const mastery = await projectTextbookMastery(
    { ...scope, blocks: proofs.map(({ blockId, page: blockPage, basis, concepts }) => ({ blockId, page: blockPage, basis, concepts })) },
    evidenceBatch,
    evaluate,
  );
  return enrichTextbookPulseBlocks({
    tx, pageId: page.id, scope, access, read, slot, edgeRows,
    observations: gathered?.observations ?? [], complete: gathered?.complete === true, unwitnessed, mastery,
  });
}
