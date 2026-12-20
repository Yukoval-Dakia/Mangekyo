import { listEffectRows, patchEffectResult, recordCompletedEffect, type Db, type ReadTransaction } from '@mangekyo/kernel/host-api';
import { isLocalZeroCostProvider } from '@mangekyo/teaching/authoring-shared';
import { isoDayAt } from '@mangekyo/module-plan/views/today-extras';
import { readCarePauseStatus } from '../core/care-pause.ts';
import { requestError, resolveAuthorizedProvider } from '../core/endpoint-kit.ts';
import { facultyModelRate } from '../core/faculty-model-budget.ts';
import { stableId, studioHost } from '../core/identity.ts';
import { currentResearchSettings } from '../knowledge/research-settings.ts';
import rule from '@mangekyo/module-plan/facts/rule';
import { deriveExamTaper } from '@mangekyo/module-plan/views/exam-taper';
import { listWorkRows, readObjectCatalog } from '@mangekyo/kernel/host-api';

export async function examTaper(
  tx: ReadTransaction,
  at: number,
  timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone,
) {
  const rules = await readObjectCatalog(tx, { types: [rule.type], purpose: 'storage' });
  const day = isoDayAt(new Date(at).toISOString(), timeZone)!;
  return deriveExamTaper(rules.map(row => rule.schema.parse(row.data)), day);
}

async function scanForegroundActive(tx: ReadTransaction): Promise<boolean> {
  const states = ['pending', 'ready', 'waiting'] as const;
  return (
    (await listWorkRows(tx, { states, slotTypes: ['activity.teachingFeedback', 'activity.studyFeedback'], limit: 1 })).length > 0 ||
    (await listWorkRows(tx, { states, deriverPrefix: 'activity/', limit: 1 })).length > 0
  );
}

export async function backgroundBlock(tx: ReadTransaction, at = Date.now()) {
  if ((await readCarePauseStatus(tx, at)).active) return 'care_paused';
  if (await examTaper(tx, at)) return 'exam_taper';
  if (await scanForegroundActive(tx)) return 'yielded_to_foreground';
  if ((await currentResearchSettings(tx))?.enabled === false) return 'research_disabled';
  return undefined;
}

export function resolveCruiseBudgetUsd(raw: string | undefined): number {
  if (!raw?.trim()) return 0;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(100, Math.round(parsed * 10_000) / 10_000) : 0;
}

const ownerId = stableId('faculty-daily-budget');
const label = 'faculty-daily-budget-v1';
const micros = (usd: number) => Math.round(usd * 1_000_000);
const dayKey = (now: number) => isoDayAt(new Date(now).toISOString(), Intl.DateTimeFormat().resolvedOptions().timeZone)!;
const limitUsd = (settings: Awaited<ReturnType<typeof currentResearchSettings>>, fallback: number) =>
  settings?.dailyBudgetUsd ?? fallback;

async function readReservation(tx: ReadTransaction, day: string) {
  const [row] = await listEffectRows(tx, { ownerId, label, stepKey: day, limit: 1 });
  return { row, reserved: row ? (row.result as { reserved: number }).reserved : 0 };
}

export function openFacultyBudget(db: Db, fallbackUsd: number, now: () => number = Date.now) {
  const host = studioHost(db);
  return {
    reserve: (maximumMicros: number, local: boolean) => host.lockedTx(async tx => {
      const wallNow = now();
      const settings = await currentResearchSettings(tx);
      if (!settings?.enabled && !local)
        throw requestError(409, '后台整理已关闭或暂停。', 'research_disabled');
      const reason = await backgroundBlock(tx, wallNow);
      if (reason) throw requestError(409, '后台整理已关闭或暂停。', reason);
      if (local) return;
      const limit = micros(limitUsd(settings, fallbackUsd));
      const day = dayKey(wallNow);
      const { row, reserved } = await readReservation(tx, day);
      if (!Number.isSafeInteger(maximumMicros) || maximumMicros < 0 || limit <= 0 || reserved + maximumMicros > limit)
        throw requestError(409, '今天的后台整理额度不足。', 'faculty_budget_exhausted');
      if (maximumMicros === 0) return;
      const result = { reserved: reserved + maximumMicros };
      if (row) await patchEffectResult(tx, { ownerId, label, stepKey: day }, result);
      else {
        await tx.withLearnerWrite(tick => recordCompletedEffect(tx, tick, {
          ownerKind: 'session', ownerId, label, stepKey: day, input: { day }, result,
        }));
      }
    }),
  };
}

export async function readFacultyStatus(
  tx: ReadTransaction, settings: Awaited<ReturnType<typeof currentResearchSettings>>, fallbackUsd: number,
  provider: Awaited<ReturnType<typeof resolveAuthorizedProvider>>, now: number,
) {
  const dailyBudgetUsd = limitUsd(settings, fallbackUsd);
  const local = provider && isLocalZeroCostProvider(provider.provider);
  const { reserved } = dailyBudgetUsd > 0 ? await readReservation(tx, dayKey(now)) : { reserved: 0 };
  const status = settings?.enabled === false ? 'disabled'
    : (await readCarePauseStatus(tx, now)).active ? 'paused'
    : local ? 'local_free'
    : !provider ? 'model_unavailable'
    : dailyBudgetUsd === 0 ? 'cloud_budget_zero'
    : !facultyModelRate(provider.provider.activeProviderId, provider.provider) ? 'cloud_price_unavailable'
    : reserved >= micros(dailyBudgetUsd) ? 'cloud_budget_used'
    : 'cloud_budget_active';
  return { dailyBudgetUsd, status };
}
