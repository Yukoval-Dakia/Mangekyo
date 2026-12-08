import type { ProviderSettings } from '@mangekyo/executor-llm-transport/settings';
import type { PythonDeriverHost } from '../../../executors/python-deriver/host.ts';
import { pythonAttemptsLimit } from '../../../executors/teaching/agent-tools.ts';
import { assistTextbookBlockWithModel, authorTextbookWithModel } from '../../../executors/teaching/skills/textbook-author-skill.ts';
import { learningToolError } from '../../../executors/teaching/tool-error.ts';
import { openLearningLimit, type WorkspaceWriteReceipt } from '../../../executors/teaching/workspace-tools.ts';
import { canonicalJsonString } from '../../../kernel/src/commands/canonical.ts';
import { readCommandProposals, readRecordedCommand } from '../../../kernel/src/commands/handle.ts';
import { isUneditedCompanionDraft } from '../../../kernel/src/commands/writes.ts';
import {
  classifyKernelError, commandId, createCommandReadContext, factId, FactReadDeniedError, isFactReadDenied, isFactUnavailable,
  isKernelErrorKind, learnerId, listFactIds, mapKernelError, readAvailable, readFactRevHistory, snapshotFactReaders, stableId,
  type BusWitness, type CommandHooks, type CommandId, type CommandReceipt, type Db, type DbTransaction, type ExternalSourceCheck,
  type FactId, type FactSnapshot, type Json, type LearnerId, type ReadContext, type ReadTransaction, type Revision, type Tick,
} from '../../../kernel/src/host-api.ts';
import type { LoadedModule } from '../../../kernel/src/loader.ts';
import { organizerNote, organizerNoteType, projectLegacyTextbookNote as legacyView } from '../../../modules/activity/organizer-values.ts';
import { parseLearningReference, sourceReference } from '../../../modules/activity/source-values.ts';
import {
  bindPulseReader, isTextbookPulseUnavailable, parseTextbookPulseClaim, projectTextbookPulse, reopenPulseWitnesses,
  textbookPulseClaimMatches, textbookPulseKnowledgeEdges,
} from '../../../modules/activity/textbook-pulse-evidence.ts';
import { listMemoryHolds } from '../research/research-reads.ts';
import { readMistakeCrystals, withMistakeCrystals } from '../../../modules/companion/mistake-crystal-read.ts';
import { editSequence, key, pageId, revision } from '../../../modules/content/views/parse.ts';
import { buildAuthoredTextbookCommands } from '../../../modules/content/textbook-authoring.ts';
import {
  applyClassroomDistillPatch, distillClassroomBlocks, rollbackClassroomPatchL1, type ClassroomDistillCandidate, type L1UndoRecord,
} from '../../../modules/content/textbook-classroom-patch.ts';
import { filterRebasedPreviewItems, rebaseTextbookProposal } from '../../../modules/content/textbook-diff.ts';
import {
  parseSavePage, parseTextbookRevision, previewTextbookRevision, selectTextbookEdits, type TextbookEdit, type TextbookRevision,
} from '../../../modules/content/textbook-edits.ts';
import {
  classifyBlockLayer, extractBlockSummaryText, parseBlockInlineMetadata, projectElasticTextbook,
  type ElasticMasteryConceptInput, type ElasticTextbookProjection,
} from '../../../modules/content/textbook-elastic.ts';
import { readTextbookBlockConcepts } from '../../../modules/content/views/textbook-mastery-pulse.ts';
import {
  checkTextbookBasis, openTextbookBlock, parseTextbookBasis, parseTextbookPage, textbookPageFrom, textbookPageType,
} from '../../../modules/content/views/textbook-page.ts';
import { undoTextbookReceipt } from '../../../modules/content/textbook-undo-receipt.ts';
import {
  accessPurpose, checkBodyReference, classifyTextbookWriteError, creationPurposes, pageView, parseProposalBlockSelection,
  projectTextbookProposalView, TextbookConflictError, TextbookReferenceScopeError, textbookShelfPage,
  textbookWriteReceipt as writeReceipt, type TextbookPageView, type TextbookSummary, type TextbookWriteReceipt,
} from '../../../modules/content/textbook-view.ts';
import { readThoughtPinsByConcept, thoughtPinPurpose, type ThoughtPinNoteSnapshot } from '../../../modules/content/thought-pin.ts';
import {
  classifyTextbookWriteError as classifyWorkspaceTextbookWriteError, findTextbookPreviewFailure, findUnopenedTextbookLink,
  violatesTextbookBlockAnchor,
} from '../../../modules/content/workspace-slice.ts';
import { buildConceptAuthoringContext } from '../../../modules/learner/authoring-context.ts';
import { textbookShelfMetadata } from '../../../modules/learner/views/record-flow.ts';
import type { CognitionOutput } from '../../../modules/learner/views/retention.ts';
import type { TextbookMasteryScope } from '../../../modules/learner/views/textbook-mastery.ts';
import {
  collectMinefieldConceptIds, deterministicMinefieldCreatedAt, pickMinefieldText, projectTextbookMinefield,
  type MinefieldThoughtPin, type TextbookMinefieldPayload,
} from '../../../modules/plan/textbook-minefield.ts';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import type { WorkspaceWitness } from '../core/context.ts';
import {
  clientRequest, isRequestError, RequestError, requestError, rethrowEndpointError, runAuthorizedModelRoute, runConfirmedEndpointEffect,
} from '../core/endpoint-kit.ts';
import { checkStudioExternalFact, confirmExternalSourceRead } from '../core/external-source-host.ts';
import { parseRequest, purpose as teaching, purposeReader, studioHost, studioLearner, studioModule } from '../core/identity.ts';
import { authoringWitnesses, loadAuthorizedRecordFlowSnapshot } from '../core/record-flow.ts';
import { findTextbookEditReceipt } from '../core/studio-reads.ts';
import { readSavedWorkbookAssessment } from '../classroom-workbook/workbook-assessment.ts';
import { studioWorkbookSourceResolver } from '../research/retention-posttest.ts';
import { readCurrentQuestionVerification } from './iqdb.ts';
import { createLearnerContextAssembler } from './learner-context.ts';
import { resolveSource, type WorkspaceSourceRecipient } from './source-read.ts';
import { openStrategicAlignment } from './strategic-alignment.ts';

export { TextbookConflictError, type TextbookMinefieldPayload };
const STORAGE = 'storage';
type SnapshotReader = ReturnType<ReturnType<typeof snapshotFactReaders>>;
type PageReadTarget = {
  readonly id: string; readonly rev: number; readonly accessEpoch: string; readonly purpose: readonly string[];
  readonly blocks: readonly { readonly id: string }[]; readonly archived?: boolean;
};
export type TextbookPulseHost = {
  readonly python: Pick<PythonDeriverHost, 'derive'>;
  readonly backtrace: (
    tx: ReadTransaction, read: { fact: SnapshotReader['fact'] }, facts: ReturnType<typeof snapshotFactReaders>,
  ) => Parameters<typeof projectTextbookPulse>[2];
};
const makePulseAccess = <R extends { preloadFollowing(ids: readonly FactId[]): Promise<void> }>(
  tx: ReadTransaction, purpose: string, read: R,
) => ({
  learner: tx.learner, purpose, recipient: tx.learner, read,
  isUnavailable: isTextbookPulseUnavailable, preloadFollowingEdges: (ids: readonly FactId[]) => read.preloadFollowing(ids),
});
export async function textbookMasteryPulse(tx: ReadTransaction, check: ExternalSourceCheck, page: PageReadTarget, host: TextbookPulseHost) {
  const snapshot = snapshotFactReaders(tx);
  const own = (fact: { ref: { learner: string } }) => fact.ref.learner === tx.learner;
  const read = bindPulseReader(
    snapshot(teaching, own), async fact => { await checkStudioExternalFact(tx, fact, teaching, 'learner'); },
  ) as SnapshotReader;
  const access = {
    ...makePulseAccess(tx, teaching, read),
    reopenLegacyQuestion: async (pin: { id: string; rev: number }) => {
      const source = await resolveSource(tx, pin.id, { recipient: 'workspace', purpose: teaching, maySend: own });
      return source?.kind === 'question' && source.sourceRef.fact.id === pin.id && source.sourceRef.fact.rev === pin.rev;
    },
  };
  const reopen = (_scope: TextbookMasteryScope, refs: readonly BusWitness[]) => reopenPulseWitnesses(refs, async ref => {
    const fact = await read.reopen(ref);
    if (fact.type !== ref.type || fact.ref.rev !== ref.rev || fact.accessEpoch !== ref.accessEpoch) return;
    await checkStudioExternalFact(tx, fact, teaching, 'learner', source => check(source).then(() => fact));
    return ref;
  });
  type PulseCtx = Parameters<typeof projectTextbookPulse>[0];
  return projectTextbookPulse(
    {
      tx, page, access: access as unknown as PulseCtx['access'], read: read as unknown as PulseCtx['read'],
      slot: readCurrentQuestionVerification(tx), limit: pythonAttemptsLimit,
      resolveSource: studioWorkbookSourceResolver(teaching, () => true) as unknown as PulseCtx['resolveSource'],
      readFormalAssessment: ((inner, ...args) =>
        readSavedWorkbookAssessment(inner as ReadTransaction, ...args)) as NonNullable<PulseCtx['readFormalAssessment']>,
    },
    {
      reopen,
      derive: async (deriveScope, method, payload, refs) => {
        if ((await reopen(deriveScope, refs)).length !== refs.length) return null;
        const result = await host.python.derive(method.deriver, payload);
        return result.kind === 'ok' && result.outcome.kind === 'value' && (await reopen(deriveScope, refs)).length === refs.length
          ? (result.outcome.value as CognitionOutput) : null;
      },
    },
    host.backtrace(tx, { fact: read.fact }, snapshot),
  );
}
export async function readTextbookMinefield(
  tx: ReadTransaction, check: ExternalSourceCheck, page: PageReadTarget, masteryPulse?: unknown,
): Promise<TextbookMinefieldPayload> {
  if (page.archived || !page.purpose.some(p => p === thoughtPinPurpose || p === 'all'))
    return { pitfalls: [], thoughtPins: [], mistakeCrystals: [] };
  const read = bindPulseReader(
    snapshotFactReaders(tx)(thoughtPinPurpose, fact => fact.ref.learner === tx.learner),
    async fact => { await checkStudioExternalFact(tx, fact, thoughtPinPurpose, 'learner', source => check(source).then(() => fact)); },
  );
  const baseAccess = makePulseAccess(tx, thoughtPinPurpose, read);
  const edgeRows = await textbookPulseKnowledgeEdges(tx, thoughtPinPurpose);
  const blockEdges = edgeRows.filter(r => r.kind === 'explains' || r.kind === 'maps_to_chapter').map(r => r.id);
  const explainsEdges = edgeRows.filter(r => r.kind === 'explains').map(r => r.id);
  const pagePin = { id: factId(page.id), rev: page.rev as Revision, accessEpoch: page.accessEpoch as Tick };
  const blockConceptIds: FactId[] = [];
  if (blockEdges.length <= 128) {
    for (const block of page.blocks) {
      await readTextbookBlockConcepts(
        baseAccess as Parameters<typeof readTextbookBlockConcepts>[0],
        { block: { ...pagePin, blockId: block.id }, edges: { complete: true, edgeIds: blockEdges } },
        proof => { for (const link of proof.concepts) blockConceptIds.push(link.conceptId); },
      ).catch(() => {});
    }
  }
  const topConcepts = collectMinefieldConceptIds(blockConceptIds, masteryPulse);
  if (explainsEdges.length && explainsEdges.length <= 128) await read.preloadFollowing(explainsEdges);
  const conceptTitles = new Map<string, string>();
  const thoughtPins: MinefieldThoughtPin[] = [];
  const authorization = `textbook-minefield-l0:${page.id}:${page.rev}`;
  const readNote = async ({ source }: { readonly source: { readonly id: FactId; readonly rev: Revision } }) => {
    const noteFact = await read.fact(source.id, { mode: 'pinned', rev: source.rev });
    const [meta] = await readFactRevHistory(tx, { factIds: [source.id], rev: source.rev, kind: 'value', limit: 1 });
    const text = pickMinefieldText(noteFact.value, ['text', 'markdown', 'title']);
    if (!meta?.sticky || !text) return undefined;
    const raw = noteFact.value as Record<string, unknown>;
    return {
      ref: noteFact.ref, text, sticky: true, purpose: noteFact.purpose, accessEpoch: noteFact.accessEpoch,
      createdAt: deterministicMinefieldCreatedAt(raw),
      ...(raw.source !== undefined ? { source: raw.source as Exclude<ThoughtPinNoteSnapshot['source'], undefined> } : {}),
    };
  };
  for (const conceptId of topConcepts) {
    try {
      const fact = await read.fact(conceptId, { mode: 'following' });
      conceptTitles.set(conceptId, pickMinefieldText(fact.value, ['title', 'name', 'label']) ?? conceptId);
      if (!explainsEdges.length || explainsEdges.length > 128) continue;
      const conceptPin = { id: conceptId, rev: fact.ref.rev, accessEpoch: fact.accessEpoch };
      const pins = await readThoughtPinsByConcept(
        { ...baseAccess, read: read as Parameters<typeof readThoughtPinsByConcept>[0]['read'] },
        { conceptId, concept: conceptPin, edgeIds: explainsEdges, gate: { kind: 'explicit-l0', authorization } },
        readNote,
      );
      for (const pin of pins) thoughtPins.push({ id: pin.ref.id, rev: pin.ref.rev, note: pin.text });
    } catch (error) {
      if (!isTextbookPulseUnavailable(error)) throw error;
    }
  }
  const mistakeCrystals = topConcepts.length
    ? await readMistakeCrystals(tx, fact => fact.ref.learner === tx.learner, topConcepts)
        .then(({ crystals }) => crystals.map(({ fact, value }) => ({
          id: fact.ref.id, conceptId: value.conceptId, rule: value.rule, sourceCount: value.sourceRefs.length,
        })))
        .catch(err => (isTextbookPulseUnavailable(err) ? [] : Promise.reject(err)))
    : [];
  return projectTextbookMinefield({ page, masteryPulse, conceptTitles, thoughtPins, mistakeCrystals });
}
export function openTextbook(
  db: Db, contentModule: LoadedModule, hooks: CommandHooks, pulse?: TextbookPulseHost,
  issueBank?: (
    tx: DbTransaction, input: { requestId: string; questionRefs: readonly { id: FactId; rev: Revision }[]; deletionWatermark?: string },
  ) => Promise<{ id: FactId }>,
  authoring?: {
    loadProvider?: () => Promise<ProviderSettings>; authorTextbook?: typeof authorTextbookWithModel;
    assistBlock?: typeof assistTextbookBlockWithModel;
  },
) {
  const hostFor = (learner: LearnerId) => studioHost(db, { learner });
  const contentHandler = (learner: LearnerId, tx?: DbTransaction) => hostFor(learner).commandHandler([contentModule], hooks, tx);
  const strategic = openStrategicAlignment(db);
  const authorFn = authoring?.authorTextbook ?? authorTextbookWithModel;
  const assistFn = authoring?.assistBlock ?? assistTextbookBlockWithModel;
  const assembleCtx = (
    tx: ReadTransaction, surface: 'textbook_full' | 'textbook_cheatsheet',
    maySend: (fact: FactSnapshot) => boolean, opts: { query?: string; anchorIds?: readonly FactId[] },
  ) => createLearnerContextAssembler(tx).assemble({
    surface, privacyProfile: 'standard', purposeMask: [teaching], ...opts,
    recipientCheck: async f => maySend(f), now: new Date().toISOString(),
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai',
  });
  const effectReqId = (
    res: { authorize?: unknown; provider: { activeProviderId: string }; workspaceRevision: string }, reqId: string,
  ) => (res.authorize ? stableId(reqId, res.provider.activeProviderId, res.workspaceRevision) : reqId);
  const decisionId = (proposalId: string) => commandId(stableId('textbook-proposal-decision', proposalId));
  const classroomL1Undos = new Map<string, { pageId: FactId; priorRev: Revision; appliedRev: Revision; undoRecord: L1UndoRecord }>();
  const readCalmShield = async (override?: boolean) =>
    override !== undefined ? override : ((await strategic.getAlignment().catch(() => null))?.campaignArc.policy.calmShield ?? false);
  const candidateToEdit = (c: ClassroomDistillCandidate, existingIds: Set<string>): TextbookEdit => {
    if (c.operation === 'replace') return { kind: 'rewrite', blockId: c.targetBlockId, body: c.body };
    const blockId = c.newBlockId ?? `${c.targetBlockId}-distill-${c.id}`;
    if (existingIds.has(blockId)) return { kind: 'rewrite', blockId, body: c.body };
    existingIds.add(blockId);
    return { kind: 'insert_after', blockId, afterId: c.targetBlockId, body: c.body };
  };
  const invalid = (message: string): never => { throw requestError(400, message); };
  const parseInput = <T>(parse: () => T) => parseRequest(parse, '教材数据无效。');
  const scopedLearner = (v: unknown): LearnerId => {
    if (typeof v !== 'string') return invalid('学习者标识无效。');
    try { return learnerId(v); } catch { return invalid('学习者标识无效。'); }
  };
  const scopedRead = (input: { learner: unknown; purpose?: unknown }) => ({
    learner: scopedLearner(input.learner), purpose: parseInput(() => accessPurpose(input.purpose)),
  });
  const translateError = (mode: 'read' | 'write') => (error: unknown): never => {
    if (isRequestError(error)) throw error;
    if (mode === 'read' && error instanceof TextbookReferenceScopeError) throw requestError(403, error.message);
    throw mapKernelError(error, {
      not_found: () => requestError(404, mode === 'read' ? '找不到这份教材或笔记。' : '找不到要编辑的教材或引用。'),
      denied: () => requestError(403, mode === 'read' ? '当前用途不能读取这份内容或其引用。' : '当前用途不能读取或引用这份内容。'),
      otherwise: () => {
        const mapped = mode === 'write' ? classifyTextbookWriteError(error) : null;
        return mapped ? requestError(mapped.status, mapped.message) : error;
      },
    });
  };
  const [translateRead, translateWrite] = [translateError('read'), translateError('write')];
  async function readFact(tx: ReadTransaction, check: ExternalSourceCheck, use: string, id: string, rev?: unknown) {
    const fact = await createCommandReadContext(tx, use).fact(
      pageId(id), rev === undefined ? { mode: 'following' } : { mode: 'pinned', rev: revision(rev) },
    );
    await checkStudioExternalFact(tx, fact, STORAGE, 'learner');
    const sources: FactSnapshot[] = [fact];
    if (fact.type === textbookPageType) {
      const page = textbookPageFrom(fact);
      if (
        (page.basis?.length || page.blocks.some(({ body }) => body.kind === 'reference' || body.kind === 'image')) &&
        !(await resolveSource(tx, sourceReference(fact, { kind: 'whole' }), { recipient: 'learner', track: s => sources.push(s) }))
      ) throw new FactReadDeniedError('recipient', '教材的来源已不可用。');
    }
    for (const source of sources) await check(source);
    return fact;
  }
  const runRead = <T>(
    learner: LearnerId, fn: (tx: ReadTransaction, check: ExternalSourceCheck) => Promise<T>,
    onError = translateRead, publish?: (tx: DbTransaction, check: ExternalSourceCheck) => Promise<T>,
  ) => confirmExternalSourceRead(db, learner, fn, publish).catch(onError);
  const checkedFactReader = (tx: ReadTransaction, check: ExternalSourceCheck, use: string): Pick<ReadContext, 'fact'> => ({
    fact: (async <Value = Json>(id: FactId, options: Parameters<ReadContext['fact']>[1]) =>
      readFact(tx, check, use, id, options.mode === 'pinned' ? options.rev : undefined)) as ReadContext['fact'],
  });
  async function readPageAndPulse(tx: ReadTransaction, check: ExternalSourceCheck, use: string, fact: FactSnapshot, includePulse: boolean) {
    const view = await pageView(createCommandReadContext(tx, use), fact);
    return { view, pulseExtra: includePulse && pulse ? await textbookMasteryPulse(tx, check, view, pulse) : undefined };
  }
  async function previewProposal(tx: ReadTransaction, check: ExternalSourceCheck, input: unknown) {
    const edit = parseTextbookRevision(input);
    const read = checkedFactReader(tx, check, teaching);
    const pinned = await readFact(tx, check, teaching, edit.id, edit.expectedRev);
    await checkTextbookBasis(read, [...(textbookPageFrom(pinned).basis ?? []), ...(edit.basis ?? [])]);
    return previewTextbookRevision({ learner: tx.learner, read }, edit);
  }
  async function proposalView(
    tx: ReadTransaction, check: ExternalSourceCheck,
    proposal: { id: CommandId; input: unknown; state: 'pending' | 'confirmed' | 'rejected' | 'conflict' },
  ) {
    const edit = parseTextbookRevision(proposal.input);
    const { base, items: rawItems } = await previewProposal(tx, check, proposal.input);
    const current = await readFact(tx, check, STORAGE, base.id);
    let [items, rebaseable] = [rawItems, false];
    if (proposal.state === 'pending' && current.ref.rev !== edit.expectedRev) {
      ({ items, rebaseable } = filterRebasedPreviewItems(
        textbookPageFrom(await readFact(tx, check, teaching, edit.id, edit.expectedRev)), textbookPageFrom(current), rawItems,
      ));
    }
    const decision = await readRecordedCommand(tx, decisionId(proposal.id));
    return projectTextbookProposalView(
      proposal, base, items, current.ref.rev, decision?.receipt as CommandReceipt | undefined, decisionId(proposal.id), rebaseable,
    );
  }
  async function get(input: {
    learner: unknown; id: unknown; rev?: unknown; purpose?: unknown; expandAll?: boolean; preExamCalmShield?: boolean;
  }): Promise<
    | (TextbookPageView & { readonly elastic?: ElasticTextbookProjection; readonly preExamCalmShield?: boolean })
    | ReturnType<typeof legacyView>
  > {
    const { learner, purpose } = scopedRead(input);
    const alignment = await strategic.getAlignment().catch(() => null);
    const preExamCalmShield = input.preExamCalmShield ?? alignment?.campaignArc.policy.calmShield ?? false;
    return runRead(learner, async (tx, check) => {
      const fact = await readFact(tx, check, purpose, pageId(input.id), input.rev);
      if (fact.type === organizerNoteType) return legacyView(fact);
      if (fact.type !== textbookPageType) throw requestError(404, '这份内容不是个人教材或旧笔记。');
      const { view, pulseExtra } = await readPageAndPulse(tx, check, purpose, fact, input.rev === undefined);
      const masteryByBlock: Record<string, readonly ElasticMasteryConceptInput[]> = {};
      type PulseExtra = { masteryPulse?: { blocks?: readonly { blockId: string; concepts?: readonly ElasticMasteryConceptInput[] }[] } };
      const blocks = (pulseExtra as PulseExtra | undefined)?.masteryPulse?.blocks ?? [];
      for (const blk of blocks) if (blk.concepts?.length) masteryByBlock[blk.blockId] = blk.concepts;
      const elastic = projectElasticTextbook({
        page: { title: view.title, blocks: view.blocks }, asOf: new Date().toISOString(), masteryByBlock, preExamCalmShield,
        ...(input.expandAll ? { expandAllOverride: true } : {}),
        ...(alignment ? { campaignPhase: alignment.campaignArc.phase } : {}),
      });
      return { ...view, ...(pulseExtra ?? {}), elastic, preExamCalmShield };
    });
  }
  async function conflict(
    code: TextbookConflictError['code'], input: { learner: unknown; purpose?: unknown },
    originalEdit: TextbookRevision, requestId: string, previousReceipt?: CommandReceipt,
  ): Promise<never> {
    const current = await get({ learner: input.learner, id: originalEdit.id, purpose: input.purpose });
    if (current.kind !== 'textbook') throw requestError(409, '旧笔记是只读内容，不能作为教材修订。');
    throw new TextbookConflictError(code, current, originalEdit, requestId, previousReceipt);
  }
  return {
    get,
    minefield: async (input: { learner: unknown; id: unknown; rev?: unknown; purpose?: unknown }) => {
      const { learner, purpose } = scopedRead(input);
      return runRead(learner, async (tx, check) => {
        const fact = await readFact(tx, check, purpose, pageId(input.id), input.rev);
        if (fact.type !== textbookPageType) throw requestError(404, '这份内容不是个人教材。');
        const { view, pulseExtra } = await readPageAndPulse(tx, check, purpose, fact, input.rev === undefined);
        const mp = pulseExtra && 'masteryPulse' in pulseExtra ? pulseExtra.masteryPulse : undefined;
        return { minefield: await readTextbookMinefield(tx, check, view, mp) };
      });
    },
    proposals: async (input: { learner: unknown; id: unknown; preExamCalmShield?: boolean }) => {
      const learner = scopedLearner(input.learner);
      const id = parseInput(() => pageId(input.id));
      const calmShield = await readCalmShield(input.preExamCalmShield);
      return runRead(learner, async (tx, check) => {
        textbookPageFrom(await readFact(tx, check, STORAGE, id));
        const proposals = [];
        for (const proposal of await readCommandProposals(tx, reviseTextbookCommand, { id })) {
          try {
            const { proposalId, status, base } = await proposalView(tx, check, proposal);
            proposals.push({ proposalId, status, base });
          } catch (error) {
            if (!(isFactUnavailable(error) || (error instanceof Error && error.message === '教材依据已变更。'))) throw error;
          }
        }
        if (!calmShield) return { proposals };
        const visible = proposals.filter(p => p.status !== 'proposed');
        return { proposals: visible, suppressedByShield: true as const, hiddenCount: proposals.length - visible.length };
      }, translateWrite);
    },
    proposal: async (input: { learner: unknown; id: unknown }, proposalId: string, selection?: { blockIds: unknown }) => {
      const learner = scopedLearner(input.learner);
      const id = parseInput(() => pageId(input.id));
      const proposalKey = commandId(proposalId);
      const read = async (tx: ReadTransaction, check: ExternalSourceCheck) => {
        const [proposal] = await readCommandProposals(tx, reviseTextbookCommand, { id }, proposalKey);
        if (!proposal) throw requestError(404, '找不到教材提议。');
        return proposalView(tx, check, proposal);
      };
      if (!selection) return runRead(learner, read, translateWrite);
      const selected = parseInput(() => parseProposalBlockSelection(selection.blockIds));
      const decide = (tx: DbTransaction, resolver: Parameters<ReturnType<typeof contentHandler>['decideProposal']>[1]) =>
        contentHandler(learner, tx).decideProposal({
          learner, purpose: STORAGE, type: reviseTextbookCommand, id: decisionId(proposalKey), proposalId: proposalKey, selection: selected,
        }, resolver);
      if (!selected.length) {
        await hostFor(learner).lockedTx(tx => decide(tx, async (_inner, proposedInput) => {
          if (parseTextbookRevision(proposedInput).id !== id) throw requestError(404, '找不到教材提议。');
          return null;
        })).catch(translateWrite);
        return runRead(learner, read, translateWrite)
          .catch(() => ({ proposalId, status: 'rejected' as const, base: null, items: [], blockIds: [], result: null }));
      }
      return runRead(learner, read, translateWrite, async (tx, check) => {
        await read(tx, check);
        await decide(tx, async (inner, proposedInput) => {
          const edit = parseTextbookRevision(proposedInput);
          if (edit.id !== id) throw requestError(404, '找不到教材提议。');
          const preview = await previewProposal(inner, check, proposedInput);
          const current = await readFact(inner, check, STORAGE, id);
          const chosen = parseInput(() => selectTextbookEdits(preview, selected));
          if (current.ref.rev === edit.expectedRev) return chosen as Json;
          const baseFact = await readFact(inner, check, teaching, id, edit.expectedRev);
          await checkTextbookBasis(
            checkedFactReader(inner, check, STORAGE), [...(textbookPageFrom(current).basis ?? []), ...(edit.basis ?? [])],
          );
          return rebaseTextbookProposal(textbookPageFrom(baseFact), textbookPageFrom(current), current.ref.rev, chosen) as unknown as Json;
        });
        return read(tx, check);
      });
    },
    distillBlock: async (input: {
      learner?: unknown; pageId: unknown; classroomId: string; requestId: unknown;
      items: Parameters<typeof distillClassroomBlocks>[0]['items']; stickyBlockIds?: readonly string[];
      nowIso?: string; preExamCalmShield?: boolean;
    }) => {
      const learner = input.learner === undefined ? studioLearner : scopedLearner(input.learner);
      const id = parseInput(() => pageId(input.pageId));
      const requestId = clientRequest(input.requestId);
      const nowIso = input.nowIso ?? new Date().toISOString();
      const preExamCalmShield = await readCalmShield(input.preExamCalmShield);
      const candidates = distillClassroomBlocks({ classroomId: input.classroomId, items: input.items });
      return hostFor(learner).lockedTx(async tx => {
        const fact = await createCommandReadContext(tx, STORAGE).fact(id, { mode: 'following' });
        if (fact.type !== textbookPageType) throw requestError(404, '这份内容不是个人教材。');
        const basePage = textbookPageFrom(fact);
        const stickyIds = new Set<string>(input.stickyBlockIds ?? []);
        for (const blk of basePage.blocks)
          if (parseBlockInlineMetadata(blk).thoughtPin || classifyBlockLayer(blk) === 'thought_note') stickyIds.add(blk.id);
        const patch = applyClassroomDistillPatch({
          pageId: id, page: basePage, candidates, stickyBlockIds: stickyIds, nowIso, preExamCalmShield,
        });
        let currentRev = fact.ref.rev;
        const existingIds = new Set(basePage.blocks.map(b => b.id));
        if (!patch.suppressedByShield && patch.l1Applied.length > 0) {
          const byBlock = new Map<string, TextbookEdit>();
          for (const cand of patch.l1Applied) {
            const edit = candidateToEdit(cand, existingIds);
            byBlock.set(edit.blockId, edit);
          }
          const l1Input = {
            id, expectedRev: currentRev, clientEditSeq: currentRev + 1, edits: [...byBlock.values()], updateSource: 'material',
          };
          const l1Receipt = await contentHandler(learner, tx)({
            learner, actor: 'learner', purpose: STORAGE, type: reviseTextbookCommand,
            id: commandId(stableId('textbook-distill-l1', learner, id, requestId)), input: l1Input as unknown as Json,
          });
          currentRev = l1Receipt.wrote[0]!.rev;
          if (patch.l1Undo) {
            const nowMs = Date.parse(nowIso);
            for (const [k, rec] of classroomL1Undos) if (Date.parse(rec.undoRecord.expiresAt) <= nowMs) classroomL1Undos.delete(k);
            classroomL1Undos.set(patch.l1Undo.undoToken, {
              pageId: id, priorRev: fact.ref.rev, appliedRev: currentRev, undoRecord: patch.l1Undo,
            });
          }
        }
        const l2ProposalIds: CommandId[] = [];
        if (!patch.suppressedByShield && patch.l2Parked.length > 0) {
          const l2Purpose = fact.purpose.includes(teaching) || fact.purpose.includes('all') ? teaching : STORAGE;
          for (const parked of patch.l2Parked) {
            const l2Edit = candidateToEdit(parked.candidate, new Set(existingIds));
            const pId = commandId(stableId('textbook-distill-l2', learner, id, requestId, parked.patchId));
            const l2Input = { id, expectedRev: currentRev, clientEditSeq: currentRev + 1, edits: [l2Edit], updateSource: 'material' };
            await contentHandler(learner, tx)({
              learner, actor: 'companion', purpose: l2Purpose, type: reviseTextbookCommand, id: pId, input: l2Input as unknown as Json,
            });
            l2ProposalIds.push(pId);
          }
        }
        return {
          pageId: id, rev: currentRev, suppressedByShield: patch.suppressedByShield, l1Applied: patch.l1Applied,
          ...(patch.l1Undo ? { l1Undo: patch.l1Undo, undoToken: patch.l1Undo.undoToken } : {}),
          l2Parked: patch.l2Parked, l2ProposalIds, l2Archived: patch.l2Archived, skippedBlockIds: patch.skippedBlockIds,
          href: `/textbooks/page#textbook=${encodeURIComponent(id)}`,
        };
      }).catch(translateWrite);
    },
    undo: async (input: { learner: unknown; id: unknown; nowIso?: string }, token: unknown) => {
      const learner = scopedLearner(input.learner);
      const id = parseInput(() => pageId(input.id));
      const runUndoWrite = async (
        tx: DbTransaction, scope: string, tokenKey: string, priorRev: number, appliedRev: number, blockIds: readonly string[],
      ) => {
        const head = await createCommandReadContext(tx, STORAGE).fact(id, { mode: 'following' });
        const undoInput = head.ref.rev === appliedRev
          ? { id, expectedRev: appliedRev, priorRev }
          : { id, expectedRev: head.ref.rev, priorRev, appliedRev, blockIds };
        return contentHandler(learner, tx)({
          learner, actor: 'learner', purpose: STORAGE, type: undoTextbookCommand,
          id: commandId(stableId(scope, learner, id, tokenKey)), input: undoInput as unknown as Json,
        });
      };
      if (typeof token === 'string' && token.startsWith('undo:classroom-patch:')) {
        const entry = classroomL1Undos.get(token);
        if (!entry || entry.pageId !== id) throw requestError(404, '找不到可撤回的课堂沉淀。');
        return hostFor(learner).lockedTx(async tx => {
          const current = await createCommandReadContext(tx, STORAGE).fact(id, { mode: 'following' });
          const rolled = rollbackClassroomPatchL1({
            page: textbookPageFrom(current), undoRecord: entry.undoRecord,
            undoToken: token, nowIso: input.nowIso ?? new Date().toISOString(),
          });
          if (!rolled.ok) {
            if (rolled.reason === 'expired') classroomL1Undos.delete(token);
            throw requestError(rolled.reason === 'expired' ? 409 : 400, rolled.reason === 'expired' ? '10 秒撤销窗口已过。' : '撤销令牌无效。');
          }
          const receipt = await runUndoWrite(
            tx, 'textbook-distill-undo', token, entry.priorRev, entry.appliedRev, entry.undoRecord.appliedBlockIds,
          );
          classroomL1Undos.delete(token);
          return { status: 'reverted' as const, ref: receipt.wrote[0]!, restoredBlockIds: rolled.restoredBlockIds };
        }).catch(translateWrite);
      }
      const undoToken = parseInput(() => commandId(key(token)));
      return hostFor(learner).lockedTx(async tx => {
        const rec = await readRecordedCommand(tx, undoToken);
        const recIn = rec && typeof rec.input === 'object' && rec.input && 'input' in rec.input
          ? (rec.input as { input?: { id?: string; expectedRev?: number; edits?: readonly { kind?: string; blockId?: string }[] } }).input
          : undefined;
        const applied = (rec?.receipt as CommandReceipt | undefined)?.wrote?.[0];
        const edit0 = recIn?.edits?.length === 1 ? recIn.edits[0] : undefined;
        if (
          rec?.state === 'done' && rec.type === reviseTextbookCommand && applied?.id === id && recIn?.id === id &&
          edit0?.kind === 'insert_after' && edit0.blockId?.startsWith('assist-') && typeof recIn.expectedRev === 'number'
        ) {
          const receipt = await runUndoWrite(tx, 'textbook-assist-undo', undoToken, recIn.expectedRev, applied.rev, [edit0.blockId]);
          return { status: 'reverted' as const, ref: receipt.wrote[0]! };
        }
        return undoTextbookReceipt({
          read: createCommandReadContext(tx, STORAGE),
          recorded: async cmdId => (await readRecordedCommand(tx, cmdId)) ?? undefined,
          send: req => contentHandler(learner, tx)(req),
        }, {
          learner, page: id, token: undoToken, decisionId: async (_l, _p, pId) => decisionId(pId),
          storageProposalId: async (_l, _p, cId) => commandId(stableId('textbook-storage-proposal', cId)),
        });
      }).catch(error => {
        if (isFactReadDenied(error) && error.reason === 'retracted') throw requestError(409, '教材已撤回。');
        return translateWrite(error);
      });
    },
    list: async (input: { learner: unknown; purpose?: unknown; shelf?: boolean }) => {
      const { learner, purpose } = scopedRead(input);
      return runRead(learner, async (tx, check) => {
        const ids = await listFactIds(tx, { types: [textbookPageType, organizerNoteType], order: 'changed_desc' });
        const [pages, legacyNotes]: [TextbookSummary[], TextbookSummary[]] = [[], []];
        const shelfSnap = input.shelf ? (await loadAuthorizedRecordFlowSnapshot(tx, { purpose: STORAGE })).snap : undefined;
        for (const id of ids) {
          const fact = await readAvailable(() => readFact(tx, check, purpose, id));
          if (!fact) continue;
          const tb = fact.type === textbookPageType ? textbookPageFrom(fact) : undefined;
          if (tb?.archived) continue;
          const view = tb ? {
            title: tb.title, kind: 'textbook' as const, readOnly: false,
            ...(shelfSnap ? { ...textbookShelfPage(tb), ...textbookShelfMetadata(shelfSnap, fact.ref.id) } : {}),
          } : { title: organizerNote(fact.value).title, kind: 'legacyNote' as const, readOnly: true };
          (tb ? pages : legacyNotes).push({ id, rev: fact.ref.rev, purpose: fact.purpose, ...view } as TextbookSummary);
        }
        return { pages, legacyNotes };
      });
    },
    claim: async (input: { learner: unknown; id: unknown }, claim: Record<string, unknown>) => {
      const learner = scopedLearner(input.learner);
      if (!pulse || !issueBank) throw requestError(404, '教材快检未开放。');
      const id = parseInput(() => pageId(input.id));
      const selected = parseInput(() => parseTextbookPulseClaim(claim, id));
      return runRead(learner, async (tx, check) => {
        const fact = await readFact(tx, check, teaching, id);
        if (fact.type !== textbookPageType) throw requestError(404, '这份内容不是教材。');
        const { pulseExtra } = await readPageAndPulse(tx, check, teaching, fact, true);
        if (!textbookPulseClaimMatches(pulseExtra!, selected)) throw requestError(409, '这道快检题当前不可领取。');
        return null;
      }, translateWrite, tx => issueBank(tx, {
        requestId: selected.requestId, questionRefs: [{ id: selected.id, rev: selected.rev }],
        ...(selected.deletionWatermark !== undefined ? { deletionWatermark: selected.deletionWatermark } : {}),
      }));
    },
    openBlock: async (input: { learner: unknown; id: unknown; rev?: unknown; blockId: unknown; mode?: unknown; purpose?: unknown }) => {
      const { learner, purpose } = scopedRead(input);
      return runRead(learner, async (tx, check) => {
        const read = createCommandReadContext(tx, purpose);
        const base = await readFact(tx, check, purpose, pageId(input.id), input.rev);
        if (base.type !== textbookPageType) throw requestError(404, '旧笔记没有教材块。');
        const mode = input.mode ?? 'pinned';
        if (mode !== 'pinned' && mode !== 'following') return invalid('教材块定位方式无效。');
        const opened = await openTextbookBlock(read, base.ref, key(input.blockId), mode);
        await readFact(tx, check, purpose, opened.ref.id, opened.ref.rev);
        const source = await checkBodyReference(read, learner, opened.block.id, opened.block.body);
        return { kind: 'textbookBlock' as const, ...opened, source };
      });
    },
    create: async (input: {
      learner: unknown; id?: unknown; requestId: unknown; clientEditSeq: unknown; purpose?: unknown; page: unknown;
    }): Promise<TextbookWriteReceipt> => {
      const learner = scopedLearner(input.learner);
      const requestId = clientRequest(input.requestId);
      const purposes = parseInput(() => creationPurposes(input.purpose));
      const page = parseInput(() => parseTextbookPage(input.page));
      const id = input.id === undefined
        ? factId(stableId('textbook-page', learner, requestId, canonicalJsonString(page))) : pageId(input.id);
      const clientEditSeq = parseInput(() => editSequence(input.clientEditSeq));
      const receipt = await hostFor(learner).boundHandler([contentModule], hooks)({
        purpose: purposes.access, type: createTextbookCommand,
        id: commandId(stableId('textbook-command', learner, createTextbookCommand, requestId)),
        input: { id, clientEditSeq, purpose: purposes.fact, page } as unknown as Json,
      }).catch(translateWrite);
      return writeReceipt(receipt, requestId, { id, clientEditSeq, expectedRev: null });
    },
    revise: async (input: {
      learner: unknown; id: unknown; expectedRev: unknown; clientEditSeq: unknown; edits: unknown; requestId: unknown; purpose?: unknown;
    }): Promise<TextbookWriteReceipt> => {
      const { learner, purpose } = scopedRead(input);
      const requestId = clientRequest(input.requestId);
      const originalEdit = parseInput(() => parseTextbookRevision({
        id: input.id, expectedRev: input.expectedRev, clientEditSeq: input.clientEditSeq, edits: input.edits,
      }));
      const cmdKey = commandId(stableId('textbook-command', learner, reviseTextbookCommand, requestId));
      try {
        const outcome = await hostFor(learner).lockedTx(async tx => {
          const { rows: [prior] } = await findTextbookEditReceipt(
            tx, reviseTextbookCommand, purpose, originalEdit.id, String(originalEdit.clientEditSeq),
          );
          if (prior && prior.id !== cmdKey) {
            const priorInput = typeof prior.input === 'string' ? JSON.parse(prior.input) : prior.input;
            const same = canonicalJsonString((priorInput as { input: unknown }).input) === canonicalJsonString(originalEdit);
            return { kind: same ? ('replay' as const) : ('conflict' as const), receipt: prior.receipt };
          }
          return {
            kind: 'written' as const,
            receipt: await contentHandler(learner, tx)({
              learner, actor: 'learner', purpose, type: reviseTextbookCommand, id: cmdKey, input: originalEdit as unknown as Json,
            }),
          };
        });
        return outcome.kind === 'conflict'
          ? conflict('CLIENT_EDIT_SEQ_CONFLICT', input, originalEdit, requestId, outcome.receipt)
          : writeReceipt(outcome.receipt, requestId, originalEdit);
      } catch (error) {
        if (
          error instanceof Error &&
          (error.message === '目标事实不是教材页。' || error.message === `Fact type is not registry-owned: ${originalEdit.id}`) &&
          (await get({ learner, id: originalEdit.id, purpose: input.purpose })).kind === 'legacyNote'
        ) throw requestError(409, '旧笔记保留原所有者，只能读取，不能作为教材修订。');
        const { kind } = classifyKernelError(error);
        if (kind === 'revision_conflict' || (error instanceof Error && error.message === 'Fact update conflict'))
          return conflict('REVISION_CONFLICT', input, originalEdit, requestId);
        if (kind === 'duplicate_command') return conflict('REQUEST_ID_CONFLICT', input, originalEdit, requestId);
        return translateWrite(error);
      }
    },
    generate: async (input: Record<string, unknown>, signal?: AbortSignal) => {
      const learner = input.learner === undefined ? studioLearner : scopedLearner(input.learner);
      const requestId = clientRequest(input.requestId);
      const mode = input.mode ?? 'full';
      if (mode !== 'full' && mode !== 'cheatsheet') return invalid('教材模式无效。');
      const topic = typeof input.topic === 'string' ? input.topic.trim() : '';
      const conceptId = input.conceptId === undefined ? undefined : parseInput(() => pageId(input.conceptId));
      if (!topic && !conceptId) invalid('请提供主题或知识点标识。');
      const { authored, context, witnesses } = await runAuthorizedModelRoute('authoring', async (resolution, audit) => {
        const { context, witnesses, snapshots } = await hostFor(learner).snapshot(async tx => {
          const { snap, snapshots } = await loadAuthorizedRecordFlowSnapshot(tx, { purpose: teaching, maySend: resolution.maySend });
          const [heldFactIds, assembledContext, mistakeCrystals] = await Promise.all([
            listMemoryHolds(tx),
            assembleCtx(tx, mode === 'cheatsheet' ? 'textbook_cheatsheet' : 'textbook_full', resolution.maySend, {
              ...(topic ? { query: topic } : {}), ...(conceptId ? { anchorIds: [conceptId] } : {}),
            }),
            readMistakeCrystals(tx, resolution.maySend),
          ]);
          const ctx = withMistakeCrystals(
            mistakeCrystals.crystals,
            buildConceptAuthoringContext(
              { ...(topic ? { topic } : {}), ...(conceptId ? { conceptId } : {}), mode }, snap, { heldFactIds, assembledContext },
            ),
          );
          if (!ctx.hasSufficientBasis)
            throw new RequestError(404, '当前还没有足够的学习资料或练习记录作为教材依据。', 'no_sufficient_basis');
          const witnessIds = [
            ...ctx.witnessFactIds, ...(ctx.concept ? [ctx.concept.id] : []), ...ctx.sourceSnippets.map(s => s.id),
          ];
          return { context: ctx, snapshots, witnesses: authoringWitnesses(snapshots, witnessIds) };
        });
        if (!context.topic?.trim()) throw new RequestError(400, '缺少教材主题，无法生成教材。');
        const authored = await runConfirmedEndpointEffect(db, {
          scope: 'textbook-generate', requestId: effectReqId(resolution, requestId),
          learner, signal, purpose: teaching, maySend: resolution.maySend, facts: snapshots, authorize: resolution.authorize,
          input: { mode, topic, ...(conceptId ? { conceptId } : {}), provider: resolution.provider.model } as Json,
          missing: () => new Error('教材模型未给出确定回执。'),
        }, async providerEffectId => {
          const output = await authorFn(context, {
            mode, provider: resolution.provider, requestId: providerEffectId, ...(signal ? { signal } : {}),
          });
          return { ...output, servedModelAudit: audit(output.usage.reportedModel) };
        });
        await resolution.authorize?.();
        return {
          result: { authored, context, witnesses },
          ...(authored.usage.reportedModel ? { servedModel: authored.usage.reportedModel } : {}),
        };
      }, { loadProvider: authoring?.loadProvider, signal }).catch(rethrowEndpointError);
      const built = await buildAuthoredTextbookCommands({
        requestId, draft: authored.draft, purpose: teaching,
        context: {
          hasSufficientBasis: true, topic: context.topic,
          ...(context.concept ? { conceptId: context.concept.id } : {}), witnesses,
        },
      }).catch(rethrowEndpointError);
      const bound = hostFor(learner).boundHandler([contentModule], hooks);
      for (const cmd of built.commands) {
        await bound({
          actor: 'companion', purpose: teaching, type: cmd.type,
          id: commandId(stableId('textbook-generate', requestId, cmd.key)), input: cmd.input,
        }).catch(translateWrite);
      }
      return {
        ...built.summary, href: `/textbooks/page#textbook=${encodeURIComponent(built.summary.id)}`,
        undo_token: commandId(stableId('textbook-generate', requestId, 'page')),
      };
    },
    assist: async (
      input: { learner?: unknown; id: unknown; requestId?: unknown; blockId?: unknown; action?: unknown; note?: unknown },
      signal?: AbortSignal,
    ) => {
      const learner = input.learner === undefined ? studioLearner : scopedLearner(input.learner);
      const id = parseInput(() => pageId(input.id));
      const requestId = clientRequest(input.requestId);
      const blockId = parseInput(() => key(input.blockId));
      const action = input.action;
      if (action !== 'analogy' && action !== 'interactive_lab' && action !== 'micro_check') return invalid('共创助手动作无效。');
      if (input.note !== undefined && typeof input.note !== 'string') return invalid('补充说明无效。');
      const note = typeof input.note === 'string' && input.note.trim() ? input.note.trim().slice(0, 240) : undefined;
      const snap = await runRead(learner, async (tx, check) => {
        const fact = await readFact(tx, check, STORAGE, id);
        if (fact.type !== textbookPageType) throw requestError(404, '这份内容不是个人教材。');
        const page = textbookPageFrom(fact);
        const idx = page.blocks.findIndex(b => b.id === blockId);
        if (idx < 0) throw requestError(404, '找不到目标段落。');
        const targetText = extractBlockSummaryText(page.blocks[idx]!.body) || page.title;
        const surroundingContext = page.blocks.slice(Math.max(0, idx - 2), Math.min(page.blocks.length, idx + 3))
          .filter(b => b.id !== blockId).map(b => extractBlockSummaryText(b.body)).filter(Boolean).join('\n').slice(0, 1_600);
        const readPurpose = fact.purpose.includes(teaching) || fact.purpose.includes('all') ? teaching : STORAGE;
        return { fact, page, targetText, surroundingContext, readPurpose };
      });
      const assisted = await runAuthorizedModelRoute('authoring', async (resolution, audit) => {
        if (!resolution.maySend(snap.fact)) throw requestError(403, '当前模型尚未获准读取该教材。');
        const assembledContext = await hostFor(learner).snapshot(tx =>
          assembleCtx(tx, 'textbook_full', resolution.maySend, { query: `${snap.page.title} ${snap.targetText}`.slice(0, 160) })
            .catch(() => undefined),
        );
        const out = await runConfirmedEndpointEffect(db, {
          scope: 'textbook-assist', requestId: effectReqId(resolution, requestId),
          learner, signal, purpose: snap.readPurpose, maySend: resolution.maySend,
          facts: new Map([[snap.fact.ref.id, snap.fact]]), authorize: resolution.authorize,
          input: { id, blockId, action, ...(note ? { note } : {}), provider: resolution.provider.model } as Json,
          missing: () => new Error('共创助手未给出确定回执。'),
        }, async providerEffectId => {
          const output = await assistFn({
            pageTitle: snap.page.title, targetText: snap.targetText, action,
            ...(snap.surroundingContext ? { surroundingContext: snap.surroundingContext } : {}),
            ...(note ? { note } : {}), ...(assembledContext ? { assembledContext } : {}),
          }, { provider: resolution.provider, requestId: providerEffectId, ...(signal ? { signal } : {}) });
          return { ...output, servedModelAudit: audit(output.usage.reportedModel) };
        });
        await resolution.authorize?.();
        return { result: out, ...(out.usage.reportedModel ? { servedModel: out.usage.reportedModel } : {}) };
      }, { loadProvider: authoring?.loadProvider, signal }).catch(rethrowEndpointError);
      const cmdId = commandId(stableId('textbook-assist', learner, id, requestId));
      const insertedBlockId = `assist-${stableId('textbook-assist-blk', learner, id, requestId).slice(-16).toLowerCase()}`;
      const handled = await hostFor(learner).lockedTx(async tx => {
        const recorded = await readRecordedCommand(tx, cmdId);
        if (recorded?.state === 'done') return (recorded.receipt as CommandReceipt).wrote[0]!.rev;
        const current = await createCommandReadContext(tx, STORAGE).fact(id, { mode: 'following' });
        if (current.type !== textbookPageType) throw requestError(404, '这份内容不是个人教材。');
        if (!textbookPageFrom(current).blocks.some(b => b.id === blockId)) throw requestError(404, '找不到目标段落。');
        const edit = { kind: 'insert_after' as const, blockId: insertedBlockId, afterId: blockId, body: assisted.body };
        const receipt = await contentHandler(learner, tx)({
          learner, actor: 'learner', purpose: STORAGE, type: reviseTextbookCommand, id: cmdId,
          input: { id, expectedRev: current.ref.rev, clientEditSeq: current.ref.rev + 1, edits: [edit] } as unknown as Json,
        });
        return receipt.wrote[0]!.rev;
      }).catch(translateWrite);
      return { id, rev: handled, insertedBlockId, action, undo_token: cmdId, page: await get({ learner, id }) };
    },
  };
}
export const createTextbookCommand = 'content.createTextbookPage';
export const reviseTextbookDraftCommand = 'content.reviseTextbookDraft';
export const reviseTextbookCommand = 'content.reviseTextbookPage';
export const undoTextbookCommand = 'content.undoTextbookWrite';
const followingRead = { mode: 'following' } as const;
const savePageRetry = { tool: 'save_page' as const, args: {}, why: '按工具声明提供新建字段或局部修改。' };
const reopenTextbookAction = (refs: string | string[]) => ({ tool: 'open_learning' as const, args: { refs }, why: '重新打开当前获准的依据及页版本。' });
export function openWorkspaceTextbook(options: {
  db: Db; turn: string; authorize(tx: ReadTransaction): Promise<void>; maySend: WorkspaceSourceRecipient;
  opened: ReadonlyMap<string, WorkspaceWitness>; basis(): readonly WorkspaceWitness[];
  currentPage?: { id: string; rev: number } | undefined; saved(receipt: WorkspaceWriteReceipt, witness?: WorkspaceWitness): void;
}) {
  const { db, turn, opened } = options;
  const host = studioHost(db, { actor: 'companion' });
  const reader = (tx: ReadTransaction) => purposeReader(tx, options.maySend);
  const err = (
    code: Parameters<typeof learningToolError>[0], field: string, message: string,
    next = savePageRetry as Parameters<typeof learningToolError>[3],
  ) => learningToolError(code, field, message, next);
  return async (args: Record<string, unknown>, step: number) => {
    let parsed: ReturnType<typeof parseSavePage>;
    try { parsed = parseSavePage(args); } catch (cause) {
      return err('invalid_args', 'args', cause instanceof Error ? cause.message : '教材保存参数无效。');
    }
    const links = args.links ?? [];
    if (!Array.isArray(links) || links.length > openLearningLimit || !links.every(l => typeof l === 'string'))
      return err('invalid_args', 'links', '请提供至多 8 个本轮已打开的来源引用。');
    const references = (links as string[]).map(parseLearningReference);
    if (references.some(r => !r)) return err('invalid_args', 'links', '请使用记录 id 或 sourceRef。');
    const missingLink = findUnopenedTextbookLink(references.filter((r): r is NonNullable<typeof r> => Boolean(r)), opened);
    if (missingLink) return err('evidence_not_opened', 'links', '请先打开要使用的来源。', reopenTextbookAction(missingLink));
    const cmdKey = commandId(stableId('save-page-command', turn, String(step)));
    const base = parsed.kind === 'patch'
      ? (parsed.ref === 'current_page' ? options.currentPage : parseLearningReference(parsed.ref)) : undefined;
    const selectedId = typeof base === 'string' ? base : base && ('fact' in base ? base.fact.id : base.id);
    const id = factId(selectedId ?? stableId('save-page', turn, String(step)));
    if (parsed.kind === 'patch' && !base) return err('invalid_args', 'ref', '请使用已打开的个人教材引用。', reopenTextbookAction(parsed.ref));
    if (violatesTextbookBlockAnchor(base, parsed)) return err('invalid_args', 'patch', '块引用只可修改该块或在其后插入。', reopenTextbookAction(id));
    const finishSaved = (rev: number, title: string, epoch: string) => {
      options.saved(
        { id, rev, title, page: { status: 'saved', undo_token: cmdKey } },
        { id, rev, type: textbookPageType, epoch, mode: 'pinned' },
      );
      return { ok: true, status: 'saved', ref: id, rev, undo_token: cmdKey };
    };
    try {
      const basis = parseTextbookBasis(
        options.basis().filter(w => w.id !== id).map(({ id: wId, rev, epoch, type }) => ({ id: wId, rev, epoch, type })),
      );
      const handle = host.boundHandler([await studioModule('content')], {
        ...createStudioCommandHooks({ afterFactsChanged: options.authorize }),
        async beforeProposal(tx, request) {
          await options.authorize(tx);
          const input = parseTextbookRevision(request.input);
          const read = reader(tx);
          if ((await read.fact(input.id, followingRead)).ref.rev !== input.expectedRev)
            throw new Error(`Fact revision conflict: ${input.id}`);
          await checkTextbookBasis(read, input.basis ?? []);
        },
      });
      if (parsed.kind === 'create') {
        const receipt = await handle({
          purpose: teaching, id: cmdKey, type: createTextbookCommand,
          input: { id, clientEditSeq: step, purpose: [STORAGE, teaching], page: { ...parsed.page, basis } },
        });
        return finishSaved(receipt.wrote[0]!.rev, parsed.page.title, '0');
      }
      const pinned = base && typeof base !== 'string' ? ('fact' in base ? base.fact.rev : base.rev) : undefined;
      const openedHead = [...opened.values()].reverse()
        .find(w => w.id === id && w.type === textbookPageType && (pinned === undefined || w.rev === pinned));
      if (!openedHead) return err('evidence_not_opened', 'ref', '本轮尚未打开这份教材版本。', reopenTextbookAction(id));
      if (parsed.expectedRev !== undefined && parsed.expectedRev !== openedHead.rev)
        return err('version_conflict', 'expected_rev', '预期版本和已打开版本不一致。', reopenTextbookAction(id));
      const input = parseTextbookRevision({ id, expectedRev: openedHead.rev, clientEditSeq: step, edits: parsed.edits, basis });
      const plan = await host.snapshot(async tx => {
        const read = reader(tx);
        const [current, existing] = await Promise.all([read.fact(id, followingRead), readRecordedCommand(tx, cmdKey)]);
        if (!existing && current.ref.rev !== input.expectedRev) throw new Error(`Fact revision conflict: ${id}`);
        await checkTextbookBasis(read, input.basis ?? []);
        const [draft, preview, baseFact] = await Promise.all([
          existing ? existing.type === reviseTextbookDraftCommand : isUneditedCompanionDraft(tx, id),
          previewTextbookRevision({ learner: tx.learner, read }, input),
          read.fact(id, { mode: 'pinned', rev: input.expectedRev }),
        ]);
        await checkTextbookBasis(read, textbookPageFrom(baseFact).basis ?? []);
        return { title: textbookPageFrom(baseFact).title, epoch: current.accessEpoch, draft, preview };
      });
      const previewFailure = findTextbookPreviewFailure(plan.draft, plan.preview.items);
      if (previewFailure) return err('invalid_args', 'patch', previewFailure, reopenTextbookAction(id));
      const receipt = await handle({
        purpose: teaching, id: cmdKey, type: plan.draft ? reviseTextbookDraftCommand : reviseTextbookCommand, input,
      });
      if (receipt.state === 'proposed') {
        options.saved({ id, rev: input.expectedRev, title: plan.title, page: { status: 'proposed', proposalId: cmdKey } });
        return {
          ok: true, status: 'proposed', ref: id, rev: input.expectedRev, proposalId: cmdKey,
          base: plan.preview.base, items: plan.preview.items,
        };
      }
      return finishSaved(receipt.wrote[0]!.rev, plan.title, plan.epoch);
    } catch (cause) {
      if (isFactUnavailable(cause))
        return err('access_revoked', 'ref', '本轮打开的教材或来源已不可用。', reopenTextbookAction(selectedId ?? (links as string[])));
      if (isKernelErrorKind(cause, 'revision_conflict'))
        return err('version_conflict', 'expected_rev', '教材版本已变更，请重新打开。', reopenTextbookAction(id));
      const classified = cause instanceof Error ? classifyWorkspaceTextbookWriteError(cause.message) : null;
      if (classified) {
        const next = classified.reopen
          ? reopenTextbookAction(classified.code === 'basis_stale' ? (selectedId ?? (links as string[])) : id) : savePageRetry;
        return err(classified.code, classified.field, classified.message, next);
      }
      throw cause;
    }
  };
}
