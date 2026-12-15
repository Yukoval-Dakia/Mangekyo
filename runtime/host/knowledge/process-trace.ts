import {
  canonicalJsonString, createAuthorizedFactReader, factId, isRecord, readAvailable, readFactCommandBirth,
  readLearnerClock, revisionsOnlyChangeGrants, type FactSnapshot, type ReadContext, type ReadTransaction,
} from '@mangekyo/kernel';
import { isExternalSourceTransientError, readFactsWithRevs } from '@mangekyo/kernel/host-api';
import {
  critiqueRevisionPairs, isProcessTracePurposeAllowed, normalizeProcessTraceAsset, processTraceRef, PROCESS_TRACE_ANCHOR_TAG,
  projectProcessTracePreSubmitChecks, type CodeTraceFrameRef, type ProcessTraceRef, type StrokeHotspotRef,
} from '@mangekyo/module-activity/views/process-trace-asset';
import { readItemConceptLinks } from '@mangekyo/module-activity/views/workbook-evidence-reader';
import {
  workbookAttemptType, workbookPaper, workbookPaperType, type WorkbookQuestion,
} from '@mangekyo/module-activity/views/workbook-values';
import {
  parseWorkbookAttachmentSource, readWorkbookQuestionAttachments,
} from '@mangekyo/module-activity/views/workbook-attachments';
import { isPracticeWorkbookTx } from '@mangekyo/module-activity/views/workbook-operations';
import { readPaperProcessRun } from '@mangekyo/module-capture/views/paper-answers';
import { captureSourceType } from '@mangekyo/module-capture/views/source';
import { parseCodeTestSuiteRule } from '@mangekyo/module-content/views/code-sandbox-contract';
import { openKnowledgeName } from '@mangekyo/module-content/views/knowledge-entity';
import { declarePreferenceCommand, learnerPreferenceType } from '@mangekyo/module-learner/views/understanding';
import { readWorkbookAppealGrade } from '@mangekyo/module-learner/views/workbook-appeal-grade';
import { RequestError, stableId, storageRead, teachingRead } from '../core/identity.ts';
import { isAssessmentReadFailure, readSavedWorkbookAssessment } from '../core/workbook-assessment-read.ts';
import { openFactWith } from './claim-evidence.ts';
import { listMemoryHolds } from './memory-holds.ts';
import { openKnowledgeEdge, openWorkbookQuestionSources, verifyPaperSources, type WorkspaceSourceRecipient } from './source-read.ts';
import { parseStudioProject, studioProjectId, studioProjectType } from '@mangekyo/module-content/views/critique-project';

const teaching = 'teaching';
const audience = (maySend: WorkspaceSourceRecipient) => ({ recipient: 'workspace' as const, purpose: teaching, maySend });
const label = '提交前回看我标记的过程卡点。';

function allowed(held: ReadonlySet<string>, send: WorkspaceSourceRecipient, seen?: Set<string>): WorkspaceSourceRecipient {
  return fact => {
    const value = isRecord(fact.value) ? fact.value : {};
    const flags = [value.privacyPreset, value.purposePreset, value.d06Tier, value.privacy, value.purpose].flat();
    if (held.has(fact.ref.id) || !send(fact) || !isProcessTracePurposeAllowed(fact.purpose)
      || !isProcessTracePurposeAllowed([teaching, ...flags.filter(v => typeof v === 'string')])
      || value.turnOnly || value.expiresAt || (value.purposePreset != null && value.purposePreset !== 'learning')) return false;
    seen?.add(fact.ref.id);
    return true;
  };
}

// A pinned snapshot reports the revision's grant. Check the current grant independently, including mixed D06 flags.
async function currentGrants(tx: ReadTransaction, seen: Set<string>) {
  if (!seen.size) return true;
  const facts = await readFactsWithRevs(tx, { ids: [...seen], purpose: teaching });
  return facts.length === seen.size && facts.every(f => isProcessTracePurposeAllowed(f.purpose));
}

async function concepts(tx: ReadTransaction, question: WorkbookQuestion, maySend: WorkspaceSourceRecipient) {
  const links = await readItemConceptLinks(tx, question.sourceQuestionRef, await readLearnerClock(tx),
    id => openKnowledgeEdge(tx, id, audience(maySend)));
  const ids = new Set(links.map(link => link.conceptId));
  const read = createAuthorizedFactReader(tx, teaching, maySend);
  for (const id of question.conceptIds ?? []) {
    const concept = await openFactWith(read, id);
    if (concept && ['content.asset', 'activity.workspaceEntry'].includes(concept.type)
      && isRecord(concept.value) && concept.value.kind === 'concept') ids.add(id);
  }
  return [...ids].sort();
}

async function codeTrace(tx: ReadTransaction, source: FactSnapshot, ref: CodeTraceFrameRef, maySend: WorkspaceSourceRecipient) {
  if (source.type !== workbookAttemptType) return;
  const basis: string[] = [];
  const track = (f: FactSnapshot) => { basis.push(`${f.ref.id}:${f.ref.rev}:${f.accessEpoch}`); };
  const opened = await openWorkbookQuestionSources(tx, source, { maySend, track });
  if (!opened) return;
  const { paper, paperId } = opened.attempt;
  const release = paper.assessmentRelease;
  const question = paper.questions.find(q => q.id === ref.itemId);
  if (!release || question?.kind !== 'bank' || await isPracticeWorkbookTx(tx, factId(paperId))) return;
  const read = createAuthorizedFactReader(tx, teaching, maySend);
  const current = await openFactWith(read, factId(paperId));
  for (const [item, attachments] of Object.entries(opened.attempt.questionAttachments ?? {})) {
    const checked = await readWorkbookQuestionAttachments(async id => {
      const file = await openFactWith(read, id);
      if (!file || parseWorkbookAttachmentSource(file, paperId, item)?.scope !== 'inherit') return null;
      track(file);
      return file;
    }, opened.attempt, item);
    if (checked.length !== attachments.length) return;
  }
  if (current?.type !== workbookPaperType || await readWorkbookAppealGrade(storageRead(tx), paperId, source.ref, ref.itemId)) return;
  track(current);
  // The original release can predate the teaching grant. The full frozen paper and all sources were checked above.
  const formal = await readSavedWorkbookAssessment(tx, release.releaseRef, source, current).catch(error => {
    if (!isAssessmentReadFailure(error)) throw error;
    return undefined;
  });
  if (!formal?.result || !formal.derivationId) return;
  const outcome = formal.result.outcomes.find(o => o.itemId === ref.itemId && 'sandboxResult' in o && o.sandboxResult);
  const result = outcome && 'sandboxResult' in outcome ? outcome.sandboxResult : undefined;
  if (!isRecord(result) || result.executorKind !== 'isolated-code-sandbox' || result.verdict !== 'failed'
    || result.minimalFailingCaseId !== ref.caseId || result.breakpointLine !== ref.line || !Array.isArray(result.traceFrames)) return;
  const criterion = release.items.find(i => i.itemId === ref.itemId)?.criteria.find(c => c.criterionId === outcome?.criterionId);
  if (criterion?.evaluator.id !== 'code-test-suite') return;
  const test = parseCodeTestSuiteRule(criterion).cases.find(c => c.caseId === ref.caseId);
  if (!test || test.hidden || !Array.isArray(result.caseOutcomes)
    || !result.caseOutcomes.some(c => isRecord(c) && c.caseId === ref.caseId && c.hidden === false && c.passed === false)) return;
  const frames = result.traceFrames.filter(f => isRecord(f) && f.caseId === ref.caseId);
  const frame = frames[ref.index], previous = frames[ref.index - 1];
  if (!isRecord(frame) || !isRecord(frame.variables) || frames.findIndex(f => f.line === ref.line) !== ref.index) return;
  const prior = isRecord(previous?.variables) ? previous.variables : {};
  const changedVars = Object.fromEntries(Object.entries(frame.variables)
    .filter(([name, value]) => JSON.stringify(prior[name]) !== JSON.stringify(value))
    .map(([name, value]) => [name, JSON.stringify(value)]));
  const asset = normalizeProcessTraceAsset({ ref, changedVars, minimalInput: test.input }, source.purpose);
  return asset && { ...asset, basis: [...basis, formal.derivationId], conceptIds: await concepts(tx, question, maySend), paperId };
}

async function strokeTrace(
  tx: ReadTransaction, source: FactSnapshot, ref: StrokeHotspotRef, maySend: WorkspaceSourceRecipient, paperRead: ReadContext,
) {
  if (source.type !== captureSourceType) return;
  // Run and issuance are storage-only routing metadata. Reopen the returned original and the printed source for teaching.
  const run = await readAvailable(() => readPaperProcessRun(paperRead, {
    runId: factId(ref.runId), issuanceId: factId(ref.issuanceId),
  })).catch(error => {
    if (isExternalSourceTransientError(error)) throw new RequestError(503, '暂时无法核对纸面依据，请稍后重试。');
    if (error instanceof RequestError && error.status >= 500) throw error;
    if (error instanceof Error && !('code' in error)) return undefined;
    throw error;
  });
  if (!run) return;
  const page = run.pages.find(p => p.sourceId === source.ref.id && p.sourceRev === ref.rev);
  const hotspot = page?.strokeHotspots?.[ref.index];
  if (!page || !hotspot?.bbox || !hotspot.itemId || page.process.state !== 'ready') return;
  const issued = await openFactWith(createAuthorizedFactReader(tx, teaching, maySend), run.issuingSource.id);
  if (!issued || !await revisionsOnlyChangeGrants(tx, issued.ref.id, run.issuingSource.rev, issued.ref.rev)) return;
  if (issued.type === workbookPaperType && await isPracticeWorkbookTx(tx, issued.ref.id)) return;
  const paper = issued.type === workbookPaperType ? workbookPaper(issued.value) : undefined;
  const question = paper?.questions.find(q => q.id === hotspot.itemId);
  if (paper && (!question || !await verifyPaperSources(tx, paper, audience(maySend), hotspot.itemId))) return;
  const asset = normalizeProcessTraceAsset({
    ref, page: page.process.page, slotId: hotspot.slotId, action: hotspot.kind, bbox: hotspot.bbox,
    durationMs: hotspot.durationMs, count: hotspot.count,
  }, source.purpose);
  return asset && { ...asset, basis: [issued.ref, issued.accessEpoch], conceptIds: question ? await concepts(tx, question, maySend) : [] };
}

async function reopen(tx: ReadTransaction, ref: ProcessTraceRef, maySend: WorkspaceSourceRecipient, paperRead: ReadContext) {
  if (ref.kind === 'critique_revision_pair') {
    const source = await openFactWith(createAuthorizedFactReader(tx, teaching, maySend), studioProjectId(ref.id));
    if (source?.type !== studioProjectType) return;
    const project = parseStudioProject(source.value);
    if (project.id !== ref.id) return;
    const pair = critiqueRevisionPairs(project, ref.rev).find(p => p.ref.noteId === ref.noteId);
    if (!pair) return;
    const linked = await openKnowledgeName(teachingRead(tx), 'concept', project.title);
    const conceptIds = linked && maySend(linked.snapshot) ? [linked.snapshot.ref.id] : [];
    const drafts = project.drafts.slice(ref.rev - 2, ref.rev);
    return { summary: pair.summary, conceptIds, basis: [ref, project.createdAt, ...drafts.map(d => d.createdAt)] };
  }
  const source = await openFactWith(createAuthorizedFactReader(tx, teaching, maySend), factId(ref.id));
  if (!source || source.ref.rev !== ref.rev) return;
  const result = ref.kind === 'code_trace_frame'
    ? await codeTrace(tx, source, ref, maySend) : await strokeTrace(tx, source, ref, maySend, paperRead);
  return result && { ...result, epoch: source.accessEpoch };
}

export async function resolveProcessTrace(tx: ReadTransaction, raw: unknown, send: WorkspaceSourceRecipient = () => true,
  held?: ReadonlySet<string>, paperRead: ReadContext = storageRead(tx)) {
  const ref = processTraceRef(raw);
  if (!ref) return;
  const holds = held ?? await listMemoryHolds(tx);
  if (holds.has(ref.id)) return;
  const seen = new Set<string>();
  const evidence = await readAvailable(() => reopen(tx, ref, allowed(holds, send, seen), paperRead));
  if (!evidence || !await currentGrants(tx, seen)) return;
  const { conceptIds: _conceptIds, ...integrity } = evidence;
  const context = stableId(PROCESS_TRACE_ANCHOR_TAG, canonicalJsonString({ ref, evidence: integrity }));
  const data = { text: label, tags: [PROCESS_TRACE_ANCHOR_TAG, ref.kind], scope: { activity: PROCESS_TRACE_ANCHOR_TAG, context } };
  return { ref, data, evidence };
}

export async function readProcessTraces(
  tx: ReadTransaction, send: WorkspaceSourceRecipient = () => true, codeOnly = false, paperRead?: ReadContext,
) {
  const rows = await readFactsWithRevs(tx, {
    types: [learnerPreferenceType], jsonField: ['text', label], purpose: teaching, order: 'created_desc',
  });
  const assets: NonNullable<Awaited<ReturnType<typeof reopen>>>[] = [];
  if (!rows.length) return assets;
  const held = await listMemoryHolds(tx);
  const read = createAuthorizedFactReader(tx, teaching, allowed(held, send));
  for (const row of rows) {
    if (row.currentRev !== 1 || !isProcessTracePurposeAllowed(row.purpose)
      || !isRecord(row.data) || !Array.isArray(row.data.tags)
      || !row.data.tags.includes(PROCESS_TRACE_ANCHOR_TAG) || (codeOnly && !row.data.tags.includes('code_trace_frame'))) continue;
    const fact = await openFactWith(read, row.id);
    if (!fact) continue;
    const birth = await readFactCommandBirth(tx, row.id, { rev: 1, commandTypes: [declarePreferenceCommand], author: 'learner' });
    const envelope = birth?.commandInput as { input?: { processTrace?: unknown } } | undefined;
    const asset = await resolveProcessTrace(tx, envelope?.input?.processTrace, send, held, paperRead);
    if (asset && canonicalJsonString(asset.data) === canonicalJsonString(fact.value)) assets.push(asset.evidence);
  }
  return assets;
}

export async function tracePitfalls(tx: ReadTransaction, target: FactSnapshot, send: WorkspaceSourceRecipient) {
  if (!isRecord(target.value) || !target.value.assessmentRelease || target.value.examMode || target.value.sealedPractice) return [];
  if (await isPracticeWorkbookTx(tx, target.ref.id)) return [];
  const paper = workbookPaper(target.value);
  const code = new Set(paper.assessmentRelease?.items.filter(i => i.criteria.some(c => c.evaluator.id === 'code-test-suite'))
    .map(i => i.itemId));
  if (!code.size) return [];
  const seen = new Set<string>();
  const maySend = allowed(await listMemoryHolds(tx), send, seen);
  if (!maySend(target)) return [];
  const origins = await readProcessTraces(tx, send, true);
  const ids = new Set(origins.flatMap(o => 'paperId' in o && o.paperId !== target.ref.id ? o.conceptIds : []));
  if (!ids.size || !await verifyPaperSources(tx, paper, audience(maySend))) return [];
  const items = [];
  for (const [index, q] of paper.questions.entries()) {
    if (q.kind === 'bank' && code.has(q.id))
      items.push({ itemId: q.id, number: index + 1, conceptIds: await concepts(tx, q, maySend) });
  }
  return await currentGrants(tx, seen) ? projectProcessTracePreSubmitChecks(items, ids) : [];
}
