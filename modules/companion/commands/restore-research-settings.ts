import { defineCommand, factId, type FactWrite } from '@mangekyo/kernel';
import { researchPurpose, researchSettings, researchSettingsType, restoreResearchSettingsCommand } from '../views/research.ts';

export default defineCommand({
  type: restoreResearchSettingsCommand,
  destructive: false,
  schema: { parse: input => {
    const row = input as Record<string, unknown>;
    return { id: factId(String(row.id)), data: researchSettings({ ...(row.data as object), enabled: true }) };
  } },
  write: (_ctx, { id, data }): readonly FactWrite[] => [{
    kind: 'create', id, factType: researchSettingsType, purpose: [researchPurpose], recreateIfRetracted: true, data,
  }],
});
