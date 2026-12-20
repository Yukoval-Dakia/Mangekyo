import { defineCommand, factId, KernelCommandError, type FactWrite } from '@mangekyo/kernel';
import { configureResearch, researchDailyBudgetUsd, researchEnabled, researchPace, researchPurpose, researchRetentionDays, researchRevision,
  researchSettings, researchSettingsType } from '../views/research.ts';

export default defineCommand({
  type: configureResearch,
  destructive: true,
  schema: { parse(value: unknown) {
    const input = value as Record<string, unknown>;
    const dailyBudgetUsd = input.dailyBudgetUsd === undefined ? undefined : researchDailyBudgetUsd(input.dailyBudgetUsd);
    if (dailyBudgetUsd && input.confirmPaidResearch !== true) throw new Error('请确认允许后台整理使用付费模型。');
    return { id: factId(String(input.id)), revision: researchRevision(input.revision, 0),
      enabled: researchEnabled(input.enabled),
      pace: input.pace === undefined ? undefined : researchPace(input.pace),
      retentionDays: input.retentionDays === undefined ? undefined : researchRetentionDays(input.retentionDays),
      dailyBudgetUsd,
      jitPrep: input.jitPrep === undefined ? undefined : researchEnabled(input.jitPrep) };
  } },
  async write(ctx, { id, revision, enabled, pace, retentionDays, jitPrep, dailyBudgetUsd }): Promise<readonly FactWrite[]> {
    if (revision === 0) {
      return [{ kind: 'create', id, factType: researchSettingsType, purpose: [researchPurpose],
        recreateIfRetracted: true,
        data: { enabled, coordinatorRef: crypto.randomUUID(),
          ...(pace !== undefined && { pace }),
          ...(retentionDays !== undefined && { retentionDays }),
          ...(dailyBudgetUsd !== undefined && { dailyBudgetUsd }),
          ...(jitPrep !== undefined && { jitPrep }) } }];
    }
    const fact = await ctx.read.fact(id, { mode: 'following' });
    const prior = researchSettings(fact.value);
    if (fact.ref.rev !== revision) throw new KernelCommandError('revision_conflict', 'Fact revision conflict');
    const next = {
      ...prior, enabled, pace: pace ?? prior.pace, retentionDays: retentionDays ?? prior.retentionDays,
      jitPrep: jitPrep ?? prior.jitPrep, ...(dailyBudgetUsd !== undefined && { dailyBudgetUsd }),
    };
    if (prior.enabled === next.enabled && prior.pace === next.pace && prior.retentionDays === next.retentionDays &&
        prior.jitPrep === next.jitPrep && prior.dailyBudgetUsd === next.dailyBudgetUsd) return [];
    return [{ kind: 'correct', id, expectedRev: revision, data: next }];
  },
});
