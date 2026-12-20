import {
  factId, listEffectRows, readable, readCommandsLog, readFactRevHistory, snapshotFactReaders,
  type CommandId, type Db, type ExternalSourceCheck, type FactId, type LearnerId, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { isSourceFactId } from '@mangekyo/module-activity/views/source-values';
import { readOffering, type Offering } from '@mangekyo/module-companion/views/offering';
import { offeringHead } from '@mangekyo/module-companion/views/surface-activity';
import { OVERNIGHT_WINDOW_MS, undoOvernight } from '../core/decisions.ts';
import { createExternalSourceReader, externalSourceReadScope } from '../core/external-source-host.ts';
import { intakeIdFor } from '../core/identity.ts';
import { conceptTeachingReader, openRecentFragments } from '../knowledge/recent-fragments.ts';
import { currentResearchSettings } from '../knowledge/research-settings.ts';
import { FACULTY_CRUISE_EFFECT_LABEL } from './faculty-orchestrator.ts';
import { MAINTENANCE_CALL_LABEL, MAINTENANCE_LABEL } from './research-maintenance.ts';
import { isRecord } from './research-shared.ts';
import { lockedSurfaceAnchors, permitsOffering, surfaceBoundary, surfaceRhythm } from './surface-policy.ts';

export { OVERNIGHT_WINDOW_MS };
export const OVERNIGHT_DIGEST_LIMIT = 2;
const SCAN_LIMIT = 96;
const TEXTBOOK_EFFECT = 'background-textbook-created-v1';
const BACKGROUND_EFFECTS = [
  TEXTBOOK_EFFECT, MAINTENANCE_LABEL, MAINTENANCE_CALL_LABEL, FACULTY_CRUISE_EFFECT_LABEL, 'research-worker-v1',
];
const RANK = { textbook: 3, prep_note: 2 } as const;

type OvernightOutcomeKind = keyof typeof RANK;
export type OvernightSurfaceOffering = Readonly<{
  readonly id: FactId;
  readonly revision: number;
  readonly intent: Offering['intent'];
  readonly intentKey: string;
  readonly anchor: Offering['placement']['anchor'];
  readonly primaryKind: Offering['artifact']['primary']['kind'];
  readonly fallbackKind: Offering['artifact']['primary']['kind'] | null;
  readonly expiresAt: number;
}>;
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
  readonly offering?: OvernightSurfaceOffering;
}>;
export type OvernightDigest = Readonly<{
  readonly asOf: string;
  readonly outcomes: readonly OvernightOutcome[];
  readonly spentUsd: number;
  readonly paused: boolean;
  readonly carePaused: boolean;
  readonly surface: Readonly<{
    readonly emptyShelf: boolean;
    readonly paused: boolean;
    readonly activeOfferingCount: number;
  }>;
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

async function chapterBasis(
  tx: ReadTransaction, check: ExternalSourceCheck, nowMs: number, at: number, page: unknown, cited: Set<string> | undefined,
) {
  const fallback = COPY.textbook.basis;
  if (!cited?.size || !isRecord(page) || !Array.isArray(page.basis)) return fallback;
  const sources = new Map<string, { rev: number; epoch: string }>();
  for (const ref of page.basis) {
    if (!isRecord(ref) || !isSourceFactId(ref.id) || !cited.has(ref.id)) continue;
    if (typeof ref.rev === 'number' && typeof ref.epoch === 'string') sources.set(ref.id, { rev: ref.rev, epoch: ref.epoch });
  }
  if (!sources.size) return fallback;
  const ids = [...sources.keys()].flatMap(id => [id, intakeIdFor(factId(id))]);
  const reader = await conceptTeachingReader(tx, snapshotFactReaders(tx), check, 'storage', nowMs, ids);
  const { facts, fragments } = await openRecentFragments(reader, nowMs);
  const matches = fragments.filter(({ item }) => {
    const ref = sources.get(item.id);
    const fact = facts.get(item.id);
    return ref && fact && fact.currentRev === ref.rev && fact.accessEpoch === ref.epoch && Date.parse(item.capturedAt) <= at;
  });
  const first = matches[0]?.item;
  if (!first) return fallback;
  const title = first.title.replace(/\s+/gu, ' ').slice(0, 60);
  const more = matches.length > 1 ? `等 ${matches.length} 处学习碎片` : '';
  return `结合你近三天交入的《${title}》${more}整理而成`;
}

/** 按效果对应的修订核对同伴署名和命令，再按当前授权读取标题。 */
async function readOvernightOutcomes(
  tx: ReadTransaction, nowMs: number, check: ExternalSourceCheck, token?: CommandId,
) {
  const effects = await listEffectRows(tx, {
    labels: [TEXTBOOK_EFFECT, MAINTENANCE_LABEL], state: 'done', order: 'started_desc', limit: SCAN_LIMIT,
  });
  const chapters = new Map<string, number>();
  const revisions = new Map<string, number>();
  const citations = new Map<string, Set<string>>();
  const notes = new Map<string, number>();
  for (const effect of effects) {
    const at = effectTimeMs(effect.result);
    if (at === null || at < nowMs - OVERNIGHT_WINDOW_MS || at > nowMs) continue;
    if (effect.label === TEXTBOOK_EFFECT) {
      chapters.set(effect.ownerId, at);
      if (isRecord(effect.result) && Array.isArray(effect.result.sourceIds)) {
        citations.set(effect.ownerId, new Set(effect.result.sourceIds.filter((id): id is string => typeof id === 'string')));
      }
    } else if (isRecord(effect.result)) {
      if (typeof effect.result.prepNoteId === 'string') notes.set(effect.result.prepNoteId, at);
      const revision = effect.result.revisedChapter;
      if (isRecord(revision) && typeof revision.commandId === 'string' && Array.isArray(revision.sourceIds)) {
        revisions.set(revision.commandId, at);
        citations.set(revision.commandId, new Set(revision.sourceIds.filter((id): id is string => typeof id === 'string')));
      }
    }
  }
  if (!chapters.size && !notes.size && !revisions.size) return [];
  const first = { rev: 1, author: 'companion', kind: 'value' } as const;
  const changes = [
    ...revisions.size ? await readFactRevHistory(tx, {
      author: 'companion', kind: 'value', types: ['content.textbookPage'], commandIds: [...revisions.keys()],
    }) : [],
    ...await readFactRevHistory(tx, { ...first, types: ['content.textbookPage'], commandIds: [...chapters.keys()] }),
    ...await readFactRevHistory(tx, { ...first, types: ['activity.workspaceEntry'], factIds: [...notes.keys()] }),
  ];
  const ids = token ? [token] : changes.map(row => row.commandId);
  const commands = await readCommandsLog(tx, { ids, states: ['done'] });
  const types = new Map(commands.map(row => [row.id, row.type]));
  const candidates = changes.flatMap(row => {
    const kind: OvernightOutcomeKind = row.factType === 'content.textbookPage' ? 'textbook' : 'prep_note';
    const revised = kind === 'textbook' && revisions.has(row.commandId) && row.rev > 1;
    const command = revised ? 'content.reviseTextbookDraft'
      : kind === 'textbook' ? 'content.createTextbookPage' : 'activity.saveWorkspaceEntry';
    if (types.get(row.commandId) !== command) return [];
    const at = revised ? revisions.get(row.commandId) : kind === 'textbook' ? chapters.get(row.commandId) : notes.get(row.factId);
    return at === undefined ? [] : [{ row, kind, at }];
  });
  candidates.sort((a, b) => RANK[b.kind] - RANK[a.kind] || b.at - a.at);
  const storage = createExternalSourceReader(tx, {
    purpose: 'storage', check, remoteOnly: true, base: snapshotFactReaders(tx)('storage', () => true),
  });
  const outcomes: OvernightOutcome[] = [];
  for (const { row, kind, at } of candidates) {
    const id = row.factId;
    if (outcomes.some(item => item.id === id)) continue;
    const fact = await readable(() => storage.fact(id, { mode: 'following' }));
    if (!fact) continue;
    const href = kind === 'textbook'
      ? `/textbooks/page#textbook=${encodeURIComponent(id)}`
      : `/materials/records/${encodeURIComponent(id)}`;
    const basis = kind === 'textbook' && !token
      ? await chapterBasis(tx, check, nowMs, at, fact.value, citations.get(row.commandId)) : COPY[kind].basis;
    const did = revisions.has(row.commandId) ? '补充了一章活教材' : COPY[kind].did;
    outcomes.push({
      id, kind, title: valueTitle(fact.value) || '一份学习记录', did, basis, href,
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

async function attachOvernightOfferings(
  tx: ReadTransaction, outcomes: readonly OvernightOutcome[], nowMs: number, paused: boolean,
): Promise<{ readonly outcomes: readonly OvernightOutcome[]; readonly activeOfferingCount: number }> {
  if (paused || !outcomes.length) return { outcomes, activeOfferingCount: 0 };
  const rhythm = await surfaceRhythm(tx, nowMs);
  if (rhythm.carePaused || rhythm.researchDisabled) return { outcomes, activeOfferingCount: 0 };
  const lockedAnchors = lockedSurfaceAnchors(rhythm);
  const boundary = await surfaceBoundary(tx, nowMs, rhythm.timeZone);
  if (!boundary) return { outcomes, activeOfferingCount: 0 };
  let activeOfferingCount = 0;
  const linked: OvernightOutcome[] = [];
  for (const outcome of outcomes) {
    const intents: readonly Offering['intent'][] = outcome.kind === 'textbook'
      ? ['resume', 'review'] : ['review', 'resume'];
    let matched: OvernightSurfaceOffering | undefined;
    for (const intent of intents) {
      const { id } = await offeringHead(tx, boundary.goal, outcome.id, intent);
      const item = await readOffering(tx, id, nowMs);
      if (!item || lockedAnchors.has(item.placement.anchor) || !await permitsOffering(tx, item, boundary, {
        now: nowMs, timeZone: rhythm.timeZone, taper: rhythm.taper, skipAudioProbe: true, held: boundary.held,
      })) continue;
      matched = {
        id: item.id, revision: item.revision, intent: item.intent, intentKey: item.intentKey,
        anchor: item.placement.anchor, primaryKind: item.artifact.primary.kind,
        fallbackKind: item.artifact.fallback?.kind ?? null, expiresAt: item.expiresAt,
      };
      break;
    }
    if (matched) activeOfferingCount += 1;
    linked.push(matched ? { ...outcome, offering: matched } : outcome);
  }
  return { outcomes: linked, activeOfferingCount };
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
      const paused = carePaused || (await currentResearchSettings(tx))?.enabled === false;
      const rawOutcomes = await readOvernightOutcomes(tx, nowMs, check);
      const { outcomes, activeOfferingCount } = await attachOvernightOfferings(tx, rawOutcomes, nowMs, paused);
      return {
        asOf: new Date(nowMs).toISOString(),
        outcomes,
        spentUsd: await readOvernightSpendUsd(tx, nowMs),
        paused,
        carePaused,
        surface: { emptyShelf: activeOfferingCount === 0, paused, activeOfferingCount },
      };
    });
  };
  // 展示上限不应缩短已领凭据的撤回期。
  const undo = (input: Record<string, unknown>) => undoOvernight(deps.db, deps.learner, input, now, token =>
    scope().read(async (tx, check) => (await readOvernightOutcomes(tx, now(), check, token))[0]));
  return { read, undo };
}
