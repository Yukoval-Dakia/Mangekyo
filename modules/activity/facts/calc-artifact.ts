import { defineFact, isJson } from '@mangekyo/kernel';
import { calcArtifactFactType, calcHandlePattern, calcMediaKinds } from '@mangekyo/module-content/views/calc-artifact-binding';
import { isPlainObject } from '../views/validation.ts';

function parse(value: unknown) {
  if (!isPlainObject(value) || !isJson(value) || value.kind !== 'calc_artifact' ||
      typeof value.turnId !== 'string' || !value.turnId || typeof value.name !== 'string' ||
      typeof value.handle !== 'string' || !calcHandlePattern.test(value.handle) ||
      !calcMediaKinds.some(kind => kind === value.mediaKind) || typeof value.content !== 'string' ||
      typeof value.previewSummary !== 'string') throw new Error('验算产物格式无效。');
  const media = value.mediaKind === 'png_plot' ? 'image/png' : value.mediaKind === 'svg_plot' ? 'image/svg+xml' : 'application/json';
  if (value.mediaType !== media || (value.table !== undefined && !Array.isArray(value.table)))
    throw new Error('验算产物类型不匹配。');
  return value;
}

export default defineFact({ type: calcArtifactFactType, schema: { parse } });
