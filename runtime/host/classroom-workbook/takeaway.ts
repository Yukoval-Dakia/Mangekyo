import { pressureTest } from '../knowledge/studio-critique-routes.ts';
import { randomBytes } from 'node:crypto';
import { readWorkbookAppealGrade } from '@mangekyo/module-learner/views/workbook-appeal-grade';
import {
  buildFallbackMasterFirst30s, type MasterFirst30sCard,
} from '@mangekyo/teaching/skills/master-teacher-craft';
import * as k from '@mangekyo/kernel/host-api';
import { readActivityHelpEvents, readActivitySubmissionBirth } from '@mangekyo/module-activity/views/evidence-read';
import { compareAscii, isTick, memoAsync, pushToMap } from '@mangekyo/module-activity/views/validation';
import { feedbackOf, questionOf } from '@mangekyo/module-activity/views/workbook-read-helpers';
import { projectHelpExposure } from '@mangekyo/module-activity/views/help-exposure';
import { helpExposureRequest, type HelpPresentation, type HelpTarget } from '@mangekyo/module-activity/views/help-exposure-values';
import { allAssessments } from '@mangekyo/module-activity/views/learning-attempt-read';
import { storagePurpose } from '@mangekyo/module-activity/views/library-values';
import { currentTakeaways } from '@mangekyo/module-companion/views/memory-claims';
import * as tk from '@mangekyo/module-activity/views/takeaway-values';
import { formalItemErrorStage } from '@mangekyo/module-activity/views/assessment-values';
import { scoredFormalOutcome } from '@mangekyo/module-activity/views/workbook';
import { workbookAttempt, workbookAttemptType } from '@mangekyo/module-activity/views/workbook-values';
import { openWorkbookStudySource } from '@mangekyo/module-activity/views/workbook-study-source';
import { readWorkbookPaperSnapshot } from './workbook.ts';
import { isPracticeWorkbookTx } from '@mangekyo/module-activity/views/workbook-operations';
import { studyTurn } from '@mangekyo/module-activity/views/turn-values';
import { AssetBasisError } from '@mangekyo/module-content/views/asset-contract';
import { openQuestionMetaDraft, questionMetaDraftId, questionMetaDraftType } from '@mangekyo/module-content/views/question-state';
import {
  createStudioCommandHooks, purpose, readTeachingTurn, RequestError, requestError as reject, slotType,
  stableId, studioHost, studioModule, teachingTurnAllowed, workspaceGrantChecker,
} from '../core/index.ts';
import {
  asRecord, assertDone, openFact, parseRev, verdictFromScore, type FactReader,
} from './shared.ts';
import { claimAnchorOf, takeawayAttemptReader, takeawayConceptReader, type ClaimAnchor } from '../knowledge/personal-takeaways.ts';
import { readStudyKitHistory, resolveTurnAuthority } from '../knowledge/session-history.ts';
import { readWorkbookAssessment } from '../core/workbook-assessment-read.ts';

type Handle = (request: {
  id: k.CommandId; type: string; input: unknown; purpose: string; deletionWatermark?: string;
}) => Promise<k.CommandReceipt>;
type Mount = {
  paperId: k.FactId; paperRev: k.Revision; itemId: string;
  issuance: { id: k.FactId; rev: k.Revision };
  source: { paperId: k.FactId; attempt: { id: k.FactId; rev: k.Revision }; itemId: string };
};
type MatchedTakeaway = {
  claim: k.FactSnapshot; meta: ClaimAnchor; sourceAttemptFact: k.FactSnapshot; sourceAttempt: ReturnType<typeof workbookAttempt>;
};

const refOf = (value: unknown) => {
  const r = asRecord(value);
  return { id: k.factId(typeof r.id === 'string' ? r.id : ''), rev: parseRev(r.rev) };
};
const conceptOf = (value: unknown) => {
  if (value === undefined || value === null) return undefined;
  const r = asRecord(value);
  const id = typeof r.id === 'string' ? k.factId(r.id) : undefined;
  if (!id || !isTick(r.accessEpoch)) throw new Error('口诀概念锚点无效。');
  return { id, rev: parseRev(r.rev), accessEpoch: r.accessEpoch };
};
const mountOf = (input: unknown, paperId: k.FactId): Mount => {
  const value = asRecord(input);
  try {
    if (value.issuance !== undefined && refOf(value.issuance).id !== paperId) throw reject(400, '口诀发放与本次试卷不匹配。');
    return {
      paperId, paperRev: parseRev(value.paperRev), itemId: tk.itemId(value.itemId),
      issuance: { id: paperId, rev: 1 as k.Revision },
      source: {
        paperId: k.factId(typeof value.sourcePaperId === 'string' ? value.sourcePaperId : ''),
        attempt: refOf(value.sourceAttempt), itemId: tk.itemId(value.sourceItemId),
      },
    };
  } catch (error) {
    throw error instanceof RequestError ? error : reject(400, error instanceof Error ? error.message : '口诀发放请求无效。');
  }
};
const presentation = (
  found: k.FactSnapshot, mount: Mount, kind: 'opened' | 'displayed',
): HelpPresentation & { kind: 'opened' | 'displayed' } => ({
  kind, mount: { activityId: mount.issuance.id, issuance: mount.issuance, item: { itemId: mount.itemId } },
  alsoAppliesTo: [], content: { id: found.ref.id, rev: 1 as k.Revision }, step: { kind: 'hint_l0', order: 0 }, learnerRequested: true,
});

async function takeawayRows(tx: k.ReadTransaction, limit?: number) {
  const rows = await currentTakeaways(tx, storagePurpose);
  return rows.slice(0, limit).map(row => ({
    id: row.id, rev: row.currentRev, value: row.data,
  }));
}

export function openTakeaway(db: k.Db, activity: k.LoadedModule, hooks: k.CommandHooks = createStudioCommandHooks()) {
  const key = randomBytes(32);
  const sign = (scope: unknown) => k.createHmac('sha256', key).update(k.canonicalJsonString(scope)).digest('base64url');
  const host = studioHost(db);
  const handleFor = (tx: Parameters<typeof host.boundHandler>[2]): Handle => {
    return async request => {
      const owner = request.type === tk.saveOwnWordsTakeawayCommand || request.type === tk.withdrawOwnWordsTakeawayCommand
        ? await studioModule('companion') : activity;
      return host.boundHandler([owner], hooks, tx)({ ...request, input: request.input as k.Json });
    };
  };
  const findTakeaway = async (
    read: FactReader, rows: Awaited<ReturnType<typeof takeawayRows>>, source: Mount['source'],
  ) => {
    const matches = (value: unknown) => tk.isOwnWordsClaim(value, undefined, source.attempt.id, source.paperId, source.itemId);
    // 直连按 ID 取首条，不受跨卷回溯的 100 条窗口限制。候选仍须按用途重开。
    const candidates = rows.filter(row => matches(row.value)).sort((a, b) => compareAscii(a.id, b.id));
    for (const row of candidates) {
      const fact = await openFact(read, row.id);
      if (fact && tk.ownWordsClaimTypes.includes(fact.type) && matches(fact.value)) return fact;
    }
    return undefined;
  };
  const asRequest = <T>(run: () => Promise<T>) => run().catch(error => {
    if (error instanceof RequestError || error instanceof k.LifecycleError) throw error;
    throw new RequestError(400, error instanceof Error ? error.message : '请求无效。');
  });

  async function takeawaySave(tx: k.ReadTransaction, handle: Handle, paperId: k.FactId, attemptId: k.FactId, input: unknown) {
    const value = asRecord(input);
    const requestId = tk.requestId(value.requestId), itemId = tk.itemId(value.itemId);
    const id = k.factId(stableId('own-words-takeaway', requestId, paperId, attemptId, itemId));
    const command = k.commandId(stableId('save-own-words-takeaway', id));
    const recorded = await k.readRecordedCommand(tx, command);
    const previous = asRecord(asRecord(recorded?.input).input);
    const prevSavedAt = asRecord(previous.binding).savedAt;
    const binding = {
      paperId, attempt: { id: attemptId, rev: parseRev(value.attemptRev) }, itemId, requestId,
      text: tk.text(value.text), savedAt: typeof prevSavedAt === 'string' ? prevSavedAt : new Date().toISOString(),
    };
    // 重试沿用首次命令的概念见证（包括没有见证），避免题目关联或授权变化破坏幂等。
    const concept = conceptOf(value.concept) ?? (recorded
      ? conceptOf(previous.concept)
      : await takeawayConceptReader(tx)({ paperId, attemptId, attemptRev: binding.attempt.rev, itemId }));
    const receipt = await handle({
      id: command, type: tk.saveOwnWordsTakeawayCommand, purpose: storagePurpose,
      input: concept === undefined ? { id, binding } : { id, binding, concept },
    });
    const written = receipt.wrote.find(w => w.id === id);
    if (receipt.state !== 'done' && !written) throw reject(409, '口诀保存未完成。');
    return { id, rev: written?.rev ?? 1, undo_token: command, sticky: true, purpose: storagePurpose };
  }

  async function takeawayUndo(tx: k.ReadTransaction, read: FactReader, handle: Handle, input: unknown) {
    const token = asRecord(input).undo_token;
    if (typeof token !== 'string' || !token) throw reject(400, '没能确认要撤回的改动，请刷新后重试。');
    let cmdId: k.CommandId;
    try { cmdId = k.commandId(token); } catch { throw reject(404, '找不到可撤回的口诀。'); }
    const recorded = await k.readRecordedCommand(tx, cmdId);
    const id = recorded?.type === tk.saveOwnWordsTakeawayCommand && recorded.state === 'done'
      ? (recorded.receipt as k.CommandReceipt | null)?.wrote.find(w => w.rev === 1)?.id : undefined;
    if (!id || !(await k.readFactCommandBirth(tx, id, { rev: 1, commandId: cmdId, commandTypes: [tk.saveOwnWordsTakeawayCommand] })))
      throw reject(404, '找不到可撤回的口诀。');
    const current = await read.fact(id, { mode: 'following' });
    if (current.type !== 'companion.claim' || !tk.isOwnWordsClaim(current.value)) throw reject(404, '找不到可撤回的口诀。');
    assertDone(await handle({
      id: k.commandId(stableId('withdraw-own-words-takeaway', token)), type: tk.withdrawOwnWordsTakeawayCommand,
      input: { id, token }, purpose: storagePurpose,
    }), '口诀已撤回或版本已变化。');
    return { status: 'withdrawn', id };
  }

  async function findRelevantTakeaway(
    tx: k.ReadTransaction, read: FactReader, paperId: k.FactId,
    submitted: k.FactSnapshot, attempt: ReturnType<typeof workbookAttempt>, itemId: string,
  ): Promise<MatchedTakeaway | undefined> {
    const rows = await takeawayRows(tx);
    const direct = await findTakeaway(read, rows, { paperId, attempt: submitted.ref, itemId });
    if (direct) {
      const meta = claimAnchorOf(direct.value);
      if (meta) return { claim: direct, meta, sourceAttemptFact: submitted, sourceAttempt: attempt };
    }
    const targetSrcQId = questionOf(attempt.paper, itemId)?.sourceQuestionRef?.id;
    const openAttempt = takeawayAttemptReader(read, { fact: submitted, attempt });
    let crossMatch: MatchedTakeaway | undefined;
    for (const entry of rows.slice(0, 100)) {
      const meta = claimAnchorOf(entry.value);
      if (!meta) continue;
      const samePaper = meta.paperId === paperId && meta.itemId === itemId;
      if (!samePaper && !targetSrcQId) continue;
      const fact = await openFact(read, entry.id);
      if (!fact || !tk.isOwnWordsClaim(fact.value)) continue;
      const opened = await openAttempt(meta.attemptId, meta.attemptRev);
      if (!opened || opened.attempt.submittedAt > attempt.submittedAt) continue;
      if (samePaper) return { claim: fact, meta, sourceAttemptFact: opened.fact, sourceAttempt: opened.attempt };
      if (!crossMatch && questionOf(opened.attempt.paper, meta.itemId)?.sourceQuestionRef?.id === targetSrcQId) {
        crossMatch = { claim: fact, meta, sourceAttemptFact: opened.fact, sourceAttempt: opened.attempt };
      }
    }
    return crossMatch;
  }

  async function takeawayFeedback(
    tx: k.ReadTransaction, read: Pick<k.ReadContext, 'fact'>, paperId: k.FactId,
    attemptId: k.FactId, itemId: string, teaching: Pick<k.ReadContext, 'fact'>,
  ) {
    const submitted = await openFact(read, attemptId);
    if (!submitted || submitted.type !== workbookAttemptType) throw reject(404, '找不到这份作答。');
    const attempt = workbookAttempt(submitted.value);
    if (attempt.paperId !== paperId) throw reject(404, '作答与试卷不匹配。');
    const feedback = feedbackOf(attempt, itemId);
    if (!feedback) throw reject(404, '这道题还没有批改依据。');
    const [birth, appeal, formal, assessments] = await Promise.all([
      readActivitySubmissionBirth(tx, submitted.ref, workbookAttemptType),
      readWorkbookAppealGrade(read, paperId, submitted.ref, itemId),
      attempt.paper.assessmentRelease
        ? readWorkbookAssessment(tx, attempt.paper.assessmentRelease, submitted.ref)
        : Promise.resolve(undefined),
      allAssessments(tx, paperId),
    ]);
    const mount: HelpTarget = { activityId: paperId, issuance: { id: paperId, rev: 1 as k.Revision }, item: { itemId } };
    let helpLevel: 'independent' | 'hinted' | 'unknown' = 'unknown';
    if (birth) {
      const { events, omitted } = await readActivityHelpEvents(tx, read, { activities: [paperId], cutoff: birth.tick, mode: 'following' });
      const observed = projectHelpExposure({
        submission: { ref: submitted.ref, target: mount, cutoff: birth.tick }, events, coverage: null,
      });
      helpLevel = observed.kind === 'exposed' ? 'hinted' : observed.kind === 'unexposed' && !omitted ? 'independent' : 'unknown';
    }
    const rubric = assessments.get(attemptId)?.find(v => v.questionId === itemId);
    const formalResult = formal && 'result' in formal ? formal.result : undefined;
    const scored = !rubric && feedback.result === 'pending' && formalResult
      ? scoredFormalOutcome(attempt.paper, itemId, formalResult.outcomes) : undefined;
    const formalVerdict = scored && scored.maximum > 0 ? verdictFromScore(scored) : undefined;
    const result = appeal?.verdict ?? rubric?.verdict ?? formalVerdict ?? feedback.result;
    const errorStage = appeal
      ? undefined
      : (feedback.errorStage ?? rubric?.errorStage ?? formalItemErrorStage(formalResult?.outcomes, itemId));
    const found = await findRelevantTakeaway(tx, read, paperId, submitted, attempt, itemId);
    return {
      itemId, result, expected: feedback.expected, explanation: rubric?.feedback ?? feedback.explanation,
      helpLevel, submittedAt: attempt.submittedAt, ...(errorStage ? { errorStage } : {}),
      ...await savedTakeaway(tx, read, teaching, found),
    };
  }

  async function savedTakeaway(
    tx: k.ReadTransaction, read: Pick<k.ReadContext, 'fact'>, teaching: Pick<k.ReadContext, 'fact'>, found?: MatchedTakeaway,
  ) {
    if (!found || found.meta.text === undefined) return {};
    const { meta, claim, sourceAttempt, sourceAttemptFact } = found;
    const takeawaySavedAt = meta.savedAt ?? sourceAttempt.submittedAt;
    const source = await openWorkbookStudySource(tx, read, teaching, k.factId(meta.paperId), sourceAttemptFact, meta.itemId);
    return {
      text: meta.text, takeawayRev: claim.ref.rev,
      ...(takeawaySavedAt ? { takeawaySavedAt } : {}), ...(meta.conceptId ? { conceptId: meta.conceptId } : {}),
      ...(source === undefined ? {} : { source }),
    };
  }
  async function preparePressureTest(paperId: string, input: Record<string, unknown>) {
    if (input.pressureTest === undefined) return;
    if (input.level !== 'hint_l1' || input.companionPrompt !== undefined || input.phase !== undefined) {
      throw reject(400, '请从当前作答中划选一句。');
    }
    const snapshot = await host.snapshot(tx => readWorkbookPaperSnapshot(tx, k.factId(paperId)));
    if (snapshot.revision !== input.paperRev || !questionOf(snapshot.paper, tk.itemId(input.itemId))) {
      throw reject(409, '本次试卷或题项不可用。', 'paper_item_unavailable');
    }
    return pressureTest({ db }, asRecord(input.pressureTest));
  }

  return {
    mutate: (paperId: string, attemptId: string | undefined, op: 'save' | 'open' | 'display' | 'undo', input: unknown) =>
      asRequest(() => host.lockedTx<unknown>(async tx => {
        const [handle, read] = [handleFor(tx), host.read(tx, storagePurpose)];
        if (op === 'save') {
          if (!attemptId) throw reject(400, '口诀需要绑定正式作答。');
          return takeawaySave(tx, handle, k.factId(paperId), k.factId(attemptId), input);
        }
        if (op === 'undo') return takeawayUndo(tx, read, handle, input);
        const mount = mountOf(input, k.factId(paperId));
        const found = await findTakeaway(read, await takeawayRows(tx), mount.source);
        if (!found) throw reject(404, '本题位没有本人自留口诀。');
        const openId = k.factId(stableId('own-words-open', found.ref.id, '1', mount.issuance.id, String(mount.issuance.rev), mount.itemId));
        if (op === 'open') {
          assertDone(await handle(helpExposureRequest(openId, presentation(found, mount, 'opened'))), '口诀当前不可重开。');
          const text = (found.value as { text?: string }).text;
          return { kind: 'own-words', text: typeof text === 'string' ? text : '', displayRef: sign(openId) };
        }
        const expected = asRecord(input).displayRef;
        if (expected !== sign(openId)) throw reject(403, '口诀回执与本次发放不匹配。');
        const openedValue = (await openFact(read, openId))?.value as (HelpPresentation & { kind: string }) | undefined;
        if (
          openedValue?.kind !== 'opened' || openedValue.mount.item.itemId !== mount.itemId ||
          openedValue.mount.issuance.id !== mount.issuance.id || openedValue.mount.issuance.rev !== mount.issuance.rev ||
          openedValue.content.id !== found.ref.id
        ) throw reject(403, '口诀回执与本次发放不匹配。');
        assertDone(
          await handle(helpExposureRequest(k.factId(stableId('own-words-display', openId)), presentation(found, mount, 'displayed'))),
          '口诀展示见证未完成。',
        );
        return { recorded: true, displayRef: expected };
      })),
    recordHintExposure: (paperId: string, input: unknown) =>
      asRequest(async () => {
        const value = asRecord(input);
        const phase = value.phase;
        if (phase !== undefined && phase !== 'opened' && phase !== 'displayed') {
          throw reject(400, '提示见证阶段无效，应为 opened 或 displayed。');
        }
        if (value.companionPrompt !== undefined && typeof value.companionPrompt !== 'boolean') {
          throw reject(400, '同伴提示标记无效。');
        }
        const isCompanion = value.companionPrompt === true;
        const isTwoPhase = phase !== undefined;
        if (isTwoPhase && (!isCompanion || value.pressureTest !== undefined)) {
          throw reject(400, '两段提示见证仅用于练习卷同伴帮助。');
        }
        if (isCompanion && !isTwoPhase) {
          throw reject(400, '同伴提示必须提供阶段与回合标识。');
        }
        const deletionWatermark = parseDeletionWatermark(value.deletionWatermark);
        const question = await preparePressureTest(paperId, value);
        return host.lockedTx(async tx => {
          if (deletionWatermark !== undefined) await k.assertDeletionWatermark(tx, deletionWatermark);
          const [pid, itemId, level] = [k.factId(paperId), tk.itemId(value.itemId), value.level];
          const allowedLevel = level === 'hint_l1' || level === 'hint_l2' || level === 'solution' ||
            (!isTwoPhase && level === 'lateral_intuition') || (isTwoPhase && level === 'hint');
          if (!allowedLevel) {
            throw reject(400, '提示阶次无效，应为 hint、hint_l1、hint_l2、solution 或 lateral_intuition。');
          }
          if (isTwoPhase && value.paperRev === undefined) throw reject(400, '缺少试卷版本。');
          const paperRev = value.paperRev === undefined ? (1 as k.Revision) : parseRev(value.paperRev);
          const snapshot = await readWorkbookPaperSnapshot(tx, pid);
          const item = questionOf(snapshot.paper, itemId);
          if (
            !item || snapshot.revision !== paperRev ||
            (!question && (snapshot.pending || await isPracticeWorkbookTx(tx, pid)))
          ) {
            throw reject(409, '本次试卷或题项不可用。', 'paper_item_unavailable');
          }
          const content = snapshot.pending ? item.sourceQuestionRef : { id: pid, rev: paperRev };
          if (!content) throw reject(409, '本次练习的题目已变更。', 'paper_item_unavailable');
          const order = level === 'lateral_intuition' ? intuitionOrder(value.channel) : hintOrders[level];
          const stepKey = level === 'lateral_intuition' ? `${level}:${order}` : level;
          if (isTwoPhase) {
            if (typeof value.turnId !== 'string' || !value.turnId) throw reject(400, '缺少关联的同伴回合。');
            const turnId = k.factId(value.turnId);
            await verifyCompanionHelpTurn(tx, turnId, level, phase);
            const currentWm = deletionWatermark ?? await k.deletionWatermark(tx);
            const openId = k.factId(
              stableId('workbook-companion-open', pid, String(paperRev), itemId, stepKey, turnId),
            );
            const expectedRef = sign({
              learnerId: tx.learner, deletionWatermark: currentWm, openId, pid, paperRev, itemId, stepKey, turnId,
            });
            const base: HelpPresentation = {
              mount: { activityId: pid, issuance: { id: pid, rev: 1 as k.Revision }, item: { itemId } },
              alsoAppliesTo: [],
              content: { id: k.factId(content.id), rev: parseRev(content.rev) },
              step: { kind: level, order },
              learnerRequested: true,
            };
            const wm = deletionWatermark === undefined ? {} : { deletionWatermark };
            if (phase === 'opened') {
              assertDone(
                await handleFor(tx)({ ...helpExposureRequest(openId, { ...base, kind: 'opened' }), ...wm }),
                '同伴提示打开见证未完成。',
              );
              await host.read(tx, storagePurpose).fact(openId, { mode: 'following' });
              return {
                recorded: true, phase: 'opened' as const, id: openId, displayRef: expectedRef,
                itemId, level, paperRev, turnId, ...(level === 'lateral_intuition' ? { order } : {}),
              };
            }
            if (value.displayRef !== expectedRef) throw reject(403, '同伴提示回执与本次发放不匹配。');
            const opened = (await openFact(host.read(tx, storagePurpose), openId))?.value as
              | (HelpPresentation & { kind: string })
              | undefined;
            if (
              opened?.kind !== 'opened' || opened.mount.activityId !== pid ||
              opened.mount.issuance.id !== pid || opened.mount.issuance.rev !== 1 ||
              opened.mount.item.itemId !== itemId || opened.content.id !== content.id ||
              opened.content.rev !== content.rev || opened.step.kind !== level || opened.step.order !== order
            ) {
              throw reject(403, '同伴提示回执与本次发放不匹配。');
            }
            const displayId = k.factId(stableId('workbook-companion-display', openId));
            assertDone(
              await handleFor(tx)({ ...helpExposureRequest(displayId, { ...base, kind: 'displayed' }), ...wm }),
              '同伴提示展示见证未完成。',
            );
            await host.read(tx, storagePurpose).fact(displayId, { mode: 'following' });
            return {
              recorded: true, phase: 'displayed' as const, id: displayId, displayRef: expectedRef,
              itemId, level, paperRev, turnId, ...(level === 'lateral_intuition' ? { order } : {}),
            };
          }
          const text = question || level === 'lateral_intuition'
            ? undefined
            : await readHintText(tx, item.sourceQuestionRef, level as 'hint_l1' | 'hint_l2' | 'solution');
          const exposureId = k.factId(stableId('workbook-hint-exposure', pid, String(paperRev), itemId, stepKey));
          assertDone(await handleFor(tx)(helpExposureRequest(exposureId, {
            kind: 'displayed', mount: { activityId: pid, issuance: { id: pid, rev: 1 as k.Revision }, item: { itemId } },
            alsoAppliesTo: [], content: { id: k.factId(content.id), rev: parseRev(content.rev) },
            step: { kind: level, order }, learnerRequested: true,
          })), '分级提示记录未完成。');
          await host.read(tx, storagePurpose).fact(exposureId, { mode: 'following' });
          return { recorded: true, id: exposureId, itemId, level, paperRev, ...(text ? { text } : {}),
            ...(level === 'lateral_intuition' ? { order } : {}), ...question };
        });
      }),
    read: (paperId: string, attemptId: string, itemId: string) =>
      asRequest(() => host.snapshot(tx =>
        takeawayFeedback(tx, host.read(tx, storagePurpose), k.factId(paperId), k.factId(attemptId), itemId, host.read(tx, purpose)),
      )),
  };
}

const hintOrders = { hint: 1, hint_l1: 1, hint_l2: 2, solution: 3 } as const;
type CompanionHintLevel = 'hint' | 'hint_l1' | 'hint_l2' | 'solution' | 'lateral_intuition';

function parseDeletionWatermark(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) throw reject(400, '删除水位无效。');
  return raw;
}

async function verifyCompanionHelpTurn(
  tx: k.ReadTransaction, turnId: k.FactId, level: CompanionHintLevel, phase: 'opened' | 'displayed',
): Promise<void> {
  await k.assertUnburned(tx, 'fact', [turnId]);
  let turnFact: k.FactSnapshot;
  try {
    turnFact = await readTeachingTurn(tx, turnId);
  } catch (error) {
    if (k.isFactNotFound(error)) throw reject(404, '找不到对应的同伴回合。');
    if (k.isFactUnavailable(error)) throw reject(403, '本次同伴回合当前不可记录提示。');
    throw error;
  }
  const submission = studyTurn(turnFact.value);
  if (
    submission.caseId !== 'companion' || submission.classroom ||
    submission.turnOnly || submission.attachment?.exploration
  ) {
    throw reject(403, '该回合不适用练习提示见证。');
  }
  let origin = submission;
  if (submission.sessionId !== turnId) {
    await k.assertUnburned(tx, 'fact', [submission.sessionId]);
    try {
      origin = studyTurn((await readTeachingTurn(tx, submission.sessionId)).value);
    } catch (error) {
      if (k.isFactNotFound(error)) throw reject(404, '找不到对应的同伴会话。');
      if (k.isFactUnavailable(error)) throw reject(403, '本次同伴会话当前不可记录提示。');
      throw error;
    }
    if (
      origin.caseId !== 'companion' || origin.classroom ||
      origin.turnOnly || origin.attachment?.exploration
    ) {
      throw reject(403, '该会话不适用练习提示见证。');
    }
  }
  const grantCurrent = workspaceGrantChecker(tx);
  const allowed = await teachingTurnAllowed(tx, submission, grantCurrent, origin);
  if (!allowed) throw reject(403, '本次同伴回合授权已失效。');
  const effective = await k.readEffectiveDerivation(tx, { slotType, slotKey: turnId, requireCurrent: true });
  if (effective) {
    const reply = asRecord(effective.value);
    if (reply.action !== 'companion_reply' || reply.carePause) {
      throw reject(409, '本轮暂无可显示的同伴提示。', 'hint_unavailable');
    }
    const message = typeof reply.message === 'string' ? reply.message.trim() : '';
    const hasRecall = reply.studyKit !== undefined && Boolean(await readStudyKitHistory(tx, turnFact, {
      manifest: effective.manifest, derivationId: effective.id,
    }, reply.studyKit));
    if (!message && !hasRecall) throw reject(409, '本轮暂无可显示的同伴提示。', 'hint_unavailable');
    const rung = reply.hintRung;
    const expected = rung === 3 ? 'solution' : rung === 2 ? 'hint_l2' : rung === 1 ? 'hint_l1' : 'hint';
    if (level !== expected && !(phase === 'displayed' && level === 'hint')) {
      throw reject(409, '提示档次与本轮回复不一致。', 'hint_level_mismatch');
    }
    const auth = await resolveTurnAuthority(tx, turnId, submission, effective.manifest, allowed, grantCurrent);
    if (auth !== 'authorized') throw reject(403, '本次同伴提示依据已失效。');
    return;
  }
  const [stream] = await k.readTurnStreamEvents(tx, { turnId, ifTableMissing: 'empty' });
  if (stream?.phase === 'replying' && typeof stream.message === 'string' && stream.message.trim()) {
    if (level !== 'hint') throw reject(409, '流式提示未分级，仅允许记录一般受助。', 'hint_level_mismatch');
    const auth = await resolveTurnAuthority(
      tx, turnId, submission, stream.manifest, allowed, grantCurrent, undefined, 'publish',
    );
    if (auth !== 'authorized') throw reject(403, '本次同伴提示依据已失效。');
    return;
  }
  throw reject(409, '本轮尚未生成可显示的同伴提示。', 'hint_not_ready');
}
function intuitionOrder(channel: unknown) {
  if (channel === 'geometric_picture' || channel === 2) return 2;
  if (channel === 'life_analogy' || channel === 3) return 3;
  return 1;
}

type PaperHintQuestionRef = string | {
  readonly id: string; readonly prompt?: string; readonly rubric?: string;
  readonly explanation?: string | null; readonly sourceQuestionRef?: { readonly id: string; readonly rev: number };
};

type HintSource = { readonly id: string; readonly rev: number };
type PaperLadder = { l1: string; l2: string; solution: string } | { l1: string; available: readonly ['l2', 'solution'] };

async function openPaperLadder(tx: k.ReadTransaction, source: HintSource) {
  try {
    const { draft } = await openQuestionMetaDraft(k.createCommandReadContext(tx, purpose), {
      learner: tx.learner, id: k.factId(source.id), rev: source.rev as k.Revision,
    });
    return draft.append_metadata?.hint_ladder;
  } catch (error) {
    if (k.isFactUnavailable(error) || error instanceof AssetBasisError) return undefined;
    throw error;
  }
}

async function readHintText(tx: k.ReadTransaction, source: HintSource | undefined, level: 'hint_l1' | 'hint_l2' | 'solution') {
  const hints = source && await openPaperLadder(tx, source);
  if (!hints) throw reject(409, '本题的提示已不可用。');
  return level === 'hint_l1' ? hints.l1 : level === 'hint_l2' ? hints.l2 : hints.l3;
}

export async function loadPaperHintsAndTakeaways(
  tx: k.ReadTransaction, paperId: k.FactId, questions: readonly PaperHintQuestionRef[],
  submitted: ReadonlySet<string> = new Set(),
): Promise<{
  readonly l0Sources: Record<string, { sourcePaperId: string; sourceAttempt: { id: string; rev: number }; sourceItemId: string }>;
  readonly hintLadders: Record<string, PaperLadder>;
  readonly masterFirst30s: Record<string, MasterFirst30sCard>;
}> {
  const l0Sources: Record<string, { sourcePaperId: string; sourceAttempt: { id: string; rev: number }; sourceItemId: string }> = {};
  const hintLadders: Record<string, PaperLadder> = {};
  const masterFirst30s: Record<string, MasterFirst30sCard> = {};
  if (!questions.length) return { l0Sources, hintLadders, masterFirst30s };
  const items = questions.map(q => (typeof q === 'string' ? { id: q } : q));
  const qSet = new Set(items.map(q => q.id));
  const sourceRefToItems = new Map<string, string[]>();
  for (const item of items) if (item.sourceQuestionRef?.id) pushToMap(sourceRefToItems, item.sourceQuestionRef.id, item.id);
  const exactPaperItems = new Set<string>();
  const openAttempt = takeawayAttemptReader(k.createCommandReadContext(tx, storagePurpose));
  for (const entry of await takeawayRows(tx, 100)) {
    const meta = claimAnchorOf(entry.value);
    if (!meta) continue;
    const source = { sourcePaperId: meta.paperId, sourceAttempt: { id: meta.attemptId, rev: meta.attemptRev }, sourceItemId: meta.itemId };
    if (meta.paperId === paperId) {
      if (qSet.has(meta.itemId) && !exactPaperItems.has(meta.itemId)) {
        l0Sources[meta.itemId] = source;
        exactPaperItems.add(meta.itemId);
      }
      continue;
    }
    if (!sourceRefToItems.size) continue;
    const opened = await openAttempt(meta.attemptId, meta.attemptRev);
    const srcQId = opened && questionOf(opened.attempt.paper, meta.itemId)?.sourceQuestionRef?.id;
    if (!srcQId) continue;
    for (const targetId of sourceRefToItems.get(srcQId) ?? []) if (!l0Sources[targetId]) l0Sources[targetId] = source;
  }
  const draftFor = memoAsync((id: string, rev: number) =>
    questionMetaDraftId({ learner: tx.learner, id: k.factId(id), rev: rev as k.Revision }));
  const ladderFor = memoAsync((id: string, rev: number) => openPaperLadder(tx, { id, rev }));
  const drafts = new Map<string, k.FactId>();
  for (const { id, sourceQuestionRef: src } of items) {
    if (src) drafts.set(id, await draftFor(src.id, src.rev));
  }
  const candidates = new Set((await k.readFactsWithRevs(tx, {
    ids: [...drafts.values()], types: [questionMetaDraftType], purpose,
  })).filter(row => (row.data as { append_metadata?: unknown } | null)?.append_metadata).map(row => row.id));
  for (const item of items) {
    const draftId = drafts.get(item.id);
    const src = item.sourceQuestionRef;
    const ladder = src && draftId && candidates.has(draftId) && await ladderFor(src.id, src.rev);
    if (ladder) hintLadders[item.id] = submitted.has(item.id)
      ? { l1: ladder.l1, l2: ladder.l2, solution: ladder.l3 }
      : { l1: ladder.l1, available: ['l2', 'solution'] };
    if (!submitted.has(item.id)) continue;
    const fallback = buildFallbackMasterFirst30s(item);
    if (fallback) masterFirst30s[item.id] = fallback;
  }
  return { l0Sources, hintLadders, masterFirst30s };
}
