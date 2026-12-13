import type { BusWitness } from '@mangekyo/kernel';
import { busWitnessKey } from '@mangekyo/module-learner/views/memory-evidence';
import { defaultRetentionMethod, readPythonRetentionMethod, type CognitionOutput } from '@mangekyo/module-learner/views/retention';
import type { TextbookMasteryEvaluator } from '@mangekyo/module-learner/views/textbook-mastery';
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
    async evaluate(slice, refs) {
      if (!method || !await allCurrent(refs)) return null;
      const result = await python.derive(method.deriver, slice);
      if (result.kind !== 'ok' || result.outcome.kind !== 'value') return null;
      // 两处投影都会逐概念重开见证，教材还要求整批计算依据在返回时仍可读。
      if (surface === 'textbook' && !await allCurrent(refs)) return null;
      return result.outcome.value as CognitionOutput;
    },
  };
}
