import { randomBytes } from 'node:crypto';
import {
  buildFallbackMasterFirst30s,
  parseMasterFirst30s,
  type MasterFirst30sCard,
} from '../../../executors/teaching/skills/master-teacher-craft.ts';
import { readRecordedCommand } from '../../../kernel/src/commands/handle.ts';
import * as k from '../../../kernel/src/host-api.ts';
import type { LoadedModule } from '../../../kernel/src/loader.ts';
import { readActivityHelpEvents, readActivitySubmissionBirth } from '../../../modules/activity/evidence-read.ts';
import { projectHelpExposure } from '../../../modules/activity/help-exposure.ts';
import { helpExposureRequest, type HelpPresentation, type HelpTarget } from '../../../modules/activity/help-exposure-values.ts';
import { storagePurpose } from '../../../modules/activity/library-values.ts';
import * as tk from '../../../modules/activity/takeaway-values.ts';
import { openWorkbookStudySource } from '../../../modules/activity/workbook-study-source.ts';
import { workbookAttempt, workbookAttemptType } from '../../../modules/activity/views/workbook-values.ts';
import { questionMetaDraftId, questionMetaDraftType } from '../../../modules/content/views/question-state.ts';
import { createStudioCommandHooks, purpose, RequestError, requestError as reject, stableId, studioHost } from '../core/index.ts';
import { asRecord, assertDone, listCurrentFactsByRevDesc, openFact, parseRev, scanTypedFacts, type FactReader } from './shared.ts';

type Handle = (request: { id: k.CommandId; type: string; input: unknown; purpose: string }) => Promise<k.CommandReceipt>;
type Mount = {
  paperId: k.FactId;
  paperRev: k.Revision;
  itemId: string;
  issuance: { id: k.FactId; rev: k.Revision };
  source: { paperId: k.FactId; attempt: { id: k.FactId; rev: k.Revision }; itemId: string };
};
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
      paperId,
      paperRev: parseRev(value.paperRev),
      itemId: tk.itemId(value.itemId),
      issuance: { id: paperId, rev: 1 as k.Revision },
      source: {
        paperId: k.factId(typeof value.sourcePaperId === 'string' ? value.sourcePaperId : ''),
        attempt: refOf(value.sourceAttempt),
        itemId: tk.itemId(value.sourceItemId),
      },
    };
  } catch (error) {
    throw error instanceof RequestError ? error : reject(400, error instanceof Error ? error.message : '口诀发放请求无效。');
  }
};

const presentation = (
  found: k.FactSnapshot,
  mount: Mount,
  kind: 'opened' | 'displayed',
): HelpPresentation & { kind: 'opened' | 'displayed' } => ({
  kind,
  mount: { activityId: mount.issuance.id, issuance: mount.issuance, item: { itemId: mount.itemId } },
  alsoAppliesTo: [],
  content: { id: found.ref.id, rev: 1 as k.Revision },
  step: { kind: 'hint_l0', order: 0 },
  learnerRequested: true,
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
  const asRequest = <T>(run: () => Promise<T>) =>
    run().catch(error => {
      if (error instanceof RequestError) throw error;
      throw new RequestError(400, error instanceof Error ? error.message : '请求无效。');
    });

  async function takeawaySave(handle: Handle, paperId: k.FactId, attemptId: k.FactId, input: unknown) {
    const value = asRecord(input);
    const requestId = tk.requestId(value.requestId);
    const itemId = tk.itemId(value.itemId);
    const concept = conceptOf(value.concept);
    const binding = { paperId, attempt: { id: attemptId, rev: parseRev(value.attemptRev) }, itemId, requestId, text: tk.text(value.text) };
    const id = k.factId(stableId('own-words-takeaway', requestId, paperId, attemptId, itemId));
    const command = k.commandId(stableId('save-own-words-takeaway', id));
    const receipt = await handle({
      id: command,
      type: tk.saveOwnWordsTakeawayCommand,
      purpose: storagePurpose,
      input: concept === undefined ? { id, binding } : { id, binding, concept },
    });
    if (receipt.state !== 'done' && !receipt.wrote.some(w => w.id === id)) throw reject(409, '口诀保存未完成。');
    return { id, rev: receipt.wrote.find(w => w.id === id)?.rev ?? 1, undo_token: command, sticky: true, purpose: storagePurpose };
  }

  async function takeawayUndo(tx: k.ReadTransaction, read: FactReader, handle: Handle, input: unknown) {
    const token = typeof asRecord(input).undo_token === 'string' ? (asRecord(input).undo_token as string) : '';
    if (!token) throw reject(400, '撤回凭据无效。');
    let cmdId: k.CommandId;
    try {
      cmdId = k.commandId(token);
    } catch {
      throw reject(404, '找不到可撤回的口诀。');
    }
    const recorded = await readRecordedCommand(tx, cmdId);
    const id =
      recorded?.type === tk.saveOwnWordsTakeawayCommand && recorded.state === 'done'
        ? (recorded.receipt as k.CommandReceipt | null)?.wrote.find(w => w.rev === 1)?.id
        : undefined;
    if (!id || !(await k.readFactCommandBirth(tx, id, { rev: 1, commandId: cmdId, commandTypes: [tk.saveOwnWordsTakeawayCommand] })))
      throw reject(404, '找不到可撤回的口诀。');
    const current = await read.fact(id, { mode: 'following' });
    if (current.type !== tk.ownWordsClaimType || !tk.isOwnWordsClaim(current.value)) throw reject(404, '找不到可撤回的口诀。');
    assertDone(
      await handle({
        id: k.commandId(stableId('withdraw-own-words-takeaway', token)),
        type: tk.withdrawOwnWordsTakeawayCommand,
        input: { id, token },
        purpose: storagePurpose,
      }),
      '口诀已撤回或版本已变化。',
    );
    return { status: 'withdrawn', id };
  }

  async function takeawayFeedback(
    tx: k.ReadTransaction,
    read: Pick<k.ReadContext, 'fact'>,
    paperId: k.FactId,
    attemptId: k.FactId,
    itemId: string,
    teaching: Pick<k.ReadContext, 'fact'>,
  ) {
    const submitted = await openFact(read, attemptId);
    if (!submitted || submitted.type !== workbookAttemptType) throw reject(404, '找不到这份作答。');
    const attempt = workbookAttempt(submitted.value);
    if (attempt.paperId !== paperId) throw reject(404, '作答与试卷不匹配。');
    const feedback = attempt.feedback.find(item => item.questionId === itemId);
    if (!feedback) throw reject(404, '本题位没有评分依据。');
    const birth = await readActivitySubmissionBirth(tx, submitted.ref, workbookAttemptType);
    const mount: HelpTarget = { activityId: paperId, issuance: { id: paperId, rev: 1 as k.Revision }, item: { itemId } };
    let helpLevel: 'independent' | 'hinted' | 'unknown' = 'unknown';
    if (birth) {
      const { events, omitted } = await readActivityHelpEvents(tx, read, { activities: [paperId], cutoff: birth.tick, mode: 'following' });
      const observed = projectHelpExposure({
        submission: { ref: submitted.ref, target: mount, cutoff: birth.tick },
        events,
        coverage: null,
      });
      helpLevel = observed.kind === 'exposed' ? 'hinted' : observed.kind === 'unexposed' && !omitted ? 'independent' : 'unknown';
    }
    const claim = await findTakeaway(tx, read, {
      paperId,
      paperRev: submitted.ref.rev,
      itemId,
      issuance: mount.issuance,
      source: { paperId, attempt: { id: attemptId, rev: submitted.ref.rev }, itemId },
    });
    const text = (claim?.value as { text?: string } | undefined)?.text;
    const conceptId = (claim?.value as { scope?: { object?: string } } | undefined)?.scope?.object;
    const source = text === undefined ? undefined : await openWorkbookStudySource(tx, read, teaching, paperId, submitted, itemId);
    return {
      itemId,
      result: feedback.result,
      expected: feedback.expected,
      explanation: feedback.explanation,
      helpLevel,
      ...(text === undefined ? {} : { text, takeawayRev: claim!.ref.rev, ...(conceptId ? { conceptId } : {}) }),
      ...(source === undefined ? {} : { source }),
    };
  }
  return {
    mutate: (paperId: string, attemptId: string | undefined, op: 'save' | 'open' | 'display' | 'undo', input: unknown) =>
      asRequest(() =>
        host.lockedTx<unknown>(async tx => {
          const handle = handleFor(tx);
          const read = host.read(tx, storagePurpose);
          if (op === 'save') {
            if (!attemptId) throw reject(400, '口诀需要绑定正式作答。');
            return takeawaySave(handle, k.factId(paperId), k.factId(attemptId), input);
          }
          if (op === 'undo') return takeawayUndo(tx, read, handle, input);
          const mount = mountOf(input, k.factId(paperId));
          const found = await findTakeaway(tx, read, mount);
          if (!found) throw reject(404, '本题位没有本人自留口诀。');
          const openId = k.factId(
            stableId('own-words-open', found.ref.id, '1', mount.issuance.id, String(mount.issuance.rev), mount.itemId),
          );
          if (op === 'open') {
            assertDone(await handle(helpExposureRequest(openId, presentation(found, mount, 'opened'))), '口诀当前不可重开。');
            const text = (found.value as { text?: string }).text;
            return { kind: 'own-words', text: typeof text === 'string' ? text : '', displayRef: sign(openId) };
          }
          const expected = typeof asRecord(input).displayRef === 'string' ? (asRecord(input).displayRef as string) : '';
          if (expected !== sign(openId)) throw reject(403, '口诀回执与本次发放不匹配。');
          const openedValue = (await openFact(read, openId))?.value as (HelpPresentation & { kind: string }) | undefined;
          if (
            openedValue?.kind !== 'opened' ||
            openedValue.mount.item.itemId !== mount.itemId ||
            openedValue.mount.issuance.id !== mount.issuance.id ||
            openedValue.mount.issuance.rev !== mount.issuance.rev ||
            openedValue.content.id !== found.ref.id
          )
            throw reject(403, '口诀回执与本次发放不匹配。');
          assertDone(
            await handle(helpExposureRequest(k.factId(stableId('own-words-display', openId)), presentation(found, mount, 'displayed'))),
            '口诀展示见证未完成。',
          );
          return { recorded: true, displayRef: expected };
        }),
      ),
    recordHintExposure: (paperId: string, input: unknown) =>
      asRequest(() =>
        host.lockedTx<unknown>(async tx => {
          const value = asRecord(input);
          const pid = k.factId(paperId);
          const itemId = tk.itemId(value.itemId);
          const level = value.level;
          if (level !== 'hint_l1' && level !== 'hint_l2' && level !== 'solution' && level !== 'lateral_intuition')
            throw reject(400, '提示阶次无效，应为 hint_l1、hint_l2、solution 或 lateral_intuition。');
          const paperRev = value.paperRev === undefined ? (1 as k.Revision) : parseRev(value.paperRev);
          const order =
            level === 'lateral_intuition'
              ? value.channel === 'geometric_picture' || value.channel === 2
                ? 2
                : value.channel === 'life_analogy' || value.channel === 3
                  ? 3
                  : 1
              : level === 'hint_l1'
                ? 1
                : level === 'hint_l2'
                  ? 2
                  : 3;
          const exposureId = k.factId(
            stableId('workbook-hint-exposure', pid, String(paperRev), itemId, level === 'lateral_intuition' ? `${level}:${order}` : level),
          );
          assertDone(
            await handleFor(tx)(
              helpExposureRequest(exposureId, {
                kind: 'displayed',
                mount: { activityId: pid, issuance: { id: pid, rev: 1 as k.Revision }, item: { itemId } },
                alsoAppliesTo: [],
                content: { id: pid, rev: paperRev },
                step: { kind: level, order },
                learnerRequested: true,
              }),
            ),
            '分级提示记录未完成。',
          );
          return { recorded: true, id: exposureId, itemId, level, ...(level === 'lateral_intuition' ? { order } : {}) };
        }),
      ),
    read: (paperId: string, attemptId: string, itemId: string) =>
      asRequest(() =>
        host.snapshot(tx =>
          takeawayFeedback(tx, host.read(tx, storagePurpose), k.factId(paperId), k.factId(attemptId), itemId, host.read(tx, purpose)),
        ),
      ),
  };
}

type PaperHintQuestionRef =
  | string
  | {
      readonly id: string;
      readonly prompt?: string;
      readonly rubric?: string;
      readonly explanation?: string | null;
      readonly sourceQuestionRef?: { readonly id: string; readonly rev: number };
    };

export async function loadPaperHintsAndTakeaways(
  tx: k.ReadTransaction,
  _paperId: k.FactId,
  questions: readonly PaperHintQuestionRef[],
): Promise<{
  readonly l0Sources: Record<string, { sourcePaperId: string; sourceAttempt: { id: string; rev: number }; sourceItemId: string }>;
  readonly hintLadders: Record<string, { l1?: string; l2?: string; solution?: string }>;
  readonly masterFirst30s: Record<string, MasterFirst30sCard>;
}> {
  const l0Sources: Record<string, { sourcePaperId: string; sourceAttempt: { id: string; rev: number }; sourceItemId: string }> = {};
  const hintLadders: Record<string, { l1?: string; l2?: string; solution?: string }> = {};
  const masterFirst30s: Record<string, MasterFirst30sCard> = {};
  if (!questions.length) return { l0Sources, hintLadders, masterFirst30s };
  const items = questions.map(q => (typeof q === 'string' ? { id: q } : q));
  const qSet = new Set(items.map(q => q.id));
  for (const entry of await listCurrentFactsByRevDesc(tx, tk.ownWordsClaimType, 100)) {
    const scope = (
      entry.value as { scope?: { anchor?: { paperId?: string; itemId?: string }; basis?: { id?: string; rev?: number }[] } } | null
    )?.scope;
    const itemId = scope?.anchor?.itemId;
    const sourcePaperId = scope?.anchor?.paperId;
    const basis = scope?.basis?.[0];
    if (itemId && qSet.has(itemId) && !l0Sources[itemId] && sourcePaperId && basis?.id && typeof basis.rev === 'number')
      l0Sources[itemId] = { sourcePaperId, sourceAttempt: { id: basis.id, rev: basis.rev }, sourceItemId: itemId };
  }
  const draftIdToItems = new Map<string, string[]>();
  const sourceIdToItems = new Map<string, { itemId: string; rev?: number }[]>();
  const pushMap = <V>(map: Map<string, V[]>, key: string, val: V) => map.set(key, [...(map.get(key) ?? []), val]);
  for (const item of items) {
    const src = item.sourceQuestionRef;
    pushMap(sourceIdToItems, src?.id ?? item.id, { itemId: item.id, ...(src ? { rev: src.rev } : {}) });
    if (src)
      pushMap(
        draftIdToItems,
        await questionMetaDraftId({ learner: tx.learner, id: k.factId(src.id), rev: src.rev as k.Revision }),
        item.id,
      );
  }
  const exactLadder = new Set<string>();
  const exactCraft = new Set<string>();
  const trim = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  for (const row of await listCurrentFactsByRevDesc(tx, questionMetaDraftType)) {
    const rec = row.value as Record<string, unknown> | null;
    if (!rec) continue;
    const expectedRev = typeof rec.expectedRev === 'number' ? rec.expectedRev : undefined;
    const matches = [
      ...(draftIdToItems.get(row.id) ?? []).map(id => [id, true] as const),
      ...(typeof rec.id === 'string' ? (sourceIdToItems.get(rec.id) ?? []) : []).map(
        e => [e.itemId, e.rev !== undefined && expectedRev === e.rev] as const,
      ),
    ];
    if (!matches.length) continue;

    const assign = <T>(target: Record<string, T>, exact: Set<string>, val: T) => {
      for (const [id, isExact] of matches) {
        if (exact.has(id) || (!isExact && target[id])) continue;
        target[id] = val;
        if (isExact) exact.add(id);
      }
    };
    const appendMeta = rec.append_metadata as Record<string, unknown> | null | undefined;
    const rawLadder = (appendMeta?.hint_ladder ?? rec.hintLadder ?? rec.hint_ladder) as Record<string, unknown> | undefined;
    const craft = parseMasterFirst30s(
      appendMeta?.master_first_30s ?? rawLadder?.master_first_30s ?? rec.master_first_30s ?? rec.masterFirst30s,
    );
    if (craft) assign(masterFirst30s, exactCraft, craft);
    if (!rawLadder || typeof rawLadder !== 'object') continue;
    const l1 = trim(rawLadder.l1) || trim(rawLadder.hint_l1);
    const l2 = trim(rawLadder.l2) || trim(rawLadder.hint_l2);
    const solution = trim(rawLadder.l3) || trim(rawLadder.solution);
    if (l1 || l2 || solution)
      assign(hintLadders, exactLadder, { ...(l1 ? { l1 } : {}), ...(l2 ? { l2 } : {}), ...(solution ? { solution } : {}) });
  }
  for (const item of items) {
    if (masterFirst30s[item.id]) continue;
    const fallback = buildFallbackMasterFirst30s({
      ...(item.prompt ? { prompt: item.prompt } : {}),
      ...(item.rubric ? { rubric: item.rubric } : {}),
      explanation: item.explanation ?? hintLadders[item.id]?.solution ?? null,
    });
    if (fallback) masterFirst30s[item.id] = fallback;
  }
  return { l0Sources, hintLadders, masterFirst30s };
}
