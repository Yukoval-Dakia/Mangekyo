import type { PythonDeriverHost } from '@mangekyo/python-deriver';
import {
  createCommandReadContext, factId, isFactUnavailable,
  listFactIds, readable, snapshotFactReaders,
  type CanonicalEvidenceSliceV1, type CommandHooks, type Db, type DurableJobManager, type ExternalSourceCheck,
  type FactId, type FactSnapshot, type ModelCompetitionOutputV1, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { assertDeletionWatermark, assertUnburned } from '@mangekyo/kernel/host-api';
import type { ClassroomOperation } from '@mangekyo/module-activity/views/classroom-values';
import type { CodeSandboxRunner } from './workbook-code-sandbox.ts';
import { visibleConceptEvidence, matchConceptLinks, readConceptAttemptEvidence } from '@mangekyo/module-activity/views/concept-evidence';
import { gatherExamPacingSlice, verifyExamPacingSlice } from '@mangekyo/module-activity/views/exam-pacing-slice';
import { requiresBankPractice } from '@mangekyo/module-activity/views/iqdb-selection';
import { storagePurpose } from '@mangekyo/module-activity/views/library-values';
import {
  buildNodePracticeInput, collectRedPenQuestionIds, mapQuickPaperDraft, type NodePracticeQuestion,
} from '@mangekyo/module-activity/views/node-practice-candidates';
import { workbookAttachmentFileLimit } from '@mangekyo/module-activity/views/workbook-attachments';
import { hasUnverifiedBankQuestions, readFrozenWorkbookBank } from '@mangekyo/module-activity/views/workbook-bank';
import { withWorkbookWorkspaceBasis } from '@mangekyo/module-activity/views/workbook-context-read';
import { readableCorrectionItems } from '@mangekyo/module-activity/views/workbook-correction';
import { isWorkbookUnavailable } from '@mangekyo/module-activity/views/workbook-read-helpers';
import { catchUnavailable } from '@mangekyo/module-activity/views/validation';
import { workbookAttempt, workbookAttemptType, workbookPaperType } from '@mangekyo/module-activity/views/workbook-values';
import { workspaceEntry } from '@mangekyo/module-activity/views/workspace-entry-values';
import { intakeFactType, materialType } from '@mangekyo/module-capture/views/intake-document';
import {
  projectFaultPatterns, type FaultBacktraceMistakeSource, type FaultMistakeCrystalSource,
} from '@mangekyo/module-companion/views/fault-pattern';
import { misconceptionWitnesses, readMisconceptions } from '../knowledge/misconceptions.ts';
import {
  applyAssetQuestionSolutions, AssetBasisError, parseAsset, questionContractHints, questionPrompt, resolveQuestionSharedMaterials,
  type QuestionSolutionFields,
} from '@mangekyo/module-content/views/asset-contract';
import { openKnowledgeEntity } from '@mangekyo/module-content/views/knowledge-entity';
import { readAuthorizedKnowledgeGraph, type QuestionConceptLink } from '@mangekyo/module-content/views/knowledge-graph-overview';
import { compact } from '@mangekyo/module-content/views/parse';
import { projectBatchConceptMastery } from '@mangekyo/module-learner/views/knowledge-mastery';
import {
  buildUnifiedExposureLocks, finalizeQuestionSelection, recallSelectionCandidates, type QuestionSelectionPlan,
} from '@mangekyo/module-learner/views/question-selection';
import {
  projectExamPacingReview, type ExamPacingResultLike, type ExamPacingReview,
} from '@mangekyo/module-plan/views/exam-pacing-and-reentry';
import {
  finalizeNodePracticeSelection, quickPaperReceipt, readNodeQuickPaperReplay, selectQuestionsForConceptNode,
} from '@mangekyo/module-plan/views/node-practice';
import {
  captureBlindDrop, createExternalSourceReader, createStudioCommandHooks, endpointFactId,
  intakeIdFor,
  readBody, readJsonBody, RequestError, runAbortable,
  sendJson, studioHost, submittedWatermark, verifyExternalSourceFact,
  type openIntake, type RoutePack, type StudioRouteKit,
} from '../core/index.ts';
import { listMemoryHolds } from '../core/memory-holds.ts';
import { trySync } from '../core/read-support.ts';
import { readIntakeUpload } from '../core/intake-http.ts';
import { inspectQuestion, loadExposedQuestionIds, questionBankSnapshot } from '../knowledge/iqdb.ts';
import { readIntakeDiagramPng } from '../knowledge/routes.ts';
import { createKnowledgeGraphAccess } from '../knowledge/source-read.ts';
import type { openTextbook } from '../knowledge/textbook.ts';
import { paperProcessReviewRoutePack, type openCapturePapers } from './capture-papers.ts';
import { factId as cid, type openClassrooms } from './classroom.ts';
import { readPacingReminder, savePacingReminder, undoPacingReminder } from './exam-pacing-strategy.ts';
import type { openLibrary } from './library.ts';
import { registerPdfRoundtripRoutes } from './pdf-roundtrip.ts';
import { actOnArtifact, readCalcArtifactById } from './presentation-store.ts';
import type { openPracticeAdmission } from './sealed-practice.ts';
import {
  openFact, openUnconfirmedHost, parseUlid, sendPrivateBinary,
  type FactReader,
} from './shared.ts';
import type { openTakeaway } from './takeaway.ts';
import { workbookAppealRoutePack } from './workbook-appeal.ts';
import { readWorkbookAssessment } from '../core/workbook-assessment-read.ts';
import { parseWorkbookAttachmentMultipart, type openWorkbook } from './workbook.ts';
import { nodePracticeRequest } from '../knowledge/organizer.ts';

export type ExamPacingDeriver = (
  deriver: string,
  input: unknown,
) => Promise<
  | { readonly kind: 'failed'; readonly reason: string }
  | { readonly kind: string; readonly outcome: { readonly kind: string; readonly value?: unknown } }
>;
export type { ExamPacingReview };

const emptyPacingResult: ExamPacingResultLike = {
  method_version: 'plan/exam-pacing@1',
  attempts: [],
  strategy: { kind: 'unknown', reason: 'insufficient-comparable-attempts' },
};

export async function runExamPacingHostReview<T extends {
  readonly slice: CanonicalEvidenceSliceV1; historyComplete?: boolean;
  readonly checked?: readonly { attemptId: string; attemptRev: number; formalComplete?: boolean }[];
}>(deps: {
  readonly gather: () => Promise<T>;
  readonly verify: (gathered: T) => Promise<boolean>;
  readonly derive?: ExamPacingDeriver;
}): Promise<ExamPacingReview> {
  const gathered = await deps.gather();
  let result: ExamPacingResultLike = emptyPacingResult;
  if (gathered.slice.events.length && deps.derive) {
    try {
      const derived = await deps.derive('plan/exam-pacing@1', gathered.slice);
      const value = derived.kind !== 'failed' && 'outcome' in derived ? derived.outcome?.value : undefined;
      if (
        value &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        (value as Record<string, unknown>).method_version === 'plan/exam-pacing@1' &&
        (await deps.verify(gathered))
      ) {
        result = value as ExamPacingResultLike;
      }
    } catch {
      result = emptyPacingResult;
    }
  }
  const projected = projectExamPacingReview(result, gathered.historyComplete === false ? [] : gathered.slice.events);
  // @2 可以只有题级正式分。把已重新核实的过程限定到同一作答版本，不借另一场的 ready。
  const formalProcesses = (result.within_attempt ?? []).flatMap(({ attempt_ref: ref, process }) =>
    process.kind === 'observed' && gathered.checked?.some(item =>
      item.formalComplete && item.attemptId === ref.id && item.attemptRev === ref.rev) ? [ref] : []);
  return formalProcesses.length ? { ...projected, formalProcesses } : projected;
}

function examPacingRoutePack(
  db: Db, deps: { readonly pythonHost?: { derive: ExamPacingDeriver }; readonly hooks?: CommandHooks },
): RoutePack {
  const host = openUnconfirmedHost(db);
  const hooks = deps.hooks ?? createStudioCommandHooks();
  const pacingRead = (tx: ReadTransaction, check: ExternalSourceCheck) =>
    createExternalSourceReader(tx, { purpose: storagePurpose, check, remoteOnly: true });
  const review = (paperId?: FactId) => runExamPacingHostReview({
    gather: () => host.readGuarded((tx, check) => gatherExamPacingSlice(
      tx, pacingRead(tx, check),
      (inner, release, ref, epochs) => readWorkbookAssessment(inner, release, ref, { ...epochs, purpose: storagePurpose }),
      paperId,
    )),
    verify: gathered => host.readGuarded((tx, check) => verifyExamPacingSlice(pacingRead(tx, check), gathered)),
    ...(deps.pythonHost === undefined ? {} : { derive: deps.pythonHost.derive }),
  });
  return kit => {
    kit.get('/api/papers/exam-pacing', async (_params, url) => {
      const rawPaper = url.searchParams.get('paperId');
      if (rawPaper === null) return review();
      const paperId = endpointFactId(rawPaper, '试卷标识', 'paperId');
      const opening = url.searchParams.get('view') === 'opening';
      const result = opening ? undefined : await review(paperId);
      const activeReminder = await host.readGuarded((tx, check) =>
        readPacingReminder(tx, pacingRead(tx, check), paperId, true, url.searchParams.get('timeZone')));
      if (!result) return { activeReminder: activeReminder ?? null };
      return activeReminder ? { ...result, activeReminder } : result;
    });
    kit.postOne('/api/papers/:ulid/exam-pacing-reminder', (id, input) =>
      savePacingReminder(db, hooks, factId(id), input, () => review(factId(id)), deps.pythonHost?.derive));
    kit.postOne('/api/papers/:ulid/exam-pacing-reminder/undo', (id, input) =>
      undoPacingReminder(db, hooks, factId(id), input));
  };
}

const faultBacktraces = (attemptId: string, data: unknown): FaultBacktraceMistakeSource[] => {
  const feedback = (data as { feedback?: { questionId?: string; result?: string; errorStage?: string }[] } | null)?.feedback;
  if (!Array.isArray(feedback)) return [];
  return feedback.flatMap(row => {
    if ((row?.result !== 'incorrect' && row?.result !== 'partial') || typeof row.questionId !== 'string') return [];
    return [{
      attemptId, itemId: row.questionId, verdict: row.result,
      ...(typeof row.errorStage === 'string' ? { errorStage: row.errorStage } : {}),
    }];
  });
};

export async function loadFaultPatternsForLearner(db: Db, conceptId?: string, patternsOnly = false) {
  return openUnconfirmedHost(db).readGuarded(async (tx, check) => {
    const held = await listMemoryHolds(tx);
    const base = snapshotFactReaders(tx)(storagePurpose, fact => !held.has(fact.ref.id));
    const read = createExternalSourceReader(tx, { purpose: storagePurpose, base, check, remoteOnly: true });
    const sources = withWorkbookWorkspaceBasis(read);
    const crystals: FaultMistakeCrystalSource[] = [];
    const attributed = new Set<string>();
    const observed = new Map<string, ModelCompetitionOutputV1>();
    const { items } = await readMisconceptions(tx, () => true, conceptId ? [conceptId] : undefined, {
      held, check: async fact => Boolean(await readable(() => verifyExternalSourceFact(tx, fact, 'teaching', check, true))),
    });
    for (const item of items) {
      const { value: crystal } = item;
      if (crystal.competition && !observed.has(crystal.conceptId)) observed.set(crystal.conceptId, crystal.competition);
      const witnesses = new Map<string, FactSnapshot>();
      for (const source of misconceptionWitnesses(item)) {
        if (!witnesses.has(source.ref.id)) witnesses.set(source.ref.id, source);
      }
      const evidence = crystal.sourceRefs.flatMap(ref => {
        const source = witnesses.get(ref.id);
        if (!patternsOnly && !conceptId) attributed.add(`${ref.id}:${ref.rev}:${ref.itemId}`);
        return faultBacktraces(ref.id, source?.value).filter(row => row.itemId === ref.itemId);
      });
      crystals.push({
        id: crystal.id,
        conceptId: crystal.conceptId,
        patternKey: crystal.patternKey,
        rule: crystal.rule,
        backtraces: evidence,
      });
    }
    const conceptTitles: Record<string, string> = {};
    const available = new Set<string>();
    const competitions = Object.fromEntries(observed);
    const ids = [...new Set(crystals.map(crystal => crystal.conceptId))];
    const attempts = patternsOnly || conceptId ? [] : await listFactIds(tx, {
      types: [workbookAttemptType], purpose: storagePurpose, order: 'created_desc', limit: 80,
    });
    await read.preloadFollowing([...ids.map(factId), ...attempts]);
    for (const id of ids) {
      const concept = await catchUnavailable(async () => {
        const fact = await sources.fact(factId(id), { mode: 'following' });
        if (fact.type === 'content.asset') await openKnowledgeEntity(read, fact.ref.id);
        return fact;
      }, error => isWorkbookUnavailable(error) || error instanceof AssetBasisError);
      if (!concept) continue;
      available.add(id);
      const data = concept.value as { title?: unknown; canonicalName?: unknown };
      const title = data.title ?? data.canonicalName;
      if (typeof title === 'string' && title.trim()) conceptTitles[id] = title;
    }
    const unattributed: FaultBacktraceMistakeSource[] = [];
    const pending = [];
    for (const id of attempts) {
      const snap = await openFact(read, id);
      if (snap?.type !== workbookAttemptType) continue;
      const errors = faultBacktraces(id, snap.value).filter(row => !attributed.has(`${id}:${snap.ref.rev}:${row.itemId}`));
      const attempt = errors.length && trySync(() => workbookAttempt(snap.value));
      if (attempt) pending.push({ attempt, errors });
    }
    await read.preloadFollowing(pending.map(({ attempt }) => factId(attempt.paperId)));
    for (const { attempt, errors } of pending) {
      const paper = await openFact(read, factId(attempt.paperId));
      if (paper?.type !== workbookPaperType) continue;
      const visible = await readableCorrectionItems(sources, attempt, new Set(errors.map(row => row.itemId)));
      for (const row of errors) {
        const q = attempt.paper.questions.find(question => question.id === row.itemId);
        if (!q || !visible.includes(q.id) || q.conceptIds?.some(id => held.has(id))) continue;
        const verify = () => readFrozenWorkbookBank(sources, { ...attempt.paper, questions: [q] }).then(() => true);
        if (await catchUnavailable(verify, isWorkbookUnavailable)) unattributed.push(row);
      }
    }
    const visible = crystals.filter(crystal => available.has(crystal.conceptId));
    return {
      patterns: projectFaultPatterns({ mistakeCrystals: visible, conceptTitles, competitions }),
      unattributed,
      quietMode: true as const,
    };
  });
}

export const faultPatternRoutePack =
  (db: Db): RoutePack =>
  kit =>
    kit.get('/api/fault-patterns', (_params, url) =>
      loadFaultPatternsForLearner(db, url.searchParams.get('conceptId')?.trim() || undefined, url.searchParams.get('patternsOnly') === '1'),
    );

async function loadQuickPaperGraph(tx: ReadTransaction, check: ExternalSourceCheck, nodeId: FactId) {
  const read = snapshotFactReaders(tx)('storage', () => true);
  const gated = createExternalSourceReader(tx, { purpose: 'storage', check, remoteOnly: true, base: read });
  const access = createKnowledgeGraphAccess(tx, gated, 'storage', check, read.preloadFollowing);
  const graph = await readAuthorizedKnowledgeGraph(tx, { ...access, practiceOnly: true });
  if (!graph.nodes.some(node => node.id === nodeId)) throw new RequestError(404, '找不到这个知识点。');
  const prereqs = graph.edges.flatMap(edge => edge.kind === 'prereq_of' && edge.toId === nodeId ? [edge.fromId] : []);
  const scope = new Set([nodeId, ...prereqs]);
  const held = await access.readHolds();
  const { snap, snapshots, links } = await questionBankSnapshot(tx, { purpose: 'storage' }, held);
  const verified = links.filter(link => graph.targetEdgeIds.has(link.edgeRef.id));
  // 题库发卷会一并冻结评分合同的概念。合同中任何一项缺少有效考查边时，都不能经图谱发放。
  const byQuestion = Map.groupBy(verified, link => link.questionId);
  const eligible = new Set<FactId>();
  for (const [id, edges] of byQuestion) {
    if (!edges.some(link => scope.has(link.conceptId))) continue;
    const fact = snapshots.get(id);
    if (!fact) continue;
    if (fact.type === 'content.asset') {
      const asset = parseAsset(fact.value);
      if (asset.kind !== 'question') continue;
      const checked = new Set<string>(edges.map(link => link.conceptId));
      if (questionContractHints(asset).kcIds.some(id => !checked.has(id))) continue;
    }
    eligible.add(id);
  }
  const selected = verified.filter(link => eligible.has(link.questionId) && scope.has(link.conceptId))
    .map(link => ({ ...link, questionRev: snapshots.get(link.questionId)!.ref.rev }));
  await gated.preloadFollowing([...eligible]);
  return { gated, snap, held, scope, graph: { ...graph, questionConceptLinks: selected } };
}

async function quickPaperContent(gated: FactReader, opened: FactSnapshot, materialIds: Set<FactId>) {
  if (opened.type === 'activity.workspaceEntry') {
    const { kind, body, answer, rubric } = workspaceEntry(opened.value);
    if (kind !== 'question' || !body.trim()) return;
    return { question: { kind: opened.type, prompt: body, ...compact({ answer, rubric }) } as const };
  }
  if (opened.type !== 'content.asset') return;
  const asset = parseAsset(opened.value);
  for (const basis of asset.basis ?? []) if (basis.type === 'activity.textMaterial') materialIds.add(basis.id);
  if (asset.kind !== 'question') return;
  const prompt = questionPrompt(asset);
  if (!prompt.trim()) return;
  const sharedMaterials = await resolveQuestionSharedMaterials(gated, asset);
  if (sharedMaterials.length !== asset.blocks.filter(block => block.body.kind === 'sharedMaterial').length) return;
  const { answer, rubric } = questionContractHints(asset);
  return {
    question: { kind: opened.type, prompt, ...(sharedMaterials.length ? { sharedMaterials } : {}) } as const,
    solution: compact({ answer: answer || undefined, rubric: rubric || undefined }),
    requiresBank: requiresBankPractice(asset),
    hasContract: Boolean(asset.response_schema && asset.assessment_contract),
  };
}

async function loadQuickPaperQuestions(
  tx: ReadTransaction, gated: Awaited<ReturnType<typeof loadQuickPaperGraph>>['gated'],
  links: readonly QuestionConceptLink[], allowUnverifiedPractice: boolean,
) {
  const questions: NodePracticeQuestion[] = [];
  const byQuestion = Map.groupBy(links, link => link.questionId);
  const materialIds = new Set<FactId>();
  const solutions = new Map<FactId, QuestionSolutionFields>();
  const bankQuestionIds = new Set<FactId>();
  for (const [id, related] of byQuestion) {
    const opened = await openFact(gated, id);
    if (!opened) continue;
    const content = await quickPaperContent(gated, opened, materialIds);
    if (!content) continue;
    if (content.requiresBank || content.hasContract) {
      const bank = await inspectQuestion(tx, id, opened.ref.rev, allowUnverifiedPractice);
      if (bank?.public.status === 'release_ready' || bank?.unverifiedBankContract) {
        bankQuestionIds.add(id);
      } else if (content.requiresBank) {
        continue;
      }
    }
    const conceptIds = [...new Set(related.map(link => link.conceptId))];
    questions.push({ id, rev: opened.ref.rev, conceptIds, ...content.question });
    if (!content.solution) continue;
    solutions.set(opened.ref.id, content.solution);
  }
  const intakes = [];
  const intakeIds = [...materialIds].map(id => intakeIdFor(id));
  await gated.preloadFollowing(intakeIds);
  for (const id of intakeIds) intakes.push(await openFact(gated, id));
  const redPenIds = await collectRedPenQuestionIds(intakes.map(doc => doc?.value));
  for (const [i, q] of questions.entries()) if (redPenIds.has(q.id)) questions[i] = { ...q, isRedPenError: true };
  return { questions, byQuestion, solutions, bankQuestionIds };
}

export async function issueGraphQuickPaperResponse(
  db: Db,
  workbook: ReturnType<typeof openWorkbook>,
  nodeIdValue: string,
  input: Record<string, unknown>,
  pythonHost?: PythonDeriverHost,
) {
  const nodeId = parseUlid(nodeIdValue, '知识点标识无效。', 'conceptId');
  const request = nodePracticeRequest(input, nodeId);
  if ('error' in request) throw new RequestError(400, request.error);
  const { canonicalId, paperIds, count, durationMinutes } = request;
  const prepared = await openUnconfirmedHost(db).readGuarded(async (tx, check) => {
    const { gated, graph, snap, held, scope } = await loadQuickPaperGraph(tx, check, nodeId);
    const links = graph.questionConceptLinks;
    const match = matchConceptLinks(gated, links, isFactUnavailable, tx);
    const replay = await readNodeQuickPaperReplay(paperIds, async ref => (await match(ref)).length > 0, id =>
      workbook.readPaperSnapshot(tx, factId(id)).then(
        ({ paper }) => ({
          ...paper,
          ...(hasUnverifiedBankQuestions(paper) ? { verificationStatus: 'unverified_ai' as const } : {}),
        }),
        error => {
          if (error instanceof RequestError && error.status === 404) return null;
          if (error instanceof RequestError && error.status === 403) throw new RequestError(409, '原组题依据已撤回。');
          throw error;
        },
      ),
    );
    if (replay?.conflict) throw new RequestError(409, '原组题依据已撤回。');
    if (replay?.body) return { kind: 'replay' as const, body: replay.body };
    const { questions, byQuestion, solutions, bankQuestionIds } =
      await loadQuickPaperQuestions(tx, gated, links, !workbook.verificationConfigured);
    const evidence = await readConceptAttemptEvidence(tx, gated, links, isFactUnavailable, {
      purpose: 'storage', concepts: scope, held,
    });
    const attempts = visibleConceptEvidence(evidence.attempts, held);
    const mastery = projectBatchConceptMastery({
      asOf: new Date().toISOString(),
      conceptIds: [...scope],
      attempts,
      forecasts: [],
      incompleteConceptIds: evidence.incompleteConceptIds,
      activeMisconceptionConceptIds: new Set(),
    });
    const legacyInput = buildNodePracticeInput({
      graph,
      nodeId,
      masteryByConcept: mastery,
      attempts,
      readableQuestions: questions,
      ...(count !== undefined ? { count } : {}),
    });
    const selection = selectQuestionsForConceptNode(legacyInput);
    const candidates = recallSelectionCandidates(
      { conceptIds: [nodeId] },
      {
        snap,
        questions: questions.map(q => ({
          id: q.id,
          rev: q.rev,
          title: q.prompt.slice(0, 80),
          prompt: q.prompt,
          conceptIds: byQuestion.get(q.id)!.map(link => link.conceptId),
        })),
      },
    );
    const selectionInput = {
      snap,
      candidates,
      exposureLocks: buildUnifiedExposureLocks({ snap, exposedQuestionIds: await loadExposedQuestionIds(tx) }),
    };
    return selection.kind === 'empty'
      ? { ...selection, selectionInput }
      : { kind: 'ready' as const, selection, selectionInput, questions, solutions, legacyInput, bankQuestionIds };
  });
  if (prepared.kind === 'replay') return { status: 201, body: prepared.body };
  const selectionPlan: QuestionSelectionPlan | undefined = pythonHost
    ? finalizeQuestionSelection({
        request: { conceptIds: [nodeId], ...(durationMinutes !== undefined ? { durationMinutes } : {}) },
        ...prepared.selectionInput,
        infoGain: { kind: 'unavailable', reason: 'information-gain deriver retired' },
        ...(count !== undefined ? { maxSelected: count } : {}),
      })
    : undefined;
  const planField = selectionPlan ? { selectionPlan } : {};
  if (prepared.kind !== 'ready')
    return { status: 200, body: { kind: 'empty', suggestedAction: prepared.suggestedAction, reason: prepared.reason, ...planField } };
  const selection = finalizeNodePracticeSelection({
    practice: prepared.legacyInput,
    initial: prepared.selection,
    selectionPlan,
    lockIds: prepared.selectionInput.exposureLocks.lockIds,
    fillEarlierSiblings: durationMinutes === undefined,
    redPenRefs: prepared.questions.filter(q => q.isRedPenError).map(q => q.id),
  });
  const rawDraft = mapQuickPaperDraft({ title: selection.title, questionRefs: selection.questionRefs.map(factId) }, prepared.questions);
  const conceptByQ = new Map(prepared.questions.map(q => [q.id, q.conceptIds]));
  const enriched = rawDraft && applyAssetQuestionSolutions(rawDraft, prepared.solutions);
  const draft = enriched && {
    ...enriched,
    questions: enriched.questions.map(q => {
      const ref = 'sourceQuestionRef' in q ? q.sourceQuestionRef : undefined;
      if (!ref) return q;
      const id = factId(ref.id);
      const cids = conceptByQ.get(id)?.slice(0, 20);
      const concepts = cids?.length ? { conceptIds: cids } : {};
      if (prepared.bankQuestionIds.has(id)) return { sourceQuestionRef: ref, ...concepts };
      return { ...q, ...concepts };
    }),
  };
  if (!draft) return { status: 200, body: { kind: 'empty', suggestedAction: 'start_classroom', reason: selection.reason, ...planField } };
  const paper = await workbook.save({ requestId: canonicalId, ...draft, materialId: null }, { graphPractice: true });
  const allVerified = paper.questions.every(q => q.kind === 'bank' && q.verificationStatus !== 'unverified_ai');
  return {
    status: 201,
    body: {
      ...quickPaperReceipt(paper.id, selection.title, draft.questions.length),
      reason: selection.reason,
      basis: selection.basis,
      verificationStatus: allVerified ? ('verified' as const) : ('unverified_ai' as const),
      ...planField,
    },
  };
}

export function registerBlindDropRoutes(kit: StudioRouteKit, intake: Pick<ReturnType<typeof openIntake>, 'capture'>, db: Db) {
  kit.raw('POST', '/api/papers/blind-drop', async (req, res) => {
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    const upload = await readIntakeUpload(req, 'blind-drop');
    if (upload.kind !== 'capture') throw new RequestError(400, '盲投每次接收一份 PDF 或照片。');
    const result = await captureBlindDrop(intake, { ...upload.input, signal: controller.signal });
    if (controller.signal.aborted) return;
    res.setHeader('X-Deletion-Watermark', upload.input.deletionWatermark);
    sendJson(res, 'extraction' in result && result.extraction.status === 'pending' ? 202 : 201, result);
  });
  kit.raw('GET', '/api/papers/blind-drop/:ulid/diagram/:item', async (_req, res, [materialId, draftId]) => {
    if (!materialId || !draftId) throw new RequestError(404, '找不到图式裁切。');
    const host = studioHost(db);
    const found = await host
      .lockedTx(async tx => {
        const read = createCommandReadContext(tx, 'storage');
        const [id, options] = [factId(materialId), { mode: 'following', requirePurpose: 'teaching' } as const];
        const [material, document] = await Promise.all([read.fact(id, options), read.fact(intakeIdFor(id), options)]);
        const image =
          material.type === materialType && document.type === intakeFactType
            ? await readIntakeDiagramPng(host.boundDb(tx), document, draftId)
            : undefined;
        if (!image) return false;
        res
          .writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' })
          .end(image);
        return true;
      })
      .catch(error => (isFactUnavailable(error) || error instanceof RequestError ? false : Promise.reject(error)));
    if (!found) throw new RequestError(404, '图式裁切已更新或原件不可用。');
  });
}

export type ClassroomWorkbookRouteDeps = {
  readonly db: Db;
  readonly classrooms: ReturnType<typeof openClassrooms>;
  readonly library: ReturnType<typeof openLibrary>;
  readonly workbook: ReturnType<typeof openWorkbook>;
  readonly takeaways: ReturnType<typeof openTakeaway>;
  readonly capturePapers: ReturnType<typeof openCapturePapers>;
  readonly practiceAdmission?: ReturnType<typeof openPracticeAdmission>;
  readonly pythonHost?: PythonDeriverHost;
  readonly textbook?: ReturnType<typeof openTextbook>;
  readonly jobs?: DurableJobManager;
};

export function createClassroomWorkbookRoutePack(deps: ClassroomWorkbookRouteDeps): RoutePack {
  const { db, classrooms, library, workbook, takeaways, capturePapers, pythonHost } = deps;
  const requireAdmission = () => {
    if (!deps.practiceAdmission) throw new RequestError(404, '这个入口不存在。');
    return deps.practiceAdmission;
  };
  return kit => {
    const { raw, get, post, offline, getOne, putOne, postOne, abortablePost } = kit;
    raw('POST', '/api/knowledge/graph/:seg/quick-paper', async (req, res, [id]) => {
      const r = await issueGraphQuickPaperResponse(db, workbook, id!, await readJsonBody(req), pythonHost);
      sendJson(res, r.status, r.body);
    });
    get('/api/capture/papers', () => capturePapers.list());
    post('/api/capture/papers/(issue|collect|reprint|displayed)', (input, [op]) =>
      capturePapers[op as 'issue' | 'collect' | 'reprint' | 'displayed'](input),
    );
    paperProcessReviewRoutePack(capturePapers)(kit);
    registerPdfRoundtripRoutes(kit, db, capturePapers);
    get('/api/papers', () => workbook.list());
    post('/api/papers', input => workbook.save(input), 201);
    offline('/api/papers/sealed-practice', (input, wm) => requireAdmission().admit(input, wm), 201);
    getOne('/api/papers/sealed-practice/:ulid/teaching', id => requireAdmission().getTeaching(id));
    putOne('/api/papers/sealed-practice/:ulid/teaching', (id, input) => requireAdmission().teaching(id, input));
    post('/api/papers/:ulid/attempts/:ulid/teaching', (input, [p, a]) => workbook.setTeaching(p!, a!, input));
    post('/api/papers/:ulid/attempts/:ulid/assessments', (input, [p, a]) => workbook.assess(p!, a!, input));
    post('/api/papers/:ulid/attempts/:ulid/critique-rechecks', (input, [p, a]) => workbook.recheckCritique(p!, a!, input));
    offline('/api/papers/:ulid/attempts/:ulid/corrections', (input, wm, [p, a]) => workbook.correct(p!, a!, input, wm));
    offline('/api/papers/:ulid/attempts/:ulid/step-repairs', (input, wm, [p, a]) => workbook.repairStep(p!, a!, input, wm));
    offline('/api/papers/:ulid(?:/attempts/:ulid)?/takeaways(?:/(open|display|undo))?', (input, _wm, [p, a, action]) =>
      takeaways.mutate(p!, a, (action ?? 'save') as 'save' | 'open' | 'display' | 'undo', input),
    );
    postOne('/api/papers/:ulid/help-exposure', (id, input) => takeaways.recordHintExposure(id, input));
    get('/api/papers/:ulid/attempts/:ulid/takeaways/:item', ([p, a, item]) => takeaways.read(p!, a!, item!));
    get('/api/papers/:ulid/items/:item/inhibition', ([id, item], url) =>
      workbook.preSubmitCue(id!, Number(url.searchParams.get('paperRev')), item!),
    );
    get('/api/papers/:ulid(?:/(print|pre-submit-pitfalls))?', ([id, op]) =>
      op === 'print' ? workbook.sheet(id!) : op ? workbook.preSubmitPitfalls(id!) : workbook.get(id!),
    );
    offline('/api/papers/:ulid/attempts', (input, _wm, [id]) => workbook.submit(id!, input));
    raw('POST', '/api/papers/:ulid/attachments', async (req, res, [id]) => {
      const wm = typeof req.headers['x-deletion-watermark'] === 'string' ? req.headers['x-deletion-watermark'] : undefined;
      const upload = await parseWorkbookAttachmentMultipart(
        await readBody(req, workbookAttachmentFileLimit + 256 * 1024),
        req.headers['content-type'],
        wm,
      );
      const { receipt, watermark } = await workbook.uploadAttachment(id!, { ...upload, bytes: Buffer.from(upload.bytes) });
      res.setHeader('X-Deletion-Watermark', watermark);
      sendJson(res, 201, receipt);
    });
    raw('GET', '/api/papers/:ulid/reading-context', (_req, res, [id], url) =>
      runAbortable(res, s => workbook.readingLabels(id!, url.searchParams, s)),
    );
    abortablePost('/api/papers/:ulid/reading-context', (input, signal, [id]) => workbook.readingContext(id!, input, signal));
    postOne('/api/papers/:ulid/bypass', (id, input) => workbook.bypass(id, input));
    postOne('/api/papers/:ulid/presentation', (id, input) => workbook.recordPresentation(id, input));
    get('/api/review', () => workbook.review());
    get('/api/workspace', () => library.snapshot());
    get('/api/materials/:ulid/reading', ([id], url) => library.reading(id!, url.searchParams.get('purpose') === 'teaching'));
    get('/api/materials/vocab-cues', (_p, url) => library.vocabCue.list((url.searchParams.get('ids') ?? '').split(',').filter(Boolean)));
    get('/api/materials/:ulid/vocab-cue', ([id]) => library.vocabCue.read(id!));
    offline(
      '/api/materials/:ulid/vocab-cue',
      (input, wm, [id]) => library.vocabCue.mark({ ...input, materialId: id, deletionWatermark: wm }),
      201,
    );
    offline('/api/materials', ({ requestId, title, text }, wm) => library.capture({ requestId, title, text }, wm), 201);
    post('/api/goal', ({ requestId, text }) => library.setGoal({ requestId, text }));
    get('/api/classrooms', (_p, url) => {
      const status = url.searchParams.get('status');
      if (status === 'active') return classrooms.listActive();
      const rawLimit = Number(url.searchParams.get('limit'));
      return classrooms.list({ status, limit: Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(100, Math.floor(rawLimit)) : 20 });
    });
    abortablePost('/api/classrooms', (input, signal) => classrooms.start(input, signal), 202);
    get('/api/classrooms/prep/:seg', ([request], url) => classrooms.prepStatus(request!, url.searchParams.get('retryOf')));
    post('/api/classrooms/prep', input => classrooms.prep(input, deps.jobs), 202);
    getOne('/api/classrooms/:ulid', id => classrooms.get(cid(id)));
    getOne('/api/classrooms/:ulid/print', id => classrooms.print(cid(id)));
    postOne('/api/classrooms/:ulid/chat', (id, input) => classrooms.chat(cid(id), input), 202);
    postOne('/api/classrooms/:ulid/handout-patch', (id, input) =>
      classrooms.patchHandout(cid(id), input, { strictQuestionRef: true }),
    );
    abortablePost('/api/classrooms/:ulid/reprepare-handout', (input, signal, [id]) =>
      classrooms.reprepareHandout(cid(id!), input, signal));
    post('/api/classrooms/:ulid/blocks/:seg/displayed', (input, [id, seg]) =>
      classrooms.recordQuestionDisplay(cid(id!), seg!, input));
    post('/api/classrooms/:ulid/blocks/:seg/submit', (input, [id, seg]) => classrooms.submitBlock(cid(id!), seg!, input));
    post('/api/classrooms/:ulid/blocks/:seg/state', (input, [id, seg]) => classrooms.updateBlockState(cid(id!), seg!, input));
    post('/api/classrooms/:ulid/blocks/:seg/distill', (input, [id, seg]) => classrooms.distillBlock(cid(id!), seg!, input, deps.textbook));
    post('/api/classrooms/:ulid/(adjust|advance|skip|finish|archive)', (input, [id, op]) =>
      classrooms.mutate(cid(id!), op as ClassroomOperation, input),
    );
    postOne('/api/sessions/:ulid/artifact-actions', (id, input) => actOnArtifact(db, id, input));
    raw('GET', '/api/calc-artifacts/:ulid', async (_req, res, [id]) => {
      const artifact = await readCalcArtifactById(db, id!);
      if (artifact.buffer)
        return sendPrivateBinary(res, artifact.mediaType, artifact.buffer, {
          'Cache-Control': 'private, immutable',
          'X-Calc-Output-Sha256': artifact.outputSha256,
        });
      res.setHeader('Cache-Control', 'private, immutable');
      res.setHeader('X-Calc-Output-Sha256', artifact.outputSha256);
      sendJson(res, 200, artifact.json ?? {});
    });
  };
}

export function w5RoutePack(
  db: Db,
  deps: {
    readonly pythonHost?: { derive: ExamPacingDeriver };
    readonly hooks?: CommandHooks;
    readonly runCodeSandbox?: CodeSandboxRunner;
  } = {},
): RoutePack {
  const packs = [
    workbookAppealRoutePack(db, deps.hooks, deps.runCodeSandbox ? { runCodeSandbox: deps.runCodeSandbox } : {}),
    examPacingRoutePack(db, deps),
  ];
  return kit => {
    for (const pack of packs) pack(kit);
  };
}
