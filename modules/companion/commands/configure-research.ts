import { defineCommand, factId, type FactWrite } from '@mangekyo/kernel';
import { configureResearch, researchEnabled, researchPace, researchPurpose, researchRetentionDays, researchRevision,
  researchSettings, researchSettingsType } from '../views/research.ts';

export default defineCommand({
  type: configureResearch,
  destructive: true,
  schema: { parse(value: unknown) {
    const input = value as Record<string, unknown>;
    return { id: factId(String(input.id)), revision: researchRevision(input.revision, 0),
      enabled: researchEnabled(input.enabled),
      pace: input.pace === undefined ? undefined : researchPace(input.pace),
      retentionDays: input.retentionDays === undefined ? undefined : researchRetentionDays(input.retentionDays),
      jitPrep: input.jitPrep === undefined ? undefined : researchEnabled(input.jitPrep) };
  } },
  async write(ctx, { id, revision, enabled, pace, retentionDays, jitPrep }): Promise<readonly FactWrite[]> {
    if (revision === 0) {
      return [{ kind: 'create', id, factType: researchSettingsType, purpose: [researchPurpose],
        recreateIfRetracted: true,
        data: { enabled, coordinatorRef: crypto.randomUUID(),
          ...(pace !== undefined && { pace }),
          ...(retentionDays !== undefined && { retentionDays }),
          ...(jitPrep !== undefined && { jitPrep }) } }];
    }
    const fact = await ctx.read.fact(id, { mode: 'following' });
    const prior = researchSettings(fact.value);
    if (fact.ref.rev !== revision) throw new Error('Fact revision conflict');
    const next = { enabled, pace: pace ?? prior.pace, retentionDays: retentionDays ?? prior.retentionDays, jitPrep: jitPrep ?? prior.jitPrep };
    if (prior.enabled === next.enabled && prior.pace === next.pace && prior.retentionDays === next.retentionDays && prior.jitPrep === next.jitPrep) return [];
    return [{ kind: 'correct', id, expectedRev: revision, data: { ...next, coordinatorRef: prior.coordinatorRef } }];
  },
});
