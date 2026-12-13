import {
  commandId, listEffectRows, readable, readCommandsLog, readFactRevHistory, snapshotFactReaders, undoCommand,
  type CommandId, type Db, type ExternalSourceCheck, type FactId, type LearnerId, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import { RequestError } from '../core/endpoint-kit.ts';
import { createExternalSourceReader, externalSourceReadScope } from '../core/external-source-host.ts';
import { stableId } from '../core/identity.ts';
import { currentResearchSettings } from '../knowledge/research-settings.ts';
import { FACULTY_CRUISE_EFFECT_LABEL } from './faculty-orchestrator.ts';
import { MAINTENANCE_CALL_LABEL, MAINTENANCE_LABEL } from './research-maintenance.ts';
import { isRecord } from './research-shared.ts';

export const OVERNIGHT_WINDOW_MS = 86_400_000;
export const OVERNIGHT_DIGEST_LIMIT = 2;
const SCAN_LIMIT = 96;
const TEXTBOOK_EFFECT = 'background-textbook-created-v1';
const BACKGROUND_EFFECTS = [
  TEXTBOOK_EFFECT, MAINTENANCE_LABEL, MAINTENANCE_CALL_LABEL, FACULTY_CRUISE_EFFECT_LABEL, 'research-worker-v1',
];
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
  readonly carePaused: boolean;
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

/** 按效果对应的首版修订核对同伴署名和命令，再按当前授权读取标题。 */
async function readOvernightOutcomes(
  tx: ReadTransaction, nowMs: number, check: ExternalSourceCheck, token?: CommandId,
) {
  const effects = await listEffectRows(tx, {
    labels: [TEXTBOOK_EFFECT, MAINTENANCE_LABEL], state: 'done', order: 'started_desc', limit: SCAN_LIMIT,
  });
  const chapters = new Map<string, number>();
  const notes = new Map<string, number>();
  for (const effect of effects) {
    const at = effectTimeMs(effect.result);
    if (at === null || at < nowMs - OVERNIGHT_WINDOW_MS || at > nowMs) continue;
    if (effect.label === TEXTBOOK_EFFECT) chapters.set(effect.ownerId, at);
    else if (isRecord(effect.result) && typeof effect.result.prepNoteId === 'string') {
      notes.set(effect.result.prepNoteId, at);
    }
  }
  if (!chapters.size && !notes.size) return [];
  const first = { rev: 1, author: 'companion', kind: 'value' } as const;
  const births = [
    ...await readFactRevHistory(tx, { ...first, types: ['content.textbookPage'], commandIds: [...chapters.keys()] }),
    ...await readFactRevHistory(tx, { ...first, types: ['activity.workspaceEntry'], factIds: [...notes.keys()] }),
  ];
  const ids = token ? [token] : births.map(row => row.commandId);
  const commands = await readCommandsLog(tx, { ids, states: ['done'] });
  const types = new Map(commands.map(row => [row.id, row.type]));
  const candidates = births.flatMap(row => {
    const kind: OvernightOutcomeKind = row.factType === 'content.textbookPage' ? 'textbook' : 'prep_note';
    const command = kind === 'textbook' ? 'content.createTextbookPage' : 'activity.saveWorkspaceEntry';
    if (types.get(row.commandId) !== command) return [];
    const at = kind === 'textbook' ? chapters.get(row.commandId) : notes.get(row.factId);
    return at === undefined ? [] : [{ row, kind, at }];
  });
  candidates.sort((a, b) => RANK[b.kind] - RANK[a.kind] || b.at - a.at);
  const storage = createExternalSourceReader(tx, {
    purpose: 'storage', check, remoteOnly: true, base: snapshotFactReaders(tx)('storage', () => true),
  });
  const outcomes: OvernightOutcome[] = [];
  for (const { row, kind, at } of candidates) {
    const id = row.factId;
    const fact = await readable(() => storage.fact(id, { mode: 'following' }));
    if (!fact) continue;
    const href = kind === 'textbook'
      ? `/textbooks/page#textbook=${encodeURIComponent(id)}`
      : `/materials/records/${encodeURIComponent(id)}`;
    outcomes.push({
      id, kind, title: valueTitle(fact.value) || '一份学习记录', ...COPY[kind], href,
      rev: row.rev, undoToken: row.commandId, changedAt: new Date(at).toISOString(),
    });
    if (outcomes.length === OVERNIGHT_DIGEST_LIMIT) break;
  }
  return outcomes;
}

/** 只计 24h 内带真实 `actual_usd_micros` 的已结算 effect。 */
async function readOvernightSpendUsd(tx: ReadTransaction, nowMs: number): Promise<number> {
  const since = nowMs - OVERNIGHT_WINDOW_MS;
  const rows = await listEffectRows(tx, { labels: BACKGROUND_EFFECTS, state: 'done' });
  let micros = 0n;
  for (const row of rows) {
    if (row.actualUsdMicros === null) continue;
    const at = effectTimeMs(row.result);
    if (at !== null && at >= since && at <= nowMs) micros += BigInt(row.actualUsdMicros);
  }
  return Number(micros) / 1_000_000;
}

/** `paused`：复用既有 `research/settings` 开关（关闭即视为暂停），另叠加安心暂停等外部暂停源。 */
export function openOvernightDigest(deps: Readonly<{
  db: Db; learner: LearnerId; carePaused?: (tx: ReadTransaction) => Promise<boolean>; now?: () => number;
}>) {
  const now = deps.now ?? Date.now;
  const scope = () => externalSourceReadScope(deps.db, deps.learner, { readOnly: true });
  const read = async (): Promise<OvernightDigest> => {
    const nowMs = now();
    return scope().read(async (tx, check) => {
      const carePaused = Boolean(await deps.carePaused?.(tx));
      return {
        asOf: new Date(nowMs).toISOString(),
        outcomes: await readOvernightOutcomes(tx, nowMs, check),
        spentUsd: await readOvernightSpendUsd(tx, nowMs),
        paused: carePaused || (await currentResearchSettings(tx))?.enabled === false,
        carePaused,
      };
    });
  };
  const undo = async (input: Record<string, unknown>) => {
    const token = digestUndoToken(input);
    // 新成果可能挤掉旧卡片，展示上限不应缩短已领凭据的撤回期。
    const [item] = await scope().read((tx, check) => readOvernightOutcomes(tx, now(), check, token));
    if (!item) throw new RequestError(404, '找不到这条仍在 24 小时内的后台成果。');
    if (now() - Date.parse(item.changedAt) > OVERNIGHT_WINDOW_MS) {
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

const digestUndoToken = (input: Record<string, unknown>): CommandId => {
  const token = typeof input.undo_token === 'string' ? input.undo_token.trim() : '';
  if (!token) throw new RequestError(400, '请选择要撤回的改动。');
  try { return commandId(token); } catch { throw new RequestError(400, '没能确认要撤回的改动，请刷新后重试。'); }
};
