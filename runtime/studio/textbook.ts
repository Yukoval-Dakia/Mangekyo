import { canonicalJsonString } from '../../kernel/src/commands/canonical.ts';
import { readCommandProposals, readRecordedCommand } from '../../kernel/src/commands/handle.ts';
import { FactReadDeniedError, type CommandHooks, type Db, type DbTransaction, type FactId, type FactSnapshot, type Json, type LearnerId, type Revision } from '../../kernel/src/host-api.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import type { ProviderSettings } from '@mangekyo/executor-llm-transport/settings';
import { authorTextbookWithModel } from '../../executors/teaching/skills/textbook-author-skill.ts';
import { organizerNote, organizerNoteType, projectLegacyTextbookNote as legacyView } from '../../modules/activity/organizer-values.ts';
import { sourceReference } from '../../modules/activity/source-values.ts';
import { parseTextbookPulseClaim, textbookPulseClaimMatches } from '../../modules/activity/textbook-pulse-evidence.ts';
import { buildConceptAuthoringContext } from '../../modules/learner/authoring-context.ts';
import { readMistakeCrystals, withMistakeCrystals } from '../../modules/companion/mistake-crystal-read.ts';
import { textbookShelfMetadata } from '../../modules/learner/record-flow.ts';
import { editSequence, key, pageId, revision } from '../../modules/content/parse.ts';
import { buildAuthoredTextbookCommands } from '../../modules/content/textbook-authoring.ts';
import { filterRebasedPreviewItems, rebaseTextbookProposal } from '../../modules/content/textbook-diff.ts';
import { parseTextbookRevision, previewTextbookRevision, selectTextbookEdits, type TextbookRevision } from '../../modules/content/textbook-edits.ts';
import { checkTextbookBasis, openTextbookBlock, parseTextbookPage, textbookPageFrom, textbookPageType } from '../../modules/content/textbook-page.ts';
import { undoTextbookReceipt } from '../../modules/content/textbook-undo-receipt.ts';
import {
  accessPurpose, checkBodyReference, classifyTextbookWriteError, creationPurposes, pageView, parseProposalBlockSelection,
  projectTextbookProposalView, TextbookConflictError, TextbookReferenceScopeError, textbookShelfPage, textbookWriteReceipt as writeReceipt,
  type TextbookPageView, type TextbookSummary, type TextbookWriteReceipt,
} from '../../modules/content/textbook-view.ts';
import { createTextbookStudioHost } from '../../modules/plan/textbook-studio-host.ts';
import { parseRequest, purpose as teaching, studioHost, studioLearner, textbookUndoId } from './identity.ts';
import { isRequestError, requestError, resolveAuthorizedProvider, rethrowEndpointError, runConfirmedEndpointEffect } from './endpoint-kit.ts';
import { checkStudioNotionFact, confirmNotionRead, type CheckNotionRead } from './notion.ts';
import { authoringWitnesses, loadAuthorizedRecordFlowSnapshot } from './record-flow.ts';
import { clientRequest, RequestError } from './sessions.ts';
import { resolveSource } from './source-read.ts';
import { textbookMasteryPulse, type TextbookPulseHost } from './textbook-pulse.ts';
import { readTextbookMinefield } from './textbook-minefield.ts';
import { createTextbookCommand, reviseTextbookCommand, reviseTextbookDraftCommand, undoTextbookCommand } from './workspace-textbook.ts';

export { TextbookConflictError };

export function openTextbook(
  db: Db, contentModule: LoadedModule, hooks: CommandHooks, pulse?: TextbookPulseHost,
  issueBank?: (tx: DbTransaction, input: { requestId: string; questionRefs: readonly { id: FactId; rev: Revision }[]; deletionWatermark?: string }) => Promise<{ id: FactId }>,
  authoring?: { loadProvider?: () => Promise<ProviderSettings>; authorTextbook?: typeof authorTextbookWithModel },
) {
  const hostFor = (learner: LearnerId) => studioHost(db, { learner });
  const authorFn = authoring?.authorTextbook ?? authorTextbookWithModel;

  return createTextbookStudioHost<TextbookPageView, ReturnType<typeof legacyView>, TextbookSummary, TextbookWriteReceipt, TextbookRevision, TextbookConflictError['code'], CheckNotionRead, Awaited<ReturnType<typeof authorFn>>['draft']>({
    defaultLearner: studioLearner, teachingPurpose: teaching, textbookPageType, organizerNoteType,
    createCommand: createTextbookCommand, reviseCommand: reviseTextbookCommand,
    reviseDraftCommand: reviseTextbookDraftCommand, undoCommand: undoTextbookCommand,
    canonicalJson: canonicalJsonString,
    makeError: requestError,
    isRequestError,
    isScopeError: (e): e is Error => e instanceof TextbookReferenceScopeError,
    classifyWriteError: classifyTextbookWriteError,
    makeConflictError: (code, current, orig, reqId, prev) => new TextbookConflictError(code, current as never, orig, reqId, prev),
    parseClientRequest: clientRequest,
    parseInput: parse => parseRequest(parse, '教材数据无效。'),
    parsePageId: pageId, parseRevision: revision, parseKey: key, parseEditSeq: editSequence,
    parseAccessPurpose: accessPurpose, parseCreationPurposes: creationPurposes,
    parseTextbookPage: v => parseTextbookPage(v) as unknown as Record<string, unknown>,
    parseTextbookRevision, parseBlockSelection: parseProposalBlockSelection,
    textbookPageFrom: f => textbookPageFrom(f) as never,
    listPageMetadata: async tx => {
      const { snap } = await loadAuthorizedRecordFlowSnapshot(tx, { purpose: 'storage' });
      return fact => ({ ...textbookShelfMetadata(snap, fact.ref.id), ...textbookShelfPage(textbookPageFrom(fact)) });
    },
    organizerNoteTitle: v => organizerNote(v).title,
    legacyView, pageView, checkTextbookBasis: (r, b) => checkTextbookBasis(r as never, b as never),
    previewRevision: (ctx, edit) => previewTextbookRevision(ctx as never, edit),
    selectEdits: (prev, sel) => selectTextbookEdits(prev as never, sel) as Json,
    filterRebasedPreview: (base, cur, items) => filterRebasedPreviewItems(textbookPageFrom(base), textbookPageFrom(cur), items as never),
    rebaseProposal: (base, cur, sel) => rebaseTextbookProposal(textbookPageFrom(base), textbookPageFrom(cur), cur.ref.rev, sel as never) as unknown as Json,
    projectProposalView: (prop, base, items, curRev, decRec, decId, reb) =>
      projectTextbookProposalView(prop as never, base as never, items as never, curRev, decRec, decId, reb) as never,
    openBlock: openTextbookBlock, checkBodyRef: (r, l, bId, body) => checkBodyReference(r, l, bId, body as never),
    writeReceipt, textbookUndoId, undoReceipt: (scope, args) => undoTextbookReceipt(scope as never, args),
    checkFactSources: async (tx, check, fact) => {
      await checkStudioNotionFact(tx, fact, 'storage', 'learner');
      const sources: FactSnapshot[] = [fact];
      if (fact.type === textbookPageType) {
        const page = textbookPageFrom(fact);
        if ((page.basis?.length || page.blocks.some(({ body }) => body.kind === 'reference' || body.kind === 'image')) &&
            !(await resolveSource(tx, sourceReference(fact, { kind: 'whole' }), { recipient: 'learner', track: s => sources.push(s) }))) {
          throw new FactReadDeniedError('recipient', '教材的来源已不可用。');
        }
      }
      for (const source of sources) await check(source);
    },
    confirmRead: (learner, fn, pub) => confirmNotionRead(db, learner, fn, pub),
    readProposals: (tx, type, filter, id) => readCommandProposals(tx, type, filter, id),
    readRecordedCommand: (tx, id) => readRecordedCommand(tx, id),
    decideProposal: (learner, tx, spec, resolve) => hostFor(learner).commandHandler([contentModule], hooks, tx).decideProposal(spec, resolve),
    runCmd: (learner, req) => hostFor(learner).boundHandler([contentModule], hooks)(req),
    runCmdInTx: (learner, tx, req) => hostFor(learner).commandHandler([contentModule], hooks, tx)(req),
    lockedTx: (learner, run) => hostFor(learner).lockedTx(run),
    snapshot: (learner, run) => hostFor(learner).snapshot(run),
    ...(pulse ? { readMasteryPulse: (tx, check, view) => textbookMasteryPulse(tx, check, view, pulse) } : {}),
    readMinefield: (tx, check, view, mp) => readTextbookMinefield(tx, check, view, mp as never),
    parsePulseClaim: parseTextbookPulseClaim,
    pulseClaimMatches: (out, sel) => textbookPulseClaimMatches(out as never, sel as never),
    ...(issueBank ? { issueBank } : {}),
    runGenerateModel: async ({ learner, requestId, mode, topic, conceptId, signal }) => {
      const resolution = (await resolveAuthorizedProvider({ task: 'authoring', loadProvider: authoring?.loadProvider }))!;
      const { context, witnesses, snapshots } = await hostFor(learner).snapshot(async tx => {
        const { snap, snapshots } = await loadAuthorizedRecordFlowSnapshot(tx, { purpose: teaching, maySend: resolution.maySend });
        const context = withMistakeCrystals((await readMistakeCrystals(tx, resolution.maySend)).crystals, buildConceptAuthoringContext({ ...(topic ? { topic } : {}), ...(conceptId ? { conceptId } : {}), mode }, snap));
        if (!context.hasSufficientBasis) throw new RequestError(404, '当前还没有足够的学习资料或练习记录作为教材依据。', 'no_sufficient_basis');
        const witnessIds = [...context.witnessFactIds, ...(context.concept ? [context.concept.id] : []), ...context.sourceSnippets.map(s => s.id)];
        return { context, snapshots, witnesses: authoringWitnesses(snapshots, witnessIds) };
      });
      if (!context.topic?.trim()) throw new RequestError(400, '缺少教材主题，无法生成教材。');
      const authored = await runConfirmedEndpointEffect(db, {
        scope: 'textbook-generate', requestId, learner, signal, purpose: teaching, maySend: resolution.maySend, facts: snapshots,
        input: { mode, topic, ...(conceptId ? { conceptId } : {}), provider: resolution.provider.model } as Json,
        missing: () => new Error('教材模型未给出确定回执。'),
      }, providerEffectId => authorFn(context, { mode, provider: resolution.provider, requestId: providerEffectId, ...(signal ? { signal } : {}) }));
      return { draft: authored.draft, topic: context.topic, ...(context.concept ? { conceptId: context.concept.id } : {}), witnesses };
    },
    buildGeneratedCommands: ({ requestId, draft, purpose, topic, conceptId, witnesses }) =>
      buildAuthoredTextbookCommands({
        requestId, draft, purpose: purpose as 'storage' | 'teaching',
        context: { hasSufficientBasis: true, topic, ...(conceptId ? { conceptId } : {}), witnesses: witnesses as never },
      }).catch(rethrowEndpointError) as never,
  });
}
