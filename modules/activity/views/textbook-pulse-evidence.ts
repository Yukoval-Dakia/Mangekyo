import {
  factId, hasAuditMentionBeforeTick, isFactUnavailable, listFactIds, listFactsStatus, listLiveFactRows,
  readCurrentFactValues,
  type BusWitness, type FactId, type FactSnapshot, type LiveFactRow, type ReadContext, type Revision, type Tick,
} from '@mangekyo/kernel';
import { assetType } from '@mangekyo/module-content/views/asset-contract';
import { KnowledgeEdgeBasisError, knowledgeEdgeType, knowledgeEndpointKind, openKnowledgeEdgeRevision, workspaceEntryType } from '@mangekyo/module-content/views/knowledge-edge';
import type { KnowledgeReadAccess } from '@mangekyo/module-content/views/knowledge-reads';
import {
  chapterConceptPair, isTextbookLinkKind, readTextbookBlockConcepts, readTextbookPulseHistory, readTextbookPulseQuestion,
  type ReadPulseDuration, type TextbookPulseBlockProof, type TextbookPulseObservation,
} from '@mangekyo/module-content/views/textbook-mastery-pulse';
import {
  projectTextbookMastery, type TextbookMasteryEvaluator, type TextbookMasteryEvidenceAnchor, type TextbookMasteryView,
} from '@mangekyo/module-learner/views/textbook-mastery';
import { readActivitySubmissionBirth, readRevisionData, workbookLinkCandidates, workbookWitnessesBy, type ActivityEvidenceReadScope } from './evidence-read.ts';
import { posttestIssuanceType, posttestSubmissionType } from './retention-posttest.ts';
import { sourceReference } from './source-values.ts';
import {
  allowsPurpose, asReadTx, busWitnessOf, catchUnavailable, compareCreatedId, isDurationMs, isInt32Revision, isTick,
  denialReasonOf, isUlid, optionalRecord, pushToMap, readClockOrZero, recordAt, sameRevisionRef, tryOr,
} from './validation.ts';
import { activityEvidenceSlice, type ActivityEvidenceObservation } from './evidence.ts';
import { readMasteryRebuttals } from './mastery-rebuttals.ts';
import { workbookWitnessReader } from './workbook-backtrace-values.ts';
import {
  openControlledSubmission, openRetentionTarget, readWorkbookEvidence,
  type WorkbookFormalAssessmentReader, type WorkbookSourceResolver,
} from './workbook-evidence-reader.ts';
import { WorkbookEvidenceError } from './workbook-read-helpers.ts';
import {
  workbookAttempt, workbookAttemptType, workbookPaperType, workbookRequestId, type WorkbookSourceQuestionRef,
} from './workbook-values.ts';

type PulseConceptAccess = Omit<KnowledgeReadAccess, 'reopenLegacyQuestion'> & { readonly reopenLegacyQuestion?: (pin: { id: string; rev: number }) => Promise<boolean> };
type PulseObservation = Omit<TextbookPulseObservation, 'priorStable'> & { priorStable?: NonNullable<TextbookPulseObservation['priorStable']> };
type PulseBacktrace = (input: { paper: { id: string; rev: number }; itemId: string; question: { id: string; rev: number } }) =>
  Promise<readonly { content: { id: string; rev: number }; witnesses: readonly BusWitness[] }[] | null>;
type PulseMasteryView = Omit<TextbookMasteryView, 'blocks'> & {
  readonly blocks: readonly (Omit<TextbookMasteryView['blocks'][number], 'concepts'> & {
    readonly concepts: readonly (Exclude<TextbookMasteryView['blocks'][number]['concepts'][number], { state: 'unknown' }>
      | { readonly conceptId: string; readonly state: 'unknown'; readonly reason?: string })[];
  })[];
};

export const isTextbookPulseUnavailable = (error: unknown) =>
  denialReasonOf(error) !== 'changed' && (isFactUnavailable(error) || error instanceof KnowledgeEdgeBasisError ||
    (error instanceof Error && error.name === 'FactReadDeniedError'));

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
const pulseQuestionHref = (q: FactSnapshot) =>
  `/materials/records/${q.ref.id}?${new URLSearchParams({ ref: JSON.stringify(sourceReference(q, { kind: 'question', itemId: 'question' })) })}`;
const edgeIdsOf = (edgeRows: readonly { readonly id: FactId; readonly kind: string }[], ...kinds: string[]) =>
  edgeRows.filter(row => kinds.includes(row.kind)).map(row => row.id);

export async function pulseDimensions(
  tx: ActivityEvidenceReadScope, read: Pick<ReadContext, 'fact'>, source: WorkbookSourceQuestionRef, cutoff: Tick,
) {
  const basis: BusWitness[] = [];
  const dimensions = new Set<FactId>();
  for (const { id } of await workbookLinkCandidates(tx, knowledgeEdgeType, source, cutoff, ['targets_concept'])) {
    const traced = workbookWitnessReader(read, tx);
    try {
      const { edge } = await openKnowledgeEdgeRevision({ learner: tx.learner, read: traced.read }, id, { mode: 'following' });
      const witnesses = traced.witnesses();
      if (edge.kind !== 'targets_concept' || edge.from.blockId !== undefined || edge.to.blockId !== undefined ||
          edge.to.kind !== 'concept' || !await workbookWitnessesBy(tx, witnesses, cutoff)) continue;
      basis.push(...witnesses);
      dimensions.add(edge.to.sourceUse.id);
    } catch (error) {
      if (!isTextbookPulseUnavailable(error)) throw error;
    }
  }
  return { basis, dimensions: [...dimensions] };
}

async function gatherTextbookPulseEvidence(
  tx: ActivityEvidenceReadScope, read: Pick<ReadContext, 'fact'>,
  scope: { readonly clockWatermark: Tick; readonly asOf: string; readonly purpose: string },
  limit: number, resolveSource: WorkbookSourceResolver<ActivityEvidenceReadScope>,
  readFormalAssessment: WorkbookFormalAssessmentReader<ActivityEvidenceReadScope> | undefined,
  concepts: ReadonlySet<FactId>, backtrace: PulseBacktrace,
) {
  const watermark = BigInt(scope.clockWatermark);
  const inventory = (await listLiveFactRows(asReadTx(tx), { types: [workbookAttemptType, posttestSubmissionType] }))
    .filter(row => BigInt(row.changedTick) <= watermark).sort(compareCreatedId);
  if (inventory.length > limit) return null;
  const events: ActivityEvidenceObservation[] = [];
  const anchors: TextbookMasteryEvidenceAnchor[] = [];
  const observations: PulseObservation[] = [];
  const omissions: { ref: { id: FactId; rev: number }; reason: string }[] = [];
  const observe = async (row: LiveFactRow) => {
    const fact = await read.fact(row.id, { mode: 'following' });
    const attempt = workbookAttempt(fact.value);
    const [item] = attempt.paper.questions;
    const omit = (reason: string) => ({ ref: fact.ref, reason });
    if (fact.type !== row.type || attempt.paper.questions.length !== 1 || !item) return omit('unresolved-item-identity');
    const controlled = row.type === posttestSubmissionType;
    const birth = await readActivitySubmissionBirth(tx, fact.ref, row.type as typeof workbookAttemptType | typeof posttestSubmissionType);
    if (!birth) return omit('unwitnessed-submission');
    const issued = controlled
      ? await openControlledSubmission(tx, read, attempt, birth.tick, resolveSource, pulseQuestionTypes)
      : undefined;
    const paperId = issued?.source.ref.id ?? attempt.paperId;
    const opened = await catchUnavailable(
      () => openRetentionTarget(tx, read, paperId as FactId, item.id, resolveSource, pulseQuestionTypes),
      error => error instanceof WorkbookEvidenceError && error.reason === 'ineligible',
    );
    if (!opened) return omit('ineligible');
    const observed = await readWorkbookEvidence(
      tx, read, scope.purpose, opened, fact.ref.id, resolveSource, pulseQuestionTypes, readFormalAssessment,
    );
    if (BigInt(observed.recordedAt) > watermark || observed.observation.submittedAt > scope.asOf) return omit('outside-evidence-window');
    const source = item.sourceQuestionRef;
    if (!source) return omit('unresolved-item-identity');
    const { basis, dimensions } = await pulseDimensions(tx, read, source, birth.tick);
    const relevant = dimensions.filter(id => concepts.has(id));
    const question = await read.fact(source.id as FactId, { mode: 'pinned', rev: source.rev });
    if (!question) return omit('unresolved-item-identity');
    const { admittedAt, submittedAt, result: observedResult, exposure } = observed.observation;
    const result = observedResult === 'partial' ? 'incorrect' : observedResult;
    events.push({
      submission: { id: fact.ref.id, rev: fact.ref.rev }, occurredAt: submittedAt,
      concepts: relevant.length ? dimensions : [], novelty: 'same', helpLevel: observed.process.helpLevel, result,
      ...(observed.duration !== undefined && { duration: observed.duration }),
    });
    const paper = result === 'correct' && observed.process.helpLevel === 'independent' && await pulseSourcePaper(tx, attempt, controlled);
    const pin = { id: question.ref.id, rev: question.ref.rev };
    const proofs = paper ? await backtrace({ paper, itemId: item.id, question: pin }) : null;
    const stable = proofs?.find(proof => sameRevisionRef(proof.content, pin));
    const priorStable = stable?.witnesses.length && { conceptIds: relevant, basis: stable.witnesses as [BusWitness, ...BusWitness[]] };
    observations.push({
      conceptIds: relevant, itemId: item.id, submissionAccessEpoch: fact.accessEpoch,
      question: { ...pin, accessEpoch: question.accessEpoch },
      observation: { submission: fact.ref, admittedAt, submittedAt, result, exposure },
      process: { helpLevel: observed.process.helpLevel }, ...(priorStable && { priorStable }),
    });
    anchors.push({
      submission: busWitnessOf(fact), question: busWitnessOf(question, 'pinned'), itemId: item.id,
      href: pulseQuestionHref(question), recordedAt: admittedAt, basis, ...(priorStable && { priorStable }),
    });
    return null;
  };
  for (const row of inventory) {
    const unavailable = (rev: number) => ({ ref: { id: row.id, rev }, reason: 'unavailable-process-witness' });
    const omission = allowsPurpose(row.purpose, scope.purpose)
      ? await catchUnavailable(() => observe(row), isTextbookPulseUnavailable) : unavailable(row.currentRev);
    if (omission !== null) omissions.push(omission ?? unavailable(1));
  }
  return { events, anchors, observations, omissions, complete: omissions.length === 0 };
}

// 只沿候选题的直接变式边及其标注的题族展开，不能跨题族传递。
function candidateFamily(live: readonly LiveFactRow[], candidateId: FactId) {
  const familyIds = new Set<string>([candidateId]);
  const familyNames = new Set<string>();
  const variants = new Map<string, string[]>();
  for (const row of live) {
    const data = row.type === knowledgeEdgeType ? optionalRecord(row.data) : undefined;
    if (data?.kind !== 'variant_of') continue;
    const ids = ['from', 'to'].map(end => recordAt(data, end, 'sourceUse')?.id)
      .filter((id): id is string => typeof id === 'string' && id.length > 0);
    const family = recordAt(data, 'variant')?.familyId;
    const direct = ids.includes(candidateId);
    if (direct) ids.forEach(id => familyIds.add(id));
    if (typeof family !== 'string' || !family) continue;
    if (direct) familyNames.add(family);
    else ids.forEach(id => pushToMap(variants, family, id));
  }
  for (const family of familyNames) variants.get(family)?.forEach(id => familyIds.add(id));
  return familyIds;
}

async function observedUpperMs(tx: ActivityEvidenceReadScope, candidateId: FactId, watermark: Tick, asOf: string, purpose: string) {
  const limitTick = BigInt(watermark);
  const types = [knowledgeEdgeType, workbookAttemptType, posttestSubmissionType];
  const live = (await listLiveFactRows(asReadTx(tx), { types, purposes: [purpose] })).filter(row => BigInt(row.changedTick) <= limitTick);
  const familyIds = candidateFamily(live, candidateId);
  let upperMs = 0;
  for (const row of live) {
    if (row.type !== workbookAttemptType && row.type !== posttestSubmissionType) continue;
    const data = optionalRecord(row.data);
    const questions = recordAt(data, 'paper')?.questions;
    const durationText = data?.effectiveDurationMs == null ? '' : String(data.effectiveDurationMs);
    if (typeof data?.submittedAt !== 'string' || data.submittedAt > asOf ||
        !Array.isArray(questions) || questions.length !== 1 || !/^[1-9][0-9]*$/.test(durationText)) continue;
    const qSourceId = recordAt(questions[0], 'sourceQuestionRef')?.id;
    if (typeof qSourceId === 'string' && familyIds.has(qSourceId)) upperMs = Math.max(upperMs, Number(durationText));
  }
  return isDurationMs(upperMs, 1) && upperMs <= 120_000 ? upperMs : undefined;
}

async function textbookPulseKnowledgeEdges(tx: ActivityEvidenceReadScope, purpose: string, pageId: string) {
  const readTx = asReadTx(tx);
  const ids = await listFactIds(readTx, { types: [knowledgeEdgeType], purpose, order: 'id' });
  return (await readCurrentFactValues(readTx, ids)).flatMap(({ id, value }) => {
    const edge = optionalRecord(value);
    const kind = String(edge?.kind ?? '');
    if (isTextbookLinkKind(kind) && !chapterConceptPair(edge, pageId)) return [];
    return [{ id, kind }];
  });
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
    if (await catchUnavailable(() => reopen(ref), isTextbookPulseUnavailable)) verified.push(ref);
  }
  return verified;
}

// 同题重做不能代替迁移。按提交时间和准入时钟回看，遇到错误、提示或曝光即中断。
function independentStreak(observations: readonly PulseObservation[], concept: FactId, asOf: string) {
  const recent = observations.filter(row => row.conceptIds.includes(concept) &&
    Date.parse(row.observation.submittedAt) <= Date.parse(asOf)).sort((a, b) =>
    Date.parse(b.observation.submittedAt) - Date.parse(a.observation.submittedAt) ||
    Number(BigInt(b.observation.admittedAt) - BigInt(a.observation.admittedAt)));
  const questions = new Set<string>();
  const submissions = new Set<string>();
  const passed: string[] = [];
  for (const { observation, process, question } of recent) {
    if (observation.result !== 'correct' || observation.exposure.kind !== 'independent' || process.helpLevel !== 'independent') break;
    if (submissions.has(observation.submission.id) || questions.has(question.id)) continue;
    submissions.add(observation.submission.id);
    questions.add(question.id);
    passed.push(observation.submittedAt);
  }
  return {
    consecutiveIndependentSteady: passed.length,
    ...(passed[2] && { thirdLatestIndependentSteadyAt: passed[2] }),
  };
}

export async function enrichTextbookPulseBlocks(input: {
  readonly tx: ActivityEvidenceReadScope; readonly pageId: string;
  readonly scope: { readonly clockWatermark: Tick; readonly asOf: string };
  readonly access: PulseConceptAccess; readonly read: Pick<ReadContext, 'fact'>; readonly slot: ReadContext['slot'];
  readonly edgeRows: readonly { readonly id: FactId; readonly kind: string }[];
  readonly observations: readonly PulseObservation[]; readonly complete: boolean;
  readonly unwitnessed: ReadonlySet<string>; readonly mastery: PulseMasteryView;
}): Promise<{ masteryPulse: { asOf: string; blocks: unknown[] } }> {
  const { tx, pageId, scope, access, read, slot, edgeRows, observations, complete, unwitnessed, mastery } = input;
  const targetEdges = { complete: true as const, edgeIds: edgeIdsOf(edgeRows, 'targets_concept') };
  const candidateReader = {
    ...access, releaseUses: ['practice'] as const, read: { fact: read.fact, slot },
  };
  const readDuration: ReadPulseDuration = async w => {
    const fact = await read.fact(w.id, { mode: 'pinned', rev: w.rev });
    if (fact.accessEpoch !== w.accessEpoch || knowledgeEndpointKind(fact) !== 'question') return;
    const upperMs = await observedUpperMs(tx, w.id, scope.clockWatermark, scope.asOf, access.purpose);
    return upperMs ? { question: w, upperMs } : undefined;
  };
  const readExposure = async ({ candidate }: { candidate: { id: FactId } }) => {
    const hit = await hasAuditMentionBeforeTick(asReadTx(tx), { needle: candidate.id, maxTick: scope.clockWatermark });
    return { kind: hit ? 'exposed' as const : 'unexposed' as const };
  };
  const enrich = async (concept: PulseMasteryView['blocks'][number]['concepts'][number]) => {
    const { state, conceptId: id } = concept;
    if (state === 'unknown') return { conceptId: id, state, ...(concept.reason !== undefined && { reason: concept.reason }) };
    const conceptId = factId(id);
    const history = await readTextbookPulseHistory(access, {
      conceptId, targetEdges, asOf: scope.asOf, recentErrorSince: new Date(0).toISOString(),
      activity: { complete: complete && !unwitnessed.has(id), observations },
    });
    const question = history && await read.fact(factId(history.question.id), { mode: 'pinned', rev: history.question.rev });
    const candidate = await readTextbookPulseQuestion(candidateReader, {
      conceptId, targetEdges, complete: true,
      variantEdgeIds: edgeIdsOf(edgeRows, 'variant_of'), archetypeEdgeIds: edgeIdsOf(edgeRows, 'instance_of'),
    }, readExposure, readDuration);
    const { envPolicy, crossingAt, retrievability, canonicalOrigin, masteryInterval } = concept;
    const kind = history?.kind === 'recent-error' ? 'recent-error' : 'prior-stable';
    return {
      conceptId: id, state,
      ...(state === 'steady' && complete && !unwitnessed.has(id) && independentStreak(observations, conceptId, scope.asOf)),
      ...(envPolicy !== undefined && { envPolicy }), ...(crossingAt !== undefined && { crossingAt }),
      ...(retrievability !== undefined && { retrievability }), ...(canonicalOrigin !== undefined && { canonicalOrigin }),
      ...(masteryInterval && { masteryInterval }),
      ...(question && { anchor: { kind, href: pulseQuestionHref(question) } }),
      ...(candidate && { candidate: { key: JSON.stringify([pageId, id, candidate.id, candidate.rev]) } }),
    };
  };
  const blocks = await Promise.all(mastery.blocks.map(async ({ page, blockId, concepts }) => ({
    page, blockId, concepts: await Promise.all(concepts.map(enrich)),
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
    readonly access: PulseConceptAccess; readonly read: Pick<ReadContext, 'fact'>; readonly slot: ReadContext['slot'];
    readonly resolveSource: WorkbookSourceResolver<ActivityEvidenceReadScope>;
    readonly readFormalAssessment?: WorkbookFormalAssessmentReader<ActivityEvidenceReadScope>;
    readonly limit: number;
  },
  evaluate: TextbookMasteryEvaluator, backtrace: PulseBacktrace,
): Promise<{ masteryPulse: unknown } | Record<string, never>> {
  const { tx, page, access, read, slot, resolveSource, readFormalAssessment, limit } = context;
  const teaching = 'teaching';
  if (page.archived || !allowsPurpose(page.purpose, teaching)) return {};
  const pagePin = { id: factId(page.id), rev: page.rev as Revision, accessEpoch: page.accessEpoch as Tick };
  const edgeRows = await textbookPulseKnowledgeEdges(tx, teaching, page.id);
  const proofs: TextbookPulseBlockProof[] = [];
  const blockEdgeIds = edgeIdsOf(edgeRows, 'explains', 'maps_to_chapter');
  for (const block of page.blocks) {
    await readTextbookBlockConcepts(access, { block: { ...pagePin, blockId: block.id }, edges: { complete: true, edgeIds: blockEdgeIds } }, proof => proofs.push(proof));
  }
  if (!proofs.length) return {};
  const readTx = asReadTx(tx);
  const [learnerClock, [latestFact]] = await Promise.all([readClockOrZero(readTx), listLiveFactRows(readTx, { order: 'changed_desc', limit: 1 })]);
  const scope = {
    learner: tx.learner, purpose: teaching, recipientId: tx.learner, asOf: new Date().toISOString(),
    clockWatermark: (latestFact && BigInt(latestFact.changedTick) > BigInt(learnerClock) ? latestFact.changedTick : learnerClock) as Tick,
  };
  const conceptIds = new Set(proofs.flatMap(proof => proof.concepts.map(link => link.conceptId)));
  const gathered = await gatherTextbookPulseEvidence(
    tx, read, scope, limit, resolveSource, readFormalAssessment, conceptIds, backtrace,
  );
  const slice = gathered ? activityEvidenceSlice(scope.clockWatermark, scope.asOf, undefined, gathered.events) : null;
  const unwitnessed = new Set(gathered?.events.flatMap(event => event.helpLevel === 'unknown' ? event.concepts : []) ?? []);
  const completeConceptIds = gathered?.complete ? [...conceptIds].filter(id => !unwitnessed.has(id)) : undefined;
  const evidenceBatch = !slice || !gathered ? null : {
    slice: { ...slice, omissions: [...(slice.omissions ?? []), ...gathered.omissions] },
    anchors: gathered.anchors, ...(completeConceptIds ? { completeConceptIds } : {}),
    rebuttals: await readMasteryRebuttals(readTx, read, scope, conceptIds, isTextbookPulseUnavailable),
  };
  const mastery = await projectTextbookMastery(
    { ...scope, blocks: proofs.map(({ blockId, page: blockPage, basis, concepts }) => ({ blockId, page: blockPage, basis, concepts })) },
    evidenceBatch, evaluate,
  );
  return enrichTextbookPulseBlocks({
    tx, pageId: page.id, scope, access, read, slot, edgeRows,
    observations: gathered?.observations ?? [], complete: gathered?.complete === true, unwitnessed, mastery,
  });
}
