import {
  assertUnburned, commandId, factId, isFactUnavailable, readAvailable, readFactRevHistory,
  readProposalById, stableId, undoCommand,
  type Db, type FactId, type FactSnapshot, type Json, type ReadTransaction, type Revision,
} from '@mangekyo/kernel/host-api';
import { storagePurpose } from '@mangekyo/module-activity/views/library-values';
import {
  isOwnWordsClaim, saveOwnWordsTakeawayCommand, text as parseTakeawayText,
  type OwnWordsConceptWitness,
} from '@mangekyo/module-activity/views/takeaway-values';
import { studyTurnType } from '@mangekyo/module-activity/views/turn-values';
import {
  allowsPurpose, isPositiveRevision, isUlid, ITEM_ID_PATTERN, optionalRecord, tryOr,
} from '@mangekyo/module-activity/views/validation';
import { isPracticeWorkbookTx } from '@mangekyo/module-activity/views/workbook-operations';
import { questionOf } from '@mangekyo/module-activity/views/workbook-read-helpers';
import {
  sameWorkbookJson, workbookAttempt, workbookAttemptType, workbookPaper, workbookPaperType,
} from '@mangekyo/module-activity/views/workbook-values';
import { readCarePause } from '@mangekyo/module-companion/views/care-pause';
import { currentTakeaways } from '@mangekyo/module-companion/views/memory-claims';
import { surfaceRefusals } from '@mangekyo/module-companion/views/surface-activity';
import { saveTakeawayMnemonicCommand } from '@mangekyo/module-companion/views/takeaway-mnemonic';
import { assetType, parseAsset } from '@mangekyo/module-content/views/asset-contract';
import { isCuriosityIsolated } from '@mangekyo/module-learner/views/curiosity-isolation';
import studyMarkFact from '@mangekyo/module-learner/facts/study-mark';
import { readStudySource, studySlice, StudyMarkUnavailable } from '@mangekyo/module-learner/views/study-mark';
import { readStudyEntries, readStudyOccurrence } from '@mangekyo/module-learner/views/study-mark-read';
import {
  markStudyText, markStudyTextL1, readCurrentStudyMark, studyMarkId,
} from '@mangekyo/module-learner/views/study-mark-values';
import { wordAt } from '@mangekyo/module-learner/views/vocab-cue';
import { learningToolFallback, toolFailure, type LearningError } from '@mangekyo/teaching/learning-tools';
import { sealedAssessment } from '../classroom-workbook/sealed-practice.ts';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import type { WorkspaceWitness } from '../core/context.ts';
import { confirmExternalSourceRead, createExternalSourceReader } from '../core/external-source-host.ts';
import {
  purpose, RequestError, stableId as hostStableId, storageRead, studioHost, studioLearner, studioModule, toWitness,
} from '../core/identity.ts';
import { readOwnStudyTurn } from '../core/reading.ts';
import { listMemoryHolds } from '../knowledge/memory-holds.ts';
import { claimAnchorOf, takeawayConceptReader } from '../knowledge/personal-takeaways.ts';
import { vocabularyReader, type WorkspaceSourceRecipient } from '../knowledge/source-read.ts';
import { workbookStudyReaders } from '@mangekyo/module-activity/views/workbook-study-source';

export type VerifiedLearnerQuote = Readonly<{
  fact: FactSnapshot;
  sourceId: FactId;
  sourceRev: Revision;
  accessEpoch: FactSnapshot['accessEpoch'];
  start: number;
  end: number;
  excerpt: string;
}>;

type QuoteInput = Readonly<{
  sourceId: FactId;
  sourceRev: Revision;
  start: number;
  end: number;
  excerpt: string;
}>;

const carePauseId = () => factId(hostStableId('care-pause', studioLearner));
const retryTakeaway = (kind?: string) =>
  kind ? { tool: 'propose_takeaway', args: { kind } } : learningToolFallback('propose_takeaway');

export function parseQuoteArg(raw: unknown, maxLen: number): QuoteInput | undefined {
  const row = optionalRecord(raw);
  if (!row) return undefined;
  if (
    typeof row.sourceId !== 'string' || !isUlid(row.sourceId) ||
    !isPositiveRevision(row.sourceRev) ||
    typeof row.start !== 'number' || !Number.isSafeInteger(row.start) || row.start < 0 ||
    typeof row.end !== 'number' || !Number.isSafeInteger(row.end) || row.end <= row.start ||
    typeof row.excerpt !== 'string' || !row.excerpt.trim() || row.excerpt.length > maxLen
  ) {
    return undefined;
  }
  return {
    sourceId: factId(row.sourceId),
    sourceRev: row.sourceRev as Revision,
    start: row.start,
    end: row.end,
    excerpt: row.excerpt,
  };
}

function isTurnOnlyFact(fact: FactSnapshot | undefined): boolean {
  if (!fact) return false;
  return optionalRecord(fact.value)?.turnOnly === true ||
    fact.purpose.some(p => p === 'turn-only' || p.startsWith('turn-only:'));
}

function learnerQuoteBody(fact: FactSnapshot): string | undefined {
  if (isTurnOnlyFact(fact)) return undefined;
  if (fact.type === studyTurnType) {
    const rec = optionalRecord(fact.value);
    return typeof rec?.answer === 'string' ? rec.answer : undefined;
  }
  if (fact.type === 'activity.organizerNote') {
    const rec = optionalRecord(fact.value);
    return typeof rec?.markdown === 'string' ? rec.markdown : undefined;
  }
  return undefined;
}

type QuoteVerifyResult =
  | { readonly ok: true; readonly verified: VerifiedLearnerQuote }
  | {
      readonly ok: false;
      readonly code: 'invalid_args' | 'version_conflict' | 'access_revoked';
      readonly message: string;
    };

export async function verifyLearnerVerbatimQuote(
  tx: ReadTransaction,
  quote: QuoteInput,
  held: ReadonlySet<string>,
  maySend: WorkspaceSourceRecipient,
  requireTurnId?: string,
): Promise<QuoteVerifyResult> {
  if (requireTurnId !== undefined && quote.sourceId !== requireTurnId) {
    return { ok: false, code: 'invalid_args', message: '显式要求原话必须来自当前学习者回合。' };
  }
  if (held.has(quote.sourceId)) {
    return { ok: false, code: 'access_revoked', message: '原话来源当前已暂缓。' };
  }
  try {
    await assertUnburned(tx, 'fact', [quote.sourceId]);
  } catch {
    return { ok: false, code: 'access_revoked', message: '原话来源已不可用。' };
  }
  const fact = await readAvailable(() => storageRead(tx).fact(quote.sourceId, { mode: 'following' }));
  if (!fact || isCuriosityIsolated(fact) || !allowsPurpose(fact.purpose, purpose) || !maySend(fact)) {
    return { ok: false, code: 'access_revoked', message: '原话来源未获教学授权或已不可读。' };
  }
  if (fact.ref.rev !== quote.sourceRev) {
    return { ok: false, code: 'version_conflict', message: '原话来源版本已变化，请重新核对。' };
  }
  const revs = await readFactRevHistory(tx, { factIds: [quote.sourceId], rev: quote.sourceRev });
  const revRow = revs.find(r => r.factId === quote.sourceId && r.rev === quote.sourceRev);
  if (!revRow || revRow.author !== 'learner') {
    return {
      ok: false,
      code: 'invalid_args',
      message: '引文必须出自学习者本人原话（author=learner），不能使用模型转述。',
    };
  }
  const body = learnerQuoteBody(fact);
  if (!body || body.slice(quote.start, quote.end) !== quote.excerpt) {
    return { ok: false, code: 'invalid_args', message: '引文内容或位置与学习者逐字原话不一致。' };
  }
  return {
    ok: true,
    verified: {
      fact,
      sourceId: quote.sourceId,
      sourceRev: quote.sourceRev,
      accessEpoch: fact.accessEpoch,
      start: quote.start,
      end: quote.end,
      excerpt: quote.excerpt,
    },
  };
}

type TakeawayScope = Readonly<{
  turn: string;
  step: number;
  maySend: WorkspaceSourceRecipient;
  authorize: (tx: ReadTransaction) => Promise<void>;
  known: (id: string) => boolean;
  track: (w: WorkspaceWitness) => void;
}>;

export async function executeProposeTakeaway(
  db: Db,
  args: Record<string, unknown>,
  scope: TakeawayScope,
) {
  const kind = args.kind;
  if (kind !== 'own_words_takeaway' && kind !== 'vocab_mark' && kind !== 'mnemonic') {
    return toolFailure('invalid_args', '请选择有效的口诀、标词或助记类型。', retryTakeaway(), 'kind');
  }
  const quoteMax = kind === 'vocab_mark' ? 240 : 60;
  const quote = parseQuoteArg(args.quote, quoteMax);
  if (!quote) {
    return toolFailure('invalid_args', '必须提供有效的学习者逐字引文（来源、版本、起止位置与原话）。',
      retryTakeaway(kind), 'quote');
  }
  const learnerRequested = args.learnerRequested === true;
  if (args.learnerRequested !== undefined && typeof args.learnerRequested !== 'boolean') {
    return toolFailure('invalid_args', 'learnerRequested 须为布尔值。', retryTakeaway(kind), 'learnerRequested');
  }
  const requestQuote = args.requestQuote === undefined ? undefined : parseQuoteArg(args.requestQuote, 240);
  if (args.requestQuote !== undefined && !requestQuote) {
    return toolFailure('invalid_args', 'requestQuote 须为有效的本轮学习者逐字原话位置。',
      retryTakeaway(kind), 'requestQuote');
  }
  // Proactive own_words_takeaway ALWAYS stays Yellow L2; L1 is ONLY permitted when learner
  // explicitly requests vocab_mark or mnemonic with a verified current-turn learner quote.
  const canTryL1 = learnerRequested && (kind === 'vocab_mark' || kind === 'mnemonic');
  if (canTryL1 && !requestQuote) {
    return toolFailure('invalid_args', '绿灯直落标词或助记必须绑定本轮学习者明确要求的逐字原话。',
      retryTakeaway(kind), 'requestQuote');
  }

  const host = studioHost(db, { actor: 'companion' });
  const cmdId = commandId(hostStableId('propose-takeaway', scope.turn, String(scope.step)));

  if (kind === 'vocab_mark') {
    const targetKind = args.targetKind;
    if (targetKind !== 'material' && targetKind !== 'question') {
      return toolFailure('invalid_args', '标词须指明来源为 material 或 question。', retryTakeaway(kind), 'targetKind');
    }
    const rawMark: Record<string, unknown> = {
      kind: targetKind,
      language: args.language,
      region: args.region,
      start: args.start,
      end: args.end,
      head: args.head,
      ...(targetKind === 'material'
        ? { materialId: args.materialId, materialRev: args.materialRev }
        : {
            paperId: args.paperId,
            paperRev: args.paperRev,
            questionId: args.questionId,
            ...(args.attemptId !== undefined ? { attemptId: args.attemptId } : {}),
          }),
    };
    let parsedMark: ReturnType<typeof studyMarkFact.schema.parse>;
    try {
      parsedMark = studyMarkFact.schema.parse(rawMark);
    } catch (error) {
      return toolFailure('invalid_args', error instanceof Error ? error.message : '标词参数无效。',
        retryTakeaway(kind), 'head');
    }
    const targetFactId = factId(parsedMark.kind === 'material' ? parsedMark.materialId : parsedMark.paperId);
    const targetRev = parsedMark.kind === 'material' ? parsedMark.materialRev : parsedMark.paperRev;
    if (!scope.known(targetFactId) &&
        !(parsedMark.kind === 'question' && parsedMark.attemptId && scope.known(parsedMark.attemptId))) {
      return toolFailure('evidence_not_opened', '请先打开要标词的材料或试卷。',
        { tool: 'open_learning', args: { refs: targetFactId } }, 'targetKind');
    }

    const precheck = await confirmExternalSourceRead<
      | { readonly fail: LearningError }
      | {
          readonly ok: true;
          readonly witnesses: readonly WorkspaceWitness[];
          readonly hasExisting: boolean;
          readonly basis: readonly Readonly<{ id: FactId; rev: Revision; accessEpoch: FactSnapshot['accessEpoch'] }>[];
        }
    >(db, studioLearner, async (tx, check) => {
      await scope.authorize(tx);
      if ((await readCarePause(storageRead(tx), carePauseId())).active) {
        return { fail: toolFailure('access_revoked', '关怀暂停期间暂不写入标词。', retryTakeaway(kind)) };
      }
      const turnFact = await readAvailable(() => readOwnStudyTurn(tx, scope.turn));
      if (isTurnOnlyFact(turnFact)) {
        return { fail: toolFailure('access_revoked', '仅本轮对话不支持持久化标词。', retryTakeaway(kind)) };
      }
      const held = await listMemoryHolds(tx);
      if (held.has(targetFactId) ||
          (parsedMark.kind === 'question' && parsedMark.attemptId && held.has(parsedMark.attemptId))) {
        return { fail: toolFailure('access_revoked', '目标来源已暂缓，无法标词。', retryTakeaway(kind)) };
      }
      if (parsedMark.kind === 'question') {
        const sealed = await isPracticeWorkbookTx(tx, targetFactId) ||
          await sealedAssessment(tx, [targetFactId], { includeClassroom: false, filterUlids: false });
        if (sealed) {
          return { fail: toolFailure('access_revoked', '封闭测评不支持自动标词。', retryTakeaway(kind)) };
        }
      }
      const qCheck = await verifyLearnerVerbatimQuote(tx, quote, held, scope.maySend);
      if (!qCheck.ok) return { fail: toolFailure(qCheck.code, qCheck.message, retryTakeaway(kind), 'quote') };
      if (canTryL1 && requestQuote) {
        const rCheck = await verifyLearnerVerbatimQuote(tx, requestQuote, held, scope.maySend, scope.turn);
        if (!rCheck.ok) return { fail: toolFailure(rCheck.code, rCheck.message, retryTakeaway(kind), 'requestQuote') };
      }
      const reader = createExternalSourceReader(tx, { purpose, recipient: scope.maySend, check });
      const targetFact = await readAvailable(() => reader.fact(targetFactId, { mode: 'following' }));
      if (!targetFact || isCuriosityIsolated(targetFact) || !scope.maySend(targetFact)) {
        return { fail: toolFailure('access_revoked', '标词来源未获教学授权。', retryTakeaway(kind)) };
      }
      if (targetFact.ref.rev !== targetRev) {
        return { fail: toolFailure('version_conflict', '标词来源版本已变化，请刷新后再试。',
          retryTakeaway(kind), parsedMark.kind === 'material' ? 'materialRev' : 'paperRev') };
      }
      const refusals = await surfaceRefusals(tx, Date.now());
      if (refusals.some(r => r.unscoped || r.targetIds?.includes(targetFactId))) {
        return { fail: toolFailure('access_revoked', '该来源存在有效拒绝约束，未写入标词。', retryTakeaway(kind)) };
      }
      const study = workbookStudyReaders(tx, storageRead(tx), vocabularyReader(tx, reader));
      const source = await readStudySource({ material: reader, question: study.question }, parsedMark);
      if (!source || !studySlice(source.text, parsedMark) ||
          (parsedMark.language === 'en' && parsedMark.region !== 'option' &&
            !wordAt(source.text, parsedMark.head, parsedMark.start))) {
        return { fail: toolFailure('invalid_args', '标词位置或词形与来源正文不匹配。', retryTakeaway(kind), 'head') };
      }
      const existing = await readCurrentStudyMark(storageRead(tx), studyMarkId(parsedMark));
      const basis = [
        {
          id: qCheck.verified.sourceId,
          rev: qCheck.verified.sourceRev,
          accessEpoch: qCheck.verified.accessEpoch,
        },
        ...(targetFact.ref.id !== qCheck.verified.sourceId
          ? [{ id: targetFact.ref.id, rev: targetFact.ref.rev, accessEpoch: targetFact.accessEpoch }]
          : []),
      ];
      return {
        ok: true,
        witnesses: [toWitness(qCheck.verified.fact, 'following'), toWitness(targetFact, 'following')],
        hasExisting: Boolean(existing.current),
        basis,
      };
    });
    if ('fail' in precheck) return precheck.fail;

    const learnerMod = await studioModule('learner');
    const useL1 = canTryL1 && !precheck.hasExisting;
    return host.lockedTx(async tx => {
      await scope.authorize(tx);
      const held = await listMemoryHolds(tx);
      if (held.has(targetFactId) || held.has(quote.sourceId)) {
        return toolFailure('access_revoked', '来源已暂缓，未写入标词。', retryTakeaway(kind));
      }
      const study = workbookStudyReaders(
        tx,
        storageRead(tx),
        vocabularyReader(tx, createExternalSourceReader(tx, { purpose, recipient: scope.maySend })),
      );
      const handle = host.commandHandler([learnerMod], createStudioCommandHooks(), tx, {
        bindCommandRead: (_inner, _req, base) => ({
          ...base,
          questionSource: study.question.questionSource,
        }),
      });
      if (useL1) {
        try {
          const receipt = await host.runCommand(handle, {
            actor: 'companion',
            purpose: storagePurpose,
            id: cmdId,
            type: markStudyTextL1,
            input: parsedMark as unknown as Json,
          });
          const written = receipt.wrote[0];
          if (receipt.state !== 'done' || !written) {
            return toolFailure('execution_failed', '标词写入未完成。', retryTakeaway(kind));
          }
          precheck.witnesses.forEach(scope.track);
          return {
            ok: true as const,
            data: {
              status: 'saved' as const,
              autonomy: 'green' as const,
              level: 1 as const,
              kind: 'vocab_mark' as const,
              markId: written.id,
              rev: written.rev,
              undo_token: cmdId,
              purpose: storagePurpose,
            },
          };
        } catch (error) {
          if (error instanceof StudyMarkUnavailable) {
            return toolFailure('version_conflict', error.message, retryTakeaway(kind));
          }
          throw error;
        }
      }
      const proposed = await handle.propose!({
        learner: studioLearner,
        actor: 'companion',
        purpose: storagePurpose,
        id: cmdId,
        type: markStudyText,
        input: { ...parsedMark, basis: precheck.basis } as unknown as Json,
      });
      precheck.witnesses.forEach(scope.track);
      return {
        ok: true as const,
        data: {
          status: 'proposed' as const,
          autonomy: 'yellow' as const,
          level: 2 as const,
          kind: 'vocab_mark' as const,
          proposal_id: proposed.proposals[0] ?? cmdId,
          confirmationRequired: true,
        },
      };
    });
  }

  // own_words_takeaway (proactive -> always Yellow L2) or mnemonic (proactive -> Yellow L2; explicit -> Green L1)
  if (
    typeof args.paperId !== 'string' || !isUlid(args.paperId) ||
    !isPositiveRevision(args.paperRev) ||
    typeof args.attemptId !== 'string' || !isUlid(args.attemptId) ||
    !isPositiveRevision(args.attemptRev) ||
    typeof args.itemId !== 'string' || !ITEM_ID_PATTERN.test(args.itemId)
  ) {
    return toolFailure('invalid_args', '口诀或助记须绑定原卷、作答、版本与题位。', retryTakeaway(kind), 'paperId');
  }
  const paperId = factId(args.paperId);
  const paperRev = args.paperRev as Revision;
  const attemptId = factId(args.attemptId);
  const attemptRev = args.attemptRev as Revision;
  const itemId = args.itemId;
  let takeawayText: string;
  try {
    takeawayText = parseTakeawayText(quote.excerpt);
  } catch (error) {
    return toolFailure('invalid_args', error instanceof Error ? error.message : '口诀长度须在 60 字以内。',
      retryTakeaway(kind), 'quote');
  }
  if (!scope.known(attemptId) && !scope.known(paperId)) {
    return toolFailure('evidence_not_opened', '请先打开对应试卷或作答，再提议口诀。',
      { tool: 'open_learning', args: { refs: attemptId } }, 'attemptId');
  }

  const verified = await confirmExternalSourceRead<
    | { readonly fail: LearningError }
    | {
        readonly ok: true;
        readonly quote: VerifiedLearnerQuote;
        readonly concept?: OwnWordsConceptWitness;
        readonly witnesses: readonly WorkspaceWitness[];
        readonly hasStickyTakeaway: boolean;
      }
  >(db, studioLearner, async (tx, check) => {
    await scope.authorize(tx);
    if ((await readCarePause(storageRead(tx), carePauseId())).active) {
      return { fail: toolFailure('access_revoked', '关怀暂停期间暂不提议或写入本人口诀。', retryTakeaway(kind)) };
    }
    const turnFact = await readAvailable(() => readOwnStudyTurn(tx, scope.turn));
    if (isTurnOnlyFact(turnFact)) {
      return { fail: toolFailure('access_revoked', '仅本轮对话不支持持久化口诀。', retryTakeaway(kind)) };
    }
    const held = await listMemoryHolds(tx);
    if (held.has(paperId) || held.has(attemptId)) {
      return { fail: toolFailure('access_revoked', '原卷或作答已暂缓，无法提议口诀。', retryTakeaway(kind)) };
    }
    const sealed = await isPracticeWorkbookTx(tx, paperId) ||
      await sealedAssessment(tx, [paperId, attemptId], { includeClassroom: false, filterUlids: false });
    if (sealed) {
      return { fail: toolFailure('access_revoked', '封闭测评不支持写入口诀或助记。', retryTakeaway(kind)) };
    }
    const qCheck = await verifyLearnerVerbatimQuote(tx, quote, held, scope.maySend);
    if (!qCheck.ok) return { fail: toolFailure(qCheck.code, qCheck.message, retryTakeaway(kind), 'quote') };
    if (canTryL1 && requestQuote) {
      const rCheck = await verifyLearnerVerbatimQuote(tx, requestQuote, held, scope.maySend, scope.turn);
      if (!rCheck.ok) return { fail: toolFailure(rCheck.code, rCheck.message, retryTakeaway(kind), 'requestQuote') };
    }
    const reader = createExternalSourceReader(tx, { purpose, recipient: scope.maySend, check });
    const paperFact = await readAvailable(() => reader.fact(paperId, { mode: 'following' }));
    if (!paperFact || paperFact.type !== workbookPaperType ||
        isCuriosityIsolated(paperFact) || !scope.maySend(paperFact)) {
      return { fail: toolFailure('access_revoked', '原卷未获教学授权。', retryTakeaway(kind)) };
    }
    if (paperFact.ref.rev !== paperRev) {
      return {
        fail: toolFailure('version_conflict', '原卷版本已变化，请刷新后再试。', retryTakeaway(kind), 'paperRev'),
      };
    }
    const attemptFact = await readAvailable(() => reader.fact(attemptId, { mode: 'following' }));
    if (!attemptFact || attemptFact.type !== workbookAttemptType ||
        isCuriosityIsolated(attemptFact) || !scope.maySend(attemptFact)) {
      return { fail: toolFailure('access_revoked', '作答未获教学授权。', retryTakeaway(kind)) };
    }
    if (attemptFact.ref.rev !== attemptRev) {
      return { fail: toolFailure('version_conflict', '作答版本已变化，请刷新后再试。', retryTakeaway(kind), 'attemptRev') };
    }
    const paper = tryOr(() => workbookPaper(paperFact.value));
    const attempt = tryOr(() => workbookAttempt(attemptFact.value));
    const allowedResults = new Set(['incorrect', 'partial', 'pending', 'self-check']);
    if (
      !paper || !attempt || attempt.paperId !== paperId || !sameWorkbookJson(attempt.paper, paper) ||
      !questionOf(paper, itemId) ||
      !attempt.feedback.some(item => item.questionId === itemId && allowedResults.has(item.result))
    ) {
      return { fail: toolFailure('invalid_args', '本题位当前不满足口诀绑定条件。', retryTakeaway(kind), 'itemId') };
    }
    let concept: OwnWordsConceptWitness | undefined;
    if (typeof args.conceptId === 'string') {
      const rawConceptId = args.conceptId;
      if (!isUlid(rawConceptId) || held.has(rawConceptId)) {
        return { fail: toolFailure('access_revoked', '口诀概念锚点无效或已暂缓。', retryTakeaway(kind), 'conceptId') };
      }
      const cFact = await readAvailable(() => reader.fact(factId(rawConceptId), { mode: 'following' }));
      if (!cFact || cFact.type !== assetType || !scope.maySend(cFact) ||
          tryOr(() => parseAsset(cFact.value).kind) !== 'concept') {
        return { fail: toolFailure('access_revoked', '口诀概念锚点未获授权。', retryTakeaway(kind), 'conceptId') };
      }
      concept = { id: cFact.ref.id, rev: cFact.ref.rev, accessEpoch: cFact.accessEpoch };
    } else {
      const resolved = await takeawayConceptReader(tx)({ paperId, attemptId, attemptRev, itemId });
      if (resolved && !held.has(resolved.id)) concept = resolved;
    }
    const refusals = await surfaceRefusals(tx, Date.now());
    const targetIds = new Set<string>([paperId, attemptId, ...(concept ? [concept.id] : [])]);
    if (refusals.some(r => r.unscoped || r.targetIds?.some(id => targetIds.has(id)))) {
      return { fail: toolFailure('access_revoked', '存在有效拒绝约束，未提议或写入口诀。', retryTakeaway(kind)) };
    }
    const existingRows = await currentTakeaways(tx, storagePurpose);
    const hasStickyTakeaway = existingRows.some(row =>
      isOwnWordsClaim(row.data, undefined, attemptId, paperId, itemId));
    return {
      ok: true,
      quote: qCheck.verified,
      ...(concept ? { concept } : {}),
      witnesses: [
        toWitness(qCheck.verified.fact, 'following'),
        toWitness(paperFact, 'following'),
        toWitness(attemptFact, 'following'),
      ],
      hasStickyTakeaway,
    };
  });
  if ('fail' in verified) return verified.fail;

  const requestKey = `tk_${scope.turn.slice(-12)}_${scope.step}`;
  const takeawayId = factId(hostStableId('own-words-takeaway', requestKey, paperId, attemptId, itemId));
  const binding = {
    paperId,
    attempt: { id: attemptId, rev: attemptRev },
    itemId,
    requestId: requestKey,
    text: takeawayText,
    savedAt: new Date().toISOString(),
  };
  const companionMod = await studioModule('companion');
  const useL1 = kind === 'mnemonic' && canTryL1 && !verified.hasStickyTakeaway;

  return host.lockedCommand([companionMod], createStudioCommandHooks(), async (tx, handle) => {
    await scope.authorize(tx);
    const held = await listMemoryHolds(tx);
    if (held.has(paperId) || held.has(attemptId) || held.has(verified.quote.sourceId)) {
      return toolFailure('access_revoked', '来源已暂缓，未写入口诀。', retryTakeaway(kind));
    }
    if (useL1) {
      const receipt = await host.runCommand(handle, {
        id: cmdId,
        type: saveTakeawayMnemonicCommand,
        purpose: storagePurpose,
        input: {
          id: takeawayId,
          binding,
          ...(verified.concept ? { concept: verified.concept } : {}),
          quoteSource: {
            id: verified.quote.sourceId,
            rev: verified.quote.sourceRev,
            accessEpoch: verified.quote.accessEpoch,
            start: verified.quote.start,
            end: verified.quote.end,
          },
        } as Json,
      });
      const written = receipt.wrote.find(w => w.id === takeawayId);
      if (receipt.state !== 'done' || !written) {
        return toolFailure('execution_failed', '助记写入未完成。', retryTakeaway(kind));
      }
      verified.witnesses.forEach(scope.track);
      return {
        ok: true as const,
        data: {
          status: 'saved' as const,
          autonomy: 'green' as const,
          level: 1 as const,
          kind: 'mnemonic' as const,
          takeawayId,
          rev: written.rev,
          text: takeawayText,
          undo_token: cmdId,
          purpose: storagePurpose,
        },
      };
    }
    const proposalBasis = [
      { id: verified.quote.sourceId, rev: verified.quote.sourceRev, accessEpoch: verified.quote.accessEpoch },
      ...verified.witnesses
        .filter(w => w.id !== verified.quote.sourceId)
        .map(w => ({ id: w.id, rev: w.rev, accessEpoch: w.epoch })),
      ...(verified.concept
        ? [{ id: verified.concept.id, rev: verified.concept.rev, accessEpoch: verified.concept.accessEpoch }]
        : []),
    ];
    const proposalReceipt = await handle.propose!({
      learner: studioLearner,
      actor: 'companion',
      purpose: storagePurpose,
      id: cmdId,
      type: saveOwnWordsTakeawayCommand,
      input: {
        id: takeawayId,
        binding,
        ...(verified.concept ? { concept: verified.concept } : {}),
        basis: proposalBasis,
      } as Json,
    });
    verified.witnesses.forEach(scope.track);
    return {
      ok: true as const,
      data: {
        status: 'proposed' as const,
        autonomy: 'yellow' as const,
        level: 2 as const,
        kind,
        takeawayId,
        text: takeawayText,
        proposal_id: proposalReceipt.proposals[0] ?? cmdId,
        confirmationRequired: true,
        quote: {
          sourceId: verified.quote.sourceId,
          sourceRev: verified.quote.sourceRev,
          start: verified.quote.start,
          end: verified.quote.end,
        },
      },
    };
  });
}

export async function decideTakeawayProposal(
  db: Db,
  proposalId: string,
  action: 'accept' | 'reject',
) {
  if (!isUlid(proposalId)) throw new RequestError(400, '口诀提议标识无效。');
  const host = studioHost(db, { actor: 'learner' });
  const proposal = await host.snapshot(tx => readProposalById(tx, commandId(proposalId)));
  if (!proposal) throw new RequestError(404, '找不到该口诀或标词提议。');
  if (proposal.type !== saveOwnWordsTakeawayCommand && proposal.type !== markStudyText) {
    throw new RequestError(400, '该提议不是口诀或标词提议。');
  }
  const modName = proposal.type === saveOwnWordsTakeawayCommand ? 'companion' : 'learner';
  const mod = await studioModule(modName);
  const decisionId = commandId(stableId('takeaway-proposal-decision', action, proposalId));
  return host.lockedTx(async tx => {
    const extReader = createExternalSourceReader(tx, { purpose, recipient: () => true });
    const study = modName === 'learner'
      ? workbookStudyReaders(tx, storageRead(tx), vocabularyReader(tx, extReader))
      : undefined;
    const handle = host.commandHandler([mod], createStudioCommandHooks(), tx, study
      ? { bindCommandRead: (_inner, _req, base) => ({ ...base, questionSource: study.question.questionSource }) }
      : undefined);
    const receipt = await handle.decideProposal({
      learner: studioLearner,
      id: decisionId,
      type: proposal.type,
      purpose: storagePurpose,
      proposalId: commandId(proposalId),
      selection: action,
    }, async (innerTx, proposedInput) => {
      if (action === 'reject') return null;
      if ((await readCarePause(storageRead(innerTx), carePauseId())).active) {
        throw new RequestError(409, '关怀暂停期间暂不采纳该提议。');
      }
      const held = await listMemoryHolds(innerTx);
      const rec = optionalRecord(proposedInput);
      const binding = optionalRecord(rec?.binding);
      const attempt = optionalRecord(binding?.attempt);
      const basisIds = Array.isArray(rec?.basis)
        ? rec.basis.flatMap(entry => {
            const b = optionalRecord(entry);
            return typeof b?.id === 'string' ? [b.id] : [];
          })
        : [];
      const checkIds = [
        typeof binding?.paperId === 'string' ? binding.paperId : undefined,
        typeof attempt?.id === 'string' ? attempt.id : undefined,
        typeof rec?.materialId === 'string' ? rec.materialId : undefined,
        typeof rec?.paperId === 'string' ? rec.paperId : undefined,
        ...basisIds,
      ].filter((id): id is string => Boolean(id));
      if (checkIds.some(id => held.has(id))) {
        throw new RequestError(409, '来源已暂缓，无法采纳该提议。');
      }
      if (Array.isArray(rec?.basis)) {
        for (const entry of rec.basis) {
          const b = optionalRecord(entry);
          if (!b || typeof b.id !== 'string' || !isPositiveRevision(b.rev)) continue;
          const bId = b.id;
          const live = await readAvailable(() => storageRead(innerTx).fact(factId(bId), { mode: 'following' }));
          if (!live || live.ref.rev !== b.rev ||
              (typeof b.accessEpoch === 'string' && live.accessEpoch !== b.accessEpoch)) {
            throw new RequestError(409, '提议绑定的来源版本或授权已变化，无法采纳。');
          }
        }
      }
      return proposedInput;
    });
    return {
      status: action === 'accept' ? ('confirmed' as const) : ('rejected' as const),
      proposalId,
      commandType: proposal.type,
      wrote: receipt.wrote,
    };
  });
}

export async function undoTakeawayAction(db: Db, undoToken: string, requestId?: string) {
  const token = commandId(undoToken);
  return undoCommand(db, {
    learner: studioLearner,
    commandId: token,
    actor: 'learner',
    requestId: requestId?.trim() || hostStableId('undo-takeaway', token),
    hooks: createStudioCommandHooks(),
  });
}

export async function readTakeawaySurface(
  db: Db,
  target:
    | Readonly<{ kind: 'own_words'; paperId: string; attemptId: string; itemId: string }>
    | Readonly<{ kind: 'vocab_mark'; markId?: string }>,
) {
  return studioHost(db).snapshot(async tx => {
    const held = await listMemoryHolds(tx);
    if (target.kind === 'own_words') {
      if (
        !isUlid(target.paperId) || !isUlid(target.attemptId) ||
        held.has(target.paperId) || held.has(target.attemptId)
      ) {
        return null;
      }
      const rows = await currentTakeaways(tx, storagePurpose);
      const match = rows.find(row =>
        !held.has(row.id) &&
        isOwnWordsClaim(row.data, undefined, factId(target.attemptId), factId(target.paperId), target.itemId));
      if (!match) return null;
      const meta = claimAnchorOf(match.data);
      return meta ? { id: match.id, rev: match.currentRev, text: meta.text ?? '', anchor: meta } : null;
    }
    const read = storageRead(tx);
    const extReader = createExternalSourceReader(tx, { purpose, recipient: () => true });
    const study = workbookStudyReaders(tx, read, vocabularyReader(tx, extReader));
    if (target.markId) {
      if (!isUlid(target.markId) || held.has(target.markId)) return null;
      return (await readStudyOccurrence(tx, study, target.markId, study.answer)) ?? null;
    }
    const entries = await readStudyEntries(tx, study, study.answer);
    return entries.map(e => ({ ...e, occurrences: e.occurrences.filter(o => !held.has(o.id)) }))
      .filter(e => e.occurrences.length > 0);
  });
}

export function isTakeawayUnavailable(error: unknown): boolean {
  return isFactUnavailable(error) || error instanceof StudyMarkUnavailable;
}
