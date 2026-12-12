import { randomBytes } from 'node:crypto';
import { readWorkbookAppealGrade } from '@mangekyo/module-learner/views/workbook-appeal-grade';
import {
  buildFallbackMasterFirst30s, type MasterFirst30sCard,
} from '@mangekyo/teaching/skills/master-teacher-craft';
import { readRecordedCommand } from '@mangekyo/kernel/host-api';
import * as k from '@mangekyo/kernel/host-api';
import { readActivityHelpEvents, readActivitySubmissionBirth } from '@mangekyo/module-activity/views/evidence-read';
import type { LoadedModule } from '@mangekyo/kernel/host-api';
import { projectHelpExposure } from '@mangekyo/module-activity/views/help-exposure';
import { helpExposureRequest, type HelpPresentation, type HelpTarget } from '@mangekyo/module-activity/views/help-exposure-values';
import { allAssessments } from '@mangekyo/module-activity/views/learning-attempt-read';
import { storagePurpose } from '@mangekyo/module-activity/views/library-values';
import * as tk from '@mangekyo/module-activity/views/takeaway-values';
import { formalItemErrorStage } from '@mangekyo/module-activity/views/assessment-values';
import { scoredFormalOutcome } from '@mangekyo/module-activity/views/workbook';
import { workbookAttempt, workbookAttemptType } from '@mangekyo/module-activity/views/workbook-values';
import { openWorkbookStudySource } from '@mangekyo/module-activity/views/workbook-study-source';
import { isPracticeWorkbookTx, readWorkbookPaperSnapshot } from '@mangekyo/module-activity/views/workbook-operations';
import { AssetBasisError } from '@mangekyo/module-content/views/asset-contract';
import { openQuestionMetaDraft, questionMetaDraftId, questionMetaDraftType } from '@mangekyo/module-content/views/question-state';
import { createStudioCommandHooks, purpose, RequestError, requestError as reject, stableId, studioHost } from '../core/index.ts';
import {
  asRecord, assertDone, listCurrentFactsByRevDesc, openFact, parseRev, scanTypedFacts, verdictFromScore, type FactReader,
} from './shared.ts';
import { readWorkbookAssessment } from '../core/workbook-assessment-read.ts';

type Handle = (request: { id: k.CommandId; type: string; input: unknown; purpose: string }) => Promise<k.CommandReceipt>;
type Mount = {
  paperId: k.FactId; paperRev: k.Revision; itemId: string;
  issuance: { id: k.FactId; rev: k.Revision };
  source: { paperId: k.FactId; attempt: { id: k.FactId; rev: k.Revision }; itemId: string };
};
type ClaimAnchor = {
  paperId: string; itemId: string; attemptId: string; attemptRev: number;
  text?: string; conceptId?: string; savedAt?: string;
};
type CachedAttempt = { fact: k.FactSnapshot; attempt: ReturnType<typeof workbookAttempt> };
type MatchedTakeaway = {
  claim: k.FactSnapshot; meta: ClaimAnchor; sourceAttemptFact: k.FactSnapshot; sourceAttempt: ReturnType<typeof workbookAttempt>;
};

function claimAnchorOf(value: unknown): ClaimAnchor | undefined {
  const row = value as {
    text?: unknown; savedAt?: unknown;
    scope?: { object?: unknown; anchor?: { paperId?: unknown; itemId?: unknown }; basis?: { id?: unknown; rev?: unknown }[] };
  } | null;
  const paperId = typeof row?.scope?.anchor?.paperId === 'string' ? row.scope.anchor.paperId : undefined;
  const itemId = typeof row?.scope?.anchor?.itemId === 'string' ? row.scope.anchor.itemId : undefined;
  const basis = Array.isArray(row?.scope?.basis) ? row.scope.basis.at(-1) : undefined;
  if (!paperId || !itemId || typeof basis?.id !== 'string' || typeof basis.rev !== 'number') return undefined;
  return {
    paperId, itemId, attemptId: basis.id, attemptRev: basis.rev,
    ...(typeof row?.text === 'string' ? { text: row.text } : {}),
    ...(typeof row?.scope?.object === 'string' ? { conceptId: row.scope.object } : {}),
    ...(typeof row?.savedAt === 'string' ? { savedAt: row.savedAt } : {}),
  };
}

async function loadCachedAttempt(
  read: FactReader, cache: Map<string, CachedAttempt | null>, attemptId: string, attemptRev: number,
): Promise<CachedAttempt | null> {
  const key = `${attemptId}:${attemptRev}`;
  if (cache.has(key)) return cache.get(key) ?? null;
  let opened: CachedAttempt | null = null;
  try {
    const fact = await openFact(read, k.factId(attemptId), { mode: 'pinned', rev: attemptRev as k.Revision });
    if (fact?.type === workbookAttemptType) opened = { fact, attempt: workbookAttempt(fact.value) };
  } catch { opened = null; }
  cache.set(key, opened);
  return opened;
}
const refOf = (value: unknown) => {
  const r = asRecord(value);
  return { id: k.factId(typeof r.id === 'string' ? r.id : ''), rev: parseRev(r.rev) };
};
const conceptOf = (value: unknown) => {
  if (value === undefined || value === null) return undefined;
  const r = asRecord(value);
  const id = typeof r.id === 'string' ? k.factId(r.id) : undefined;
  if (!id || typeof r.accessEpoch !== 'string' || !/^(0|[1-9][0-9]*)$/.test(r.accessEpoch)) throw new Error('口诀概念锚点无效。');
  return { id, rev: parseRev(r.rev), accessEpoch: r.accessEpoch as `${number}` };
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

export function openTakeaway(db: k.Db, activity: LoadedModule, hooks: k.CommandHooks = createStudioCommandHooks()) {
  const key = randomBytes(32);
  const sign = (scope: unknown) => k.createHmac('sha256', key).update(k.canonicalJsonString(scope)).digest('base64url');
  const host = studioHost(db);
  const handleFor = (tx: Parameters<typeof host.boundHandler>[2]): Handle => {
    const bound = host.boundHandler([activity], hooks, tx);
    return request => bound({ ...request, input: request.input as k.Json });
  };
  const findTakeaway = async (tx: k.ReadTransaction, read: FactReader, mount: Mount) => {
    for await (const fact of scanTypedFacts(tx, read, tk.ownWordsClaimType)) {
      if (tk.isOwnWordsClaim(fact.value, undefined, mount.source.attempt.id, mount.source.paperId, mount.source.itemId)) return fact;
    }
    return undefined;
  };
  const asRequest = <T>(run: () => Promise<T>) => run().catch(error => {
    if (error instanceof RequestError) throw error;
    throw new RequestError(400, error instanceof Error ? error.message : '请求无效。');
  });

  async function takeawaySave(tx: k.ReadTransaction, handle: Handle, paperId: k.FactId, attemptId: k.FactId, input: unknown) {
    const value = asRecord(input);
    const [requestId, itemId, concept] = [tk.requestId(value.requestId), tk.itemId(value.itemId), conceptOf(value.concept)];
    const id = k.factId(stableId('own-words-takeaway', requestId, paperId, attemptId, itemId));
    const command = k.commandId(stableId('save-own-words-takeaway', id));
    const recorded = await readRecordedCommand(tx, command);
    const prevSavedAt = (recorded?.input as { input?: { binding?: { savedAt?: unknown } } } | undefined)?.input?.binding?.savedAt;
    const binding = {
      paperId, attempt: { id: attemptId, rev: parseRev(value.attemptRev) }, itemId, requestId,
      text: tk.text(value.text), savedAt: typeof prevSavedAt === 'string' ? prevSavedAt : new Date().toISOString(),
    };
    const receipt = await handle({
      id: command, type: tk.saveOwnWordsTakeawayCommand, purpose: storagePurpose,
      input: concept === undefined ? { id, binding } : { id, binding, concept },
    });
    if (receipt.state !== 'done' && !receipt.wrote.some(w => w.id === id)) throw reject(409, '口诀保存未完成。');
    return { id, rev: receipt.wrote.find(w => w.id === id)?.rev ?? 1, undo_token: command, sticky: true, purpose: storagePurpose };
  }

  async function takeawayUndo(tx: k.ReadTransaction, read: FactReader, handle: Handle, input: unknown) {
    const token = typeof asRecord(input).undo_token === 'string' ? (asRecord(input).undo_token as string) : '';
    if (!token) throw reject(400, '撤回凭据无效。');
    let cmdId: k.CommandId;
    try { cmdId = k.commandId(token); } catch { throw reject(404, '找不到可撤回的口诀。'); }
    const recorded = await readRecordedCommand(tx, cmdId);
    const id = recorded?.type === tk.saveOwnWordsTakeawayCommand && recorded.state === 'done'
      ? (recorded.receipt as k.CommandReceipt | null)?.wrote.find(w => w.rev === 1)?.id : undefined;
    if (!id || !(await k.readFactCommandBirth(tx, id, { rev: 1, commandId: cmdId, commandTypes: [tk.saveOwnWordsTakeawayCommand] })))
      throw reject(404, '找不到可撤回的口诀。');
    const current = await read.fact(id, { mode: 'following' });
    if (current.type !== tk.ownWordsClaimType || !tk.isOwnWordsClaim(current.value)) throw reject(404, '找不到可撤回的口诀。');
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
    const direct = await findTakeaway(tx, read, {
      paperId, paperRev: submitted.ref.rev, itemId, issuance: { id: paperId, rev: 1 as k.Revision },
      source: { paperId, attempt: { id: submitted.ref.id, rev: submitted.ref.rev }, itemId },
    });
    if (direct) {
      const meta = claimAnchorOf(direct.value);
      if (meta) return { claim: direct, meta, sourceAttemptFact: submitted, sourceAttempt: attempt };
    }
    const targetSrcQId = attempt.paper.questions.find(q => q.id === itemId)?.sourceQuestionRef?.id;
    const attemptCache = new Map<string, CachedAttempt | null>([
      [`${submitted.ref.id}:${submitted.ref.rev}`, { fact: submitted, attempt }],
    ]);
    let crossMatch: MatchedTakeaway | undefined;
    for (const entry of await listCurrentFactsByRevDesc(tx, tk.ownWordsClaimType, 100)) {
      const meta = claimAnchorOf(entry.value);
      if (!meta) continue;
      const samePaper = meta.paperId === paperId && meta.itemId === itemId;
      if (!samePaper && !targetSrcQId) continue;
      const fact = await openFact(read, k.factId(entry.id));
      if (!fact || !tk.isOwnWordsClaim(fact.value)) continue;
      const opened = await loadCachedAttempt(read, attemptCache, meta.attemptId, meta.attemptRev);
      if (!opened || opened.attempt.submittedAt > attempt.submittedAt) continue;
      if (samePaper) return { claim: fact, meta, sourceAttemptFact: opened.fact, sourceAttempt: opened.attempt };
      if (!crossMatch && opened.attempt.paper.questions.find(q => q.id === meta.itemId)?.sourceQuestionRef?.id === targetSrcQId) {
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
    const feedback = attempt.feedback.find(item => item.questionId === itemId);
    if (!feedback) throw reject(404, '本题位没有评分依据。');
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
    const text = found?.meta.text;
    const conceptId = found?.meta.conceptId;
    const takeawaySavedAt = found ? (found.meta.savedAt ?? found.sourceAttempt.submittedAt) : undefined;
    const source = text === undefined || !found ? undefined
      : await openWorkbookStudySource(tx, read, teaching, k.factId(found.meta.paperId), found.sourceAttemptFact, found.meta.itemId);
    return {
      itemId, result, expected: feedback.expected, explanation: rubric?.feedback ?? feedback.explanation,
      helpLevel, submittedAt: attempt.submittedAt, ...(errorStage ? { errorStage } : {}),
      ...(text === undefined ? {} : {
        text, takeawayRev: found!.claim.ref.rev,
        ...(takeawaySavedAt ? { takeawaySavedAt } : {}), ...(conceptId ? { conceptId } : {}),
      }),
      ...(source === undefined ? {} : { source }),
    };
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
        const found = await findTakeaway(tx, read, mount);
        if (!found) throw reject(404, '本题位没有本人自留口诀。');
        const openId = k.factId(stableId('own-words-open', found.ref.id, '1', mount.issuance.id, String(mount.issuance.rev), mount.itemId));
        if (op === 'open') {
          assertDone(await handle(helpExposureRequest(openId, presentation(found, mount, 'opened'))), '口诀当前不可重开。');
          const text = (found.value as { text?: string }).text;
          return { kind: 'own-words', text: typeof text === 'string' ? text : '', displayRef: sign(openId) };
        }
        const expected = typeof asRecord(input).displayRef === 'string' ? (asRecord(input).displayRef as string) : '';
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
      asRequest(() => host.lockedTx<unknown>(async tx => {
        const value = asRecord(input);
        const [pid, itemId, level] = [k.factId(paperId), tk.itemId(value.itemId), value.level];
        if (level !== 'hint_l1' && level !== 'hint_l2' && level !== 'solution' && level !== 'lateral_intuition')
          throw reject(400, '提示阶次无效，应为 hint_l1、hint_l2、solution 或 lateral_intuition。');
        const paperRev = value.paperRev === undefined ? (1 as k.Revision) : parseRev(value.paperRev);
        const snapshot = await readWorkbookPaperSnapshot(tx, pid, ids => k.assertUnburned(tx, 'fact', ids));
        const item = snapshot.paper.questions.find(q => q.id === itemId);
        if (!item || snapshot.revision !== paperRev || snapshot.pending || await isPracticeWorkbookTx(tx, pid))
          throw reject(409, '本次试卷或题项不可用。');
        const text = level === 'lateral_intuition' || value.companionPrompt === true ? undefined
          : await readHintText(tx, item.sourceQuestionRef, level);
        const order = level === 'lateral_intuition'
          ? value.channel === 'geometric_picture' || value.channel === 2
            ? 2 : value.channel === 'life_analogy' || value.channel === 3 ? 3 : 1
          : level === 'hint_l1' ? 1 : level === 'hint_l2' ? 2 : 3;
        const exposureId = k.factId(
          stableId('workbook-hint-exposure', pid, String(paperRev), itemId, level === 'lateral_intuition' ? `${level}:${order}` : level),
        );
        assertDone(await handleFor(tx)(helpExposureRequest(exposureId, {
          kind: 'displayed', mount: { activityId: pid, issuance: { id: pid, rev: 1 as k.Revision }, item: { itemId } },
          alsoAppliesTo: [], content: { id: pid, rev: paperRev }, step: { kind: level, order }, learnerRequested: true,
        })), '分级提示记录未完成。');
        await host.read(tx, storagePurpose).fact(exposureId, { mode: 'following' });
        return { recorded: true, id: exposureId, itemId, level, paperRev, ...(text ? { text } : {}),
          ...(level === 'lateral_intuition' ? { order } : {}) };
      })),
    read: (paperId: string, attemptId: string, itemId: string) =>
      asRequest(() => host.snapshot(tx =>
        takeawayFeedback(tx, host.read(tx, storagePurpose), k.factId(paperId), k.factId(attemptId), itemId, host.read(tx, purpose)),
      )),
  };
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
  const pushMap = <V>(map: Map<string, V[]>, key: string, val: V) => map.set(key, [...(map.get(key) ?? []), val]);
  for (const item of items) if (item.sourceQuestionRef?.id) pushMap(sourceRefToItems, item.sourceQuestionRef.id, item.id);
  const exactPaperItems = new Set<string>();
  const storageRead = k.createCommandReadContext(tx, storagePurpose);
  const attemptCache = new Map<string, CachedAttempt | null>();
  for (const entry of await listCurrentFactsByRevDesc(tx, tk.ownWordsClaimType, 100)) {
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
    const opened = await loadCachedAttempt(storageRead, attemptCache, meta.attemptId, meta.attemptRev);
    const srcQId = opened?.attempt.paper.questions.find(q => q.id === meta.itemId)?.sourceQuestionRef?.id;
    if (!srcQId) continue;
    for (const targetId of sourceRefToItems.get(srcQId) ?? []) if (!l0Sources[targetId]) l0Sources[targetId] = source;
  }
  const drafts = new Map<string, k.FactId>();
  for (const { id, sourceQuestionRef: src } of items) {
    if (src) drafts.set(id, await questionMetaDraftId({ learner: tx.learner, id: k.factId(src.id), rev: src.rev as k.Revision }));
  }
  const candidates = new Set((await k.readFactsWithRevs(tx, {
    ids: [...drafts.values()], types: [questionMetaDraftType], purpose,
  })).filter(row => (row.data as { append_metadata?: unknown } | null)?.append_metadata).map(row => row.id));
  for (const item of items) {
    const draftId = drafts.get(item.id);
    const ladder = item.sourceQuestionRef && draftId && candidates.has(draftId) && await openPaperLadder(tx, item.sourceQuestionRef);
    if (ladder) hintLadders[item.id] = submitted.has(item.id)
      ? { l1: ladder.l1, l2: ladder.l2, solution: ladder.l3 }
      : { l1: ladder.l1, available: ['l2', 'solution'] };
    if (!submitted.has(item.id)) continue;
    const fallback = buildFallbackMasterFirst30s(item);
    if (fallback) masterFirst30s[item.id] = fallback;
  }
  return { l0Sources, hintLadders, masterFirst30s };
}
