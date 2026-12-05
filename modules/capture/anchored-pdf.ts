import { factId } from '@mangekyo/kernel';
import { paperInteger, paperMarker } from './paper-anchor.ts';
import type { PaperBox } from './paper-process.ts';
import { captureObject, sha256 } from './parse.ts';

export const anchoredPdfVersion = 'anchored-pdf-v1';
export const anchoredPdfMaxPages = 16;
export const markerInset = 10;
export const markerSize = 64;
const pageWidth = 595;
const margin = 42;
const fontSize = 11;
const lineHeight = 16;

export class AnchoredPdfError extends Error {}

export type PdfDiagram = {
  readonly lines: readonly (readonly [number, number, number, number])[];
  readonly labels: readonly { readonly x: number; readonly y: number; readonly text: string }[];
};
export type PdfSlotSpec = { readonly slotId: string; readonly label?: string; readonly diagram?: PdfDiagram };
export type PdfCropRef = {
  readonly question: { readonly id: string; readonly rev: number };
  readonly blockId: string;
  readonly materialId?: string;
};
export type PdfContent =
  | { readonly kind: 'text' | 'formula'; readonly text: string }
  | { readonly kind: 'table'; readonly rows: readonly (readonly string[])[] }
  | { readonly kind: 'image'; readonly alt: string; readonly crop: PdfCropRef }
  | { readonly kind: 'drawing'; readonly drawing: PdfDiagram };
export type PdfPrintPiece = {
  readonly blockId: string;
  readonly itemId: string | null;
  readonly text: string;
  readonly pdfSlots?: readonly PdfSlotSpec[];
  readonly pdfContent?: readonly PdfContent[];
  readonly pdfMaterials?: readonly (PdfPrintPiece & { readonly itemId: null })[];
  readonly continuation?: string;
};
type PrintPage = { readonly number: number; readonly pieces: readonly PdfPrintPiece[] };
type PrintText = { readonly x: number; readonly y: number; readonly text: string; readonly size: number; readonly width?: number };
export type PdfSlot = {
  readonly itemId: string;
  readonly slotId: string;
  readonly number: string;
  readonly index: number;
  readonly page: number;
  readonly bbox: PaperBox;
} & ({ readonly slotKind: 'answer' } | { readonly slotKind: 'diagram_overlay'; readonly diagram: PdfDiagram });
type PdfPageLayout = {
  readonly page: number;
  readonly width: number;
  readonly height: number;
  readonly text: readonly PrintText[];
  readonly slots: readonly PdfSlot[];
  readonly rules?: readonly PaperBox[];
  readonly images?: readonly { readonly bbox: PaperBox; readonly crop: PdfCropRef }[];
  readonly drawings?: readonly { readonly bbox: PaperBox; readonly drawing: PdfDiagram }[];
};
export type PageLayoutManifest = {
  readonly version: typeof anchoredPdfVersion;
  readonly issuanceId: string;
  readonly paperRev: number;
  readonly pages: readonly PdfPageLayout[];
  readonly layoutHash: string;
};
export type AnchoredExamPdf = {
  readonly bytes: Uint8Array;
  readonly pageLayoutManifest: PageLayoutManifest;
  readonly attemptId: string;
};
export type PdfAnchor = ReturnType<typeof paperMarker> & {
  readonly attemptId: ReturnType<typeof factId>;
  readonly paperRev: number;
  readonly layoutHash: string;
};

export function encodePdfMarker(anchor: PdfAnchor, corner: number) {
  return ['MK1', anchor.issuanceId, anchor.attemptId, anchor.paperRev, anchor.page, anchor.layoutHash, corner].join('.');
}

export function decodePdfMarker(value: string) {
  const [version, issuanceId, attemptId, rev, page, layoutHash, corner, ...rest] = value.split('.');
  if (version !== 'MK1' || rest.length || !/^[1-9]\d*$/.test(rev ?? '') ||
      !/^[1-9]\d*$/.test(page ?? '') || !/^[0-3]$/.test(corner ?? '') || !attemptId)
    throw new AnchoredPdfError('无法识别纸卷定位标记。');
  return {
    anchor: { ...paperMarker({ issuanceId, page: Number(page) }), attemptId: factId(attemptId),
      paperRev: paperInteger(Number(rev), 1, Number.MAX_SAFE_INTEGER, '卷面版本'), layoutHash: sha256(layoutHash?.toLowerCase()) },
    corner: Number(corner),
  };
}

export function markerOrigins({ width, height }: Pick<PdfPageLayout, 'width' | 'height'>) {
  const start = markerInset;
  const right = width - markerInset - markerSize;
  const bottom = height - markerInset - markerSize;
  return [[start, start], [right, start], [right, bottom], [start, bottom]] as const;
}

export function pdfPageMarks(manifest: Pick<PageLayoutManifest, 'issuanceId' | 'paperRev' | 'layoutHash'>, attemptId: string,
  sheet: Pick<PdfPageLayout, 'page' | 'width' | 'height'>) {
  const { issuanceId, paperRev, layoutHash } = manifest;
  const anchor = { ...paperMarker({ issuanceId, page: sheet.page }), attemptId: factId(attemptId), paperRev, layoutHash };
  return markerOrigins(sheet).map(([x, y], corner) => ({ x, y, size: markerSize, text: encodePdfMarker(anchor, corner) }));
}

function wrapped(text: string, width: number, size: number) {
  const rows: string[] = [];
  let row = '', used = 0;
  for (const char of text.replace(/\r/g, '')) {
    const units = /[ -~]/.test(char) ? 0.62 : 1;
    if (char === '\n' || (row && used + units > width / size)) {
      rows.push(row);
      row = '';
      used = 0;
    }
    if (char === '\n') continue;
    row += char;
    used += units;
  }
  if (row) rows.push(row);
  return rows;
}

function placePage(sheet: PrintPage, title: string, indices: Map<string, number>): PdfPageLayout {
  const page = sheet.number;
  const material: PdfContent[] = [];
  const continuations: string[] = [];
  const questions = new Map<string, { chunks: string[]; content: PdfContent[]; slots: readonly PdfSlotSpec[] }>();
  for (const piece of sheet.pieces) {
    if (piece.itemId === null) {
      if (piece.continuation) continuations.push(piece.continuation);
      else material.push(...(piece.pdfContent ?? [{ kind: 'text', text: piece.text }]));
      continue;
    }
    const question = questions.get(piece.itemId) ?? { chunks: [], content: [], slots: piece.pdfSlots ?? [] };
    question.chunks.push(piece.text);
    question.content.push(...(piece.pdfContent ?? []));
    questions.set(piece.itemId, question);
    if (!indices.has(piece.itemId)) indices.set(piece.itemId, indices.size + 1);
  }
  const text: PrintText[] = [];
  const slots: PdfSlot[] = [];
  const rules: PaperBox[] = [];
  const images: NonNullable<PdfPageLayout['images']>[number][] = [];
  const drawings: NonNullable<PdfPageLayout['drawings']>[number][] = [];
  const compound = material.length > 0 && questions.size > 0;
  const x = compound ? 310 : margin;
  const width = pageWidth - x - margin;
  const addText = (value: string, left: number, top: number, span: number, size = fontSize) => {
    const rows = wrapped(value, span, size);
    rows.forEach((line, i) => text.push({ x: left, y: top + i * lineHeight, text: line, size, width: span }));
    return top + rows.length * lineHeight;
  };
  const addTable = (rows: readonly (readonly string[])[], left: number, top: number, span: number) => {
    const columns = Math.max(1, ...rows.map(row => row.length));
    const cellWidth = span / columns;
    const padding = Math.min(cellWidth / 4, 3);
    let y = top;
    for (const row of rows) {
      const bottom = Math.max(y + lineHeight, ...row.map((value, i) =>
        addText(value, left + i * cellWidth + padding, y + 3, cellWidth - 2 * padding, 9))) + 3;
      for (let i = 0; i < columns; i++) rules.push([left + i * cellWidth, y, left + (i + 1) * cellWidth, bottom]);
      y = bottom;
    }
    return y + 6;
  };
  const addContent = (blocks: readonly PdfContent[], left: number, top: number, span: number) => {
    let y = top;
    for (const block of blocks) {
      switch (block.kind) {
        case 'text':
          y = addText(block.text, left, y, span);
          break;
        case 'formula':
          y = addText(block.text, left + 8, y + 2, span - 8) + 4;
          break;
        case 'table':
          y = addTable(block.rows, left, y, span);
          break;
        case 'image': {
          const height = Math.min(144, span * 0.6);
          images.push({ bbox: [left, y, left + span, y + height], crop: block.crop });
          y = addText(block.alt, left, y + height + 4, span, 9);
          break;
        }
        case 'drawing': {
          const height = Math.min(144, span * 0.6);
          drawings.push({ bbox: [left, y, left + span, y + height], drawing: block.drawing });
          y += height + 4;
          break;
        }
      }
    }
    return y;
  };
  const headingEnd = addText(title, 76, 33, pageWidth - 152, 14);
  const joinRows = (lines: readonly string[]) => lines.map(line => line.endsWith('\n') ? line : `${line}\n`).join('').trim();
  const start = addText(continuations.join('\n'), margin, Math.max(88, headingEnd + 8), pageWidth - 2 * margin, 10);
  const materialEnd = addContent(material, margin, start, compound ? 242 : width);
  let y = compound ? start : materialEnd;
  for (const [itemId, question] of questions) {
    const index = indices.get(itemId);
    if (index === undefined) throw new AnchoredPdfError('纸卷题位无效。');
    const prompt = joinRows(question.chunks);
    const part = /^\s*[（(](\d{1,2})[)）]/.exec(prompt)?.[1];
    y = addContent(question.content, x, addText(part ? prompt : `${index}. ${prompt}`, x, y, width), width) + 6;
    const specs: readonly PdfSlotSpec[] = question.slots.length ? question.slots : [{ slotId: 'answer' }];
    for (const spec of specs) {
      const number = spec.label ? `${index}${spec.label}` : part ? `(${part})` : String(index);
      if (spec.label) y = addText(spec.label, x, y, width);
      const height = spec.diagram ? 132 : 76;
      const bbox: PaperBox = [x, y, x + width, y + height];
      const base = { itemId, slotId: spec.slotId, number, index, page, bbox };
      slots.push(spec.diagram ? { ...base, slotKind: 'diagram_overlay', diagram: spec.diagram } : { ...base, slotKind: 'answer' });
      y += height + 13;
    }
  }
  const scratch = Math.max(y, materialEnd) + 12;
  const height = Math.max(842, scratch + 115);
  if (height > 2400) throw new AnchoredPdfError('这一页内容过多，请减小纸卷每页行数后重新发行。');
  addText('草稿区', margin, scratch, width, 10);
  addText(String(page), pageWidth / 2 - 6, height - 37, 40, 10);
  return { page, width: pageWidth, height, text, slots, ...(rules.length ? { rules } : {}),
    ...(images.length ? { images } : {}), ...(drawings.length ? { drawings } : {}) };
}

/** Keep a reading passage next to the first questions that consume it. */
export function anchoredPdfPages(pieces: readonly PdfPrintPiece[]) {
  const pages: PrintPage[] = [];
  let contents: PdfPrintPiece[] = [];
  let slots = 0;
  const materialPages = new Map<string, { readonly page: number; readonly number: number }>();
  let onPage = new Set<string>();
  const flush = () => {
    if (contents.length) pages.push({ number: pages.length + 1, pieces: contents });
    contents = [];
    slots = 0;
    onPage = new Set();
  };
  for (const piece of pieces) {
    const count = piece.itemId === null ? 0 : Math.max(1, piece.pdfSlots?.length ?? 0);
    const materials = piece.pdfMaterials ?? [];
    if (slots && (piece.itemId === null || slots + count > 5 || materials.some(material => !materialPages.has(material.blockId)))) flush();
    for (const material of materials) {
      if (onPage.has(material.blockId)) continue;
      onPage.add(material.blockId);
      const original = materialPages.get(material.blockId);
      const number = original?.number ?? materialPages.size + 1;
      if (original) {
        const continuation = `材料 ${number} 见第 ${original.page} 页`;
        contents.push({ blockId: material.blockId, itemId: null, text: continuation, continuation });
      } else {
        materialPages.set(material.blockId, { page: pages.length + 1, number });
        contents.push({ ...material, pdfContent: [
          { kind: 'text', text: `材料 ${number}` }, ...(material.pdfContent ?? [{ kind: 'text', text: material.text }]),
        ] });
      }
    }
    contents.push(piece);
    slots += count;
  }
  flush();
  return pages;
}

export function anchoredClassroomPieces(value: unknown) {
  const { topic, steps } = captureObject(value);
  if (typeof topic !== 'string' || !Array.isArray(steps)) throw new AnchoredPdfError('没有可导出的课堂讲义。');
  const pieces = steps.map(captureObject).filter(step => step.status === 'active' || step.status === 'presented').map(step => {
    if (typeof step.id !== 'string' || typeof step.title !== 'string') throw new AnchoredPdfError('课堂步骤无效。');
    return { itemId: step.id, blockId: step.id, text: step.title };
  });
  if (!pieces.length) throw new AnchoredPdfError('没有可导出的已学步骤。');
  return { title: topic, pieces };
}

export async function pageLayoutManifest(input: {
  readonly issuanceId: string;
  readonly paperRev: number;
  readonly title: string;
  readonly pages: readonly PrintPage[];
}): Promise<PageLayoutManifest> {
  if (input.pages.length === 0 || input.pages.length > anchoredPdfMaxPages)
    throw new AnchoredPdfError('PDF 卷面页数超出支持范围。');
  const indices = new Map<string, number>();
  const body = { version: anchoredPdfVersion, issuanceId: input.issuanceId, paperRev: input.paperRev,
    pages: input.pages.map(page => placePage(page, input.title, indices)) } as const;
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(body)));
  return { ...body, layoutHash: Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('') };
}

/** Project learner-visible workbook response slots. Diagram coordinates are normalized to the slot. */
export function anchoredWorkbookSlots(item: Record<string, unknown> | undefined, interaction: unknown, diagramOverlay?: unknown): readonly PdfSlotSpec[] {
  const rows = Array.isArray(item?.slots) ? item.slots.map(captureObject) : [];
  const view = interaction === undefined ? undefined : captureObject(interaction);
  const authored = diagramOverlay === undefined ? undefined : captureObject(diagramOverlay);
  const diagram = authored ? readDiagram(authored) : view?.kind === 'diagram_overlay' ? readDiagram(view) : undefined;
  const target = (authored ?? view)?.slotId;
  const responseSlots = rows.length || !authored ? rows : [{ slotId: 'answer' }];
  const slots = responseSlots.flatMap((row, index): PdfSlotSpec[] => {
    if (typeof row.slotId !== 'string') return [];
    return [{ slotId: row.slotId, ...(rows.length > 1 ? { label: `(${index + 1})` } : {}),
      ...(diagram && (target === row.slotId || (target === undefined && index === 0)) ? { diagram } : {}) }];
  });
  if (authored && diagram && typeof target === 'string' && !slots.some(slot => slot.slotId === target))
    return [...slots, { slotId: target, diagram }].map((slot, index) => ({ ...slot, label: `(${index + 1})` }));
  return responseSlots.length ? slots : diagram ? [{ slotId: 'answer', diagram }] : [];
}

function readDiagram(view: Record<string, unknown>): PdfDiagram {
  const unit = (n: unknown): n is number => typeof n === 'number' && n >= 0 && n <= 1;
  const lines = Array.isArray(view.lines) ? view.lines.slice(0, 300).flatMap((line): PdfDiagram['lines'] => {
    if (!Array.isArray(line)) return [];
    const [x, y, endX, endY] = line;
    return unit(x) && unit(y) && unit(endX) && unit(endY) ? [[x, y, endX, endY]] : [];
  }) : [];
  const labels = Array.isArray(view.labels) ? view.labels.slice(0, 100).flatMap(input => {
    const { x, y, text } = captureObject(input);
    return unit(x) && unit(y) && typeof text === 'string' ? [{ x, y, text: text.slice(0, 60) }] : [];
  }) : [];
  return { lines, labels };
}
