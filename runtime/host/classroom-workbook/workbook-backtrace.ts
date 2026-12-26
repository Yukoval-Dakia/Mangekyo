import { knowledgeEdgeType, parseKnowledgeEdge, verifyKnowledgeEdge } from '@mangekyo/module-content/views/knowledge-edge';
import { forecastType, readAnyRetentionMethod, type RetentionForecast } from '@mangekyo/module-learner/views/retention';
import * as k from '@mangekyo/kernel/host-api';
import { workbookReadFailure } from '../core/activity-requests.ts';
import { loadPaperItemBacktrace } from '@mangekyo/module-activity/views/backtrace-evidence';
import { readPosttestIssuanceBirth, workbookLinkCandidates, workbookWitnessesBy } from '@mangekyo/module-activity/views/evidence-read';
import * as nm from '@mangekyo/module-activity/views/near-miss-scan';
import * as bt from '@mangekyo/module-activity/views/workbook-backtrace-values';
import { memoWorkbookRead } from '@mangekyo/module-activity/views/workbook-context-read';
import {
  workbookAttempt, workbookAttemptType, type WorkbookSourceQuestionRef,
} from '@mangekyo/module-activity/views/workbook-values';
import { backtrace } from '@mangekyo/module-plan/views/retention-backtrace';
import { projectBacktraceFaultDrips } from '@mangekyo/module-plan/views/backtrace-drip';
import { projectTransferBridge, type TransferBridgeTraceTarget } from '@mangekyo/module-plan/views/transfer-bridge';
import * as hc from '../core/index.ts';
import { inspectQuestion, loadExposedQuestionIds, type IssueBank } from '../knowledge/iqdb.ts';
import { scopedKnowledgeEdges } from '../knowledge/source-read.ts';
import { listMemoryHolds } from '../knowledge/memory-holds.ts';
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

function visibleBacktraceEntries<T extends { evidence: { attemptId: string; itemId?: string } }>(
  entries: readonly T[], anchor: TransferBridgeTraceTarget | undefined,
) {
  const index = anchor ? entries.findIndex(({ evidence }) =>
    evidence.attemptId === anchor.attemptId && evidence.itemId === anchor.itemId) : -1;
  return index < 5 ? entries.slice(0, 5) : [...entries.slice(0, 4), entries[index]!];
}

const edgeSources = (fact: k.FactSnapshot) => fact.type === knowledgeEdgeType
  ? hc.trySync(() => parseKnowledgeEdge(fact.value).sourceUses) ?? [] : [];

export function w3RoutePack(db: k.Db, issueBank: IssueBank): hc.RoutePack {
  const host = hc.openStudioEndpointHost(db);
  const hasAttempt = async (tx: k.ReadTransaction, paperId: k.FactId, purpose: string) =>
    (await k.listFactIds(tx, { types: [workbookAttemptType], purpose, jsonField: ['paperId', paperId], limit: 1 })).length > 0;
  const nearMissOwner = hc.stableId('studio-near-miss-verify');
  return kit => {
    kit.get('/api/papers/:ulid/items/:item/backtrace', ([rawPaper, rawItem], url) =>
      host.readGuarded(async (tx, check) => {
        const paperId = hc.endpointFactId(rawPaper, '试卷标识', 'paperId');
        const rawAttempt = url.searchParams.get('attemptId');
        const excludeAttemptId = rawAttempt === null ? undefined : hc.endpointFactId(rawAttempt, '排除作答标识', 'attemptId');
        const held = await listMemoryHolds(tx);
        const base = k.snapshotFactReaders(tx)('storage', fact => !held.has(fact.ref.id));
        const read = hc.createExternalSourceReader(tx, { purpose: 'storage', check, remoteOnly: true, base });
        const target = await nm.readPaperItem(read, paperId, rawItem!).catch(workbookReadFailure);
        const { question: opened, paper } = target;
        const practice = await isPracticeWorkbook(tx, paperId);
        if (practice) return {
          target: opened.sourceQuestionRef ? { questionId: opened.sourceQuestionRef.id } : {},
          similarMistakes: [], independentSuccesses: [], excludedRevokedCount: 0,
        };
        // Inline concepts become a target only for an actual reviewed submission.
        if (!opened.sourceQuestionRef && !paper.materialId && !await hasAttempt(tx, paperId, 'storage')) {
          return {
            target: { paperId, itemId: rawItem!, ...(excludeAttemptId && { excludeAttemptId }) },
            similarMistakes: [], independentSuccesses: [], excludedRevokedCount: 0,
          };
        }
        const conceptIds = new Set<string>(opened.conceptIds?.filter(id => !held.has(id)));
        const questionIds = opened.sourceQuestionRef ? [opened.sourceQuestionRef.id] : [];
        const relItem = paper.assessmentRelease?.items.find(item => item.itemId === rawItem);
        for (const c of relItem?.criteria ?? []) {
          for (const link of c.kcLinks ?? []) if (!held.has(link.kcId)) conceptIds.add(link.kcId);
        }
        const { snap, snapshots } = await hc.loadFlowDirectorySnapshot(tx, {
          purpose: 'storage',
          excludedIds: held, questionLinkHolds: held,
          directory: {
            backtrace: { paperId, conceptIds: [...conceptIds], questionIds },
          },
          includeDerivations: ['activity.workbookRubricAssessment', 'activity.workbookFormalAssessment'],
          workbookEvidence: excludeAttemptId !== undefined,
          include: async (_, fact) => Boolean(await k.readable(() =>
            hc.verifyExternalSourceFact(tx, fact, 'storage', check, true))),
        });
        await base.preloadPinned([...snapshots.values()].flatMap(edgeSources));
        const { result, review } = await loadPaperItemBacktrace({
          tx,
          read,
          paperId,
          itemId: rawItem!,
          snap,
          snapshots,
          unavailable: k.isFactUnavailable,
          ...(excludeAttemptId !== undefined ? { excludeAttemptId } : {}),
          target,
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
        if (!visible.similarMistakes.length && !visible.independentSuccesses.length) return enriched;
        const revokedIds = new Set([...held, ...await readRevokedDripIds(tx)]);
        const faultMicrocardDrips = projectBacktraceFaultDrips(visible, { revokedIds });
        return faultMicrocardDrips.length ? { ...enriched, faultMicrocardDrips } : enriched;
      }),
    );
    kit.offline(
      '/api/papers/:ulid/items/:item/near-miss-verify',
      (raw, watermark, [rawPaper, rawItem]) => {
        const requestId = hc.endpointRequestId(raw);
        const paperId = hc.endpointFactId(rawPaper, '试卷标识', 'paperId');
        const itemId = rawItem!;
        const effectInput = { paperId, itemId };
        const digest = hc.endpointDigest(effectInput);
        const receipt = { ownerKind: 'session', ownerId: nearMissOwner, stepKey: requestId, label: 'near-miss-verify' } as const;
        return host.preparedWrite(watermark, async (tx, check) => {
          const held = await listMemoryHolds(tx);
          const readers = k.snapshotFactReaders(tx);
          const available = (fact: k.FactSnapshot) => !held.has(fact.ref.id);
          const read = hc.createExternalSourceReader(tx, {
            purpose: 'storage', check, remoteOnly: true, base: readers('storage', available),
          });
          const { question: opened } = await nm.readPaperItem(read, paperId, itemId).catch(workbookReadFailure);
          const saved = await k.readEffectReceipt(tx, receipt);
          if (saved) {
            if (saved.input_digest !== digest || saved.state !== 'done')
              throw hc.requestError(409, '上次选的是另一道题，请重新选择。', 'duplicate_request_conflict');
            const replay = await nm.reopenNearMissReceipt(read, saved.result).catch(workbookReadFailure);
            return { replay };
          }
          if (!opened.sourceQuestionRef && !await hasAttempt(tx, paperId, hc.purpose)) {
            return { scanned: { hit: undefined, candidate: undefined, sourceQuestionId: undefined, errorStage: undefined } };
          }
          const { snap, snapshots } = await hc.loadFlowDirectorySnapshot(tx, {
            purpose: hc.purpose,
            excludedIds: held, questionLinkHolds: held,
            include: async (_, fact) => Boolean(await k.readable(() =>
              hc.verifyExternalSourceFact(tx, fact, hc.purpose, check, true))),
            directory: {
              nearMiss: {
                paperId,
                ...(opened.sourceQuestionRef ? { sourceQuestionId: opened.sourceQuestionRef.id } : {}),
              },
            },
            includeDerivations: ['activity.workbookRubricAssessment', 'activity.workbookFormalAssessment'],
          });
          const pool = new Map(snapshots);
          const teaching = hc.createExternalSourceReader(tx, {
            purpose: hc.purpose, check, remoteOnly: true, base: readers(hc.purpose, available),
          });
          await teaching.preloadPinned([...pool.values()].flatMap(edgeSources));
          for (const [id, fact] of pool) {
            if (fact.type !== knowledgeEdgeType) continue;
            const edge = hc.trySync(() => parseKnowledgeEdge(fact.value));
            if (!edge || !await verifyKnowledgeEdge({ learner: tx.learner, read: teaching }, edge).catch(() => undefined))
              pool.delete(id);
          }
          const scanned = await nm.scanNearMissVerify({
            opened,
            paperId,
            itemId,
            snap,
            snapshots: pool,
            exposed: () => loadExposedQuestionIds(tx),
            isPoolQuestion: async id => pool.has(id) && (await inspectQuestion(tx, id))?.public.status === 'release_ready',
          });
          return { scanned };
        }, async (tx, prepared) => {
          if (prepared.replay) return prepared.replay;
          const { scanned } = prepared;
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
        }, { conflict: { code: 'near_miss_stale', message: '题目依据已变化，请重新核对。' } });
      },
      (result: unknown) => ((result as { source: string }).source === 'variant_pool' ? 201 : 200),
    );
  };
}
