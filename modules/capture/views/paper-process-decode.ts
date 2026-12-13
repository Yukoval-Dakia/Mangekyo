import { paperBox, paperRedLoss, paperPageItems, paperProcessQuestion, type PaperBox, type PaperProcessPage } from './paper-process.ts';
import { captureObject } from './parse.ts';

type Transform = (box: PaperBox) => PaperBox;
type PageTransform = { readonly width: number; readonly height: number; readonly toPixels: Transform };
const relativeBox = (value: unknown) => paperBox(value, 1000, 1000);

export const paperProcessDecoders = {
  pageItems(value: unknown, size: PageTransform) {
    try { return paperProcessDecoders.segment(value, size); }
    catch (error) {
      if (!(error instanceof Error)) throw error;
      return [];
    }
  },
  segment(value: unknown, size: PageTransform) {
    const { items } = captureObject(value);
    if (!Array.isArray(items)) throw new Error('视觉切题结果无效。');
    return paperPageItems(items.map(item => {
      const row = captureObject(item);
      const bbox = size.toPixels(relativeBox(row.bbox));
      const loss = row.result === 'incorrect' ? paperRedLoss(row.observedLoss, 1000, 1000) : undefined;
      const mark = loss && size.toPixels(loss.bbox);
      const inside = mark && mark[0] >= bbox[0] && mark[1] >= bbox[1] && mark[2] <= bbox[2] && mark[3] <= bbox[3];
      return { ...row, bbox, observedLoss: inside ? { ...loss, bbox: mark } : undefined };
    }), size);
  },
  question(value: unknown, page: Pick<PaperProcessPage, 'width' | 'height' | 'page' | 'sha256'>, crop: {
    readonly hasRedInk: boolean;
    readonly index: number; readonly number: string; readonly toPixels: Transform; readonly redOnlyAt: (box: PaperBox) => boolean;
  }) {
    const row = captureObject(value);
    if (!Array.isArray(row.steps) || row.steps.length > 24) throw new Error('视觉步骤结果无效。');
    const steps = row.steps.map(item => {
      const step = captureObject(item);
      const bbox = crop.toPixels(relativeBox(step.bbox));
      return {
        ...step, ink: crop.redOnlyAt(bbox) ? 'red' : step.ink,
        redCorrectionAlignment: crop.hasRedInk ? step.redCorrectionAlignment : undefined,
        evidenceCropRef: { page: page.page, sha256: page.sha256, bbox },
      };
    });
    return paperProcessQuestion({ ...row, index: crop.index, number: crop.number, steps }, { ...page, state: 'ready' });
  },
};
