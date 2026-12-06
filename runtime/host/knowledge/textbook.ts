import type { ProviderSettings } from '@mangekyo/executor-llm-transport/settings';
import { authorTextbookWithModel } from '../../../executors/teaching/skills/textbook-author-skill.ts';
import { canonicalJsonString } from '../../../kernel/src/commands/canonical.ts';
import { readCommandProposals, readRecordedCommand } from '../../../kernel/src/commands/handle.ts';
import {
  classifyKernelError, commandId, createCommandReadContext, factId, FactReadDeniedError, isFactReadDenied,
  isFactUnavailable, learnerId, listFactIds, mapKernelError, readAvailable, stableId,
  type CommandHooks, type CommandId, type CommandReceipt, type Db, type DbTransaction, type ExternalSourceCheck,
  type FactId, type FactSnapshot, type Json, type LearnerId, type ReadContext, type ReadTransaction, type Revision,
} from '../../../kernel/src/host-api.ts';
import type { LoadedModule } from '../../../kernel/src/loader.ts';
import { organizerNote, organizerNoteType, projectLegacyTextbookNote as legacyView } from '../../../modules/activity/organizer-values.ts';
import { sourceReference } from '../../../modules/activity/source-values.ts';
import { parseTextbookPulseClaim, textbookPulseClaimMatches } from '../../../modules/activity/textbook-pulse-evidence.ts';
import { listMemoryHolds } from '../research/research-reads.ts';
import { readMistakeCrystals, withMistakeCrystals } from '../../../modules/companion/mistake-crystal-read.ts';
import { editSequence, key, pageId, revision } from '../../../modules/content/views/parse.ts';
import { buildAuthoredTextbookCommands } from '../../../modules/content/textbook-authoring.ts';
import type { L2ParkedPatch } from '../../../modules/content/textbook-classroom-patch.ts';
import { filterRebasedPreviewItems, rebaseTextbookProposal } from '../../../modules/content/textbook-diff.ts';
import { parseTextbookRevision, previewTextbookRevision, selectTextbookEdits, type TextbookRevision } from '../../../modules/content/textbook-edits.ts';
import { projectElasticTextbook, type ElasticMasteryConceptInput, type ElasticTextbookProjection } from '../../../modules/content/textbook-elastic.ts';
import { checkTextbookBasis, openTextbookBlock, parseTextbookPage, textbookPageFrom, textbookPageType } from '../../../modules/content/views/textbook-page.ts';
import { undoTextbookReceipt } from '../../../modules/content/textbook-undo-receipt.ts';
import {
  accessPurpose, checkBodyReference, classifyTextbookWriteError, creationPurposes, pageView, parseProposalBlockSelection,
  projectTextbookProposalView, TextbookConflictError, TextbookReferenceScopeError, textbookShelfPage,
  textbookWriteReceipt as writeReceipt, type TextbookPageView, type TextbookSummary, type TextbookWriteReceipt,
} from '../../../modules/content/textbook-view.ts';
import { buildConceptAuthoringContext } from '../../../modules/learner/authoring-context.ts';
import { projectQuietMasteryMirror } from '../../../modules/learner/mastery-mirror.ts';
import { textbookShelfMetadata } from '../../../modules/learner/views/record-flow.ts';
import { clientRequest, isRequestError, RequestError, requestError, rethrowEndpointError, runAuthorizedModelRoute, runConfirmedEndpointEffect } from '../core/endpoint-kit.ts';
import { checkStudioExternalFact, confirmExternalSourceRead } from '../core/external-source-host.ts';
import { parseRequest, purpose as teaching, studioHost, studioLearner } from '../core/identity.ts';
import { authoringWitnesses, loadAuthorizedRecordFlowSnapshot } from '../core/record-flow.ts';
import { findTextbookEditReceipt } from '../core/studio-reads.ts';
import { createLearnerContextAssembler } from './learner-context.ts';
import { resolveSource } from './source-read.ts';
import { openStrategicAlignment } from './strategic-alignment.ts';
import { readTextbookMinefield } from './textbook-minefield.ts';
import { textbookMasteryPulse, type TextbookPulseHost } from './textbook-pulse.ts';
import { createTextbookCommand, reviseTextbookCommand } from './workspace-textbook.ts';

export { TextbookConflictError };
const STORAGE = 'storage';
const EMPTY_PARKED: readonly L2ParkedPatch[] = [];

export function openTextbook(
  db: Db, contentModule: LoadedModule, hooks: CommandHooks, pulse?: TextbookPulseHost,
  issueBank?: (tx: DbTransaction, input: { requestId: string; questionRefs: readonly { id: FactId; rev: Revision }[]; deletionWatermark?: string }) => Promise<{ id: FactId }>,
  authoring?: { loadProvider?: () => Promise<ProviderSettings>; authorTextbook?: typeof authorTextbookWithModel },
) {
  const hostFor = (learner: LearnerId) => studioHost(db, { learner });
  const contentHandler = (learner: LearnerId, tx?: DbTransaction) => hostFor(learner).commandHandler([contentModule], hooks, tx);
  const strategic = openStrategicAlignment(db);
  const authorFn = authoring?.authorTextbook ?? authorTextbookWithModel;
  const decisionId = (proposalId: string) => commandId(stableId('textbook-proposal-decision', proposalId));
  const invalid = (message: string): never => { throw requestError(400, message); };
  const parseInput = <T>(parse: () => T) => parseRequest(parse, '教材数据无效。');
  const scopedLearner = (v: unknown): LearnerId => {
    if (typeof v !== 'string') return invalid('学习者标识无效。');
    try {
      return learnerId(v);
    } catch {
      return invalid('学习者标识无效。');
    }
  };
  const scopedRead = (input: { learner: unknown; purpose?: unknown }) =>
    ({ learner: scopedLearner(input.learner), purpose: parseInput(() => accessPurpose(input.purpose)) });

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
    const fact = await createCommandReadContext(tx, use).fact(pageId(id), rev === undefined ? { mode: 'following' } : { mode: 'pinned', rev: revision(rev) });
    await checkStudioExternalFact(tx, fact, STORAGE, 'learner');
    const sources: FactSnapshot[] = [fact];
    if (fact.type === textbookPageType) {
      const page = textbookPageFrom(fact);
      if ((page.basis?.length || page.blocks.some(({ body }) => body.kind === 'reference' || body.kind === 'image')) &&
          !(await resolveSource(tx, sourceReference(fact, { kind: 'whole' }), { recipient: 'learner', track: s => sources.push(s) }))) {
        throw new FactReadDeniedError('recipient', '教材的来源已不可用。');
      }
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

  async function proposalView(tx: ReadTransaction, check: ExternalSourceCheck, proposal: { id: CommandId; input: unknown; state: 'pending' | 'confirmed' | 'rejected' | 'conflict' }) {
    const edit = parseTextbookRevision(proposal.input);
    const { base, items: rawItems } = await previewProposal(tx, check, proposal.input);
    const current = await readFact(tx, check, STORAGE, base.id);
    let items = rawItems;
    let rebaseable = false;
    if (proposal.state === 'pending' && current.ref.rev !== edit.expectedRev) {
      ({ items, rebaseable } = filterRebasedPreviewItems(textbookPageFrom(await readFact(tx, check, teaching, edit.id, edit.expectedRev)), textbookPageFrom(current), rawItems));
    }
    const decision = await readRecordedCommand(tx, decisionId(proposal.id));
    return projectTextbookProposalView(proposal, base, items, current.ref.rev, decision?.receipt as CommandReceipt | undefined, decisionId(proposal.id), rebaseable);
  }

  async function get(input: { learner: unknown; id: unknown; rev?: unknown; purpose?: unknown; expandAll?: boolean }): Promise<(TextbookPageView & { readonly elastic?: ElasticTextbookProjection; readonly preExamCalmShield?: boolean; readonly parkedPatches?: readonly L2ParkedPatch[] }) | ReturnType<typeof legacyView>> {
    const { learner, purpose } = scopedRead(input);
    const alignment = await strategic.getAlignment().catch(() => null);
    const preExamCalmShield = alignment?.campaignArc.policy.calmShield ?? false;
    return runRead(learner, async (tx, check) => {
      const fact = await readFact(tx, check, purpose, pageId(input.id), input.rev);
      if (fact.type === organizerNoteType) return legacyView(fact);
      if (fact.type !== textbookPageType) throw requestError(404, '这份内容不是个人教材或旧笔记。');
      const { view, pulseExtra } = await readPageAndPulse(tx, check, purpose, fact, input.rev === undefined);
      const masteryByBlock: Record<string, readonly ElasticMasteryConceptInput[]> = {};
      for (const blk of (pulseExtra as { masteryPulse?: { blocks?: readonly { blockId: string; concepts?: readonly ElasticMasteryConceptInput[] }[] } } | undefined)?.masteryPulse?.blocks ?? []) {
        if (blk.concepts?.length) masteryByBlock[blk.blockId] = blk.concepts;
      }
      const elastic = projectElasticTextbook({
        page: { title: view.title, blocks: view.blocks }, asOf: new Date().toISOString(), masteryByBlock, preExamCalmShield,
        ...(input.expandAll ? { expandAllOverride: true } : {}), ...(alignment ? { campaignPhase: alignment.campaignArc.phase } : {}),
      });
      return { ...view, ...(pulseExtra ?? {}), elastic, preExamCalmShield, parkedPatches: EMPTY_PARKED, classroomPatches: { parked: EMPTY_PARKED } };
    });
  }

  async function conflict(code: TextbookConflictError['code'], input: { learner: unknown; purpose?: unknown }, originalEdit: TextbookRevision, requestId: string, previousReceipt?: CommandReceipt): Promise<never> {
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
        return { minefield: await readTextbookMinefield(tx, check, view, pulseExtra && 'masteryPulse' in pulseExtra ? pulseExtra.masteryPulse : undefined) };
      });
    },
    proposals: async (input: { learner: unknown; id: unknown }) => {
      const learner = scopedLearner(input.learner);
      const id = parseInput(() => pageId(input.id));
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
        return { proposals };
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
        contentHandler(learner, tx).decideProposal({ learner, purpose: STORAGE, type: reviseTextbookCommand, id: decisionId(proposalKey), proposalId: proposalKey, selection: selected }, resolver);
      if (!selected.length) {
        await hostFor(learner).lockedTx(tx => decide(tx, async (_inner, proposedInput) => {
          if (parseTextbookRevision(proposedInput).id !== id) throw requestError(404, '找不到教材提议。');
          return null;
        })).catch(translateWrite);
        return runRead(learner, read, translateWrite).catch(() => ({ proposalId, status: 'rejected' as const, base: null, items: [], blockIds: [], result: null }));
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
          await checkTextbookBasis(checkedFactReader(inner, check, STORAGE), [...(textbookPageFrom(current).basis ?? []), ...(edit.basis ?? [])]);
          return rebaseTextbookProposal(textbookPageFrom(baseFact), textbookPageFrom(current), current.ref.rev, chosen) as unknown as Json;
        });
        return read(tx, check);
      });
    },
    undo: async (input: { learner: unknown; id: unknown }, token: unknown) => {
      const learner = scopedLearner(input.learner);
      const id = parseInput(() => pageId(input.id));
      const undoToken = parseInput(() => commandId(key(token)));
      return hostFor(learner).lockedTx(tx => undoTextbookReceipt(
        { read: createCommandReadContext(tx, STORAGE), recorded: async cmdId => (await readRecordedCommand(tx, cmdId)) ?? undefined, send: req => contentHandler(learner, tx)(req) },
        { learner, page: id, token: undoToken, decisionId: async (_l, _p, pId) => decisionId(pId), storageProposalId: async (_l, _p, cId) => commandId(stableId('textbook-storage-proposal', cId)) },
      )).catch(error => {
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
          const view = tb
            ? { title: tb.title, kind: 'textbook' as const, readOnly: false, ...(shelfSnap ? { ...textbookShelfMetadata(shelfSnap, fact.ref.id), ...textbookShelfPage(tb) } : {}) }
            : { title: organizerNote(fact.value).title, kind: 'legacyNote' as const, readOnly: true };
          (tb ? pages : legacyNotes).push({ id, rev: fact.ref.rev, purpose: fact.purpose, ...view } as TextbookSummary);
        }
        return input.shelf
          ? { pages, legacyNotes, masteryMirror: projectQuietMasteryMirror({ pastWitnesses: [], presentWitnesses: [], nowIso: new Date().toISOString() }) }
          : { pages, legacyNotes };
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
        return { kind: 'textbookBlock' as const, ...opened, source: await checkBodyReference(read, learner, opened.block.id, opened.block.body) };
      });
    },
    create: async (input: { learner: unknown; id?: unknown; requestId: unknown; clientEditSeq: unknown; purpose?: unknown; page: unknown }): Promise<TextbookWriteReceipt> => {
      const learner = scopedLearner(input.learner);
      const requestId = clientRequest(input.requestId);
      const purposes = parseInput(() => creationPurposes(input.purpose));
      const page = parseInput(() => parseTextbookPage(input.page));
      const id = input.id === undefined ? factId(stableId('textbook-page', learner, requestId, canonicalJsonString(page))) : pageId(input.id);
      const clientEditSeq = parseInput(() => editSequence(input.clientEditSeq));
      const receipt = await hostFor(learner).boundHandler([contentModule], hooks)({
        purpose: purposes.access, type: createTextbookCommand, id: commandId(stableId('textbook-command', learner, createTextbookCommand, requestId)),
        input: { id, clientEditSeq, purpose: purposes.fact, page } as unknown as Json,
      }).catch(translateWrite);
      return writeReceipt(receipt, requestId, { id, clientEditSeq, expectedRev: null });
    },
    revise: async (input: { learner: unknown; id: unknown; expectedRev: unknown; clientEditSeq: unknown; edits: unknown; requestId: unknown; purpose?: unknown }): Promise<TextbookWriteReceipt> => {
      const { learner, purpose } = scopedRead(input);
      const requestId = clientRequest(input.requestId);
      const originalEdit = parseInput(() => parseTextbookRevision({ id: input.id, expectedRev: input.expectedRev, clientEditSeq: input.clientEditSeq, edits: input.edits }));
      const cmdKey = commandId(stableId('textbook-command', learner, reviseTextbookCommand, requestId));
      try {
        const outcome = await hostFor(learner).lockedTx(async tx => {
          const { rows: [prior] } = await findTextbookEditReceipt(tx, reviseTextbookCommand, purpose, originalEdit.id, String(originalEdit.clientEditSeq));
          if (prior && prior.id !== cmdKey) {
            const priorInput = typeof prior.input === 'string' ? JSON.parse(prior.input) : prior.input;
            const same = canonicalJsonString((priorInput as { input: unknown }).input) === canonicalJsonString(originalEdit);
            return { kind: same ? ('replay' as const) : ('conflict' as const), receipt: prior.receipt };
          }
          return { kind: 'written' as const, receipt: await contentHandler(learner, tx)({ learner, actor: 'learner', purpose, type: reviseTextbookCommand, id: cmdKey, input: originalEdit as unknown as Json }) };
        });
        return outcome.kind === 'conflict' ? conflict('CLIENT_EDIT_SEQ_CONFLICT', input, originalEdit, requestId, outcome.receipt) : writeReceipt(outcome.receipt, requestId, originalEdit);
      } catch (error) {
        if (error instanceof Error && (error.message === '目标事实不是教材页。' || error.message === `Fact type is not registry-owned: ${originalEdit.id}`) &&
            (await get({ learner, id: originalEdit.id, purpose: input.purpose })).kind === 'legacyNote') {
          throw requestError(409, '旧笔记保留原所有者，只能读取，不能作为教材修订。');
        }
        const { kind } = classifyKernelError(error);
        if (kind === 'revision_conflict' || (error instanceof Error && error.message === 'Fact update conflict')) return conflict('REVISION_CONFLICT', input, originalEdit, requestId);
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
            createLearnerContextAssembler(tx).assemble({
              surface: mode === 'cheatsheet' ? 'textbook_cheatsheet' : 'textbook_full', privacyProfile: 'standard', purposeMask: [teaching],
              ...(topic ? { query: topic } : {}), ...(conceptId ? { anchorIds: [conceptId] } : {}),
              recipientCheck: async fact => resolution.maySend(fact), now: new Date().toISOString(), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai',
            }),
            readMistakeCrystals(tx, resolution.maySend),
          ]);
          const ctx = withMistakeCrystals(mistakeCrystals.crystals, buildConceptAuthoringContext({ ...(topic ? { topic } : {}), ...(conceptId ? { conceptId } : {}), mode }, snap, { heldFactIds, assembledContext }));
          if (!ctx.hasSufficientBasis) throw new RequestError(404, '当前还没有足够的学习资料或练习记录作为教材依据。', 'no_sufficient_basis');
          return { context: ctx, snapshots, witnesses: authoringWitnesses(snapshots, [...ctx.witnessFactIds, ...(ctx.concept ? [ctx.concept.id] : []), ...ctx.sourceSnippets.map(s => s.id)]) };
        });
        if (!context.topic?.trim()) throw new RequestError(400, '缺少教材主题，无法生成教材。');
        const authored = await runConfirmedEndpointEffect(db, {
          scope: 'textbook-generate',
          requestId: resolution.authorize ? stableId(requestId, resolution.provider.activeProviderId, resolution.workspaceRevision) : requestId,
          learner, signal, purpose: teaching, maySend: resolution.maySend, facts: snapshots, authorize: resolution.authorize,
          input: { mode, topic, ...(conceptId ? { conceptId } : {}), provider: resolution.provider.model } as Json,
          missing: () => new Error('教材模型未给出确定回执。'),
        }, async providerEffectId => {
          const output = await authorFn(context, { mode, provider: resolution.provider, requestId: providerEffectId, ...(signal ? { signal } : {}) });
          return { ...output, servedModelAudit: audit(output.usage.reportedModel) };
        });
        await resolution.authorize?.();
        return { result: { authored, context, witnesses }, ...(authored.usage.reportedModel ? { servedModel: authored.usage.reportedModel } : {}) };
      }, { loadProvider: authoring?.loadProvider, signal }).catch(rethrowEndpointError);
      const built = await buildAuthoredTextbookCommands({
        requestId, draft: authored.draft, purpose: teaching,
        context: { hasSufficientBasis: true, topic: context.topic, ...(context.concept ? { conceptId: context.concept.id } : {}), witnesses },
      }).catch(rethrowEndpointError);
      const bound = hostFor(learner).boundHandler([contentModule], hooks);
      for (const cmd of built.commands) {
        await bound({ actor: 'companion', purpose: teaching, type: cmd.type, id: commandId(stableId('textbook-generate', requestId, cmd.key)), input: cmd.input }).catch(translateWrite);
      }
      return { ...built.summary, href: `/textbooks/page#textbook=${encodeURIComponent(built.summary.id)}`, undo_token: commandId(stableId('textbook-generate', requestId, 'page')) };
    },
  };
}
