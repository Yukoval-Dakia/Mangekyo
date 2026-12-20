import {
  assertUnburned, commandId, factId, isFactUnavailable, listFactIds, listLiveFactRows, readAvailable,
  readFactRevHistory, readProposalById, stableId, undoCommand,
  type Db, type FactId, type FactSnapshot, type Json, type ReadTransaction, type Revision,
} from '@mangekyo/kernel/host-api';
import { storagePurpose } from '@mangekyo/module-activity/views/library-values';
import {
  isOwnWordsClaim, ownWordsClaimTypes, saveOwnWordsTakeawayCommand, text as parseTakeawayText,
  type OwnWordsConceptWitness,
} from '@mangekyo/module-activity/views/takeaway-values';
import { studyTurnType } from '@mangekyo/module-activity/views/turn-values';
import {
  allowsPurpose, isPositiveRevision, isTick, isUlid, ITEM_ID_PATTERN, optionalRecord, tryOr,
} from '@mangekyo/module-activity/views/validation';
import { isPracticeWorkbookTx } from '@mangekyo/module-activity/views/workbook-operations';
import { questionOf } from '@mangekyo/module-activity/views/workbook-read-helpers';
import { workbookStudyReaders } from '@mangekyo/module-activity/views/workbook-study-source';
import {
  sameWorkbookJson, workbookAttempt, workbookAttemptType, workbookPaper, workbookPaperType,
} from '@mangekyo/module-activity/views/workbook-values';
import { readCarePause } from '@mangekyo/module-companion/views/care-pause';
import { claimType } from '@mangekyo/module-companion/views/claim';
import { saveTakeawayMnemonicCommand } from '@mangekyo/module-companion/views/takeaway-mnemonic';
import { assetType, parseAsset } from '@mangekyo/module-content/views/asset-contract';
import studyMarkFact from '@mangekyo/module-learner/facts/study-mark';
import { isCuriosityIsolated } from '@mangekyo/module-learner/views/curiosity-isolation';
import { readStudySource, studySlice, StudyMarkUnavailable } from '@mangekyo/module-learner/views/study-mark';
import { readStudyEntriesBounded, readStudyOccurrence } from '@mangekyo/module-learner/views/study-mark-read';
import {
  markStudyText, markStudyTextL1, readCurrentStudyMark, studyMarkId, studyMarkType,
} from '@mangekyo/module-learner/views/study-mark-values';
import { wordAt } from '@mangekyo/module-learner/views/vocab-cue';
import { learningToolFallback, toolFailure, type LearningError } from '@mangekyo/teaching/learning-tools';
import { sealedAssessment } from '../classroom-workbook/sealed-practice.ts';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import type { WorkspaceWitness } from '../core/context.ts';
import {
  confirmExternalSourceRead, createExternalSourceReader, externalSourceReadScope,
} from '../core/external-source-host.ts';
import {
  purpose, RequestError, stableId as hostStableId, storageRead, studioHost, studioLearner, studioModule,
  toWitness,
} from '../core/identity.ts';
import { readOwnStudyTurn } from '../core/reading.ts';
import { listMemoryHolds } from '../knowledge/memory-holds.ts';
import { claimAnchorOf, takeawayConceptReader } from '../knowledge/personal-takeaways.ts';
import { vocabularyReader, type WorkspaceSourceRecipient } from '../knowledge/source-read.ts';
import {
  collectReferencedIds, heldFilteringRead, isRefusedInTx, isTurnOnlyFact, verifyUndoCommandScope,
} from './action-guards.ts';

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

const TAKEAWAY_LIST_LIMIT = 64;
const VOCAB_SURFACE_LIMIT = 200;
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
  check?: Parameters<typeof createExternalSourceReader>[1]['check'],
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
  const reader = createExternalSourceReader(tx, {
    purpose,
    recipient: f => !held.has(f.ref.id) && maySend(f),
    ...(check ? { check } : {}),
  });
  const fact = await readAvailable(() =>
    reader.fact(quote.sourceId, { mode: 'following' }));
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

async function listBoundOwnWordsTakeaways(
  tx: ReadTransaction,
  paperId: FactId,
  attemptId: FactId,
  itemId: string,
  limit = TAKEAWAY_LIST_LIMIT,
): Promise<{ readonly rows: readonly FactSnapshot[]; readonly truncated: boolean }> {
  const ids = await listFactIds(tx, {
    types: ownWordsClaimTypes,
    purpose: storagePurpose,
    jsonField: [['scope', 'anchor', 'paperId'], paperId],
    order: 'changed_desc',
    limit: limit + 1,
  });
  const truncated = ids.length > limit;
  const pageIds = ids.slice(0, limit);
  if (!pageIds.length) return { rows: [], truncated };
  const superseding = await listLiveFactRows(tx, {
    types: [claimType],
    jsonClauses: [{ field: ['supersedes', 'id'], op: 'in', values: pageIds }],
    limit: TAKEAWAY_LIST_LIMIT,
  });
  const replaced = new Set<string>();
  for (const row of superseding) {
    const sup = optionalRecord(optionalRecord(row.data)?.supersedes);
    if (typeof sup?.id === 'string') replaced.add(sup.id);
  }
  const rows: FactSnapshot[] = [];
  for (const id of pageIds) {
    if (replaced.has(id)) continue;
    const fact = await readAvailable(() => storageRead(tx).fact(id, { mode: 'following' }));
    if (!fact || !isOwnWordsClaim(fact.value, undefined, attemptId, paperId, itemId)) continue;
    rows.push(fact);
  }
  return { rows, truncated };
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
    const markAttemptId = parsedMark.kind === 'question' && parsedMark.attemptId
      ? factId(parsedMark.attemptId) : undefined;
    if (!scope.known(targetFactId) && !(markAttemptId && scope.known(markAttemptId))) {
      return toolFailure('evidence_not_opened', '请先打开要标词的材料或试卷。',
        { tool: 'open_learning', args: { refs: targetFactId } }, 'targetKind');
    }

    const validateVocabInTx = async (
      tx: ReadTransaction,
      check?: Parameters<typeof createExternalSourceReader>[1]['check'],
    ): Promise<
      | { readonly fail: LearningError }
      | {
          readonly ok: true;
          readonly witnesses: readonly WorkspaceWitness[];
          readonly hasExisting: boolean;
          readonly basis: readonly Readonly<{
            id: FactId; rev: Revision; accessEpoch: FactSnapshot['accessEpoch'];
          }>[];
          readonly study: ReturnType<typeof workbookStudyReaders>;
        }
    > => {
      await scope.authorize(tx);
      if ((await readCarePause(storageRead(tx), carePauseId())).active) {
        return { fail: toolFailure('access_revoked', '关怀暂停期间暂不写入标词。', retryTakeaway(kind)) };
      }
      if (isTurnOnlyFact(await readAvailable(() => readOwnStudyTurn(tx, scope.turn)))) {
        return { fail: toolFailure('access_revoked', '仅本轮对话不支持持久化标词。', retryTakeaway(kind)) };
      }
      const held = await listMemoryHolds(tx);
      const guardIds = [
        targetFactId,
        quote.sourceId,
        ...(markAttemptId ? [markAttemptId] : []),
        ...(requestQuote ? [requestQuote.sourceId] : []),
      ];
      if (guardIds.some(id => held.has(id))) {
        return { fail: toolFailure('access_revoked', '目标来源或引文已暂缓，无法标词。', retryTakeaway(kind)) };
      }
      if (parsedMark.kind === 'question') {
        const sealIds = [targetFactId, ...(markAttemptId ? [markAttemptId] : [])];
        const sealed = await isPracticeWorkbookTx(tx, targetFactId) ||
          await sealedAssessment(tx, sealIds, { includeClassroom: true, filterUlids: false });
        if (sealed) {
          return { fail: toolFailure('access_revoked', '封闭测评不支持自动标词。', retryTakeaway(kind)) };
        }
      }
      const qCheck = await verifyLearnerVerbatimQuote(tx, quote, held, scope.maySend, undefined, check);
      if (!qCheck.ok) return { fail: toolFailure(qCheck.code, qCheck.message, retryTakeaway(kind), 'quote') };
      if (canTryL1 && requestQuote) {
        const rCheck = await verifyLearnerVerbatimQuote(tx, requestQuote, held, scope.maySend, scope.turn, check);
        if (!rCheck.ok) {
          return { fail: toolFailure(rCheck.code, rCheck.message, retryTakeaway(kind), 'requestQuote') };
        }
      }
      const reader = createExternalSourceReader(tx, {
        purpose,
        recipient: f => !held.has(f.ref.id) && scope.maySend(f),
        ...(check ? { check } : {}),
      });
      const targetFact = await readAvailable(() => reader.fact(targetFactId, { mode: 'following' }));
      if (!targetFact || isCuriosityIsolated(targetFact) || !allowsPurpose(targetFact.purpose, purpose) ||
          !scope.maySend(targetFact)) {
        return { fail: toolFailure('access_revoked', '标词来源未获教学授权。', retryTakeaway(kind)) };
      }
      if (targetFact.ref.rev !== targetRev) {
        return { fail: toolFailure('version_conflict', '标词来源版本已变化，请刷新后再试。',
          retryTakeaway(kind), parsedMark.kind === 'material' ? 'materialRev' : 'paperRev') };
      }
      let attemptFact: FactSnapshot | undefined;
      if (markAttemptId) {
        attemptFact = await readAvailable(() => reader.fact(markAttemptId, { mode: 'following' }));
        if (!attemptFact || attemptFact.type !== workbookAttemptType || isCuriosityIsolated(attemptFact) ||
            !allowsPurpose(attemptFact.purpose, purpose) || !scope.maySend(attemptFact)) {
          return { fail: toolFailure('access_revoked', '标词关联作答未获教学授权。', retryTakeaway(kind)) };
        }
      }
      if (await isRefusedInTx(tx, guardIds)) {
        return { fail: toolFailure('access_revoked', '该来源存在有效拒绝约束，未写入标词。', retryTakeaway(kind)) };
      }
      const study = workbookStudyReaders(
        tx,
        heldFilteringRead(storageRead(tx), held),
        vocabularyReader(tx, heldFilteringRead(reader, held)),
      );
      const source = await readStudySource({ material: reader, question: study.question }, parsedMark);
      if (!source || !studySlice(source.text, parsedMark) ||
          (parsedMark.language === 'en' && parsedMark.region !== 'option' &&
            !wordAt(source.text, parsedMark.head, parsedMark.start))) {
        return { fail: toolFailure('invalid_args', '标词位置或词形与来源正文不匹配。', retryTakeaway(kind), 'head') };
      }
      const existing = await readCurrentStudyMark(storageRead(tx), studyMarkId(parsedMark));
      const basisMap = new Map<FactId, { id: FactId; rev: Revision; accessEpoch: FactSnapshot['accessEpoch'] }>();
      const addBasis = (fact: FactSnapshot) =>
        basisMap.set(fact.ref.id, { id: fact.ref.id, rev: fact.ref.rev, accessEpoch: fact.accessEpoch });
      addBasis(qCheck.verified.fact);
      addBasis(targetFact);
      if (attemptFact) addBasis(attemptFact);
      return {
        ok: true,
        witnesses: [
          toWitness(qCheck.verified.fact, 'following'),
          toWitness(targetFact, 'following'),
          ...(attemptFact ? [toWitness(attemptFact, 'following')] : []),
        ],
        hasExisting: Boolean(existing.current),
        basis: [...basisMap.values()],
        study,
      };
    };

    const precheck = await confirmExternalSourceRead(db, studioLearner, async (tx, check) => {
      const checked = await validateVocabInTx(tx, check);
      if ('fail' in checked) return checked;
      return { ok: true as const, witnesses: checked.witnesses, basis: checked.basis };
    });
    if ('fail' in precheck) return precheck.fail;

    const learnerMod = await studioModule('learner');
    return host.lockedTx(async tx => {
      const live = await validateVocabInTx(tx);
      if ('fail' in live) return live.fail;
      const preById = new Map(precheck.basis.map(b => [b.id, b]));
      for (const b of live.basis) {
        const prev = preById.get(b.id);
        if (prev && (prev.rev !== b.rev || prev.accessEpoch !== b.accessEpoch)) {
          return toolFailure('version_conflict', '标词来源版本或授权在写入前发生变化，请重试。',
            retryTakeaway(kind));
        }
      }
      const useL1 = canTryL1 && !live.hasExisting;
      const handle = host.commandHandler([learnerMod], createStudioCommandHooks(), tx, {
        bindCommandRead: (_inner, _req, base) => ({
          ...base,
          questionSource: live.study.question.questionSource,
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
          live.witnesses.forEach(scope.track);
          return {
            ok: true as const,
            data: {
              status: 'saved' as const,
              autonomy: 'green' as const,
              level: 1 as const,
              kind: 'vocab_mark' as const,
              markId: written.id,
              rev: written.rev,
              sticky: false,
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
        input: { ...parsedMark, basis: live.basis, quote } as unknown as Json,
      });
      live.witnesses.forEach(scope.track);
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

  const validateTakeawayInTx = async (
    tx: ReadTransaction,
    check?: Parameters<typeof createExternalSourceReader>[1]['check'],
  ): Promise<
    | { readonly fail: LearningError }
    | {
        readonly ok: true;
        readonly quote: VerifiedLearnerQuote;
        readonly paperFact: FactSnapshot;
        readonly attemptFact: FactSnapshot;
        readonly concept?: OwnWordsConceptWitness;
        readonly witnesses: readonly WorkspaceWitness[];
        readonly hasExistingTakeaway: boolean;
      }
  > => {
    await scope.authorize(tx);
    if ((await readCarePause(storageRead(tx), carePauseId())).active) {
      return { fail: toolFailure('access_revoked', '关怀暂停期间暂不提议或写入本人口诀。', retryTakeaway(kind)) };
    }
    if (isTurnOnlyFact(await readAvailable(() => readOwnStudyTurn(tx, scope.turn)))) {
      return { fail: toolFailure('access_revoked', '仅本轮对话不支持持久化口诀。', retryTakeaway(kind)) };
    }
    const held = await listMemoryHolds(tx);
    if (
      held.has(paperId) ||
      held.has(attemptId) ||
      held.has(quote.sourceId) ||
      (requestQuote && held.has(requestQuote.sourceId))
    ) {
      return { fail: toolFailure('access_revoked', '原卷、作答或引文已暂缓，无法提议口诀。', retryTakeaway(kind)) };
    }
    const sealed = await isPracticeWorkbookTx(tx, paperId) ||
      await sealedAssessment(tx, [paperId, attemptId], { includeClassroom: true, filterUlids: false });
    if (sealed) {
      return { fail: toolFailure('access_revoked', '封闭测评不支持写入口诀或助记。', retryTakeaway(kind)) };
    }
    const qCheck = await verifyLearnerVerbatimQuote(tx, quote, held, scope.maySend, undefined, check);
    if (!qCheck.ok) return { fail: toolFailure(qCheck.code, qCheck.message, retryTakeaway(kind), 'quote') };
    if (canTryL1 && requestQuote) {
      const rCheck = await verifyLearnerVerbatimQuote(tx, requestQuote, held, scope.maySend, scope.turn, check);
      if (!rCheck.ok) return { fail: toolFailure(rCheck.code, rCheck.message, retryTakeaway(kind), 'requestQuote') };
    }
    const reader = createExternalSourceReader(tx, {
      purpose,
      recipient: f => !held.has(f.ref.id) && scope.maySend(f),
      ...(check ? { check } : {}),
    });
    const paperFact = await readAvailable(() => reader.fact(paperId, { mode: 'following' }));
    if (!paperFact || paperFact.type !== workbookPaperType || isCuriosityIsolated(paperFact) ||
        !allowsPurpose(paperFact.purpose, purpose) || !scope.maySend(paperFact)) {
      return { fail: toolFailure('access_revoked', '原卷未获教学授权。', retryTakeaway(kind)) };
    }
    if (paperFact.ref.rev !== paperRev) {
      return {
        fail: toolFailure('version_conflict', '原卷版本已变化，请刷新后再试。', retryTakeaway(kind), 'paperRev'),
      };
    }
    const attemptFact = await readAvailable(() => reader.fact(attemptId, { mode: 'following' }));
    if (!attemptFact || attemptFact.type !== workbookAttemptType || isCuriosityIsolated(attemptFact) ||
        !allowsPurpose(attemptFact.purpose, purpose) || !scope.maySend(attemptFact)) {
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
      if (!cFact || cFact.type !== assetType || isCuriosityIsolated(cFact) ||
          !allowsPurpose(cFact.purpose, purpose) || !scope.maySend(cFact) ||
          tryOr(() => parseAsset(cFact.value).kind) !== 'concept') {
        return { fail: toolFailure('access_revoked', '口诀概念锚点未获授权。', retryTakeaway(kind), 'conceptId') };
      }
      concept = { id: cFact.ref.id, rev: cFact.ref.rev, accessEpoch: cFact.accessEpoch };
    } else {
      const resolved = await takeawayConceptReader(tx)({ paperId, attemptId, attemptRev, itemId });
      if (resolved && !held.has(resolved.id)) {
        const cFact = await readAvailable(() => reader.fact(resolved.id, { mode: 'following' }));
        if (cFact && !isCuriosityIsolated(cFact) && allowsPurpose(cFact.purpose, purpose) && scope.maySend(cFact)) {
          concept = { id: cFact.ref.id, rev: cFact.ref.rev, accessEpoch: cFact.accessEpoch };
        }
      }
    }
    const guardIds = [
      paperId,
      attemptId,
      quote.sourceId,
      ...(requestQuote ? [requestQuote.sourceId] : []),
      ...(concept ? [concept.id] : []),
    ];
    if (guardIds.some(id => held.has(id))) {
      return { fail: toolFailure('access_revoked', '关联概念或来源已暂缓，未写入口诀。', retryTakeaway(kind)) };
    }
    if (await isRefusedInTx(tx, guardIds)) {
      return { fail: toolFailure('access_revoked', '存在有效拒绝约束，未提议或写入口诀。', retryTakeaway(kind)) };
    }
    const existing = await listBoundOwnWordsTakeaways(tx, paperId, attemptId, itemId, 16);
    const hasExistingTakeaway = existing.rows.some(row => optionalRecord(row.value)?.sticky === true);
    return {
      ok: true,
      quote: qCheck.verified,
      paperFact,
      attemptFact,
      ...(concept ? { concept } : {}),
      witnesses: [
        toWitness(qCheck.verified.fact, 'following'),
        toWitness(paperFact, 'following'),
        toWitness(attemptFact, 'following'),
      ],
      hasExistingTakeaway,
    };
  };

  const verified = await confirmExternalSourceRead(db, studioLearner, (tx, check) => validateTakeawayInTx(tx, check));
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

  return host.lockedCommand([companionMod], createStudioCommandHooks(), async (tx, handle) => {
    const live = await validateTakeawayInTx(tx);
    if ('fail' in live) return live.fail;
    if (
      live.quote.accessEpoch !== verified.quote.accessEpoch ||
      live.paperFact.accessEpoch !== verified.paperFact.accessEpoch ||
      live.attemptFact.accessEpoch !== verified.attemptFact.accessEpoch ||
      (verified.concept && (
        !live.concept ||
        live.concept.id !== verified.concept.id ||
        live.concept.rev !== verified.concept.rev ||
        live.concept.accessEpoch !== verified.concept.accessEpoch
      ))
    ) {
      return toolFailure('version_conflict', '口诀依赖的来源或授权代次已变化，请刷新后重试。', retryTakeaway(kind));
    }
    const useL1 = kind === 'mnemonic' && canTryL1 && !live.hasExistingTakeaway;
    if (useL1) {
      const receipt = await host.runCommand(handle, {
        id: cmdId,
        type: saveTakeawayMnemonicCommand,
        purpose: storagePurpose,
        input: {
          id: takeawayId,
          binding,
          ...(live.concept ? { concept: live.concept } : {}),
          quoteSource: {
            id: live.quote.sourceId,
            rev: live.quote.sourceRev,
            accessEpoch: live.quote.accessEpoch,
            start: live.quote.start,
            end: live.quote.end,
          },
        } as Json,
      });
      const written = receipt.wrote.find(w => w.id === takeawayId);
      if (receipt.state !== 'done' || !written) {
        return toolFailure('execution_failed', '助记写入未完成。', retryTakeaway(kind));
      }
      live.witnesses.forEach(scope.track);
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
          sticky: false,
          undo_token: cmdId,
          purpose: storagePurpose,
        },
      };
    }
    const basisMap = new Map<FactId, { id: FactId; rev: Revision; accessEpoch: FactSnapshot['accessEpoch'] }>();
    const addB = (id: FactId, rev: Revision, accessEpoch: FactSnapshot['accessEpoch']) =>
      basisMap.set(id, { id, rev, accessEpoch });
    addB(live.quote.sourceId, live.quote.sourceRev, live.quote.accessEpoch);
    addB(live.paperFact.ref.id, live.paperFact.ref.rev, live.paperFact.accessEpoch);
    addB(live.attemptFact.ref.id, live.attemptFact.ref.rev, live.attemptFact.accessEpoch);
    if (live.concept) addB(live.concept.id, live.concept.rev as Revision, live.concept.accessEpoch);
    const proposalReceipt = await handle.propose!({
      learner: studioLearner,
      actor: 'companion',
      purpose: storagePurpose,
      id: cmdId,
      type: saveOwnWordsTakeawayCommand,
      input: {
        id: takeawayId,
        binding,
        ...(live.concept ? { concept: live.concept } : {}),
        basis: [...basisMap.values()],
        quote,
      } as Json,
    });
    live.witnesses.forEach(scope.track);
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
          sourceId: live.quote.sourceId,
          sourceRev: live.quote.sourceRev,
          start: live.quote.start,
          end: live.quote.end,
        },
      },
    };
  });
}

function takeawayRecipient(held: ReadonlySet<string>): WorkspaceSourceRecipient {
  return fact => !held.has(fact.ref.id) && !isCuriosityIsolated(fact) &&
    !isTurnOnlyFact(fact) && allowsPurpose(fact.purpose, purpose);
}

async function verifyTakeawayProposalAcceptInTx(
  tx: ReadTransaction,
  proposalType: string,
  proposedInput: unknown,
  check?: Parameters<typeof createExternalSourceReader>[1]['check'],
) {
  if ((await readCarePause(storageRead(tx), carePauseId())).active) {
    throw new RequestError(409, '关怀暂停期间暂不采纳该提议。');
  }
  const held = await listMemoryHolds(tx);
  const maySend = takeawayRecipient(held);
  const extReader = createExternalSourceReader(tx, {
    purpose,
    recipient: maySend,
    ...(check ? { check } : {}),
  });
  const rec = optionalRecord(proposedInput);
  if (!rec) throw new RequestError(409, '提议载荷无效，无法采纳。');
  const allIds = collectReferencedIds(proposedInput);
  if ([...allIds].some(id => held.has(id))) {
    throw new RequestError(409, '来源已暂缓，无法采纳该提议。');
  }
  if (allIds.size > 0) {
    try {
      await assertUnburned(tx, 'fact', [...allIds].map(factId));
    } catch {
      throw new RequestError(409, '提议引用的来源已不可用，无法采纳。');
    }
  }
  if (await isRefusedInTx(tx, allIds)) {
    throw new RequestError(403, '存在有效拒绝约束，无法采纳该提议。');
  }
  if (!Array.isArray(rec.basis) || rec.basis.length === 0) {
    throw new RequestError(409, '提议缺少有效来源依据，无法采纳。');
  }
  const basisIds = new Set<string>();
  for (const entry of rec.basis) {
    const b = optionalRecord(entry);
    if (!b || typeof b.id !== 'string' || !isUlid(b.id) || !isPositiveRevision(b.rev) || !isTick(b.accessEpoch)) {
      throw new RequestError(409, '提议依据项格式无效或缺少授权代次，无法采纳。');
    }
    const bId = factId(b.id);
    basisIds.add(bId);
    const live = await readAvailable(() => extReader.fact(bId, { mode: 'following' }));
    if (
      !live ||
      live.ref.rev !== b.rev ||
      live.accessEpoch !== b.accessEpoch ||
      !maySend(live)
    ) {
      throw new RequestError(409, '提议绑定的来源版本或教学授权已变化，无法采纳。');
    }
  }
  const quoteMax = proposalType === markStudyText ? 240 : 60;
  const quote = parseQuoteArg(rec.quote, quoteMax);
  if (!quote) {
    throw new RequestError(409, '提议缺少有效的学习者逐字引文，无法采纳。');
  }
  if (!basisIds.has(quote.sourceId)) {
    throw new RequestError(409, '提议依据未覆盖引文来源，无法采纳。');
  }
  const qCheck = await verifyLearnerVerbatimQuote(tx, quote, held, maySend, undefined, check);
  if (!qCheck.ok) {
    throw new RequestError(409, qCheck.message);
  }
  if (proposalType === saveOwnWordsTakeawayCommand) {
    const binding = optionalRecord(rec.binding);
    const attempt = optionalRecord(binding?.attempt);
    const concept = optionalRecord(rec.concept);
    if (
      typeof binding?.paperId !== 'string' ||
      typeof attempt?.id !== 'string' ||
      binding.text !== quote.excerpt ||
      !basisIds.has(binding.paperId) ||
      !basisIds.has(attempt.id) ||
      (concept && (typeof concept.id !== 'string' || !basisIds.has(concept.id)))
    ) {
      throw new RequestError(409, '口诀提议绑定或依据不完整，无法采纳。');
    }
    const sealed = await isPracticeWorkbookTx(tx, factId(binding.paperId)) ||
      await sealedAssessment(
        tx, [binding.paperId, attempt.id], { includeClassroom: true, filterUlids: false },
      );
    if (sealed) throw new RequestError(409, '封闭测评期间无法采纳口诀提议。');
  } else {
    const targetId = rec.kind === 'material' ? rec.materialId : rec.paperId;
    if (typeof targetId !== 'string' || !basisIds.has(targetId)) {
      throw new RequestError(409, '标词提议依据未覆盖目标来源，无法采纳。');
    }
    if (rec.kind === 'question') {
      if (typeof rec.attemptId === 'string' && !basisIds.has(rec.attemptId)) {
        throw new RequestError(409, '标词提议依据未覆盖关联作答，无法采纳。');
      }
      const sealIds = [targetId, ...(typeof rec.attemptId === 'string' ? [rec.attemptId] : [])];
      const sealed = await isPracticeWorkbookTx(tx, factId(targetId)) ||
        await sealedAssessment(tx, sealIds, { includeClassroom: true, filterUlids: false });
      if (sealed) throw new RequestError(409, '封闭测评期间无法采纳标词提议。');
    }
  }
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
  const publish = async (
    tx: Parameters<Parameters<typeof host.lockedTx>[0]>[0],
    check?: Parameters<typeof createExternalSourceReader>[1]['check'],
  ) => {
    const heldAtStart = await listMemoryHolds(tx);
    const extReader = createExternalSourceReader(tx, {
      purpose,
      recipient: takeawayRecipient(heldAtStart),
      ...(check ? { check } : {}),
    });
    const study = modName === 'learner'
      ? workbookStudyReaders(
          tx,
          heldFilteringRead(storageRead(tx), heldAtStart),
          vocabularyReader(tx, heldFilteringRead(extReader, heldAtStart)),
        )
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
      await verifyTakeawayProposalAcceptInTx(innerTx, proposal.type, proposedInput, check);
      return proposedInput;
    });
    return {
      status: action === 'accept' ? ('confirmed' as const) : ('rejected' as const),
      proposalId,
      commandType: proposal.type,
      wrote: receipt.wrote,
    };
  };
  if (action === 'reject') return host.lockedTx(tx => publish(tx));
  return externalSourceReadScope(db, studioLearner).read(
    async (tx, check) => {
      const current = await readProposalById(tx, commandId(proposalId));
      if (current?.state === 'pending') {
        await verifyTakeawayProposalAcceptInTx(tx, proposal.type, current.input, check);
      }
    },
    (tx, check) => publish(tx, check),
  );
}

export async function undoTakeawayAction(db: Db, undoToken: string, requestId?: string) {
  const token = await verifyUndoCommandScope(
    db,
    undoToken,
    [saveTakeawayMnemonicCommand, markStudyTextL1],
    (fact, cmdType) => cmdType === saveTakeawayMnemonicCommand
      ? fact.type === claimType && isOwnWordsClaim(fact.value)
      : fact.type === studyMarkType,
    '找不到可撤回的助记或标词记录。',
  );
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
    | Readonly<{ kind: 'own_words'; paperId: string; attemptId: string; itemId: string; takeawayId?: string }>
    | Readonly<{ kind: 'vocab_mark'; markId?: string; limit?: number }>,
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
      const pId = factId(target.paperId);
      const aId = factId(target.attemptId);
      const projectOwn = (fact: FactSnapshot, truncated: boolean) => {
        if (held.has(fact.ref.id)) return null;
        if (!isOwnWordsClaim(fact.value, undefined, aId, pId, target.itemId)) return null;
        const refs = collectReferencedIds(fact.value);
        if ([...refs].some(id => held.has(id))) return null;
        const meta = claimAnchorOf(fact.value);
        if (!meta) return null;
        return {
          id: fact.ref.id,
          rev: fact.ref.rev,
          text: meta.text ?? '',
          anchor: meta,
          sticky: optionalRecord(fact.value)?.sticky === true,
          purpose: fact.purpose,
          truncated,
        };
      };
      if (target.takeawayId !== undefined) {
        if (!isUlid(target.takeawayId) || held.has(target.takeawayId)) return null;
        const tId = factId(target.takeawayId);
        const sup = await listLiveFactRows(tx, {
          types: [claimType],
          jsonField: [['supersedes', 'id'], tId],
          limit: 1,
        });
        if (sup.length > 0) return null;
        const single = await readAvailable(() => storageRead(tx).fact(tId, { mode: 'following' }));
        return single ? projectOwn(single, false) : null;
      }
      const { rows, truncated } = await listBoundOwnWordsTakeaways(tx, pId, aId, target.itemId);
      for (const row of rows) {
        const projected = projectOwn(row, truncated);
        if (projected) return projected;
      }
      return null;
    }

    const read = heldFilteringRead(storageRead(tx), held);
    const extReader = heldFilteringRead(
      createExternalSourceReader(tx, { purpose, recipient: f => !held.has(f.ref.id) }),
      held,
    );
    const baseStudy = workbookStudyReaders(tx, read, vocabularyReader(tx, extReader));
    const study = {
      material: baseStudy.material,
      question: {
        fact: read.fact,
        questionSource: async (pId: string, rev: Revision, qId: string, aId: string | undefined) => {
          if (held.has(pId) || (aId && held.has(aId))) return undefined;
          return baseStudy.question.questionSource(pId, rev, qId, aId);
        },
      },
      answer: async (aId: string, qId: string) => {
        if (held.has(aId)) return undefined;
        return baseStudy.answer(aId, qId);
      },
    };
    const isOccurrenceSafe = (occ: NonNullable<Awaited<ReturnType<typeof readStudyOccurrence>>>) => {
      if (held.has(occ.id)) return false;
      if (occ.mark.kind === 'material') return !held.has(occ.mark.materialId);
      return !held.has(occ.mark.paperId) && (!occ.mark.attemptId || !held.has(occ.mark.attemptId));
    };
    if (target.markId) {
      if (!isUlid(target.markId) || held.has(target.markId)) return null;
      const occ = await readStudyOccurrence(tx, study, target.markId, study.answer);
      return occ && isOccurrenceSafe(occ) ? occ : null;
    }
    const cap = Math.max(1, Math.min(VOCAB_SURFACE_LIMIT, Math.trunc(target.limit ?? VOCAB_SURFACE_LIMIT)));
    const { entries, truncated } = await readStudyEntriesBounded(tx, study, study.answer, {
      limit: cap,
      purpose: storagePurpose,
    });
    const filtered = entries
      .map(e => ({ ...e, occurrences: e.occurrences.filter(isOccurrenceSafe) }))
      .filter(e => e.occurrences.length > 0);
    return { entries: filtered, truncated };
  });
}

export function isTakeawayUnavailable(error: unknown): boolean {
  return isFactUnavailable(error) || error instanceof StudyMarkUnavailable;
}
