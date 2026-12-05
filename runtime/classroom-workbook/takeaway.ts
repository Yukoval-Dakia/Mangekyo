import { createHmac, randomBytes } from 'node:crypto';
import { canonicalJsonString } from '../../kernel/src/commands/canonical.ts';
import {
  commandId, factId, isFactUnavailable,
  type CommandHooks, type CommandId, type CommandReceipt, type Db, type FactId, type FactSnapshot,
  type Json, type ReadContext, type ReadTransaction, type Revision,
} from '../../kernel/src/host-api.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import { readActivityHelpEvents, readActivitySubmissionBirth } from '../../modules/activity/evidence-read.ts';
import { projectHelpExposure } from '../../modules/activity/help-exposure.ts';
import { helpExposureRequest, type HelpPresentation, type HelpTarget } from '../../modules/activity/help-exposure-values.ts';
import { storagePurpose } from '../../modules/activity/library-values.ts';
import {
  isOwnWordsClaim, itemId as itemIdOf, ownWordsClaimType, requestId, saveOwnWordsTakeawayCommand,
  text as textOf, withdrawOwnWordsTakeawayCommand,
} from '../../modules/activity/takeaway-values.ts';
import { workbookAttempt, workbookAttemptType } from '../../modules/activity/workbook-values.ts';
import { openWorkbookStudySource } from '../../modules/activity/workbook-study-source.ts';
import { questionMetaDraftId, questionMetaDraftType } from '../../modules/content/question-state.ts';
import {
  buildFallbackMasterFirst30s,
  parseMasterFirst30s,
  type MasterFirst30sCard,
} from '../../executors/teaching/skills/master-teacher-craft.ts';
import { createStudioCommandHooks } from '../host-core/command-hooks.ts';
import { RequestError, requestError as reject } from '../host-core/endpoint-kit.ts';
import { purpose, stableId, studioHost } from '../host-core/identity.ts';

type Handle = (request: { id: CommandId; type: string; input: unknown; purpose: string }) => Promise<CommandReceipt>;

function revOf(value: unknown): Revision {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new Error('版本无效。');
  return value as Revision;
}
function refOf(value: unknown): { id: FactId; rev: Revision } {
  const r = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  return { id: factId(typeof r.id === 'string' ? r.id : ''), rev: revOf(r.rev) };
}
function conceptOf(value: unknown): { id: FactId; rev: Revision; accessEpoch: `${number}` } | undefined {
  if (value === undefined || value === null) return undefined;
  const r = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const id = typeof r.id === 'string' ? factId(r.id) : undefined;
  if (!id || typeof r.accessEpoch !== 'string' || !/^(0|[1-9][0-9]*)$/.test(r.accessEpoch))
    throw new Error('口诀概念锚点无效。');
  return { id, rev: revOf(r.rev), accessEpoch: r.accessEpoch as `${number}` };
}
function row(input: unknown): Record<string, unknown> {
  return input && typeof input === 'object' ? input as Record<string, unknown> : {};
}

type Mount = {
  paperId: FactId;
  paperRev: Revision;
  itemId: string;
  issuance: { id: FactId; rev: Revision };
  source: { paperId: FactId; attempt: { id: FactId; rev: Revision }; itemId: string };
};

function mountOf(input: unknown, paperId: FactId): Mount {
  const value = row(input);
  const issuanceRow = value.issuance === undefined ? undefined : refOf(value.issuance);
  try {
    if (issuanceRow !== undefined && issuanceRow.id !== paperId) throw reject(400, '口诀发放与本次试卷不匹配。');
    return {
      paperId,
      paperRev: revOf(value.paperRev),
      itemId: itemIdOf(value.itemId),
      issuance: { id: paperId, rev: 1 as Revision },
      source: {
        paperId: factId(typeof value.sourcePaperId === 'string' ? value.sourcePaperId : ''),
        attempt: refOf(value.sourceAttempt),
        itemId: itemIdOf(value.sourceItemId),
      },
    };
  } catch (error) {
    throw reject(400, error instanceof Error ? error.message : '口诀发放请求无效。');
  }
}

function presentation(found: FactSnapshot, mount: Mount, kind: 'opened' | 'displayed'): HelpPresentation & { kind: 'opened' | 'displayed' } {
  return {
    kind,
    mount: { activityId: mount.issuance.id, issuance: mount.issuance, item: { itemId: mount.itemId } },
    alsoAppliesTo: [],
    content: { id: found.ref.id, rev: 1 as Revision },
    step: { kind: 'hint_l0', order: 0 },
    learnerRequested: true,
  };
}

function openingId(found: FactSnapshot, mount: Mount): FactId {
  return factId(stableId('own-words-open', found.ref.id, '1', mount.issuance.id, String(mount.issuance.rev), mount.itemId));
}

export function openTakeaway(db: Db, activity: LoadedModule, hooks: CommandHooks = createStudioCommandHooks()) {
  const key = randomBytes(32);
  const sign = (scope: unknown) => createHmac('sha256', key).update(canonicalJsonString(scope)).digest('base64url');
  const host = studioHost(db);

  async function findTakeaway(tx: ReadTransaction, read: Pick<ReadContext, 'fact'>, mount: Mount): Promise<FactSnapshot | undefined> {
    const { rows } = await tx.query<{ id: FactId }>(
      `SELECT f.id FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,1)
       WHERE f.learner_id=$1 AND f.type=$2 AND f.retracted_rev IS NULL AND r.kind='value'
         AND r.data->'scope'->'anchor'->>'paperId'=$3 AND r.data->'scope'->'anchor'->>'itemId'=$4
         AND r.data->'scope'->'basis' @> $5::jsonb`,
      [tx.learner, ownWordsClaimType, mount.source.paperId, mount.source.itemId, JSON.stringify([{ id: mount.source.attempt.id }])],
    );
    for (const record of rows) {
      try {
        const fact = await read.fact(record.id, { mode: 'following' });
        if (fact.type === ownWordsClaimType && isOwnWordsClaim(fact.value, undefined, mount.source.attempt.id, mount.source.paperId, mount.source.itemId))
          return fact;
      } catch (error) {
        if (!isFactUnavailable(error)) throw error;
      }
    }
    return undefined;
  }

  async function takeawaySave(handle: Handle, paperId: FactId, attemptId: FactId, input: unknown) {
    const value = row(input);
    let parsed;
    try {
      parsed = { requestId: requestId(value.requestId), attemptRev: revOf(value.attemptRev), itemId: itemIdOf(value.itemId), text: textOf(value.text), concept: conceptOf(value.concept) };
    } catch (error) {
      throw reject(400, error instanceof Error ? error.message : '口诀请求无效。');
    }
    const binding = { paperId, attempt: { id: attemptId, rev: parsed.attemptRev }, itemId: parsed.itemId, requestId: parsed.requestId, text: parsed.text };
    const id = factId(stableId('own-words-takeaway', parsed.requestId, paperId, attemptId, parsed.itemId));
    const command = commandId(stableId('save-own-words-takeaway', id));
    const receipt = await handle({
      id: command,
      type: saveOwnWordsTakeawayCommand,
      input: parsed.concept === undefined ? { id, binding } : { id, binding, concept: parsed.concept },
      purpose: storagePurpose,
    });
    if (receipt.state !== 'done' && !receipt.wrote.some(w => w.id === id)) throw reject(409, '口诀保存未完成。');
    return { id, rev: receipt.wrote.find(w => w.id === id)?.rev ?? 1, undo_token: command, sticky: true, purpose: storagePurpose };
  }

  async function takeawayUndo(tx: ReadTransaction, read: Pick<ReadContext, 'fact'>, handle: Handle, input: unknown) {
    const token = typeof row(input).undo_token === 'string' ? row(input).undo_token as string : '';
    if (!token) throw reject(400, '撤回凭据无效。');
    const { rows } = await tx.query<{ fact: FactId }>(
      `SELECT r.fact_id AS fact FROM commands c JOIN fact_revs r ON (r.learner_id,r.command_id)=(c.learner_id,c.id)
       WHERE c.learner_id=$1 AND c.id=$2 AND c.type=$3 AND c.state='done' AND r.rev=1`,
      [tx.learner, token, saveOwnWordsTakeawayCommand],
    );
    const id = rows[0]?.fact;
    if (!id) throw reject(404, '找不到可撤回的口诀。');
    const current = await read.fact(id, { mode: 'following' });
    if (current.type !== ownWordsClaimType || !isOwnWordsClaim(current.value)) throw reject(404, '找不到可撤回的口诀。');
    const receipt = await handle({
      id: commandId(stableId('withdraw-own-words-takeaway', token)),
      type: withdrawOwnWordsTakeawayCommand,
      input: { id, token },
      purpose: storagePurpose,
    });
    if (receipt.state !== 'done') throw reject(409, '口诀已撤回或版本已变化。');
    return { status: 'withdrawn', id };
  }

  async function takeawayOpen(tx: ReadTransaction, read: Pick<ReadContext, 'fact'>, handle: Handle, paperId: FactId, input: unknown) {
    const mount = mountOf(input, paperId);
    const found = await findTakeaway(tx, read, mount);
    if (!found) throw reject(404, '本题位没有本人自留口诀。');
    const openId = openingId(found, mount);
    const receipt = await handle(helpExposureRequest(openId, presentation(found, mount, 'opened')));
    if (receipt.state !== 'done') throw reject(409, '口诀当前不可重开。');
    const text = (found.value as { text?: string }).text;
    return { kind: 'own-words', text: typeof text === 'string' ? text : '', displayRef: sign(openId) };
  }

  async function takeawayDisplay(tx: ReadTransaction, read: Pick<ReadContext, 'fact'>, handle: Handle, paperId: FactId, input: unknown) {
    const mount = mountOf(input, paperId);
    const expected = typeof row(input).displayRef === 'string' ? row(input).displayRef as string : '';
    const found = await findTakeaway(tx, read, mount);
    if (!found) throw reject(404, '本题位没有本人自留口诀。');
    const openId = openingId(found, mount);
    if (expected !== sign(openId)) throw reject(403, '口诀回执与本次发放不匹配。');
    const opened = await read.fact(openId, { mode: 'following' }).catch((error: unknown) => {
      if (isFactUnavailable(error)) return undefined;
      throw error;
    });
    const openedValue = opened?.value as (HelpPresentation & { kind: string }) | undefined;
    if (!opened || openedValue?.kind !== 'opened' || openedValue.mount.item.itemId !== mount.itemId ||
        openedValue.mount.issuance.id !== mount.issuance.id || openedValue.mount.issuance.rev !== mount.issuance.rev ||
        openedValue.content.id !== found.ref.id) {
      throw reject(403, '口诀回执与本次发放不匹配。');
    }
    const displayId = factId(stableId('own-words-display', openId));
    const receipt = await handle(helpExposureRequest(displayId, presentation(found, mount, 'displayed')));
    if (receipt.state !== 'done') throw reject(409, '口诀展示见证未完成。');
    return { recorded: true, displayRef: expected };
  }

  async function takeawayFeedback(tx: ReadTransaction, read: Pick<ReadContext, 'fact'>, paperId: FactId, attemptId: FactId, itemId: string, teaching: Pick<ReadContext, 'fact'>) {
    const submission = await read.fact(attemptId, { mode: 'following' }).catch((error: unknown) => {
      if (isFactUnavailable(error)) return undefined;
      throw error;
    });
    if (!submission || submission.type !== workbookAttemptType) throw reject(404, '找不到这份作答。');
    const attempt = workbookAttempt(submission.value);
    if (attempt.paperId !== paperId) throw reject(404, '作答与试卷不匹配。');
    const feedback = attempt.feedback.find(item => item.questionId === itemId);
    if (!feedback) throw reject(404, '本题位没有评分依据。');
    const birth = await readActivitySubmissionBirth(tx, submission.ref, workbookAttemptType);
    const mount: HelpTarget = {
      activityId: paperId,
      issuance: { id: paperId, rev: 1 as Revision },
      item: { itemId },
    };
    let helpLevel: 'independent' | 'hinted' | 'unknown' = 'unknown';
    if (birth) {
      const { events, omitted } = await readActivityHelpEvents(tx, read, {
        activities: [paperId],
        cutoff: birth.tick,
        mode: 'following',
      }, undefined, isFactUnavailable);
      const observed = projectHelpExposure({ submission: { ref: submission.ref, target: mount, cutoff: birth.tick }, events, coverage: null });
      helpLevel = observed.kind === 'exposed' ? 'hinted'
        : observed.kind === 'unexposed' && !omitted ? 'independent' : 'unknown';
    }
    const claim = await findTakeaway(tx, read, {
      paperId,
      paperRev: submission.ref.rev,
      itemId,
      issuance: mount.issuance,
      source: { paperId, attempt: { id: attemptId, rev: submission.ref.rev }, itemId },
    });
    const text = claim === undefined ? undefined : (claim.value as { text?: string }).text;
    const conceptId = claim === undefined ? undefined : (claim.value as { scope?: { object?: string } }).scope?.object;
    const source = text === undefined ? undefined : await openWorkbookStudySource(tx, read, teaching, paperId, submission, itemId);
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

  const asRequest = async <T>(run: () => Promise<T>) => {
    try { return await run(); }
    catch (error) {
      if (error instanceof RequestError) throw error;
      throw new RequestError(400, error instanceof Error ? error.message : '请求无效。');
    }
  };

  const mutate = (paperId: string, attemptId: string | undefined, op: 'save' | 'open' | 'display' | 'undo', input: unknown) =>
    asRequest(() => host.lockedTx<unknown>(tx => {
      const boundHandle = host.boundHandler([activity], hooks, tx);
      const handle: Handle = request => boundHandle({ ...request, input: request.input as Json });
      const read = host.read(tx, storagePurpose);
      if (op === 'save') {
        if (!attemptId) throw reject(400, '口诀需要绑定正式作答。');
        return takeawaySave(handle, factId(paperId), factId(attemptId), input);
      }
      if (op === 'undo') return takeawayUndo(tx, read, handle, input);
      if (op === 'open') return takeawayOpen(tx, read, handle, factId(paperId), input);
      return takeawayDisplay(tx, read, handle, factId(paperId), input);
    }));

  const recordHintExposure = (paperId: string, input: unknown) =>
    asRequest(() => host.lockedTx<unknown>(async tx => {
      const value = row(input);
      const pid = factId(paperId);
      const itemId = itemIdOf(value.itemId);
      const level = value.level;
      if (level !== 'hint_l1' && level !== 'hint_l2' && level !== 'solution' && level !== 'lateral_intuition') {
        throw reject(400, '提示阶次无效，应为 hint_l1、hint_l2、solution 或 lateral_intuition。');
      }
      const paperRev = value.paperRev === undefined ? (1 as Revision) : revOf(value.paperRev);
      const lateralOrder =
        value.channel === 'geometric_picture' || value.channel === 2 ? 2
          : value.channel === 'life_analogy' || value.channel === 3 ? 3
            : 1;
      const order = level === 'lateral_intuition' ? lateralOrder : level === 'hint_l1' ? 1 : level === 'hint_l2' ? 2 : 3;
      const exposureKey = level === 'lateral_intuition' ? `${level}:${order}` : level;
      const exposureId = factId(stableId('workbook-hint-exposure', pid, String(paperRev), itemId, exposureKey));
      const boundHandle = host.boundHandler([activity], hooks, tx);
      const handle: Handle = request => boundHandle({ ...request, input: request.input as Json });
      const receipt = await handle(helpExposureRequest(exposureId, {
        kind: 'displayed',
        mount: { activityId: pid, issuance: { id: pid, rev: 1 as Revision }, item: { itemId } },
        alsoAppliesTo: [],
        content: { id: pid, rev: paperRev },
        step: { kind: level, order },
        learnerRequested: true,
      }));
      if (receipt.state !== 'done') throw reject(409, '分级提示记录未完成。');
      return { recorded: true, id: exposureId, itemId, level, ...(level === 'lateral_intuition' ? { order } : {}) };
    }));

  const read = (paperId: string, attemptId: string, itemId: string) =>
    asRequest(() => host.snapshot(tx =>
      takeawayFeedback(tx, host.read(tx, storagePurpose), factId(paperId), factId(attemptId), itemId, host.read(tx, purpose)),
    ));

  return { mutate, read, recordHintExposure };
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
  tx: ReadTransaction,
  paperId: FactId,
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
  const items = questions.map(q => typeof q === 'string' ? { id: q } : q);
  const qSet = new Set(items.map(q => q.id));

  const { rows: takeawayRows } = await tx.query<{ data: unknown }>(
    `SELECT r.data FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
     WHERE f.learner_id=$1 AND f.type=$2 AND f.retracted_rev IS NULL AND r.kind='value'
     ORDER BY f.current_rev DESC LIMIT 100`,
    [tx.learner, ownWordsClaimType],
  );
  for (const row of takeawayRows) {
    const scope = (row.data as { scope?: { anchor?: { paperId?: string; itemId?: string }; basis?: { id?: string; rev?: number }[] } } | null)?.scope;
    const itemId = scope?.anchor?.itemId;
    const sourcePaperId = scope?.anchor?.paperId;
    const basis = scope?.basis?.[0];
    if (!itemId || !qSet.has(itemId) || l0Sources[itemId] || !sourcePaperId || !basis?.id || typeof basis.rev !== 'number') continue;
    l0Sources[itemId] = { sourcePaperId, sourceAttempt: { id: basis.id, rev: basis.rev }, sourceItemId: itemId };
  }

  const draftIdToItems = new Map<string, string[]>();
  const sourceIdToItems = new Map<string, Array<{ itemId: string; rev?: number }>>();
  for (const item of items) {
    const src = item.sourceQuestionRef;
    const srcId = src?.id ?? item.id;
    const list = sourceIdToItems.get(srcId) ?? [];
    list.push({ itemId: item.id, ...(src ? { rev: src.rev } : {}) });
    sourceIdToItems.set(srcId, list);
    if (src) {
      const draftId = await questionMetaDraftId({ learner: tx.learner, id: factId(src.id), rev: src.rev as Revision });
      const mapped = draftIdToItems.get(draftId) ?? [];
      mapped.push(item.id);
      draftIdToItems.set(draftId, mapped);
    }
  }
  const draftIds = [...draftIdToItems.keys()];
  const sourceIds = [...sourceIdToItems.keys()];

  const { rows: metaRows } = await tx.query<{ id: string; data: unknown }>(
    `SELECT f.id, r.data FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
     WHERE f.learner_id=$1 AND f.type=$2 AND f.retracted_rev IS NULL AND r.kind='value'
       AND (f.id = ANY($3::text[]) OR r.data->>'id' = ANY($4::text[]))
     ORDER BY f.current_rev DESC`,
    [tx.learner, questionMetaDraftType, draftIds, sourceIds],
  );
  const exactMatched = new Set<string>();
  const exactCraftMatched = new Set<string>();
  for (const row of metaRows) {
    const rec = row.data as Record<string, unknown> | null;
    if (!rec) continue;
    const appendMeta = rec.append_metadata as Record<string, unknown> | null | undefined;
    const rawLadder = (appendMeta?.hint_ladder ?? rec.hintLadder ?? rec.hint_ladder) as Record<string, unknown> | undefined;
    const craft = parseMasterFirst30s(
      appendMeta?.master_first_30s ?? rawLadder?.master_first_30s ?? rec.master_first_30s ?? rec.masterFirst30s,
    );
    const byDraft = draftIdToItems.get(row.id) ?? [];
    const qRefId = typeof rec.id === 'string' ? rec.id : undefined;
    const expectedRev = typeof rec.expectedRev === 'number' ? rec.expectedRev : undefined;
    if (craft) {
      for (const itemId of byDraft) {
        masterFirst30s[itemId] = craft;
        exactCraftMatched.add(itemId);
      }
      if (qRefId) {
        for (const entry of sourceIdToItems.get(qRefId) ?? []) {
          if (exactCraftMatched.has(entry.itemId)) continue;
          if (entry.rev !== undefined && expectedRev === entry.rev) {
            masterFirst30s[entry.itemId] = craft;
            exactCraftMatched.add(entry.itemId);
          } else if (!masterFirst30s[entry.itemId]) {
            masterFirst30s[entry.itemId] = craft;
          }
        }
      }
    }
    if (!rawLadder || typeof rawLadder !== 'object') continue;
    const l1 = typeof rawLadder.l1 === 'string' ? rawLadder.l1.trim() : typeof rawLadder.hint_l1 === 'string' ? rawLadder.hint_l1.trim() : '';
    const l2 = typeof rawLadder.l2 === 'string' ? rawLadder.l2.trim() : typeof rawLadder.hint_l2 === 'string' ? rawLadder.hint_l2.trim() : '';
    const solution = typeof rawLadder.l3 === 'string' ? rawLadder.l3.trim() : typeof rawLadder.solution === 'string' ? rawLadder.solution.trim() : '';
    if (!l1 && !l2 && !solution) continue;
    const ladder = { ...(l1 ? { l1 } : {}), ...(l2 ? { l2 } : {}), ...(solution ? { solution } : {}) };
    for (const itemId of byDraft) {
      hintLadders[itemId] = ladder;
      exactMatched.add(itemId);
    }
    if (qRefId) {
      for (const entry of sourceIdToItems.get(qRefId) ?? []) {
        if (exactMatched.has(entry.itemId)) continue;
        if (entry.rev !== undefined && expectedRev === entry.rev) {
          hintLadders[entry.itemId] = ladder;
          exactMatched.add(entry.itemId);
        } else if (!hintLadders[entry.itemId]) {
          hintLadders[entry.itemId] = ladder;
        }
      }
    }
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
  void paperId;
  return { l0Sources, hintLadders, masterFirst30s };
}
