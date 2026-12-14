import { isRecord, type CommandId, type Json, type JsonObject } from '@mangekyo/kernel';
import type { HostCommandInput, LearnerHost } from './learner-host.ts';

type Surface = 'textbook_page' | 'question' | 'knowledge_graph' | 'memory_claim' | 'studio_project';
type RevisionCommand = HostCommandInput & { id: CommandId; actor: 'learner' | 'companion'; input: Json };
type Protection = {
  sticky?: boolean;
  review?: boolean;
  impact?: 'original' | 'locked' | 'goal' | 'permanent_delete' | 'outside_grant';
};

const surfaces: Record<string, Surface> = {
  'content.createTextbookPage': 'textbook_page',
  'content.reviseTextbookPage': 'textbook_page',
  'content.reviseTextbookDraft': 'textbook_page',
  'content.archiveTextbookPage': 'textbook_page',
  'content.saveQuestion': 'question',
  'content.correctQuestion': 'question',
  'content.proposeQuestionMeta': 'question',
  'content.disposeQuestion': 'question',
  'content.createKnowledgeEdge': 'knowledge_graph',
  'content.createVerifiedKnowledgeEdge': 'knowledge_graph',
  'content.withdrawKnowledgeEdge': 'knowledge_graph',
  'content.createKnowledgeEntity': 'knowledge_graph',
  'content.evolveGraph': 'knowledge_graph',
  'content.normalizeEquivalentEntity': 'knowledge_graph',
  'content.addKnowledgeAlias': 'knowledge_graph',
  'companion.saveBelief': 'memory_claim',
  'companion.manageMemory': 'memory_claim',
  'companion.manageMemoryAssertion': 'memory_claim',
  'content.editStudioProject': 'studio_project',
  'content.saveVoiceHabit': 'studio_project',
};

export const isRevisionCommand = (type: string) => Object.hasOwn(surfaces, type);

// Keep each domain's validated patch and witnesses as the proposal payload. Approval
// can then replay the same command, including partial textbook block selections.
function preview(surface: Surface, type: string, input: JsonObject) {
  const edge = isRecord(input.edge) ? input.edge : {};
  const target = { id: input.id ?? input.turn, expectedRev: input.expectedRev ?? input.rev ?? 0 };
  const basis = [input.basis, edge.sourceUses, input.evidence_refs, input.sourceUses]
    .find(value => Array.isArray(value) && value.length > 0);
  return {
    surface, type, target,
    diff: input.edits ?? input.patch ?? input.append_metadata ?? input.edge ?? input.action ?? input,
    basis: basis ?? [target],
  };
}

export async function propose_revision(
  handle: ReturnType<LearnerHost['boundHandler']>, command: RevisionCommand, protection: Protection = {},
) {
  const { input, actor } = command;
  const surface = surfaces[command.type];
  if (!isRevisionCommand(command.type) || !surface || !isRecord(input)) throw new Error('请选择有效的修订对象。');
  const op = isRecord(input.action) ? input.action.op : undefined;
  const changesOriginal = command.type === 'content.reviseTextbookPage' && Array.isArray(input.edits) &&
    input.edits.some(edit => isRecord(edit) && ['rewrite', 'replace_anchor', 'delete_block'].includes(String(edit.kind)));
  const red = !!protection.impact || (actor === 'companion' && (
    changesOriginal || command.type === 'content.correctQuestion' || command.type === 'companion.manageMemoryAssertion' ||
    command.type === 'companion.manageMemory' || op === 'draft' || op === 'lock_spine'
  ));
  const review = red || protection.sticky || protection.review;
  // Draft commands require a companion author. Switch to the corresponding
  // correction command so a learner can actually accept the proposed patch.
  const type = review && command.type === 'content.reviseTextbookDraft' ? 'content.reviseTextbookPage'
    : review && command.type === 'content.saveQuestion' && input.expectedRev ? 'content.correctQuestion' : command.type;
  const dispatch = review ? handle.propose : handle;
  if (!dispatch) throw new Error('当前操作需要先确认。');
  const receipt = await dispatch({ ...command, type });
  if (receipt.state === 'proposed') return {
    receipt, autonomy: red ? 'red' as const : 'yellow' as const, confirmationRequired: red,
    proposal_id: receipt.proposals[0] ?? receipt.commandId, ...preview(surface, type, input),
  };
  if (review || receipt.state !== 'done') throw new Error('修订未生效，请刷新后重试。');
  return { receipt, autonomy: 'green' as const, undo_token: receipt.commandId };
}
