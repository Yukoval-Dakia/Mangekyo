import type { ProviderSettings } from '@mangekyo/executor-llm-transport/settings';
import { knowledgeEdgeType } from '@mangekyo/module-content/views/knowledge-edge';
import { forecastType, readAnyRetentionMethod, type RetentionForecast } from '@mangekyo/module-learner/views/retention';
import type { BackgroundLlmTransport } from '@mangekyo/teaching/authoring-shared';
import { generateMasteryBridgeAnalogy, generateSpotTheFlawActivity } from '@mangekyo/teaching/skills/adversarial-skill';
import * as k from '@mangekyo/kernel/host-api';
import { facultyModelBudget, type FacultySpendReservation } from '../core/faculty-model-budget.ts';
import { workbookReadFailure } from '../core/activity-requests.ts';
import { loadPaperItemBacktrace } from '@mangekyo/module-activity/views/backtrace-evidence';
import { readPosttestIssuanceBirth, workbookLinkCandidates, workbookWitnessesBy } from '@mangekyo/module-activity/views/evidence-read';
import * as nm from '@mangekyo/module-activity/views/near-miss-scan';
import * as bt from '@mangekyo/module-activity/views/workbook-backtrace-values';
import { memoWorkbookRead } from '@mangekyo/module-activity/views/workbook-context-read';
import { workbookAttempt, type WorkbookSourceQuestionRef } from '@mangekyo/module-activity/views/workbook-values';
import { AdversarialInputError, parseAdversarialInput, prepareAdversarialInput } from '@mangekyo/module-companion/views/adversarial-inputs';
import { backtrace } from '@mangekyo/module-plan/views/retention-backtrace';
import { projectBacktraceFaultDrips } from '@mangekyo/module-plan/views/backtrace-drip';
import { projectTransferBridge, type TransferBridgeTraceTarget } from '@mangekyo/module-plan/views/transfer-bridge';
import * as hc from '../core/index.ts';
import { inspectQuestion, loadExposedQuestionIds, type IssueBank } from '../knowledge/iqdb.ts';
import { scopedKnowledgeEdges } from '../knowledge/source-read.ts';
import {
  openRetentionTarget,
  posttestAttemptFor,
  posttestIdFor,
  readItemConceptLinks,
  readPosttestIssuance,
  retentionPurpose,
  studioWorkbookEvidence,
} from '../knowledge/posttest-reads.ts';
import { retentionHistoryValid } from '../knowledge/retention-history.ts';
import { isPracticeWorkbook } from './sealed-practice.ts';
import { manifestValid, matchesFactVersion, readRevokedDripIds } from './shared.ts';

type FactReader = Pick<k.ReadContext, 'fact'>;
type Ref = bt.WorkbookTraceQuestionRef;
type OpenedTarget = Awaited<ReturnType<typeof openRetentionTarget>>;
type BacktraceAttempt = Parameters<typeof backtrace>[1][number];
export type StudioBacktraceInput = { paper: Ref; itemId: string; question: Ref; attemptRef?: Ref };
export type W3Deps = {
  readonly loadProvider?: () => Promise<ProviderSettings | null>;
  readonly transport?: BackgroundLlmTransport;
  readonly jobs?: k.DurableJobManager;
};
const traceUnavailable = (error: unknown) =>
  k.isFactUnavailable(error) || error instanceof bt.WorkbookTraceReadError || error instanceof hc.RequestError;
const allowUnavailable = <T>(work: Promise<T>) => work.catch(error => (traceUnavailable(error) ? undefined : Promise.reject(error)));

async function delayedSitting(
  tx: k.ReadTransaction,
  read: FactReader,
  earlier: BacktraceAttempt,
  later: BacktraceAttempt,
  readIssuance: typeof readPosttestIssuance,
) {
  const submission = await read.fact(later.submission.id, { mode: 'following' });
  const { issuance, fact } = await readIssuance(tx, read, k.factId(workbookAttempt(submission.value).paperId));
  if (fact.ref.id !== posttestIdFor(issuance.forecastId) || later.submission.id !== posttestAttemptFor(fact.ref.id)) return false;
  const row = await bt.readWorkbookFollowupForecast<RetentionForecast['input'], RetentionForecast['method']>(tx, issuance, forecastType);
  if (
    !row?.input ||
    !row.method ||
    !readAnyRetentionMethod(row.method.id + '@' + row.method.version) ||
    !bt.isFrozenWorkbookFollowup(row.input, issuance, earlier, later)
  )
    return false;
  const manifest = k.parseManifest(row.manifest);
  if (
    manifest.purpose !== retentionPurpose ||
    !(await manifestValid(tx, manifest)) ||
    !(await retentionHistoryValid(tx, issuance.forecastId))
  )
    return false;
  for (const input of manifest.inputs) {
    if (
      input.kind !== 'fact' ||
      !(await matchesFactVersion(
        read,
        input.id,
        input.rev as k.Revision,
        input.accessEpoch,
        input.mode === 'pinned' ? 'pinned' : 'following',
      ))
    )
      return false;
  }
  return true;
}

async function stableQuestion(
  item: OpenedTarget,
  edgeId: string,
  read: FactReader,
  open: ReturnType<typeof scopedKnowledgeEdges>,
  attempts: (ref: Ref) => ReturnType<typeof bt.earlierWorkbookTraceAttempts>,
) {
  const edge = await open(edgeId);
  if (!edge || edge.value.kind !== 'variant_of' || edge.value.variant?.spoilsNext !== 'none') return;
  for (const [fact, mode] of edge.opened) {
    if (!(await matchesFactVersion(read, fact.ref.id, fact.ref.rev, fact.accessEpoch, mode === 'following' ? 'following' : 'pinned')))
      return;
  }
  const oldQuestion = bt.workbookTraceOtherQuestion(edge.value.from.fact, edge.value.to.fact, item.question.sourceQuestionRef!);
  return oldQuestion && { oldQuestion, rows: await attempts(oldQuestion) };
}

export function workbookBacktrace(tx: k.ReadTransaction, reader: FactReader, facts: Parameters<typeof scopedKnowledgeEdges>[2]) {
  const open = scopedKnowledgeEdges(
    tx,
    {
      recipient: 'workspace',
      purpose: retentionPurpose,
      maySend: () => true,
      readExternalWitness: (fact: k.FactSnapshot) => reader.fact(fact.ref.id, { mode: 'pinned', rev: fact.ref.rev }),
    },
    facts,
  );
  const birth = memoWorkbookRead((id: k.FactId) => readPosttestIssuanceBirth(tx, id));
  const readIssuance: typeof readPosttestIssuance = (_innerTx, read, id) =>
    readPosttestIssuance(tx, read, id, (_u, issuedId) => birth(issuedId));
  const readWorkbookEvidence = studioWorkbookEvidence(retentionPurpose, () => true).readWorkbookEvidence;
  const oldTarget = memoWorkbookRead(async (paper: k.FactId, item: string) => {
    const proof = bt.workbookWitnessReader(reader, tx);
    return { old: await openRetentionTarget(tx, proof.read, paper, item), basis: proof.witnesses() };
  });
  const observations = memoWorkbookRead(async (paper: k.FactId, item: string, attempts: readonly string[]) => {
    const { old } = await oldTarget(paper, item);
    const proof = bt.workbookWitnessReader(reader, tx);
    const results = [];
    for (const id of attempts) results.push(await readWorkbookEvidence(tx, proof.read, old, k.factId(id)));
    return { results, basis: proof.witnesses() };
  });
  const followup = memoWorkbookRead(async (earlier: BacktraceAttempt, later: BacktraceAttempt) => {
    const proof = bt.workbookWitnessReader(reader, tx);
    return { valid: await delayedSitting(tx, proof.read, earlier, later, readIssuance), basis: proof.witnesses() };
  });
  return (input: StudioBacktraceInput): Promise<readonly bt.WorkbookTraceProof[] | null> =>
    allowUnavailable(
      (async () => {
        const root = bt.workbookWitnessReader(reader, tx);
        const item = await openRetentionTarget(tx, root.read, k.factId(input.paper.id), input.itemId);
        if (
          item.source.ref.rev !== input.paper.rev ||
          item.question.sourceQuestionRef?.id !== input.question.id ||
          item.question.sourceQuestionRef.rev !== input.question.rev
        )
          return null;
        const through = await bt.workbookTraceCutoff(tx, item, input.attemptRef, root.read);
        if (!through) return null;
        const source: WorkbookSourceQuestionRef = item.question.sourceQuestionRef;
        const links = memoWorkbookRead((ref: WorkbookSourceQuestionRef) => readItemConceptLinks(tx, ref, through.observedThrough, open));
        const attempts = memoWorkbookRead((ref: Ref) => bt.earlierWorkbookTraceAttempts(tx, ref, through.observedThrough));
        const concepts = await links(source);
        if (!concepts.length) return null;
        const proofs: bt.WorkbookTraceProof[] = [];
        for (const { id } of await workbookLinkCandidates(
          tx,
          knowledgeEdgeType,
          source,
          through.observedThrough,
          ['variant_of'],
          'unspoiled-variant',
        )) {
          const graph = bt.workbookWitnessReader(reader, tx);
          const related = await allowUnavailable(stableQuestion(item, id, graph.read, open, attempts));
          if (!related) continue;
          for (const row of related.rows) {
            await allowUnavailable(
              (async () => {
                const paper = k.factId(row.paper);
                const { old, basis: targetBasis } = await oldTarget(paper, row.item);
                const ref = old.question.sourceQuestionRef;
                if (
                  ref?.id !== related.oldQuestion.id ||
                  ref.rev !== related.oldQuestion.rev ||
                  old.question.prompt === item.question.prompt
                )
                  return;
                const shared = bt.sharedWorkbookTraceConcepts(concepts, await links(ref));
                if (!shared.length) return;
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
                  outcome: observation.result === 'partial' ? 'incorrect' : observation.result,
                  helpLevel: process.helpLevel,
                }));
                const candidate = [...graph.witnesses(), ...targetBasis, ...observationBasis];
                const {
                  independentSuccesses: [later, earlier],
                } = backtrace({ learner: tx.learner, conceptIds, mechanismIds: [], methodIds: [], ...through }, history, candidate);
                if (!later || !earlier) return;
                const { valid, basis: followupBasis } = await followup(earlier, later);
                const basis = bt.workbookWitnessReader(reader, tx, [...candidate, ...followupBasis]).witnesses();
                if (!valid || !(await workbookWitnessesBy(tx, basis, through.observedThrough))) return;
                for (const concept of await bt.workbookTraceConceptProofs(tx, reader, shared, traceUnavailable)) {
                  proofs.push({
                    text: old.question.prompt,
                    content: { id: k.factId(ref.id), rev: ref.rev },
                    witnesses: bt.workbookWitnessReader(reader, tx, [...root.witnesses(), ...basis, ...concept]).witnesses(),
                  });
                }
              })(),
            );
          }
        }
        return proofs;
      })(),
    ).then(v => v ?? null);
}

function adversarialInput<T>(parse: () => T, raw?: Record<string, unknown>): T {
  try {
    return parse();
  } catch (error) {
    if (!(error instanceof AdversarialInputError)) throw error;
    if (error.reason === 'malformed' && error.field) throw hc.fieldError(error.field, error.message, raw?.[error.field]);
    throw hc.requestError(error.reason === 'unavailable' ? 404 : 400, error.message, 'invalid_input');
  }
}

export function createAdversarialActivity(
  db: k.Db, deps: Omit<W3Deps, 'jobs'> = {}, reserveFacultySpend?: FacultySpendReservation,
) {
  const host = hc.openStudioEndpointHost(db);
  const run = async (raw: Record<string, unknown>, signal?: AbortSignal) => {
    const requestId = hc.endpointRequestId(raw);
    const request = adversarialInput(() => parseAdversarialInput(raw), raw);
    const facultyKey = request.kind === 'spot_the_flaw'
      ? `adv-spot-${request.attemptId}-${request.questionId}` : `adv-bridge-${request.targetConceptId}`;
    const backgroundCruise = raw.backgroundCruise === true || requestId === hc.stableId('faculty-adv', facultyKey);
    const purpose = backgroundCruise ? 'background-research' : hc.purpose;
    const budget = typeof raw.budgetUsd === 'number' && Number.isFinite(raw.budgetUsd) ? Math.max(0, raw.budgetUsd) : 0;
    const resolution = (await hc.resolveAuthorizedProvider({ task: 'authoring', loadProvider: deps.loadProvider }))!;
    const { preparedInput, snapshots } = await host.snapshot(async tx => {
      const { snap, snapshots } = await hc.loadAuthorizedRecordFlowSnapshot(tx, {
        purpose, maySend: resolution.maySend, workbookEvidence: request.kind === 'mastery_bridge',
      });
      const preparedInput = adversarialInput(() => prepareAdversarialInput(snap, request, new Date().toISOString()));
      return { preparedInput, snapshots };
    });
    return hc.runConfirmedEndpointEffect(
      db,
      {
        scope: 'adversarial',
        requestId,
        input: { ...request, provider: resolution.provider.model } as k.Json,
        facts: snapshots,
        maySend: resolution.maySend,
        purpose,
        ...(signal ? { signal } : {}),
        missing: () => hc.requestError(502, '模型未返回有效活动内容。'),
      },
      async providerEffectId => {
        const transport = backgroundCruise
          ? facultyModelBudget(budget, reserveFacultySpend)(resolution.provider.activeProviderId, async () => {
            signal?.throwIfAborted();
            await resolution.authorize?.();
          })
          : deps.transport;
        const options = {
          provider: resolution.provider,
          requestId: providerEffectId,
          ...(transport && { transport }),
          ...(signal ? { signal } : {}),
        };
        return preparedInput.kind === 'spot_the_flaw'
          ? generateSpotTheFlawActivity(preparedInput.input, options)
          : generateMasteryBridgeAnalogy(preparedInput.input, options);
      },
    );
  };
  return {
    run,
    durableHandler: () => ({
      prepare: async (raw: Record<string, unknown>) => {
        const requestId = hc.endpointRequestId(raw);
        adversarialInput(() => parseAdversarialInput(raw), raw);
        return { requestId, input: raw };
      },
      run: (ctx: { input: Record<string, unknown>; signal: AbortSignal }) => run(ctx.input, ctx.signal),
    }),
  };
}

function visibleBacktraceEntries<T extends { evidence: { attemptId: string; itemId?: string } }>(
  entries: readonly T[], anchor: TransferBridgeTraceTarget | undefined,
) {
  const index = anchor ? entries.findIndex(({ evidence }) =>
    evidence.attemptId === anchor.attemptId && evidence.itemId === anchor.itemId) : -1;
  return index < 5 ? entries.slice(0, 5) : [...entries.slice(0, 4), entries[index]!];
}

export function w3RoutePack(db: k.Db, issueBank: IssueBank, deps: W3Deps = {}): hc.RoutePack {
  const host = hc.openStudioEndpointHost(db);
  const nearMissOwner = hc.stableId('studio-near-miss-verify');
  const adversarial = createAdversarialActivity(db, deps);
  return kit => {
    kit.get('/api/papers/:ulid/items/:item/backtrace', ([rawPaper, rawItem], url) =>
      host.readGuarded(async (tx, check) => {
        const paperId = hc.endpointFactId(rawPaper, '试卷标识', 'paperId');
        const rawAttempt = url.searchParams.get('attemptId');
        const excludeAttemptId = rawAttempt === null ? undefined : hc.endpointFactId(rawAttempt, '排除作答标识', 'attemptId');
        const { snap, snapshots } = await hc.loadAuthorizedRecordFlowSnapshot(tx, {
          purpose: 'storage',
          workbookEvidence: excludeAttemptId !== undefined,
          include: async (_, fact) => Boolean(await k.readable(() => hc.verifyExternalSourceFact(tx, fact, 'storage', check, true))),
        });
        const { result, review } = await loadPaperItemBacktrace({
          tx,
          read: hc.createExternalSourceReader(tx, { purpose: 'storage', check, remoteOnly: true }),
          paperId,
          itemId: rawItem!,
          snap,
          snapshots,
          unavailable: k.isFactUnavailable,
          ...(excludeAttemptId !== undefined ? { excludeAttemptId } : {}),
          practice: await isPracticeWorkbook(tx, paperId),
        }).catch(workbookReadFailure);
        const transferBridge = review && projectTransferBridge({
          submitted: true, outcome: review.outcome, now: review.submittedAt, currentPaperId: paperId,
          currentItemId: rawItem!,
          ...(result.target.chapterId !== undefined && { currentChapterId: result.target.chapterId }),
          ...(result.target.materialId !== undefined && { currentMaterialId: result.target.materialId }),
          backtrace: {
            ...result,
            similarMistakes: result.similarMistakes.filter(({ evidence }) => evidence.helpExposure === 'none'),
          },
        });
        const visible = {
          ...result,
          similarMistakes: visibleBacktraceEntries(result.similarMistakes, transferBridge?.traceTarget),
          independentSuccesses: visibleBacktraceEntries(result.independentSuccesses, transferBridge?.traceTarget),
        };
        const enriched = transferBridge ? { ...visible, transferBridge } : visible;
        const faultMicrocardDrips = projectBacktraceFaultDrips(visible, { revokedIds: await readRevokedDripIds(tx) });
        return faultMicrocardDrips.length ? { ...enriched, faultMicrocardDrips } : enriched;
      }),
    );
    kit.post('/api/activities/adversarial', async raw =>
      deps.jobs ? { job: await deps.jobs.start('adversarial_activity', raw) } : adversarial.run(raw), deps.jobs ? 202 : 200);
    kit.offline(
      '/api/papers/:ulid/items/:item/near-miss-verify',
      (raw, watermark, [rawPaper, rawItem]) => {
        const requestId = hc.endpointRequestId(raw);
        const paperId = hc.endpointFactId(rawPaper, '试卷标识', 'paperId');
        const itemId = rawItem!;
        const effectInput = { paperId, itemId };
        const digest = hc.endpointDigest(effectInput);
        return host.writeAtWatermark(watermark, async tx => {
          const read = hc.storageRead(tx);
          const opened = await nm.readPaperItem(read, paperId, itemId).catch(workbookReadFailure);
          const receipt = { ownerKind: 'session', ownerId: nearMissOwner, stepKey: requestId, label: 'near-miss-verify' } as const;
          const saved = await k.readEffectReceipt(tx, receipt);
          if (saved) {
            if (saved.input_digest !== digest || saved.state !== 'done')
              throw hc.requestError(409, '上次选的是另一道题，请重新选择。', 'duplicate_request_conflict');
            return nm.reopenNearMissReceipt(read, saved.result).catch(workbookReadFailure);
          }
          const { snap, snapshots } = await hc.loadAuthorizedRecordFlowSnapshot(tx, { purpose: hc.purpose });
          const scanned = await nm.scanNearMissVerify({
            opened,
            paperId,
            itemId,
            snap,
            snapshots,
            exposed: () => loadExposedQuestionIds(tx),
            isPoolQuestion: async id => (await inspectQuestion(tx, id))?.public.status === 'release_ready',
          });
          const outcome =
            scanned.hit && scanned.candidate
              ? nm.nearMissPoolHit(
                  scanned.hit,
                  (
                    await issueBank(tx, {
                      requestId: hc.stableId('near-miss-paper', requestId),
                      questionRefs: [{ id: scanned.candidate.id, rev: scanned.candidate.rev }],
                      deletionWatermark: watermark,
                    })
                  ).id,
                  scanned.errorStage,
                )
              : nm.nearMissPoolEmpty(scanned.sourceQuestionId, scanned.errorStage);
          await tx.withLearnerWrite(tick =>
            k.recordCompletedEffect(tx, tick, { ...receipt, input: effectInput, result: outcome as k.Json }),
          );
          return outcome;
        });
      },
      (result: unknown) => ((result as { source: string }).source === 'variant_pool' ? 201 : 200),
    );
  };
}
