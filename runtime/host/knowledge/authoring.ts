import type { JsonObject } from '@mangekyo/kernel/host-api';
import { buildAuthoredQuestionDrafts } from '@mangekyo/module-content/views/question-authoring';
import { buildAuthoredTextbookDraft, buildCompanionTextbookRevisionDraft } from '@mangekyo/module-content/views/textbook-authoring';
import { buildWorkspaceQuestionDraft } from '@mangekyo/module-content/views/workspace-slice';

export const saveQuestionCommand = 'content.saveQuestion';
export const proposeQuestionMetaCommand = 'content.proposeQuestionMeta';
const edgeCommand = (key: string, input: JsonObject) => ({ key, type: 'content.createKnowledgeEdge' as const, input });

export function buildWorkspaceQuestionCommands(...args: Parameters<typeof buildWorkspaceQuestionDraft>) {
  const { question, meta } = buildWorkspaceQuestionDraft(...args);
  const commands = [];
  if (question) commands.push({ key: 'question', type: saveQuestionCommand, input: question } as const);
  if (meta) commands.push({ key: 'meta', type: proposeQuestionMetaCommand, input: meta } as const);
  return { commands };
}

export async function buildAuthoredQuestionCommands(input: Parameters<typeof buildAuthoredQuestionDrafts>[0]) {
  const { questions, drafts } = await buildAuthoredQuestionDrafts(input);
  const commands = [];
  // Preserve issuance order and the keys used by retries and receipts.
  for (const { key, question, parentEdge, meta, edges } of drafts) {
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
