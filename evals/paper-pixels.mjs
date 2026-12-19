import { createRequire } from 'node:module';
import { confirmPaperLosses } from '../executors/document-extraction/paper-ink.ts';
import { paperImageIsBlurry } from '../executors/document-extraction/paper-extraction.ts';

const sharp = createRequire(new URL('../executors/document-extraction/package.json', import.meta.url))('sharp');
const size = { width: 640, height: 480 };
const bbox = [300, 224, 340, 256];

// Exposure acts on paper and pen alike. Render a sparse −2 or a full page of the same glyphs.
async function render({ paper, pen, shade, noise, dense, sigma, motion }) {
  const { width, height } = size;
  const data = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const u = (dense ? x % 64 : x - bbox[0]) - 8;
    const v = (dense ? y % 40 : y - bbox[1]) - 8;
    const bar = u >= 0 && u < 8 && v >= 6 && v < 8;
    const two = u >= 12 && u < 22 && v >= 0 && v < 16 &&
      (v % 7 < 2 || (v < 7 ? u >= 20 : u < 14));
    const light = shade ? (0.48 + y / height / 2) * (Math.abs(x - 316) < 3 ? 0.6 : 1) : 1;
    for (let c = 0; c < 3; c++) {
      data[(y * width + x) * 3 + c] = Math.round(paper[c] * light * (pen && (bar || two) ? pen[c] : 1));
    }
    if (noise && x % 8 === 0 && y % 8 === 0) data.set([242, 25, 22], (y * width + x) * 3);
  }
  const image = sharp(data, { raw: { ...size, channels: 3 } });
  if (sigma) image.blur(sigma);
  if (motion) image.convolve({
    width: motion, height: 3, kernel: [...Array(motion).fill(0), ...Array(motion).fill(1), ...Array(motion).fill(0)],
  });
  return image.png().toBuffer();
}

export async function paperPixelMetrics(rows) {
  let tp = 0, fp = 0, positives = 0, negatives = 0, focus = 0, correct = 0;
  for (const row of rows) {
    const bytes = await render(row);
    if (typeof row.red === 'boolean') {
      const [item] = await confirmPaperLosses(bytes, [{ index: 1, observedLoss: { points: 2, bbox } }]);
      if (row.red) positives++;
      else negatives++;
      if (item.observedLoss) {
        if (row.red) tp++;
        else fp++;
      }
    }
    if (typeof row.blurry === 'boolean') {
      focus++;
      if (await paperImageIsBlurry(bytes, size) === row.blurry) correct++;
    }
  }
  return {
    'paperPixels.tp': tp,
    'paperPixels.fp': fp,
    'paperPixels.fn': positives - tp,
    'paperPixels.tn': negatives - fp,
    'paperPixels.focusCorrect': correct,
    'paperPixels.focusTotal': focus,
    'paperPixels.f1': 2 * tp / (positives + tp + fp),
    'paperPixels.falsePositiveRate': fp / negatives,
    'paperPixels.focusAccuracy': correct / focus,
  };
}
