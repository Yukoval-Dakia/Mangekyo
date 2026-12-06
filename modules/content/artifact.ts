import { factId, isJson } from '@mangekyo/kernel';
import { parseCalcArtifactBinding } from './calc-artifact-binding.ts';
import { compact, isPlainObject, opt } from './views/parse.ts';

export function artifactMount(input: unknown) {
  if (!isJson(input) || !isPlainObject(input) || typeof input.turnId !== 'string' || typeof input.sessionId !== 'string' ||
      !input.view || !input.manifest || (input.predictionPrompt !== null && typeof input.predictionPrompt !== 'string') ||
      (input.assessment !== undefined && (!isPlainObject(input.assessment) || !('release' in input.assessment) || !('qualification' in input.assessment) || !Array.isArray(input.assessment.runs)))) {
    throw new Error('作品版本或会话引用无效。');
  }
  const calcBindings = opt(input.calcBindings, raw => {
    if (!Array.isArray(raw)) throw new Error('验算工件绑定无效。');
    return Object.freeze(raw.map(parseCalcArtifactBinding));
  });
  return {
    sessionId: factId(input.sessionId), turnId: factId(input.turnId),
    view: input.view, manifest: input.manifest, predictionPrompt: input.predictionPrompt,
    ...compact({ assessment: input.assessment, calcBindings }),
  };
}
