import { expect, it } from 'vitest';
import { alignBlindDropRegion } from './views/blind-drop-alignment.ts';
import { bindBlindDropDiagramCrops, parseBlindDropOcr } from './views/blind-drop.ts';

it('maps an inset region using all four perspective-skewed markers', () => {
  const corners = [[100, 100], [900, 100], [700, 900], [300, 900]];
  expect(alignBlindDropRegion(corners, [250, 250, 750, 750])).toEqual([340, 420, 660, 786]);
  expect(alignBlindDropRegion([corners[0], corners[2], corners[1], corners[3]], [250, 250, 750, 750])).toBeUndefined();
});

it('uses aligned scratch areas on a rotated sheet and binds the crop to server source identity', () => {
  const recognized = parseBlindDropOcr({
    alignmentCorners: [[900, 100], [900, 900], [100, 900], [100, 100]],
    questions: [{ stem: '草稿区 1', questionType: 'other', scratchBox: [0, 0, 250, 500],
      diagramCropRef: { sha256: 'model-cannot-provide-a-reference' } }],
  });
  const source = { sha256: 'a'.repeat(64), page: 2 };
  expect(bindBlindDropDiagramCrops(recognized, source, 6).questions[0]?.diagramCropRef)
    .toEqual({ ...source, bbox: [100, 100, 300, 500] });
});
