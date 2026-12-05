import { PDFiumLibrary } from '@hyzyla/pdfium';
import sharp from 'sharp';
import { PdfReturnError, type PaperRaster } from './pdf-return-extractor-contract.ts';

const maxInputPixels = 28_000_000;
export const pdfRasterScale = 2.5;
export const maxRasterSide = 4600;
let pdfium: ReturnType<typeof PDFiumLibrary.init> | undefined;

export async function* rasterPdf(bytes: Uint8Array, signal?: AbortSignal, pageIndex?: number,
  limits = { pages: 16, scale: pdfRasterScale, maxSide: maxRasterSide },
): AsyncGenerator<PaperRaster> {
  const library = await (pdfium ??= PDFiumLibrary.init());
  const document = await library.loadDocument(bytes);
  try {
    const pages = document.getPageCount();
    if (pages < 1 || pages > limits.pages || (pageIndex !== undefined && (pageIndex < 0 || pageIndex >= pages)))
      throw new PdfReturnError('PDF 回收页数无效。');
    for (let index = pageIndex ?? 0; index < (pageIndex === undefined ? pages : pageIndex + 1); index++) {
      signal?.throwIfAborted();
      const page = document.getPage(index);
      try {
        const { originalWidth, originalHeight } = page.getOriginalSize();
        if (![originalWidth, originalHeight].every(n => Number.isFinite(n) && n >= 20 && n <= 5000))
          throw new PdfReturnError('PDF 回收页尺寸无效。');
        const scale = Math.min(limits.scale, limits.maxSide / Math.max(originalWidth, originalHeight));
        const image = await page.render({ scale });
        if (image.data.length !== image.width * image.height * 4)
          throw new PdfReturnError('无法渲染 PDF 回收页。');
        yield { width: image.width, height: image.height, data: image.data };
      } finally {
        page.close();
      }
    }
  } finally {
    document.destroy();
  }
}

export async function rasterPhoto(bytes: Buffer): Promise<PaperRaster> {
  const { data, info } = await sharp(bytes, { limitInputPixels: maxInputPixels })
    .timeout({ seconds: 8 }).autoOrient().resize({ width: maxRasterSide, height: maxRasterSide, fit: 'inside', withoutEnlargement: true })
    .flatten({ background: '#fff' }).toColourspace('srgb').ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { width: info.width, height: info.height, data };
}

export function pdfRasterPng(raster: PaperRaster, maxSide?: number) {
  const png = sharp(raster.data, { raw: { width: raster.width, height: raster.height, channels: 4 } });
  if (maxSide !== undefined) png.resize({ width: maxSide, height: maxSide, fit: 'inside', withoutEnlargement: true });
  return png.png().toBuffer();
}
