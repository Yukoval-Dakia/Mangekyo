import {
  commandId, createAuthorizedFactReader, factId, isFactNotFound, isFactReadDenied, isFactUnavailable, stableId,
  type FactId, type FactSnapshot, type LearnerId, type ReadTransaction, type Revision, type Tick,
} from '@mangekyo/kernel';
import { AssetBasisError, assetType } from '@mangekyo/module-content/facts/asset-contract';
import { parseSaveQuestion, QuestionAuthoringError } from '@mangekyo/module-content/facts/question-authoring';
import { questionMetaDraftId, questionStateId } from '@mangekyo/module-content/facts/question-state';
import { buildWorkspaceQuestionCommands } from '@mangekyo/module-content/facts/workspace-slice';

export type DraftWitness = { id: FactId; rev: number; epoch: Tick };
type QuestionReceipt = {
  id: string;
  rev: number;
  title: string;
  question: { status: 'saved'; undo_token: string } | { status: 'proposed'; proposalId: string };
};
type WorkspaceQuestionPorts<Failure> = {
  learner: LearnerId;
  purpose: string;
  maySend: (fact: FactSnapshot) => boolean;
  authorize: (tx: ReadTransaction) => Promise<void>;
  witnesses: () => DraftWitness[];
  saved?: (receipt: QuestionReceipt, command: string) => void;
  validateInteractiveArtifactV1: (value: unknown) => { ok: boolean };
  confirmRead: <T>(run: (tx: ReadTransaction, read: ReturnType<typeof createAuthorizedFactReader>) => Promise<T>) => Promise<T>;
  isUneditedDraft: (tx: ReadTransaction, id: FactId) => Promise<boolean>;
  commandHandler: (draftIds: ReadonlySet<FactId> | null) => Promise<(
    req: Omit<import('@mangekyo/kernel').CommandRequest, 'learner'>,
  ) => Promise<import('@mangekyo/kernel').CommandReceipt>>;
  snapshot: <T>(run: (tx: ReadTransaction) => Promise<T>) => Promise<T>;
  toolFailure: (code: import('@mangekyo/kernel').ToolErrorCode, message: string, next: { tool: string; args: { query: string } }, field?: string) => Failure;
};

export function openWorkspaceQuestionHost<Failure>(turn: string, ports: WorkspaceQuestionPorts<Failure>) {
  const { learner, purpose, maySend, authorize, witnesses, saved, validateInteractiveArtifactV1, toolFailure } = ports;
  const schema = { tool: 'find_tools', args: { query: 'save_question' } };
  return async (args: Record<string, unknown>, step: number) => {
    try {
      const parsed = parseSaveQuestion(args);
      const id = parsed.kind === 'create' ? factId(stableId('learning-question', turn, String(step)))
        : (() => { try { return factId(parsed.ref); } catch { try {
          const wire = JSON.parse(parsed.ref) as { fact?: { id?: unknown } };
          if (typeof wire.fact?.id !== 'string') throw new Error(); return factId(wire.fact.id);
        } catch { throw new QuestionAuthoringError('invalid_args', 'ref', '题目标识无效。'); } } })();
      const interaction = parsed.kind === 'create' ? parsed.question.interaction : parsed.patch.interaction;
      if (interaction !== undefined && !validateInteractiveArtifactV1(interaction).ok)
        throw new QuestionAuthoringError('invalid_args', 'interaction', '交互题面无效。');
      const pins = [...new Map(witnesses().map(w => [`${w.id}:${w.rev}`, w])).values()];
      const opened = await ports.confirmRead(async (tx, read) => {
        await authorize(tx);
        const reopened = await Promise.all(pins.filter(w => parsed.kind === 'create' || w.id !== id).map(async w => {
          const fact = await read.reopen({ id: w.id, rev: w.rev, accessEpoch: w.epoch, mode: 'pinned' });
          return { ...w, type: fact.type };
        }));
        if (parsed.kind === 'create') return { pins: reopened };
        const targetPin = pins.find(w => w.id === id && w.rev === parsed.expected_rev) ?? pins.filter(w => w.id === id).at(-1);
        if (!targetPin) return { pins: reopened, notOpened: true as const };
        let commandPurpose = purpose;
        const targetFact = await read.reopen({ id: targetPin.id, rev: targetPin.rev, accessEpoch: targetPin.epoch, mode: 'pinned' })
          .catch(async error => {
            if (!isFactReadDenied(error) || error.reason !== 'purpose') throw error;
            // 仅本轮已打开、通过 maySend 且未经学习者编辑的 storage-only 伴学草稿降级为存储读写。
            const stored = await createAuthorizedFactReader(tx, 'storage', maySend)
              .fact(targetPin.id, { mode: 'pinned', rev: targetPin.rev as Revision });
            const storageOnly = !stored.purpose.includes(purpose) && !stored.purpose.includes('all');
            if (!storageOnly || stored.type !== assetType || stored.accessEpoch !== targetPin.epoch
                || !await ports.isUneditedDraft(tx, targetPin.id)) throw error;
            commandPurpose = 'storage';
            return stored;
          });
        if (targetFact.type !== assetType || targetFact.ref.rev !== parsed.expected_rev) return { pins: reopened, versionConflict: true as const };
        let expectedMetaRev: number | undefined;
        if (!Object.keys(parsed.patch).length) {
          const metaSnap = await createAuthorizedFactReader(tx, commandPurpose, maySend)
            .fact(await questionMetaDraftId({ learner: learner, id, rev: parsed.expected_rev }), { mode: 'following' })
            .catch(error => { if (isFactNotFound(error)) return undefined; throw error; });
          expectedMetaRev = metaSnap?.ref.rev;
        }
        const epoch = targetFact.accessEpoch, meta = expectedMetaRev === undefined ? {} : { expectedMetaRev };
        const targetTitle = targetFact.type === assetType && typeof targetFact.value === 'object' && targetFact.value !== null
          ? String((targetFact.value as { title?: unknown }).title ?? '题目草稿') : '题目草稿';
        return { pins: reopened, commandPurpose, target: { epoch, targetTitle, ...meta } };
      });
      if ('notOpened' in opened) return toolFailure('evidence_not_opened', '请先打开本轮要修订的题目。', schema);
      if ('versionConflict' in opened) return toolFailure('version_conflict', '题目版本已变更，请重新打开。', schema, 'expected_rev');
      const basis = opened.pins.filter(w => w.id !== id);
      const commandPurpose = 'commandPurpose' in opened ? opened.commandPurpose! : purpose;
      const draftIds = commandPurpose === 'storage' && parsed.kind === 'revise' ? new Set<FactId>([
        id, await questionStateId(id),
        await questionMetaDraftId({ learner: learner, id, rev: parsed.expected_rev }),
        await questionMetaDraftId({ learner: learner, id, rev: (parsed.expected_rev + 1) as Revision }),
      ]) : null;
      const handle = await ports.commandHandler(draftIds);
      await ports.snapshot(authorize);
      const commands = buildWorkspaceQuestionCommands(parsed, { id, learner: learner, basis,
        ...(opened.target?.epoch === undefined ? {} : { questionEpoch: opened.target.epoch }),
        ...(opened.target?.expectedMetaRev === undefined ? {} : { expectedMetaRev: opened.target.expectedMetaRev as Revision }) });
      let rev = parsed.kind === 'revise' ? parsed.expected_rev : 1, metaProposalId: string | undefined, executedKey: string | undefined;
      for (const command of commands.commands) {
        const receipt = await handle({ actor: 'companion', purpose: commandPurpose,
          id: commandId(stableId('learning-question-command', turn, String(step), command.key)),
          type: command.type, input: command.input });
        rev = receipt.wrote.find(w => w.id === id)?.rev ?? rev;
        if (command.type === 'content.proposeQuestionMeta' && receipt.state === 'proposed') metaProposalId = receipt.commandId;
        if (command.key === 'question' || executedKey === undefined) executedKey = command.key;
      }
      // 写回执与教材/关系保存对齐：学习者可追踪并撤回本轮伴学落库的题目。
      const questionCommand = commands.commands.find(command => command.type === 'content.saveQuestion');
      const question = questionCommand && executedKey === questionCommand.key
        ? { status: 'saved' as const, undo_token: commandId(stableId('learning-question-command', turn, String(step), questionCommand.key)) }
        : metaProposalId ? { status: 'proposed' as const, proposalId: metaProposalId } : undefined;
      if (question) saved?.({ id, rev, title: parsed.kind === 'create' ? parsed.question.title :
        parsed.patch.title ?? opened.target?.targetTitle ?? '题目草稿', question },
        question.status === 'saved' ? question.undo_token : question.proposalId);
      return { ok: true as const, data: { status: 'draft', ref: id, rev,
        commandId: commandId(stableId('learning-question-command', turn, String(step), executedKey ?? 'question')),
        ...(metaProposalId ? { metaProposalId } : {}) } };
    } catch (error) {
      if (isFactUnavailable(error)) return toolFailure('access_revoked', '题目草稿的依据已不可用。', schema);
      if (error instanceof QuestionAuthoringError) return toolFailure(error.code, error.message, schema, error.field);
      if (error instanceof Error && (error.message.startsWith('Fact revision conflict') ||
        error.message === 'Only an unedited companion draft can be revised'))
        return toolFailure('version_conflict', '题目版本已变更，请重新打开。', schema, 'expected_rev');
      if (error instanceof Error && (error.message.startsWith('教材依据已变更') ||
        error.message.startsWith('题目来源未授权教学用途或依据已变化')))
        return toolFailure('basis_stale', '题目草稿的依据已变更。', schema);
      if (error instanceof AssetBasisError) return toolFailure('invalid_args', error.message, schema);
      if (error instanceof Error && (error.message.includes('重复或超过上限') || error.message.startsWith('教材依据重复')))
        return toolFailure('invalid_args', error.message, schema);
      if (error instanceof Error && /题目|评估|作答|题干|JSON/.test(error.message)) return toolFailure('invalid_args', '题面或评估契约无效。', schema);
      throw error;
    }
  };
}
