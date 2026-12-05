import { defineCommand } from '@mangekyo/kernel';
import { paperInteger } from '../paper-anchor.ts';
import { pdfDiagnosticRequest, readPdfDiagnosticPage } from '../pdf-diagnostic-target.ts';
import { pdfProcessDiagnostic, recordPdfProcessDiagnostic } from '../pdf-process-diagnostic.ts';
import { paperPageItems } from '../paper-process.ts';
import { captureObject, captureText } from '../parse.ts';

export default defineCommand({
  type: recordPdfProcessDiagnostic,
  destructive: true,
  schema: { parse(value: unknown) {
    const row = captureObject(value);
    return { request: pdfDiagnosticRequest(row), diagnostic: row.diagnostic, items: row.items,
      sourceRev: paperInteger(row.sourceRev, 1, Number.MAX_SAFE_INTEGER, '回收版本'),
      sourceEpoch: captureText(row.sourceEpoch, '回收授权版本', 100),
      issuanceEpoch: captureText(row.issuanceEpoch, '发卷授权版本', 100) };
  } },
  async write(ctx, input) {
    const basis = await readPdfDiagnosticPage(ctx.read, input.request);
    const { fact, source, process, pdfReturn, sheet } = basis;
    if (basis.issuance.accessEpoch !== input.issuanceEpoch || fact.ref.rev !== input.sourceRev ||
        fact.accessEpoch !== input.sourceEpoch || pdfReturn.diagnostic)
      throw new Error('PDF 回收诊断依据已变更。');
    const diagnostic = pdfProcessDiagnostic(input.diagnostic, process);
    if (diagnostic.length !== sheet.slots.length || sheet.slots.some((slot, i) => {
      const result = diagnostic[i];
      return !result || result.itemId !== slot.itemId || result.slotId !== slot.slotId ||
        result.question.index !== slot.index || result.question.number !== slot.number;
    })) throw new Error('纸面证据与冻结题位不符。');
    const items = input.items === undefined ? process.items : paperPageItems(input.items, process);
    if (items && (items.length !== process.items?.length || process.items.some((prior, i) => {
      const next = items[i];
      return !next || next.index !== prior.index || next.observedLoss !== undefined ||
        next.bbox.some((edge, side) => edge !== prior.bbox[side]) || (next.result === 'blank') !== (prior.result === 'blank');
    }))) throw new Error('纸面题目分类与冻结题位不符。');
    return [{ kind: 'correct', id: fact.ref.id, expectedRev: fact.ref.rev, data: {
      ...source, pdfReturn: { ...pdfReturn, diagnostic },
      ...(items && source.paperProcess ? { paperProcess: source.paperProcess.map(page => page === process ? { ...page, items } : page) } : {}),
    } }];
  },
});
