import type { PythonDeriverHost } from '../../../executors/python-deriver/host.ts';
import { factId, isFactUnavailable, readLearnerClock, snapshotFactReaders, type Db, type FactId } from '../../../kernel/src/host-api.ts';
import { readConceptAttemptEvidence } from '../../../modules/activity/concept-evidence.ts';
import { buildNodePracticeInput, collectRedPenQuestionIds, mapQuickPaperDraft, type NodePracticeQuestion } from '../../../modules/activity/node-practice-candidates.ts';
import { workspaceEntry } from '../../../modules/activity/workspace-values.ts';
import { applyAssetQuestionSolutions, parseAsset, questionPrompt, questionSolutionFields, resolveQuestionSharedMaterials } from '../../../modules/content/views/asset-contract.ts';
import { readAuthorizedKnowledgeGraph } from '../../../modules/content/views/knowledge-graph-overview.ts';
import { projectBatchConceptMastery } from '../../../modules/learner/knowledge-mastery.ts';
import { buildSelectionEvidenceSlice, buildUnifiedExposureLocks, finalizeQuestionSelection, recallSelectionCandidates, type QuestionSelectionPlan } from '../../../modules/learner/views/question-selection.ts';
import { finalizeNodePracticeSelection, nodePracticeRequest, quickPaperReceipt, readNodeQuickPaperReplay, selectQuestionsForConceptNode } from '../../../modules/plan/views/node-practice.ts';
import { createExternalSourceReader, intakeIdFor, loadAuthorizedRecordFlowSnapshot, openStudioEndpointHost, RequestError, stableId, storageRead } from '../core/index.ts';
import { loadExposedQuestionIds, selectionEvidenceRows } from '../knowledge/iqdb.ts';
import { createKnowledgeGraphAccess } from '../knowledge/knowledge-graph.ts';
import { openFact, parseUlid } from './shared.ts';
import type { openWorkbook } from './workbook.ts';

export async function issueGraphQuickPaperResponse(
  db: Db, workbook: ReturnType<typeof openWorkbook>, nodeIdValue: string, input: Record<string, unknown>, pythonHost?: PythonDeriverHost,
) {
  const nodeId = parseUlid(nodeIdValue, '知识点标识无效。');
  const request = nodePracticeRequest(input, nodeId, stableId);
  if ('error' in request) throw new RequestError(400, request.error);
  const { canonicalId, paperIds, count, durationMinutes } = request;
  const prepared = await openStudioEndpointHost(db).readGuarded(async (tx, check) => {
    const read = snapshotFactReaders(tx)('storage', () => true);
    const gated = createExternalSourceReader(tx, { purpose: 'storage', check, remoteOnly: true, base: read });
    const graph = await readAuthorizedKnowledgeGraph(tx, createKnowledgeGraphAccess(tx, gated, 'storage', check, read.preloadFollowing));
    if (!graph.nodes.some(node => node.id === nodeId)) throw new RequestError(404, '找不到这个知识点。');
    const links = graph.questionConceptLinks.filter(l => l.conceptId === nodeId || graph.edges.some(e => e.kind === 'prereq_of' && e.toId === nodeId && e.fromId === l.conceptId));
    const replay = await readNodeQuickPaperReplay(paperIds, links, id => workbook.readPaperSnapshot(tx, factId(id))
      .then(snapshot => snapshot.paper, error => (error instanceof RequestError && error.status === 404 ? null : Promise.reject(error))));
    if (replay?.conflict) throw new RequestError(409, '原组题依据已撤回。');
    if (replay?.body) return { kind: 'replay' as const, body: replay.body };
    const questions: NodePracticeQuestion[] = [];
    const materialIds = new Set<FactId>();
    const solutions = new Map<FactId, ReturnType<typeof questionSolutionFields>>();
    for (const link of links) {
      const opened = await openFact(gated, link.questionId);
      if (opened?.type === 'content.asset') {
        const asset = parseAsset(opened.value);
        for (const source of asset.basis ?? []) if (source.type === 'activity.textMaterial') materialIds.add(source.id);
        if (asset.kind === 'question' && questionPrompt(asset).trim()) {
          const sharedMaterials = await resolveQuestionSharedMaterials(gated, asset);
          if (sharedMaterials.length !== asset.blocks.filter(block => block.body.kind === 'sharedMaterial').length) continue;
          solutions.set(opened.ref.id, questionSolutionFields(asset));
          questions.push({ id: opened.ref.id, rev: opened.ref.rev, kind: 'content.asset', prompt: questionPrompt(asset), ...(sharedMaterials.length ? { sharedMaterials } : {}) });
        }
      } else if (opened?.type === 'activity.workspaceEntry') {
        const value = workspaceEntry(opened.value);
        if (value.kind === 'question' && value.body.trim()) {
          questions.push({ id: opened.ref.id, rev: opened.ref.rev, kind: 'activity.workspaceEntry', prompt: value.body, ...(value.answer !== undefined ? { answer: value.answer } : {}), ...(value.rubric !== undefined ? { rubric: value.rubric } : {}) });
        }
      }
    }
    const redPenIds = await collectRedPenQuestionIds((await Promise.all([...materialIds].map(id => openFact(gated, intakeIdFor(id))))).map(d => d?.value));
    for (const [i, q] of questions.entries()) if (redPenIds.has(q.id)) questions[i] = { ...q, isRedPenError: true };
    const evidence = await readConceptAttemptEvidence(tx, { ...storageRead(tx), fact: gated.fact }, links, isFactUnavailable);
    const asOf = new Date().toISOString();
    const mastery = projectBatchConceptMastery({ asOf, conceptIds: graph.nodes.map(i => i.id), attempts: evidence.attempts, forecasts: [], incompleteConceptIds: evidence.incompleteConceptIds, activeMisconceptionConceptIds: new Set() });
    const legacyInput = buildNodePracticeInput({ graph, nodeId, masteryByConcept: mastery, attempts: evidence.attempts, readableQuestions: questions, ...(count !== undefined ? { count } : {}) });
    const selection = selectQuestionsForConceptNode(legacyInput);
    const { snap } = await loadAuthorizedRecordFlowSnapshot(tx, { purpose: 'storage' });
    const candidates = recallSelectionCandidates({ conceptIds: [nodeId] }, {
      snap, questions: questions.map(q => ({ id: q.id, rev: q.rev, title: q.prompt.slice(0, 80), prompt: q.prompt, conceptIds: links.filter(link => link.questionId === q.id).map(link => link.conceptId) })),
    });
    const exposureLocks = buildUnifiedExposureLocks({ snap, exposedQuestionIds: await loadExposedQuestionIds(tx) });
    const evidenceRows = selectionEvidenceRows(evidence.attempts, snap);
    const { slice } = buildSelectionEvidenceSlice({
      clockWatermark: String(await readLearnerClock(tx)), asOfAt: asOf, events: evidenceRows.events, omissions: evidenceRows.omissions,
      exposureLocks, candidates, snap, ...(durationMinutes !== undefined ? { budgetMin: durationMinutes } : {}),
    });
    const selectionInput = { snap, candidates, exposureLocks, slice };
    return selection.kind === 'empty' ? { ...selection, selectionInput } : { kind: 'ready' as const, selection, selectionInput, questions, solutions, legacyInput };
  });
  if (prepared.kind === 'replay') return { status: 201, body: prepared.body };
  const selectionPlan: QuestionSelectionPlan | undefined = pythonHost ? finalizeQuestionSelection({
    request: { conceptIds: [nodeId], ...(durationMinutes !== undefined ? { durationMinutes } : {}) },
    candidates: prepared.selectionInput.candidates, exposureLocks: prepared.selectionInput.exposureLocks,
    infoGain: { kind: 'unavailable', reason: 'information-gain deriver retired' }, snap: prepared.selectionInput.snap, ...(count !== undefined ? { maxSelected: count } : {}),
  }) : undefined;
  const planField = selectionPlan ? { selectionPlan } : {};
  if (prepared.kind !== 'ready') return { status: 200, body: { kind: 'empty', suggestedAction: prepared.suggestedAction, reason: prepared.reason, ...planField } };
  const selection = finalizeNodePracticeSelection({
    practice: prepared.legacyInput, initial: prepared.selection, selectionPlan, lockIds: prepared.selectionInput.exposureLocks.lockIds,
    fillEarlierSiblings: durationMinutes === undefined, redPenRefs: prepared.questions.filter(q => q.isRedPenError).map(q => q.id),
  });
  const rawDraft = mapQuickPaperDraft({ title: selection.title, questionRefs: selection.questionRefs.map(factId) }, prepared.questions);
  const draft = rawDraft && applyAssetQuestionSolutions(rawDraft, prepared.solutions);
  if (!draft) return { status: 200, body: { kind: 'empty', suggestedAction: 'start_classroom', reason: selection.reason, ...planField } };
  const paper = await workbook.save({ requestId: canonicalId, ...draft, materialId: null });
  return { status: 201, body: { ...quickPaperReceipt(paper.id, selection.title, draft.questions.length), reason: selection.reason, basis: selection.basis, ...planField } };
}
