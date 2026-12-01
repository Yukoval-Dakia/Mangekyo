import { factId, isFactUnavailable, readAvailable, readLearnerClock, snapshotFactReaders,
  type Db, type FactId } from '../../kernel/src/host-api.ts';
import { readConceptAttemptEvidence } from '../../modules/activity/concept-evidence.ts';
import { buildNodePracticeInput, collectRedPenQuestionIds, mapQuickPaperDraft, type NodePracticeQuestion } from '../../modules/activity/node-practice-candidates.ts';
import { workspaceEntry } from '../../modules/activity/workspace-values.ts';
import { applyAssetQuestionSolutions, parseAsset, questionPrompt, questionSolutionFields, resolveQuestionSharedMaterials } from '../../modules/content/asset.ts';
import { readAuthorizedKnowledgeGraph } from '../../modules/content/knowledge-graph-overview.ts';
import { projectBatchConceptMastery } from '../../modules/learner/knowledge-mastery.ts';
import { buildSelectionEvidenceSlice, buildUnifiedExposureLocks, finalizeQuestionSelection, recallSelectionCandidates,
  type QuestionSelectionPlan } from '../../modules/learner/question-selection.ts';
import { finalizeNodePracticeSelection, nodePracticeRequest, quickPaperReceipt, readNodeQuickPaperReplay, selectQuestionsForConceptNode } from '../../modules/plan/node-practice.ts';
import type { PythonDeriverHost } from '../../executors/python-deriver/host.ts';
import { openStudioEndpointHost } from './endpoint-kit.ts';
import { stableId, storageRead } from './identity.ts';
import { intakeIdFor } from './intake-lifecycle.ts';
import { createKnowledgeGraphAccess } from './knowledge-graph.ts';
import { createNotionReader } from './notion.ts';
import { loadAuthorizedRecordFlowSnapshot } from './record-flow.ts';
import { loadExposedQuestionIds, selectionEvidenceRows } from './iqdb.ts';
import { RequestError } from './sessions.ts';
import type { openWorkbook } from './workbook.ts';
export async function issueGraphQuickPaperResponse(
  db: Db, workbook: ReturnType<typeof openWorkbook>, nodeIdValue: string, input: Record<string, unknown>, pythonHost?: PythonDeriverHost,
) {
  let nodeId: FactId;
  try { nodeId = factId(nodeIdValue); } catch { throw new RequestError(400, '知识点标识无效。'); }
  const request = nodePracticeRequest(input, nodeId, stableId);
  if ('error' in request) throw new RequestError(400, request.error);
  const { canonicalId, paperIds, count, durationMinutes } = request;
  const prepared = await openStudioEndpointHost(db).readNotion(async (tx, check) => {
    const read = snapshotFactReaders(tx)('storage', () => true);
    const gated = createNotionReader(tx, { purpose: 'storage', check, remoteOnly: true, base: read });
    const graph = await readAuthorizedKnowledgeGraph(tx, createKnowledgeGraphAccess(tx, gated, 'storage', check, read.preloadFollowing));
    if (!graph.nodes.some(node => node.id === nodeId)) throw new RequestError(404, '找不到这个知识点。');
    const links = graph.questionConceptLinks.filter(l => l.conceptId === nodeId || graph.edges.some(e => e.kind === 'prereq_of' && e.toId === nodeId && e.fromId === l.conceptId));
    const replay = await readNodeQuickPaperReplay(paperIds, links, id => workbook.readPaperSnapshot(tx, factId(id))
      .then(snapshot => snapshot.paper, error => error instanceof RequestError && error.status === 404 ? null : Promise.reject(error)));
    if (replay?.conflict) throw new RequestError(409, '原组题依据已撤回。');
    if (replay?.body) return { kind: 'replay' as const, body: replay.body };
    const questions: NodePracticeQuestion[] = [], materialIds = new Set<FactId>(), solutions = new Map<FactId, ReturnType<typeof questionSolutionFields>>();
    for (const link of links) {
      const opened = await readAvailable(() => gated.fact(link.questionId, { mode: 'following' }));
      if (!opened) continue;
      if (opened.type === 'content.asset') {
        const asset = parseAsset(opened.value);
        asset.basis?.forEach(source => { if (source.type === 'activity.textMaterial') materialIds.add(source.id); });
        if (asset.kind === 'question' && questionPrompt(asset).trim()) {
          const sharedMaterials = await resolveQuestionSharedMaterials(gated, asset);
          if (sharedMaterials.length !== asset.blocks.filter(block => block.body.kind === 'sharedMaterial').length) continue;
          solutions.set(opened.ref.id, questionSolutionFields(asset));
          questions.push({ id: opened.ref.id, rev: opened.ref.rev, kind: 'content.asset', prompt: questionPrompt(asset), ...(sharedMaterials.length ? { sharedMaterials } : {}) });
        }
      } else if (opened.type === 'activity.workspaceEntry') {
        const value = workspaceEntry(opened.value);
        if (value.kind === 'question' && value.body.trim()) questions.push({ id: opened.ref.id, rev: opened.ref.rev, kind: 'activity.workspaceEntry', prompt: value.body,
          ...(value.answer === undefined ? {} : { answer: value.answer }), ...(value.rubric === undefined ? {} : { rubric: value.rubric }) });
      }
    }
    const redPenQuestionIds = await collectRedPenQuestionIds((await Promise.all([...materialIds].map(id =>
      readAvailable(() => gated.fact(intakeIdFor(id), { mode: 'following' }))))).map(d => d?.value));
    questions.forEach((q, i) => { if (redPenQuestionIds.has(q.id)) questions[i] = { ...q, isRedPenError: true }; });
    const evidence = await readConceptAttemptEvidence(tx, { ...storageRead(tx), fact: gated.fact }, links, isFactUnavailable);
    const mastery = projectBatchConceptMastery({ asOf: new Date().toISOString(), conceptIds: graph.nodes.map(i => i.id), attempts: evidence.attempts, forecasts: [], incompleteConceptIds: evidence.incompleteConceptIds, activeMisconceptionConceptIds: new Set() });
    const legacyInput = buildNodePracticeInput({ graph, nodeId, masteryByConcept: mastery, attempts: evidence.attempts,
      readableQuestions: questions, ...(count === undefined ? {} : { count }) });
    const selection = selectQuestionsForConceptNode(legacyInput);
    const { snap } = await loadAuthorizedRecordFlowSnapshot(tx, { purpose: 'storage' });
    const candidates = recallSelectionCandidates({ conceptIds: [nodeId] }, { snap, questions: questions.map(q => ({ id: q.id, rev: q.rev,
      title: q.prompt.slice(0, 80), prompt: q.prompt, conceptIds: links.filter(link => link.questionId === q.id).map(link => link.conceptId) })) });
    const exposureLocks = buildUnifiedExposureLocks({ snap, exposedQuestionIds: await loadExposedQuestionIds(tx) });
    const evidenceRows = selectionEvidenceRows(evidence.attempts, snap);
    const slice = buildSelectionEvidenceSlice({ clockWatermark: String(await readLearnerClock(tx)),
      asOfAt: new Date().toISOString(), events: evidenceRows.events, omissions: evidenceRows.omissions, exposureLocks, candidates, snap,
      ...(durationMinutes === undefined ? {} : { budgetMin: durationMinutes }) });
    const selectionInput = { snap, candidates, exposureLocks, slice: slice.slice };
    return selection.kind === 'empty' ? { ...selection, selectionInput }
      : { kind: 'ready' as const, selection, selectionInput, questions, solutions, legacyInput };
  });
  if (prepared.kind === 'replay') return { status: 201, body: prepared.body };
  let selectionPlan: QuestionSelectionPlan | undefined;
  if (pythonHost) {
    const derived = await pythonHost.derive('plan/information-gain@2', prepared.selectionInput.slice);
    const infoGain = derived?.kind === 'ok' && derived.outcome.kind === 'value'
      ? derived.outcome.value as Parameters<typeof finalizeQuestionSelection>[0]['infoGain']
      : { kind: 'unavailable' as const, reason: derived?.kind === 'failed' ? derived.reason
          : derived?.outcome.kind === 'unknown' ? derived.outcome.reason : '未配置信息增益推导器。' };
    selectionPlan = finalizeQuestionSelection({ request: { conceptIds: [nodeId], ...(durationMinutes === undefined ? {} : { durationMinutes }) },
      candidates: prepared.selectionInput.candidates, exposureLocks: prepared.selectionInput.exposureLocks,
      infoGain, snap: prepared.selectionInput.snap, ...(count === undefined ? {} : { maxSelected: count }) });
  }
  if (prepared.kind !== 'ready') return { status: 200, body: { kind: 'empty', suggestedAction: prepared.suggestedAction,
    reason: prepared.reason, ...(selectionPlan ? { selectionPlan } : {}) } };
  const selection = finalizeNodePracticeSelection({
    practice: prepared.legacyInput, initial: prepared.selection, selectionPlan,
    lockIds: prepared.selectionInput.exposureLocks.lockIds, fillEarlierSiblings: durationMinutes === undefined,
    redPenRefs: prepared.questions.filter(question => question.isRedPenError).map(question => question.id),
  });
  const rawDraft = mapQuickPaperDraft({ title: selection.title, questionRefs: selection.questionRefs.map(factId) }, prepared.questions);
  const draft = rawDraft && applyAssetQuestionSolutions(rawDraft, prepared.solutions);
  if (!draft) return { status: 200, body: { kind: 'empty', suggestedAction: 'start_classroom',
    reason: selection.reason, ...(selectionPlan ? { selectionPlan } : {}) } };
  const paper = await workbook.save({ requestId: canonicalId, ...draft, materialId: null });
  return { status: 201, body: { ...quickPaperReceipt(paper.id, selection.title, draft.questions.length),
    reason: selection.reason, basis: selection.basis,
    ...(selectionPlan ? { selectionPlan } : {}) } };
}
