import type { ProviderSettings } from '@mangekyo/executor-llm-transport/settings';
import type { BackgroundLlmTransport } from '../../executors/teaching/authoring-shared.ts';
import { generateMasteryBridgeAnalogy, generateSpotTheFlawActivity } from '../../executors/teaching/skills/adversarial-skill.ts';
import { readFactCollection } from '../../kernel/src/commands/fact-collection.ts';
import {
  factId, FactNotFoundError, FactReadDeniedError, isFactNotFound, isFactReadDenied,
  isFactUnavailable, parseManifest, readable, readEffectReceipt, revalidateManifest,
  type Db, type DurableJobManager, type FactId, type FactSnapshot, type Json,
  type ReadContext, type ReadTransaction, type Revision,
} from '../../kernel/src/host-api.ts';
import { recordCompletedEffect } from '../../kernel/src/work/effects.ts';
import { parseAdversarialInput, prepareAdversarialInput } from '../../modules/companion/adversarial-inputs.ts';
import { excludeAttemptIdOf, loadPaperItemBacktrace } from '../../modules/activity/backtrace-evidence.ts';
import { readPosttestIssuanceBirth, workbookLinkCandidates, workbookWitnessesBy } from '../../modules/activity/evidence-read.ts';
import {
  nearMissPoolEmpty, nearMissPoolHit, readPaperItem, reopenNearMissReceipt, scanNearMissVerify,
} from '../../modules/activity/near-miss-scan.ts';
import { posttestAttemptFor, posttestIdFor, readPosttestIssuance as readPosttestIssuanceSupport } from '../../modules/activity/retention-host-support.ts';
import {
  earlierWorkbookTraceAttempts, isFrozenWorkbookFollowup, readWorkbookFollowupForecast,
  sharedWorkbookTraceConcepts, workbookTraceConceptProofs, workbookTraceCutoff as cutoff,
  workbookTraceOtherQuestion, WorkbookTraceReadError, workbookWitnessReader as collect,
  type WorkbookTraceProof, type WorkbookTraceQuestionRef as Ref,
} from '../../modules/activity/workbook-backtrace-values.ts';
import { memoWorkbookRead } from '../../modules/activity/workbook-context-read.ts';
import { workbookAttempt, type WorkbookSourceQuestionRef } from '../../modules/activity/workbook-values.ts';
import { knowledgeEdgeType } from '@mangekyo/module-content/facts/knowledge-edge';
import { forecastType, readAnyRetentionMethod, type RetentionForecast } from '@mangekyo/module-learner/facts/retention';
import { backtrace } from '../../modules/plan/retention-backtrace.ts';
import { planRule, planRuleType, revokedDripIdsFromRules, type PlanRule } from '../../modules/plan/rules.ts';
import { projectBacktraceFaultDrips } from '../../modules/plan/views/backtrace-drip.ts';
import {
  endpointDigest, endpointFactId, endpointRequestId, openStudioEndpointHost,
  RequestError, requestError, resolveAuthorizedProvider, runConfirmedEndpointEffect, type RoutePack,
} from '../host-core/endpoint-kit.ts';
import { purpose, stableId, storageRead } from '../host-core/identity.ts';
import { loadAuthorizedRecordFlowSnapshot } from '../host-core/record-flow.ts';
import { inspectQuestion, loadExposedQuestionIds, type IssueBank } from '../knowledge/iqdb.ts';
import { scopedKnowledgeEdges } from '../knowledge/knowledge-graph.ts';
import { createExternalSourceReader, verifyExternalSourceFact } from '../host-core/external-source-host.ts';
import { readPosttestIssuance } from '../research/retention-posttest.ts';
import { openRetentionTarget, readItemConceptLinks, retentionPurpose, studioWorkbookEvidence } from '../research/retention-workbook.ts';
import { retentionHistoryValid } from '../research/retention.ts';
import { isPracticeWorkbook } from './sealed-practice.ts';

type Reader = Pick<ReadContext, 'fact'>;
export type StudioBacktraceInput = { paper: Ref; itemId: string; question: Ref; attemptRef?: Ref };

function traceUnavailable(error: unknown) {
  return isFactNotFound(error) || isFactReadDenied(error) ||
    error instanceof FactNotFoundError || error instanceof FactReadDeniedError ||
    error instanceof WorkbookTraceReadError || error instanceof RequestError;
}

type OpenedTarget = Awaited<ReturnType<typeof openRetentionTarget>>;
type BacktraceAttempt = Parameters<typeof backtrace>[1][number];

async function delayedSitting(
  tx: ReadTransaction,
  read: Reader,
  earlier: BacktraceAttempt,
  later: BacktraceAttempt,
  readIssuance: typeof readPosttestIssuanceSupport,
) {
  const submission = await read.fact(later.submission.id, { mode: 'following' });
  const { issuance, fact } = await readIssuance(tx, read, factId(workbookAttempt(submission.value).paperId));
  if (fact.ref.id !== posttestIdFor(issuance.forecastId) || later.submission.id !== posttestAttemptFor(fact.ref.id)) return false;
  const row = await readWorkbookFollowupForecast<RetentionForecast['input'], RetentionForecast['method']>(tx, issuance, forecastType);
  if (!row?.input || !row.method || !readAnyRetentionMethod(row.method.id + '@' + row.method.version) ||
      !isFrozenWorkbookFollowup(row.input, issuance, earlier, later)) return false;
  const manifest = parseManifest(row.manifest);
  if (manifest.purpose !== retentionPurpose || (await revalidateManifest(tx, manifest)).kind !== 'valid' ||
      !await retentionHistoryValid(tx, issuance.forecastId)) return false;
  for (const input of manifest.inputs) {
    if (input.kind !== 'fact') return false;
    const current = await read.fact(input.id, input.mode === 'pinned' ? { mode: 'pinned', rev: input.rev as Revision } : { mode: 'following' });
    if (current.ref.rev !== input.rev || current.accessEpoch !== input.accessEpoch) return false;
  }
  return true;
}

async function stableQuestion(
  item: OpenedTarget,
  edgeId: string,
  read: Reader,
  open: ReturnType<typeof scopedKnowledgeEdges>,
  attempts: (ref: Ref) => ReturnType<typeof earlierWorkbookTraceAttempts>,
) {
  const edge = await open(edgeId);
  if (!edge || edge.value.kind !== 'variant_of' || edge.value.variant?.spoilsNext !== 'none') return;
  for (const [fact, mode] of edge.opened) {
    const opened = await read.fact(fact.ref.id, mode === 'following' ? { mode } : { mode: 'pinned', rev: fact.ref.rev });
    if (opened.ref.rev !== fact.ref.rev || opened.accessEpoch !== fact.accessEpoch) return;
  }
  const oldQuestion = workbookTraceOtherQuestion(edge.value.from.fact, edge.value.to.fact, item.question.sourceQuestionRef!);
  return oldQuestion && { oldQuestion, rows: await attempts(oldQuestion) };
}

function workbookBacktraceReads(tx: ReadTransaction, reader: Reader, facts: Parameters<typeof scopedKnowledgeEdges>[2]) {
  const open = scopedKnowledgeEdges(tx, {
    recipient: 'workspace',
    purpose: retentionPurpose,
    maySend: () => true,
    readExternalWitness: (fact: FactSnapshot) => reader.fact(fact.ref.id, { mode: 'pinned', rev: fact.ref.rev }),
  }, facts);
  const birth = memoWorkbookRead((id: FactId) => readPosttestIssuanceBirth(tx, id));
  const readIssuance: typeof readPosttestIssuanceSupport = (_innerTx, read, id) =>
    readPosttestIssuanceSupport(tx, read, id, (_unused, issuedId) => birth(issuedId));
  const readWorkbookEvidence = studioWorkbookEvidence(retentionPurpose, () => true, readPosttestIssuance).readWorkbookEvidence;
  const oldTarget = memoWorkbookRead(async (paper: FactId, item: string) => {
    const proof = collect(reader, tx);
    const old = await openRetentionTarget(tx, proof.read, paper, item);
    return { old, basis: proof.witnesses() };
  });
  const observations = memoWorkbookRead(async (paper: FactId, item: string, attempts: readonly string[]) => {
    const { old } = await oldTarget(paper, item);
    const proof = collect(reader, tx);
    const results = [];
    for (const id of attempts) results.push(await readWorkbookEvidence(tx, proof.read, old, factId(id)));
    return { results, basis: proof.witnesses() };
  });
  const followup = memoWorkbookRead(async (earlier: BacktraceAttempt, later: BacktraceAttempt) => {
    const proof = collect(reader, tx);
    const valid = await delayedSitting(tx, proof.read, earlier, later, readIssuance);
    return { valid, basis: proof.witnesses() };
  });
  return { open, oldTarget, observations, followup };
}

export function workbookBacktrace(tx: ReadTransaction, reader: Reader, facts: Parameters<typeof scopedKnowledgeEdges>[2]) {
  const { open, oldTarget, observations, followup } = workbookBacktraceReads(tx, reader, facts);
  return async (input: StudioBacktraceInput): Promise<readonly WorkbookTraceProof[] | null> => {
    const root = collect(reader, tx);
    try {
      const item = await openRetentionTarget(tx, root.read, factId(input.paper.id), input.itemId);
      if (item.source.ref.rev !== input.paper.rev || item.question.sourceQuestionRef?.id !== input.question.id ||
          item.question.sourceQuestionRef.rev !== input.question.rev) return null;
      const through = await cutoff(tx, item, input.attemptRef, root.read);
      if (!through) return null;
      const source: WorkbookSourceQuestionRef = item.question.sourceQuestionRef;
      const links = memoWorkbookRead((ref: WorkbookSourceQuestionRef) => readItemConceptLinks(tx, ref, through.observedThrough, open));
      const attempts = memoWorkbookRead((ref: Ref) => earlierWorkbookTraceAttempts(tx, ref, through.observedThrough));
      const concepts = await links(source);
      if (!concepts.length) return null;
      const edges = await workbookLinkCandidates(tx, knowledgeEdgeType, source, through.observedThrough, ['variant_of'], 'unspoiled-variant');
      const proofs: WorkbookTraceProof[] = [];
      for (const { id } of edges) {
        const graph = collect(reader, tx);
        const related = await stableQuestion(item, id, graph.read, open, attempts).catch(error => {
          if (!traceUnavailable(error)) throw error;
        });
        if (!related) continue;
        for (const row of related.rows) {
          try {
            const paper = factId(row.paper);
            const { old, basis: targetBasis } = await oldTarget(paper, row.item);
            const ref = old.question.sourceQuestionRef;
            if (ref?.id !== related.oldQuestion.id || ref.rev !== related.oldQuestion.rev || old.question.prompt === item.question.prompt) continue;
            const shared = sharedWorkbookTraceConcepts(concepts, await links(ref));
            if (!shared.length) continue;
            const conceptIds = shared.map(({ id: cid }) => cid);
            const { results, basis: observationBasis } = await observations(paper, row.item, row.attempts);
            const history: BacktraceAttempt[] = results.map(({ observation, process }) => ({
              submission: { learner: tx.learner, ...observation.submission },
              item: { paper: old.source.ref, itemId: row.item },
              images: [],
              help: process.exposure.kind === 'exposed' ? process.exposure.refs.map(r => ({ learner: tx.learner, ...r })) : [],
              occurredAt: observation.submittedAt,
              admittedAt: observation.admittedAt,
              conceptIds,
              mechanismIds: [],
              methodIds: [],
              outcome: observation.result,
              helpLevel: process.helpLevel,
            }));
            const candidate = [...graph.witnesses(), ...targetBasis, ...observationBasis];
            const { independentSuccesses: [later, earlier] } = backtrace(
              { learner: tx.learner, conceptIds, mechanismIds: [], methodIds: [], ...through },
              history,
              candidate,
            );
            if (!later || !earlier) continue;
            const { valid, basis: followupBasis } = await followup(earlier, later);
            const basis = collect(reader, tx, [...candidate, ...followupBasis]).witnesses();
            if (!valid || !await workbookWitnessesBy(tx, basis, through.observedThrough)) continue;
            for (const concept of await workbookTraceConceptProofs(tx, reader, shared, traceUnavailable)) {
              const witnesses = collect(reader, tx, [...root.witnesses(), ...basis, ...concept]).witnesses();
              proofs.push({ text: old.question.prompt, content: { id: factId(ref.id), rev: ref.rev }, witnesses });
            }
          } catch (error) {
            if (!traceUnavailable(error)) throw error;
          }
        }
      }
      return proofs;
    } catch (error) {
      if (traceUnavailable(error)) return null;
      throw error;
    }
  };
}

export type W3Deps = {
  readonly loadProvider?: () => Promise<ProviderSettings | null>;
  readonly transport?: BackgroundLlmTransport;
  readonly jobs?: DurableJobManager;
};

export function createAdversarialActivity(db: Db, deps: Omit<W3Deps, 'jobs'> = {}) {
  const host = openStudioEndpointHost(db);
  const run = async (raw: Record<string, unknown>, signal?: AbortSignal) => {
    const requestId = endpointRequestId(raw), request = parseAdversarialInput(raw);
    const resolution = (await resolveAuthorizedProvider({ task: 'authoring', loadProvider: deps.loadProvider }))!;
    const prepared = await host.snapshot(async tx => {
      const { snap, snapshots } = await loadAuthorizedRecordFlowSnapshot(tx, { purpose, maySend: resolution.maySend });
      return { preparedInput: prepareAdversarialInput(snap, request), snapshots };
    });
    const preparedInput = prepared.preparedInput;
    return runConfirmedEndpointEffect(db, {
      scope: 'adversarial', requestId, input: { ...request, provider: resolution.provider.model } as Json,
      facts: prepared.snapshots, maySend: resolution.maySend, purpose, ...(signal ? { signal } : {}),
      missing: () => requestError(502, '模型未返回有效活动内容。'),
    }, async providerEffectId => {
      const options = { provider: resolution.provider, requestId: providerEffectId, ...deps.transport && { transport: deps.transport }, ...(signal ? { signal } : {}) };
      return preparedInput.kind === 'spot_the_flaw'
        ? generateSpotTheFlawActivity(preparedInput.input, options)
        : generateMasteryBridgeAnalogy(preparedInput.input, options);
    });
  };
  return {
    run,
    durableHandler: () => ({
      prepare: async (raw: Record<string, unknown>) => {
        const requestId = endpointRequestId(raw);
        parseAdversarialInput(raw);
        return { requestId, input: raw };
      },
      run: (ctx: { input: Record<string, unknown>; signal: AbortSignal }) => run(ctx.input, ctx.signal),
    }),
  };
}

/** W3 thin host routes: workbook dual backtrace, adversarial activities and 0-LLM near-miss verification. */
export function w3RoutePack(db: Db, issueBank: IssueBank, deps: W3Deps = {}): RoutePack {
  const host = openStudioEndpointHost(db), nearMissOwner = stableId('studio-near-miss-verify');
  const adversarial = createAdversarialActivity(db, deps);
  const unavailable = (error: unknown) => isFactNotFound(error) || isFactReadDenied(error) || isFactUnavailable(error);
  const readChecks = { isReadDenied: isFactReadDenied, isNotFound: isFactNotFound, isUnavailable: unavailable };

  return kit => {
    kit.get('/api/papers/:ulid/items/:item/backtrace', async ([rawPaper, rawItem], url) =>
      host.readGuarded(async (tx, check) => {
        const paperId = endpointFactId(rawPaper!, '试卷标识'), excludeAttemptId = excludeAttemptIdOf(url.searchParams.get('attemptId'));
        const { snap, snapshots } = await loadAuthorizedRecordFlowSnapshot(tx, {
          purpose: 'storage',
          include: async (_, fact) => Boolean(await readable(() => verifyExternalSourceFact(tx, fact, 'storage', check, true))),
        });
        const result = (await loadPaperItemBacktrace({
          tx, read: createExternalSourceReader(tx, { purpose: 'storage', check, remoteOnly: true }), paperId, itemId: rawItem!, snap, snapshots, unavailable, readChecks,
          ...(excludeAttemptId !== undefined ? { excludeAttemptId } : {}), practice: await isPracticeWorkbook(tx, paperId),
        })).result;
        const planRules: PlanRule[] = [];
        for await (const fact of readFactCollection(tx, storageRead(tx), [planRuleType])) {
          try { planRules.push(planRule(fact.value)); } catch { /* ignore invalid rule */ }
        }
        const faultMicrocardDrips = projectBacktraceFaultDrips(result, { revokedIds: revokedDripIdsFromRules(planRules) });
        return faultMicrocardDrips.length ? { ...result, faultMicrocardDrips } : result;
      }));

    kit.post('/api/activities/adversarial', raw =>
      deps.jobs ? deps.jobs.runAndWait('adversarial_activity', raw) : adversarial.run(raw));

    kit.offline('/api/papers/:ulid/items/:item/near-miss-verify', async (raw, watermark, [rawPaper, rawItem]) => {
      const requestId = endpointRequestId(raw), paperId = endpointFactId(rawPaper!, '试卷标识'), itemId = rawItem!;
      const effectInput = { paperId, itemId };
      const digest = endpointDigest(effectInput);
      return host.writeAtWatermark(watermark, async tx => {
        const read = storageRead(tx), opened = await readPaperItem(read, paperId, itemId, readChecks);
        const receipt = { ownerKind: 'session', ownerId: nearMissOwner, stepKey: requestId, label: 'near-miss-verify' } as const;
        const saved = await readEffectReceipt(tx, receipt);
        if (saved) {
          if (saved.input_digest !== digest || saved.state !== 'done')
            throw requestError(409, '同一请求标识已用于不同题项。', 'duplicate_request_conflict');
          return reopenNearMissReceipt(read, saved.result, readChecks);
        }
        const { snap, snapshots } = await loadAuthorizedRecordFlowSnapshot(tx, { purpose });
        const scanned = await scanNearMissVerify({
          opened, paperId, itemId, snap, snapshots, exposed: () => loadExposedQuestionIds(tx),
          isPoolQuestion: async id => { const i = await inspectQuestion(tx, id); return Boolean(i && i.public.status === 'release_ready'); },
        });
        const outcome = scanned.hit && scanned.candidate
          ? nearMissPoolHit(scanned.hit, (await issueBank(tx, {
            requestId: stableId('near-miss-paper', requestId),
            questionRefs: [{ id: scanned.candidate.id, rev: scanned.candidate.rev }], deletionWatermark: watermark,
          })).id, scanned.errorStage)
          : nearMissPoolEmpty(scanned.sourceQuestionId, scanned.errorStage);
        await tx.withLearnerWrite(tick => recordCompletedEffect(tx, tick, {
          ...receipt,
          input: effectInput, result: outcome as Json,
        }));
        return outcome;
      });
    }, (result: unknown) => (result as { source: string }).source === 'variant_pool' ? 201 : 200);
  };
}
