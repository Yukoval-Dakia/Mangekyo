import type { ModelCompetitionOutputV1 } from '@mangekyo/kernel';

export const modelCompetitionType = 'learner.modelCompetition';
export const modelCompetitionDeriver = 'learner/model-competition@1';

export type ModelCompetitionKeyInput = { readonly conceptId: string };
export type ModelCompetitionValue = ModelCompetitionOutputV1;

const validSprtStates = new Set(['unsupported', 'plausible', 'dominant']);
const validRelapseStates = new Set(['unknown', 'suppressed_low_load', 'inhibited_under_load']);

export function isModelCompetitionOutput(value: unknown): value is ModelCompetitionOutputV1 {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  if (v.state !== 'observed' && v.state !== 'unknown') return false;
  if (!Array.isArray(v.competing_models) || !Array.isArray(v.evidence_refs)) return false;
  if (typeof v.camouflage_zone !== 'boolean' || typeof v.low_load_passes !== 'number' || typeof v.high_load_passes !== 'number') return false;
  if (typeof v.relapse_state !== 'string' || !validRelapseStates.has(v.relapse_state)) return false;
  return v.competing_models.every(m =>
    m && typeof m === 'object' && typeof (m as Record<string, unknown>).model_id === 'string' &&
    validSprtStates.has(String((m as Record<string, unknown>).sprt_state)),
  );
}
