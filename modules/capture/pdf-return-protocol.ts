import { anchoredPdfVersion, decodePdfMarker, pdfPageMarks } from './anchored-pdf.ts';
import { pdfSlotPixels, subtractPaperSlot } from './template-subtraction.ts';

export const anchoredPdfLayout = { pdf: anchoredPdfVersion, lines: 20, columns: 72 };
export const pdfReturnProtocol = { decode: decodePdfMarker, marks: pdfPageMarks, pixels: pdfSlotPixels, subtract: subtractPaperSlot };
