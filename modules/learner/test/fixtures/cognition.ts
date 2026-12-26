import { afterAll, vi } from 'vitest';
import type { BusWitness, CanonicalEvidenceSliceV2 } from '@mangekyo/kernel';
import { createPythonDeriverHost } from '../../../../executors/python-deriver/host.ts';
import { defaultRetentionMethod, readPythonRetentionMethod } from '../../views/retention.ts';
import type { CognitionHardGateResult } from '../../views/shadow-calibration-pk.ts';

export const reopenExcept = (denied?: string) =>
  vi.fn(async (refs: readonly BusWitness[]) => refs.filter(ref => ref.id !== denied));

export const failedEvaluator = (denied?: string, reason = 'timeout') => ({
  methodVersion: defaultRetentionMethod, reopen: reopenExcept(denied),
  evaluate: vi.fn(async (_slice: CanonicalEvidenceSliceV2) => ({ kind: 'failed' as const, reason })),
});

export function cognitionWorker(priorBundle?: 'builtin') {
  const host = createPythonDeriverHost();
  afterAll(() => host.close());
  const methodVersion = defaultRetentionMethod;
  const { deriver } = readPythonRetentionMethod(methodVersion)!;
  const evaluate = async (slice: unknown) => {
    const result = await host.derive(deriver, slice, priorBundle && { priorBundle });
    if (result.kind !== 'ok' || result.outcome.kind !== 'value') throw new Error(JSON.stringify(result));
    return result.outcome.value as CognitionHardGateResult;
  };
  return { host, methodVersion, evaluate };
}

export const edge = <T extends 'prereq_of' | 'encompasses' | 'confuses_with' | 'subskill_of'>(
  from_kc_id: string, to_kc_id: string, kind: T, id: string,
) => ({ from_kc_id, to_kc_id, kind, weight: 0.8, verified: true, ref: { id, rev: 1 } });
