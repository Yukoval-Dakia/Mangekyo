import {
  commandId, factId, isFactUnavailable, isKernelErrorKind, isUneditedCompanionDraft,
  readRecordedCommand, stableId, type Db, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { parseLearningReference } from '@mangekyo/module-activity/views/source-values';
import { AssetBasisError } from '@mangekyo/module-content/views/asset-contract';
import {
  checkTextbookCreation, checkTextbookPatchGrowth, TextbookAuthoringNotFoundError, TextbookAuthoringValidationError,
} from '@mangekyo/module-content/views/textbook-authoring';
import {
  parseSavePage, parseTextbookRevision, previewTextbookRevision, stickyEditCheck,
} from '@mangekyo/module-content/views/textbook-edits';
import {
  checkTextbookBasis, parseTextbookBasis, textbookPageFrom, textbookPageType,
} from '@mangekyo/module-content/views/textbook-page';
import {
  findTextbookPreviewFailure, findUnopenedTextbookLink, violatesTextbookBlockAnchor,
} from '@mangekyo/module-content/views/workspace-slice';
import { learningToolError, type ToolErrorCode, type ToolNext } from '@mangekyo/teaching/tool-error';
import { openLearningLimit, type WorkspaceWriteReceipt } from '@mangekyo/teaching/workspace-tools';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import type { WorkspaceWitness } from '../core/context.ts';
import { purpose as teaching, purposeReader, studioHost, studioModule } from '../core/identity.ts';
import { propose_revision } from '../core/propose-revision.ts';
import { listMemoryHolds } from './memory-holds.ts';
import type { WorkspaceSourceRecipient } from './source-read.ts';
import { assertTextbookUnheld } from './textbook-evolution.ts';

export const createTextbookCommand = 'content.createTextbookPage';
export const reviseTextbookDraftCommand = 'content.reviseTextbookDraft';
export const reviseTextbookCommand = 'content.reviseTextbookPage';
const followingRead = { mode: 'following' } as const;
const savePageRetry = { tool: 'save_page' as const, args: {}, why: '按工具声明提供新建字段或局部修改。' };
const reopenTextbookAction = (refs: string | string[]) => ({
  tool: 'open_learning' as const, args: { refs }, why: '重新打开当前获准的依据及页版本。',
});

export function openWorkspaceTextbook(options: {
  db: Db; turn: string; authorize(tx: ReadTransaction): Promise<void>; maySend: WorkspaceSourceRecipient;
  opened: ReadonlyMap<string, WorkspaceWitness>; basis(): readonly WorkspaceWitness[];
  currentPage?: { id: string; rev: number } | undefined;
  saved(receipt: WorkspaceWriteReceipt, witness?: WorkspaceWitness): void;
}) {
  const { db, turn, opened } = options;
  const host = studioHost(db, { actor: 'companion' });
  const err = (code: ToolErrorCode, field: string, message: string, next: ToolNext = savePageRetry) =>
    learningToolError(code, field, message, next);
  function parsePageRequest(args: Record<string, unknown>, step: number) {
    let parsed: ReturnType<typeof parseSavePage>;
    try { parsed = parseSavePage(args); } catch (cause) {
      return err('invalid_args', 'args', cause instanceof Error ? cause.message : '教材保存参数无效。');
    }
    const links = args.links ?? [];
    if (!Array.isArray(links) || links.length > openLearningLimit || !links.every(l => typeof l === 'string'))
      return err('invalid_args', 'links', '请提供至多 8 个本轮已打开的来源引用。');
    const references = links.map(parseLearningReference).filter(r => r !== undefined);
    if (references.length !== links.length) return err('invalid_args', 'links', '请使用记录 id 或 sourceRef。');
    const missingLink = findUnopenedTextbookLink(references, opened);
    if (missingLink) return err('evidence_not_opened', 'links', '请先打开要使用的来源。', reopenTextbookAction(missingLink));
    const cmdKey = commandId(stableId('save-page-command', turn, String(step)));
    const base = parsed.kind === 'patch'
      ? (parsed.ref === 'current_page' ? options.currentPage : parseLearningReference(parsed.ref)) : undefined;
    const target = typeof base === 'string' ? { id: base, rev: undefined }
      : base && ('fact' in base ? base.fact : base);
    const id = factId(target?.id ?? stableId('save-page', turn, String(step)));
    if (parsed.kind === 'patch' && !base)
      return err('invalid_args', 'ref', '请使用已打开的个人教材引用。', reopenTextbookAction(parsed.ref));
    if (violatesTextbookBlockAnchor(base, parsed))
      return err('invalid_args', 'patch', '块引用只可修改该块或在其后插入。', reopenTextbookAction(id));
    const linkedIds = references.map(r => typeof r === 'string' ? r : r.fact.id);
    return { parsed, cmdKey, id, linkedIds, pinned: target?.rev, reopen: target?.id ?? links };
  }
  return async (args: Record<string, unknown>, step: number) => {
    const request = parsePageRequest(args, step);
    if ('ok' in request) return request;
    const { parsed, cmdKey, id, pinned, reopen } = request;
    const finishSaved = (rev: number, title: string, epoch: string) => {
      options.saved(
        { id, rev, title, page: { status: 'saved', undo_token: cmdKey } },
        { id, rev, type: textbookPageType, epoch, mode: 'pinned' },
      );
      return { ok: true, status: 'saved', ref: id, rev, undo_token: cmdKey };
    };
    try {
      const basis = parseTextbookBasis(
        options.basis().filter(w => w.id !== id)
          .map(({ id: wId, rev, epoch, type }) => ({ id: wId, rev, epoch, type })),
      );
      const content = await studioModule('content');
      const hooks = createStudioCommandHooks({ afterFactsChanged: options.authorize });
      const outcome = await host.lockedTx(async tx => {
        const handle = host.boundHandler([content], hooks, tx);
        const held = await listMemoryHolds(tx);
        if (request.linkedIds.some(link => held.has(link)))
          return err('access_revoked', 'links', '本轮打开的来源已不可用。', reopenTextbookAction(reopen));
        const read = purposeReader(tx, options.maySend);
        if (parsed.kind === 'create') {
          const page = { ...parsed.page, basis };
          assertTextbookUnheld(held, id, page);
          checkTextbookCreation(page, 'automatic');
          await checkTextbookBasis(read, basis);
          const { receipt } = await propose_revision(handle, {
            actor: 'companion', purpose: teaching, id: cmdKey, type: createTextbookCommand,
            input: { id, clientEditSeq: step, purpose: ['storage', teaching], page },
          });
          return { rev: receipt.wrote[0]!.rev, title: page.title, epoch: '0' };
        }
        const versions = [...opened.values()].filter(w =>
          w.id === id && w.type === textbookPageType && (pinned === undefined || w.rev === pinned));
        const openedHead = versions.findLast(w => w.rev === parsed.expectedRev) ?? versions.at(-1);
        if (!openedHead) return err('evidence_not_opened', 'ref', '本轮尚未打开这份教材版本。', reopenTextbookAction(id));
        if (parsed.expectedRev !== undefined && parsed.expectedRev !== openedHead.rev)
          return err('version_conflict', 'expected_rev', '预期版本和已打开版本不一致。', reopenTextbookAction(id));
        const input = parseTextbookRevision({
          id, expectedRev: openedHead.rev, clientEditSeq: step, edits: parsed.edits, basis,
        });
        const current = await read.fact(id, followingRead);
        const existing = await readRecordedCommand(tx, cmdKey);
        const changed = current.ref.rev !== input.expectedRev;
        if (!existing && changed)
          return err('version_conflict', 'expected_rev', '教材版本已变更。', reopenTextbookAction(id));
        const base = changed ? await read.fact(id, { mode: 'pinned', rev: input.expectedRev }) : current;
        const page = textbookPageFrom(base);
        assertTextbookUnheld(held, id, page, input);
        if (changed) assertTextbookUnheld(held, id, textbookPageFrom(current));
        await checkTextbookBasis(read, [...basis, ...(page.basis ?? [])]);
        const preview = await previewTextbookRevision({ learner: tx.learner, read }, input, parsed.positioned);
        const draft = existing ? existing.type === reviseTextbookDraftCommand : await isUneditedCompanionDraft(tx, id);
        const protectedEdit = stickyEditCheck(page);
        const review = !draft || input.edits.some(protectedEdit);
        const failure = findTextbookPreviewFailure(!review || parsed.positioned, preview.items);
        if (failure) return err('invalid_args', 'patch', failure, reopenTextbookAction(id));
        checkTextbookPatchGrowth(input.expectedRev, page.blocks, preview.items);
        if (review) await options.authorize(tx);
        const result = await propose_revision(handle, {
          actor: 'companion', purpose: teaching, id: cmdKey,
          type: review ? reviseTextbookCommand : reviseTextbookDraftCommand, input,
        }, { sticky: review });
        const title = page.title;
        if (result.autonomy !== 'green') return { result, preview, title, rev: input.expectedRev };
        return { rev: result.receipt.wrote[0]!.rev, title, epoch: current.accessEpoch };
      });
      if ('ok' in outcome) return outcome;
      const { rev, title } = outcome;
      if (!outcome.result) return finishSaved(rev, title, outcome.epoch);
      options.saved({ id, rev, title, page: { status: 'proposed', proposalId: cmdKey } });
      const { result, preview: { base, items } } = outcome;
      return {
        ok: true, status: 'proposed', ref: id, rev, proposalId: result.proposal_id, base, items,
        ...(result.confirmationRequired && { confirmationRequired: true }),
      };
    } catch (cause) {
      const retry = reopen.length ? reopenTextbookAction(reopen) : savePageRetry;
      if (cause instanceof TextbookAuthoringNotFoundError)
        return err('evidence_not_opened', 'links', cause.message, retry);
      if (cause instanceof TextbookAuthoringValidationError)
        return err(cause.code === 'invalid_draft' ? 'invalid_args' : 'limit_exceeded',
          parsed.kind === 'create' ? 'blocks' : 'patch', cause.message);
      if (isFactUnavailable(cause))
        return err('access_revoked', 'ref', '本轮打开的教材或来源已不可用。', retry);
      if (cause instanceof AssetBasisError)
        return err(cause.toolCode, 'links', cause.message, retry);
      if (isKernelErrorKind(cause, 'revision_conflict') ||
          (cause instanceof Error && cause.message === 'Only an unedited companion draft can be revised'))
        return err('version_conflict', 'expected_rev', '教材版本已变更，请重新打开。', reopenTextbookAction(id));
      throw cause;
    }
  };
}
