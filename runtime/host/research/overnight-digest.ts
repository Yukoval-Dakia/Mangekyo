import {
  commandId, listEffectRows, readCommandsLog, readCurrentFactValues, readFactRevHistory,
  type CommandId, type Db, type FactId, type LearnerId, type ReadTransaction,
} from '../../../kernel/src/host-api.ts';
import { undoCommand } from '../../../kernel/src/commands/handle.ts';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import { RequestError } from '../core/endpoint-kit.ts';
import { stableId } from '../core/identity.ts';
import { isRecord } from './research-shared.ts';
import { currentResearchSettings } from './research-sources.ts';

export const OVERNIGHT_WINDOW_MS = 86_400_000;
export const OVERNIGHT_DIGEST_LIMIT = 2;
const SCAN_LIMIT = 96;
const TEXTBOOK_EFFECT = 'background-textbook-created-v1';
const MAINTENANCE_EFFECT = 'knowledge-maintenance-v1';
const RANK = { textbook: 3, prep_note: 2 } as const;

type OvernightOutcomeKind = keyof typeof RANK;
export type OvernightOutcome = Readonly<{
  readonly id: FactId;
  readonly kind: OvernightOutcomeKind;
  readonly title: string;
  readonly did: string;
  readonly basis: string;
  readonly href: string;
  readonly rev: number;
  readonly undoToken: CommandId;
  readonly changedAt: string;
}>;
export type OvernightDigest = Readonly<{
  readonly asOf: string;
  readonly outcomes: readonly OvernightOutcome[];
  readonly spentUsd: number;
  readonly paused: boolean;
}>;

const COPY = {
  textbook: { did: '备好了一章活教材', basis: '依据你近期的学习记录与已授权资料整理' },
  prep_note: { did: '写好了一份课前准备笔记', basis: '从你最近的学习活动归纳而来' },
} as const;
const epochMs = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 8.64e15 ? value : null;
const effectTimeMs = (result: unknown) => {
  if (!isRecord(result)) return null;
  for (const key of ['ranAtMs', 'at', 'recordedAtMs']) {
    const ms = epochMs(result[key]);
    if (ms !== null) return ms;
  }
  return typeof result.recordedAt === 'string' ? Date.parse(result.recordedAt) || null : null;
};
const valueTitle = (value: unknown) => (isRecord(value) && typeof value.title === 'string' ? value.title.trim().slice(0, 80) : '');

async function outcomeForCommand(
  tx: ReadTransaction, id: CommandId, kind: OvernightOutcomeKind, changedMs: number,
): Promise<OvernightOutcome | undefined> {
  const command = (await readCommandsLog(tx, { ids: [id], states: ['done'] }))[0];
  const wrote = (command?.receipt as { wrote?: readonly { id?: unknown; rev?: unknown }[] } | null)?.wrote;
  const ref = wrote?.find(item => typeof item.id === 'string' && typeof item.rev === 'number');
  if (!ref) return undefined;
  const factIdValue = ref.id as FactId;
  const [fact] = await readCurrentFactValues(tx, [factIdValue]);
  if (!fact) return undefined;
  const title = valueTitle(fact.value) || '一份学习记录';
  const href = kind === 'textbook'
    ? `/textbooks/page#textbook=${encodeURIComponent(factIdValue)}`
    : `/materials/records/${encodeURIComponent(factIdValue)}`;
  return {
    id: factIdValue, kind, title, ...COPY[kind], href, rev: Number(ref.rev), undoToken: id,
    changedAt: new Date(changedMs).toISOString(),
  };
}

/** 只读取现有 effects、commands、facts，返回最近 24h 内最多两项可撤回的实质后台成果。 */
export async function readOvernightOutcomes(tx: ReadTransaction, nowMs: number): Promise<OvernightOutcome[]> {
  const since = nowMs - OVERNIGHT_WINDOW_MS;
  const effects = await listEffectRows(tx, {
    labels: [TEXTBOOK_EFFECT, MAINTENANCE_EFFECT], state: 'done', order: 'started_desc', limit: SCAN_LIMIT,
  });
  const candidates: { readonly outcome: OvernightOutcome; readonly score: number }[] = [];
  const seen = new Set<string>();
  for (const effect of effects) {
    const changedMs = effectTimeMs(effect.result);
    if (changedMs === null || changedMs < since || !isRecord(effect.result)) continue;
    if (effect.label === TEXTBOOK_EFFECT) {
      const id = commandId(effect.ownerId);
      const outcome = await outcomeForCommand(tx, id, 'textbook', changedMs);
      if (outcome && !seen.has(outcome.id)) {
        seen.add(outcome.id);
        candidates.push({ outcome, score: RANK.textbook * 1e13 + changedMs });
      }
      continue;
    }
    const prepId = typeof effect.result.prepNoteId === 'string' ? effect.result.prepNoteId : '';
    if (!prepId) continue;
    const [birth] = await readFactRevHistory(tx, { factIds: [prepId], rev: 1, author: 'companion' });
    if (!birth) continue;
    const outcome = await outcomeForCommand(tx, birth.commandId, 'prep_note', changedMs);
    if (outcome && !seen.has(outcome.id)) {
      seen.add(outcome.id);
      candidates.push({ outcome, score: RANK.prep_note * 1e13 + changedMs });
    }
  }
  return candidates.sort((l, r) => r.score - l.score).slice(0, OVERNIGHT_DIGEST_LIMIT).map(item => item.outcome);
}

/** 只计 24h 内带真实 `actual_usd_micros` 的已结算 effect。 */
export async function readOvernightSpendUsd(tx: ReadTransaction, nowMs: number): Promise<number> {
  const since = nowMs - OVERNIGHT_WINDOW_MS;
  const rows = await listEffectRows(tx, { order: 'started_desc', limit: SCAN_LIMIT });
  let micros = 0n;
  for (const row of rows) {
    if (row.actualUsdMicros === null) continue;
    const at = effectTimeMs(row.result);
    if (at !== null && at >= since) micros += BigInt(row.actualUsdMicros);
  }
  return Number(micros) / 1_000_000;
}

/** `paused`：复用既有 `research/settings` 开关（关闭即视为暂停），另叠加安心暂停等外部暂停源。 */
export function openOvernightDigest(deps: Readonly<{
  db: Db; learner: LearnerId; carePaused?: (tx: ReadTransaction) => Promise<boolean>; now?: () => number;
}>) {
  const read = async (): Promise<OvernightDigest> => {
    const nowMs = (deps.now ?? Date.now)();
    return deps.db.snapshot({ learner: deps.learner }, async tx => ({
      asOf: new Date(nowMs).toISOString(), outcomes: await readOvernightOutcomes(tx, nowMs),
      spentUsd: await readOvernightSpendUsd(tx, nowMs),
      paused: (await currentResearchSettings(tx))?.enabled === false || Boolean(await deps.carePaused?.(tx)),
    }));
  };
  const undo = async (input: Record<string, unknown>) => {
    const token = digestUndoToken(input);
    const digest = await read();
    const item = digest.outcomes.find(outcome => outcome.undoToken === token);
    if (!item) throw new RequestError(404, '找不到这条仍在 24 小时内的后台成果。');
    if (Date.now() - Date.parse(item.changedAt) > OVERNIGHT_WINDOW_MS) {
      throw new RequestError(409, '这条后台成果已超过 24 小时撤回期。');
    }
    const requestId = typeof input.requestId === 'string' && input.requestId.trim() ? input.requestId : stableId('overnight-undo', token);
    const receipt = await undoCommand(deps.db, {
      learner: deps.learner, commandId: token, requestId, actor: 'learner', hooks: createStudioCommandHooks(),
    }).catch((error: unknown) => {
      if (error instanceof Error && /Fact revision conflict|Command already undone|Command is not undoable/.test(error.message)) {
        throw new RequestError(409, '这条成果已有后续变化，无法整体撤回。');
      }
      throw error;
    });
    return { status: 'undone' as const, commandId: receipt.commandId, ref: receipt.wrote[0] };
  };
  return { read, undo };
}

export const digestUndoToken = (input: Record<string, unknown>): CommandId => {
  const token = typeof input.undo_token === 'string' ? input.undo_token.trim() : '';
  if (!token) throw new RequestError(400, '缺少撤回凭据。');
  try { return commandId(token); } catch { throw new RequestError(400, '撤回凭据无效。'); }
};
