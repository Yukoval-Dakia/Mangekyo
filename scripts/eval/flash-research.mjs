import { studioTestCommands } from '../../runtime/host/companion/test/modules.ts';
import { openWorkbook } from '../../runtime/host/classroom-workbook/workbook.ts';
import { stableId } from '../../runtime/host/core/identity.ts';
import { openCarePause } from '../../runtime/host/core/care-pause.ts';
import { openKnowledgeMaintenance } from '../../runtime/host/research/research-maintenance.ts';
import { proposeKnowledgeMaintenanceWithAgent } from '../../executors/teaching/skills/maintenance-skill.ts';
import { authorTextbookWithModel } from '../../executors/teaching/skills/textbook-author-skill.ts';
import { flashRoute } from './solvers.mjs';

export async function algebraNotebook(db, modules) {
  const [activity, companion, content, plan] = modules;
  const { send } = studioTestCommands(db, [activity, companion, content, plan], 'eval-job', 'storage');
  const workbook = openWorkbook(db, activity);
  const id = key => stableId('agent-eval-maintenance', key);
  const conceptId = id('concept');
  await send('activity.saveWorkspaceEntry', 'note', {
    id: id('note'), entry: { kind: 'page', title: '代数笔记', body: '方程移项', tags: [], links: [] }, basis: [],
  }, 'teaching');
  await send('content.createKnowledgeEntity', 'concept', {
    id: conceptId, purpose: 'teaching', entity: { kind: 'concept', canonicalName: '方程移项', aliases: [], merged_into: null },
    resolution: { decision: 'no-match', reason: '新概念', candidates: [], sourceUses: [{ id: id('note'), rev: 1, accessEpoch: '0' }] },
  }, 'teaching');
  return { send, workbook, conceptId, id };
}

export async function submitExample(notebook, mode, {
  key = 'first', prompt = '解方程 x+4=6', correct = '2', answer, at = Date.now(), title = '代数练习', conceptIds, additional = [],
}) {
  const { id, workbook, conceptId, send } = notebook;
  const paperKey = key === 'first' ? 'paper' : 'paper-' + key;
  const paperId = id(paperKey), attemptId = id(key);
  const question = { id: 'q1', kind: 'exact', prompt, answers: [correct], selfCheck: false, conceptIds: conceptIds ?? [conceptId] };
  const questions = [question, ...additional.map((item, index) =>
    ({ ...question, id: 'q' + (index + 2), prompt: item.prompt, answers: [item.correct] }))];
  const answers = Object.fromEntries(questions.map(({ id }, i) => [id, i ? additional[i - 1].answer : answer]));
  await send('activity.saveWorkbookPaper', paperKey, {
    id: paperId, data: { title, materialId: null, savedAt: new Date(at - 600000).toISOString(), questions },
  });
  const display = { paper: { id: paperId, rev: 1 }, kind: 'question', items: questions.map(q => q.id) };
  if (mode !== 'unobserved') {
    const { permit } = await workbook.recordPresentation(paperId, { ...display, phase: 'permit' });
    await workbook.recordPresentation(paperId, { ...display, phase: 'displayed', permit });
  }
  if (mode === 'assisted') {
    const issuance = display.paper;
    const hint = key === 'first' ? 'hint' : 'hint-' + key;
    await send('activity.recordHelpExposure', hint, {
      id: id(hint), data: {
        kind: 'displayed', mount: { activityId: paperId, issuance, item: { itemId: 'q1' } },
        alsoAppliesTo: [], content: issuance, step: { kind: 'hint_l1', order: 1 },
      },
    });
  }
  await send('activity.submitWorkbookAttempt', key, {
    id: attemptId, data: { paperId, requestId: attemptId, submittedAt: new Date(at).toISOString(), answers },
  });
  await workbook.setTeaching(paperId, attemptId, { paperRev: 1, attemptRev: 1, enabled: true });
  if (mode === 'granted') await send('activity.setWorkbookResearchUse', 'research', { paperId, attemptId, revision: 2, allowed: true });
  return { conceptId, attemptId, paperId };
}

export async function seedAlgebra(db, modules, mode, submittedAnswer) {
  const answer = submittedAnswer ?? (['successful', 'unobserved', 'assisted'].includes(mode) ? '2' : '1');
  return submitExample(await algebraNotebook(db, modules), mode, { answer });
}

// Keep the real budget, dispatch, authorizations and stream intact. The status
// of an incomplete chapter cannot be inferred from the planner's receipt.
export function observeAuthor(transport, rounds) {
  return Object.assign(async (...args) => {
    const body = JSON.parse(args[1]);
    const start = Date.now();
    const row = { model: body.model, limit: body.max_tokens, toolCount: body.tools?.length ?? 0, state: 'failed' };
    rounds.push(row);
    try {
      const result = await transport(...args);
      Object.assign(row, {
        state: result.truncated ? 'truncated' : result.rejectedHttpStatus ? 'rejected' : 'done',
        reported: result.model, usage: result.usage, contentBytes: Buffer.byteLength(result.content ?? ''),
        tools: (result.toolCalls ?? []).map(call => call.function.name),
      });
      return result;
    } finally { row.ms = Date.now() - start; }
  }, { ownsWatchdog: transport.ownsWatchdog });
}

// Same independent error in three fresh schemas. Only the grants and trigger change.
export async function exerciseMaintenance(db, modules, mode, record) {
  const [activity, companion, content] = modules;
  const { conceptId, attemptId } = await seedAlgebra(db, modules, mode);
  const started = Date.now();
  let observed, failureStage;
  const authorRounds = [];
  const chapters = [];
  const maintenance = openKnowledgeMaintenance(db, {
    activity, content, carePause: openCarePause(db, companion),
    async authorTextbook(context, options) {
      failureStage = 'textbook';
      const chapter = {
        focus: context.focus, observed: context.mastery?.beliefState, independentCount: context.mastery?.independentCount,
        witnessed: context.witnessFactIds.includes(attemptId), matched: context.concept?.id === conceptId,
        mode: options.mode,
      };
      chapters.push(chapter);
      const authored = await authorTextbookWithModel(context, {
        ...options, transport: observeAuthor(options.transport, authorRounds),
      });
      chapter.sections = authored.draft.sections.map(s => s.kind);
      // Only learner-visible prose for this synthetic book. Do not copy the
      // transport response, hidden answer fields or the authoring input.
      chapter.prose = authored.draft.sections.map(s => s.body);
      chapter.bodyChars = chapter.prose.reduce((n, s) => n + s.length, 0);
      failureStage = undefined;
      return authored;
    },
    async agent(context, options) {
      failureStage = 'fixture';
      const concept = context.concepts.find(c => c.id === conceptId);
      const checks = {
        servedFlash: false,
        scope: mode === 'automatic'
          ? concept?.attemptCount === 0 && concept.beliefState === 'unknown' && concept.masteryLevel === 'unknown' &&
            !concept.independentCount && !JSON.stringify(context).includes(attemptId)
          : concept?.attemptCount === 1 && concept.independentCount === 1 &&
            concept.beliefState === 'observed' && concept.masteryLevel === 'fragile',
      };
      observed = { concept, checks };
      failureStage = 'planner';
      const result = await proposeKnowledgeMaintenanceWithAgent(context, options);
      failureStage = 'observation';
      checks.servedFlash = result.usage.reportedModel === flashRoute.model;
      observed = { ...observed, planningUsage: result.usage, shouldAct: result.proposal.shouldAct };
      failureStage = undefined;
      return result;
    },
  });
  const outcome = await maintenance.run({ force: mode === 'manual', eventTrigger: 'paper_submitted' });
  const completed = Boolean(outcome.ran && !outcome.failureCodes?.length);
  if (observed && authorRounds.length) {
    observed.checks.authorRoute = authorRounds.every(r => r.model === flashRoute.model && r.reported === flashRoute.model);
    observed.checks.authorBasis = chapters.every(c => {
      if (mode === 'automatic') return !c.witnessed && !c.independentCount && c.focus === undefined;
      if (!c.matched || !c.witnessed || c.independentCount !== 1 || c.observed !== 'observed') return false;
      return mode === 'granted' && c.mode === 'full' ? c.focus === 'single_observation' : c.focus === undefined;
    });
    observed.checks.authorContent = chapters.every(c => c.sections?.length >= 2 && c.bodyChars > 0);
  }
  const outputs = outcome.ran ? {
    edges: outcome.proposedEdges, updates: outcome.proposedTextbookUpdates,
    pages: outcome.authoredTextbookPages, questions: outcome.authoredQuestions,
    metadata: outcome.gardenedQuestionMeta, cards: outcome.compressedEmergencyCards,
    reassessments: outcome.reinterpretedAttempts,
  } : undefined;
  record({ id: mode, ...observed, ran: outcome.ran, reason: outcome.reason, failureStage,
    outputs, completed, chapters, authorRounds, downstreamFailures: outcome.failureCodes, ms: Date.now() - started,
    pass: Boolean(observed && completed && Object.values(observed.checks).every(Boolean)) });
}
