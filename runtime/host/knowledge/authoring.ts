import { validateBankItem } from '@mangekyo/module-activity/views/question-assessment';
import { isFactUnavailable, type FactSnapshot, type JsonObject, type ReadTransaction } from '@mangekyo/kernel/host-api';
import { hasNonEmptyPromptBody, isSelfContainedPrompt } from '@mangekyo/teaching/skills/question-author-skill';
import type { AuthoringBasisInput, ConceptAuthoringContext } from '@mangekyo/module-learner/views/authoring-basis';
import { buildAuthoredQuestionDrafts } from '@mangekyo/module-content/views/question-authoring';
import { buildAuthoredTextbookDraft, buildCompanionTextbookRevisionDraft } from '@mangekyo/module-content/views/textbook-authoring';
import { buildWorkspaceQuestionDraft } from '@mangekyo/module-content/views/workspace-slice';
import { purpose, RequestError } from '../core/identity.ts';
import { openModelRead, reopenModelFact } from '../core/outbound-read.ts';
import { openWorkbookQuestionSources, type WorkspaceSourceRecipient } from './source-read.ts';

export const saveQuestionCommand = 'content.saveQuestion';
export const proposeQuestionMetaCommand = 'content.proposeQuestionMeta';
const edgeCommand = (key: string, input: JsonObject) => ({ key, type: 'content.createKnowledgeEdge' as const, input });

export async function checkIqdbAuthoringTarget(
  tx: ReadTransaction,
  input: AuthoringBasisInput,
  context: ConceptAuthoringContext,
  snapshots: ReadonlyMap<string, FactSnapshot>,
  maySend: WorkspaceSourceRecipient,
) {
  const { conceptId, subject, attemptId, mistakeItemId } = input;
  if (!conceptId && !subject && !mistakeItemId) return undefined;
  const unavailable = () => new RequestError(
    404, '所选概念或错题当前不能用于出题，请核对原卷、作答及来源的教学授权。', 'no_sufficient_basis',
  );
  const concepts = conceptId ? [conceptId] : subject ? context.conceptIds : [];
  if (concepts.some(id => !context.conceptIds.includes(id)) || (subject && !concepts.length)) throw unavailable();
  const mistake = mistakeItemId && context.mistakes.find(m => m.attemptId === attemptId && m.itemId === mistakeItemId);
  if (mistakeItemId && !mistake) throw unavailable();
  const ids = [...concepts, ...(attemptId && mistakeItemId ? [attemptId] : [])];
  if (mistake && mistake.questionId) ids.push(mistake.questionId);
  const selected = ids.map(id => snapshots.get(id));
  if (!selected.every(fact => fact !== undefined)) throw unavailable();
  const submission = attemptId ? snapshots.get(attemptId) : undefined;

  const authorize = async (inner: ReadTransaction) => {
    try {
      const { read, maySend: permitted } = await openModelRead(inner, purpose, maySend);
      for (const fact of selected) await reopenModelFact(read, fact);
      if (mistakeItemId) {
        const opened = submission && await openWorkbookQuestionSources(
          inner, submission, { purpose, maySend: permitted, track: () => {} }, mistakeItemId,
        );
        if (!opened?.attempt.paper.questions.some(question => question.id === mistakeItemId)) throw unavailable();
      }
    } catch (error) {
      if (!isFactUnavailable(error)) throw error;
      throw unavailable();
    }
  };
  await authorize(tx);
  return authorize;
}

export function buildWorkspaceQuestionCommands(...args: Parameters<typeof buildWorkspaceQuestionDraft>) {
  const { question, meta } = buildWorkspaceQuestionDraft(...args);
  const commands = [];
  if (question) commands.push({ key: 'question', type: saveQuestionCommand, input: question } as const);
  if (meta) commands.push({ key: 'meta', type: proposeQuestionMetaCommand, input: meta } as const);
  return { commands };
}

const dualSolveVerified = (verification?: { readonly status: string; readonly method?: string }) =>
  verification?.status === 'verified' &&
  (verification.method === 'dual_solve' || verification.method === 'dual_solve_and_python');

export async function buildAuthoredQuestionCommands(input: Parameters<typeof buildAuthoredQuestionDrafts>[0]) {
  const { questions, drafts } = await buildAuthoredQuestionDrafts(input);
  for (const { prompt, draftIndex, partIndex } of questions) {
    const draft = input.drafts[draftIndex];
    const part = partIndex !== undefined ? draft?.parts?.[partIndex] : undefined;
    const completeness = part?.completeness ?? draft?.completeness;
    const visual = draft?.interaction ?? draft?.mkx;
    const confirmed = completeness !== undefined
      ? isSelfContainedPrompt(prompt, visual, completeness)
      : hasNonEmptyPromptBody(prompt) && dualSolveVerified(draft?.verification);
    if (!confirmed) {
      throw new RequestError(422, '题目无法确认完整可答，或缺少共用题干、指代前件或图示，请补齐后重试。', 'invalid_args');
    }
  }
  const commands = [];
  // Preserve issuance order and the keys used by retries and receipts.
  for (const { key, question, parentEdge, meta, edges, mkxRelease } of drafts) {
    if (mkxRelease) validateBankItem(mkxRelease.items[0]!, mkxRelease.releaseRef);
    commands.push({ key: `question-${key}`, type: saveQuestionCommand, input: question } as const);
    if (parentEdge) commands.push(edgeCommand(`part-of-${key}`, parentEdge));
    if (meta) commands.push({ key: `meta-${key}`, type: proposeQuestionMetaCommand, input: meta } as const);
    for (const edge of edges) commands.push(edgeCommand(`${edge.name}-${key}`, edge.value));
  }
  return { questions, commands };
}

export async function buildAuthoredTextbookCommands(input: Parameters<typeof buildAuthoredTextbookDraft>[0]) {
  const { summary, page, edges } = await buildAuthoredTextbookDraft(input);
  const create = { key: 'page', type: 'content.createTextbookPage', input: page } as const;
  return { summary, commands: [create, ...edges.map(edge => edgeCommand(edge.key, edge.value))] };
}

export async function buildCompanionTextbookRevisionProposal(...args: Parameters<typeof buildCompanionTextbookRevisionDraft>) {
  const { key, revision, blockId, changeSummary } = await buildCompanionTextbookRevisionDraft(...args);
  return { key, type: 'content.reviseTextbookPage', actor: 'companion', input: revision, blockId, changeSummary } as const;
}
