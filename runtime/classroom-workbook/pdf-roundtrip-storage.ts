import { canonicalJsonString } from '../../kernel/src/commands/canonical.ts';
import { assertUnburned } from '../../kernel/src/lifecycle.ts';
import { commandId, factId, readAvailable, type Db, type ReadContext, type ReadTransaction } from '../../kernel/src/host-api.ts';
import type { ExtractedPdfPage } from '../../executors/document-extraction/pdf-return-extractor.ts';
import { paperReturnCaptureInput, type collectPaperInput, type paperCollectionReceipt } from '../../modules/capture/paper.ts';
import { captureSourceCommand, captureSourceType, sourceEnvelope } from '../../modules/capture/source.ts';
import type { PaperProcessPage } from '../../modules/capture/paper-process.ts';
import type { StrokeTrace } from '../../modules/capture/anchored-pdf-strokes.ts';
import { captureRef } from '../../modules/capture/parse.ts';
import { RequestError } from '../host-core/endpoint-kit.ts';
import { stableId } from '../host-core/identity.ts';
import { digest, openIntakeObjects } from '../host-core/intake-objects.ts';
import type { PaperStudioCommand, openCapturePapers } from './capture-papers.ts';

export type PdfPageCommit = {
  readonly assignment: Pick<ReturnType<typeof collectPaperInput>, 'issuanceId' | 'marker'> & { readonly page: number; readonly original: 0 };
  readonly source: ReturnType<typeof factId>;
  readonly original: { readonly name: string; readonly mediaType: 'image/png'; readonly size: number; readonly sha256: string };
  readonly title: string;
  readonly process: PaperProcessPage;
  readonly pdfReturn: NonNullable<ReturnType<typeof sourceEnvelope>['pdfReturn']>;
  readonly install: () => Promise<void>;
};
type CommitContext = {
  readonly tx: ReadTransaction;
  readonly read: ReadContext;
  readonly command: PaperStudioCommand;
  readonly watermark: string;
  readonly collect: (input: ReturnType<typeof collectPaperInput>) => Promise<{ readonly receipt: ReturnType<typeof paperCollectionReceipt> }>;
};

export async function commitPdfPaperPage(page: PdfPageCommit, ctx: CommitContext) {
  const { source: id, assignment, original, pdfReturn } = page;
  const command = commandId(stableId('anchored-pdf-return', id));
  await assertUnburned(ctx.tx, 'fact', [id]);
  await assertUnburned(ctx.tx, 'command', [command]);
  const source = captureRef({ id, rev: 1 });
  const prior = await readAvailable(() => ctx.read.fact(id, { mode: 'pinned', rev: source.rev }));
  if (prior) {
    const data = prior.type === captureSourceType ? sourceEnvelope(prior.value) : undefined;
    if (data?.originals[0]?.sha256 !== original.sha256 || data.pdfReturn?.warped !== pdfReturn.warped ||
        (pdfReturn.strokeTrace !== undefined &&
          canonicalJsonString(data.pdfReturn.strokeTrace ?? null) !== canonicalJsonString(pdfReturn.strokeTrace)))
      throw new RequestError(409, '这页已回收，请核对原来的回执。');
  } else {
    const input = paperReturnCaptureInput(id, assignment, original, page.title, new Date().toISOString(), 'learning', page.process);
    await ctx.command(captureSourceCommand, { ...input, envelope: { ...input.envelope, pdfReturn } }, command, ctx.watermark);
    await page.install();
  }
  const { receipt } = await ctx.collect({ ...assignment, source });
  return { ...receipt, source, created: !prior };
}

export function preparePdfPage(page: ExtractedPdfPage, title: string, trace: StrokeTrace | undefined) {
  const { anchor: { issuanceId: issued, attemptId, page: pageNo }, original: bytes, warped } = page;
  const issuanceId = factId(issued);
  const source = factId(stableId('anchored-pdf-page', issuanceId, attemptId, String(pageNo)));
  const original = { name: `page-${pageNo}.png`, mediaType: 'image/png' as const, size: bytes.length, sha256: digest(bytes) };
  const assignment = { issuanceId, page: pageNo, original: 0 as const, marker: { issuanceId, page: pageNo } };
  const strokePage = trace?.pages.find(entry => entry.page === pageNo);
  const pdfReturn = { warped, ...(strokePage ? { strokeTrace: { version: 1 as const, pages: [strokePage] } } : {}) };
  return { source, assignment, original, title, bytes, pdfReturn };
}

type StagedPage = Omit<PdfPageCommit, 'install'> & { readonly bytes: Buffer };
export function storePdfPages(db: Db, papers: Pick<ReturnType<typeof openCapturePapers>, 'pdfCommit'>,
  pages: readonly StagedPage[], watermark: string) {
  const objects = openIntakeObjects(db);
  function stage(index: number, ready: readonly PdfPageCommit[]): ReturnType<typeof papers.pdfCommit> {
    const page = pages[index];
    if (!page) return papers.pdfCommit(ready, watermark);
    return objects.withOriginal(page.source, page.bytes, page.original, (_, install) =>
      stage(index + 1, [...ready, { ...page, install }]));
  }
  return stage(0, []);
}
