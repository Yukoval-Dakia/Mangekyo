import { factId, type ReadContext } from '@mangekyo/kernel';
import { mayExtract } from './extraction.ts';
import { checkedPaperIssuance, defaultPaperRunId, paperRun, paperRunType } from './paper.ts';
import { paperProcessReviewInput } from './paper-process-review.ts';
import { captureObject, captureText } from './parse.ts';
import { captureSourceType, sourceEnvelope } from './source.ts';

export function pdfDiagnosticRequest(value: unknown) {
  const row = captureObject(value);
  return { ...paperProcessReviewInput(row), sourceId: factId(captureText(row.sourceId, '回收原件标识', 26)) };
}

export async function readPdfDiagnosticPage(read: ReadContext, request: ReturnType<typeof pdfDiagnosticRequest>) {
  const { issuanceId, sourceId } = request;
  const runId = request.runId ?? await defaultPaperRunId(issuanceId);
  const run = await read.fact(runId, { mode: 'following' });
  const issuance = await read.fact(issuanceId, { mode: 'following' });
  const issue = await checkedPaperIssuance(issuance, issuanceId);
  const issuingSource = await read.fact(issue.source.id, { mode: 'pinned', rev: issue.source.rev });
  const collected = run.type === paperRunType ? paperRun(run.value) : undefined;
  const entry = collected?.pages.find(page => page.source.id === sourceId);
  const fact = await read.fact(sourceId, { mode: 'following' });
  const source = fact.type === captureSourceType && mayExtract(fact) ? sourceEnvelope(fact.value) : undefined;
  const assignment = source?.paperReturn;
  const process = source?.paperProcess?.find(page => page.page === entry?.number && page.sha256 === entry.hash);
  const original = entry && source?.originals[entry.original];
  const sheet = issue.pdfSnapshot?.pages.find(page => page.page === entry?.number);
  if (issuingSource.accessEpoch !== issue.epoch || !issue.cleanPdf || !sheet?.slots.length ||
      collected?.issuanceId !== issuanceId || !entry || !source?.pdfReturn || !assignment ||
      assignment.issuanceId !== issuanceId || assignment.page !== entry.number || assignment.original !== entry.original ||
      (assignment.retryId ?? await defaultPaperRunId(issuanceId)) !== runId ||
      fact.ref.rev < entry.source.rev || original?.sha256 !== entry.hash || process?.state !== 'ready')
    throw new Error('PDF 题位、回收原件或授权已变更。');
  return { run, issuance, issue, issuingSource, fact, source, pdfReturn: source.pdfReturn, process, original, sheet };
}
