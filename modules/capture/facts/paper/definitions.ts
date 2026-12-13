import { assertUnique, captureInt as integer, captureObject as object, captureRef, compact, opt, sha256 } from '../../views/parse.ts';
import { anchoredPdfVersion, type pageLayoutManifest } from '../../views/anchored-pdf.ts';
import { storedCleanPdf } from '../../views/anchored-pdf-archive.ts';
import type { PaperIssuance } from '../../views/paper.ts';

export function printLayout(input: unknown) {
  const { lines, columns, pdf } = object(input);
  if (pdf !== undefined && pdf !== anchoredPdfVersion) throw new Error('纸卷 PDF 版式无效。');
  return compact({
    lines: integer(lines, 10, 120, '每页行数'),
    columns: integer(columns, 16, 240, '每行字符数'),
    pdf: pdf === anchoredPdfVersion ? pdf : undefined,
  });
}

export const correctedEdition = 'layered-print-crops-v1';
export const anchoredEdition = 'anchored-print-content-v1';
export type StoredIssuance = PaperIssuance & {
  readonly edition?: typeof correctedEdition | typeof anchoredEdition;
  readonly classroomPrintHash?: string;
  readonly pdfSnapshot?: Awaited<ReturnType<typeof pageLayoutManifest>>;
  readonly cleanPdf?: ReturnType<typeof storedCleanPdf>;
};

export function storedPaperDefinition(input: unknown, data: PaperIssuance): StoredIssuance {
  const { edition, pdfSnapshot, cleanPdf, classroomPrintHash } = object(input);
  const validEdition: StoredIssuance['edition'] = edition === correctedEdition && data.extraction ? correctedEdition
    : edition === anchoredEdition && data.layout.pdf ? anchoredEdition : undefined;
  if (edition !== undefined && !validEdition) throw new Error('发卷版记无效。');
  if (classroomPrintHash !== undefined && validEdition !== anchoredEdition) throw new Error('课堂打印版记无效。');
  const snapshot = opt(pdfSnapshot, object);
  if (data.layout.pdf && (!snapshot || snapshot.version !== anchoredPdfVersion || !Array.isArray(snapshot.pages))) {
    throw new Error('PDF 卷面缺少冻结底页。');
  }
  if (cleanPdf !== undefined && !data.layout.pdf) throw new Error('只有锚定版可冻结干净 PDF。');
  return compact({
    ...data,
    edition: validEdition, classroomPrintHash: opt(classroomPrintHash, value => sha256(value)),
    pdfSnapshot: snapshot as (StoredIssuance['pdfSnapshot'] & object) | undefined, cleanPdf: opt(cleanPdf, storedCleanPdf),
  });
}

function paperPage(input: unknown) {
  const { number, source, original, hash } = object(input);
  return {
    number: integer(number, 1, 1_000_000, '回收页码'), source: captureRef(source),
    original: integer(original, 0, 1_000_000, '回收图片位置'), hash: sha256(hash),
  };
}

export function paperPages(pages: unknown) {
  if (!Array.isArray(pages)) throw new Error('回收页无效。');
  const returned = pages.map(paperPage);
  assertUnique(returned, page => page.number, '回收页码或图片重复。');
  assertUnique(returned, page => page.hash, '回收页码或图片重复。');
  return returned;
}
