import type { BusWitness } from '@mangekyo/kernel';
import { busWitnessKey } from '@mangekyo/module-learner/views/memory-evidence';
import { defaultRetentionMethod, readPythonRetentionMethod, type CognitionOutput } from '@mangekyo/module-learner/views/retention';
import type {
  TextbookMasteryEvaluation, TextbookMasteryEvaluator,
} from '@mangekyo/module-learner/views/textbook-mastery';
import type { PythonDeriverHost } from '@mangekyo/python-deriver';

export function masteryEvaluator(
  surface: 'textbook' | 'graph', python: Pick<PythonDeriverHost, 'derive'>, reopen: TextbookMasteryEvaluator['reopen'],
): TextbookMasteryEvaluator {
  const method = readPythonRetentionMethod(defaultRetentionMethod);
  const allCurrent = async (refs: readonly BusWitness[]) => {
    const current = new Set((await reopen(refs)).map(busWitnessKey));
    return refs.every(ref => current.has(busWitnessKey(ref)));
  };
  return {
    methodVersion: defaultRetentionMethod,
    reopen,
    async evaluate(slice, refs): Promise<TextbookMasteryEvaluation> {
      const revokedOrFailed = async (reason: string): Promise<TextbookMasteryEvaluation> => {
        try {
          if (!await allCurrent(refs)) return { kind: 'revoked' };
        } catch {
          return { kind: 'revoked' };
        }
        return { kind: 'failed', reason };
      };
      if (!method) return revokedOrFailed('retention method unavailable');
      if (!await allCurrent(refs)) return { kind: 'revoked' };
      let result;
      try {
        result = await python.derive(method.deriver, slice);
      } catch {
        return revokedOrFailed('python deriver invocation failed');
      }
      if (result.kind !== 'ok') return revokedOrFailed(result.reason);
      if (result.outcome.kind !== 'value') return revokedOrFailed(result.outcome.reason);
      // 两处投影都会逐概念重开见证，教材还要求整批计算依据在返回时仍可读。
      if (surface === 'textbook' && !await allCurrent(refs)) return { kind: 'revoked' };
      return { kind: 'value', output: result.outcome.value as CognitionOutput };
    },
  };
}
