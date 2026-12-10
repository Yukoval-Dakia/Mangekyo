import { createCommandReadContext, readAvailable, type ReadTransaction } from '@mangekyo/kernel';
import { ResearchBasisChanged, researchPurpose, researchSettings } from '@mangekyo/module-companion/views/research';
import { factId } from '@mangekyo/kernel';
import { researchSettingsId, stableId } from '../core/identity.ts';

export const settingsId = researchSettingsId;
export const retentionReviewPermissionId = (key: string) => factId(stableId('retention-review-permission', key));

export function researchReader(tx: ReadTransaction) {
  return createCommandReadContext(tx, researchPurpose);
}

export function initialResearchSettings() {
  const retention = process.env.MANGEKYO_RESEARCH_RETENTION_DAYS?.trim();
  return {
    retentionDays: retention && [0, 7, 30, 90].includes(Number(retention)) ? Number(retention) : 30,
    jitPrep: process.env.MANGEKYO_STUDIO_ENABLE_JIT !== '0',
  };
}

export async function whenAvailable<T>(read: () => Promise<T>): Promise<T | null> {
  return (await readAvailable(read).catch(error => (error instanceof ResearchBasisChanged ? undefined : Promise.reject(error)))) ?? null;
}

export function currentResearchSettings(tx: ReadTransaction) {
  return whenAvailable(async () => {
    const { ref, accessEpoch, value } = await researchReader(tx).fact(settingsId, { mode: 'following' });
    return { ...researchSettings(value, initialResearchSettings()), revision: ref.rev, accessEpoch };
  });
}
