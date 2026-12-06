import { defineCommand } from '@mangekyo/kernel';
import {
  appendIntakePagesCommand, appendIntakePagesInput, IntakeAppendPagesConflict,
  intakeDocumentPages, intakeUpdateWrites, maxIntakePhotoPages, pendingPageExtraction,
  pendingVisionExtraction, preserveReadyDrafts, readEditableIntake,
  type IntakeDocument, type IntakePageExtraction, type IntakePageOriginal,
} from '../views/intake-document.ts';
import { visionOcrSupports } from '../vision-paper-ocr.ts';

function existingPageExtractions(archived: IntakeDocument): readonly IntakePageExtraction[] {
  const pages = intakeDocumentPages(archived);
  if (archived.extraction.pageExtractions?.length === pages.length) return archived.extraction.pageExtractions;
  if (pages.length > 1) return pages.map(page => pendingPageExtraction(page.page));
  const { extraction } = archived;
  if (extraction.status === 'failed' && (extraction.method === 'vision_llm' || extraction.method === 'vision_fallback')) {
    return [{ page: 1, status: 'failed', method: extraction.method, text: '', error: extraction.error ?? '视觉识别失败。', warnings: [], questionCount: 0 }];
  }
  if (extraction.method === 'vision_fallback' || extraction.stage === 'fallback') {
    return [{ page: 1, status: 'fallback', method: 'vision_fallback', text: extraction.text, error: null, warnings: extraction.warnings, questionCount: 0 }];
  }
  if (extraction.method === 'vision_llm' && (extraction.status === 'ok' || extraction.status === 'partial')) {
    return [{
      page: 1, status: 'ready', method: 'vision_llm', text: extraction.text, error: null, warnings: extraction.warnings,
      questionCount: extraction.drafts?.questions.length ?? 0,
      ...(extraction.drafts?.paperTitle !== undefined ? { paperTitle: extraction.drafts.paperTitle } : {}),
      ...(extraction.drafts?.subject !== undefined ? { subject: extraction.drafts.subject } : {}),
    }];
  }
  return [pendingPageExtraction(1)];
}

export default defineCommand({
  type: appendIntakePagesCommand,
  destructive: true,
  schema: { parse: appendIntakePagesInput },
  async write(ctx, input) {
    const { document, material, archived } = await readEditableIntake(
      ctx, input, msg => new IntakeAppendPagesConflict(msg), '原文版本已经变更，请刷新后再续拍加页。',
    );
    if (archived.purposePreset && archived.purposePreset !== 'learning') throw new IntakeAppendPagesConflict('所选用途不允许续拍后进入后台识别。');
    if (!visionOcrSupports(archived.original.mediaType)) throw new IntakeAppendPagesConflict('只有照片试卷支持续拍加页合并。');
    if (archived.extraction.status === 'corrected' || archived.extraction.method === 'learner') {
      throw new IntakeAppendPagesConflict('这份文字已由你手动更正，无法自动合并覆盖。');
    }
    if (archived.extraction.status === 'pending') throw new IntakeAppendPagesConflict('当前试卷正在视觉识别中，请稍候完成后再续拍加页。');

    const priorPages = intakeDocumentPages(archived);
    const seenBatchHashes = new Set<string>();
    const existingKeys = new Set(priorPages.map(page => `${page.sha256}:${page.name}`));
    for (const page of input.pages) {
      if (seenBatchHashes.has(page.sha256) || existingKeys.has(`${page.sha256}:${page.name}`)) {
        throw new IntakeAppendPagesConflict('续拍包含重复照片，请去重后再追加。');
      }
      seenBatchHashes.add(page.sha256);
    }
    if (priorPages.length + input.pages.length > maxIntakePhotoPages) {
      throw new IntakeAppendPagesConflict(`同一份拍卷最多合并 ${maxIntakePhotoPages} 页照片。`);
    }

    const nextOriginals: IntakePageOriginal[] = [
      ...priorPages, ...input.pages.map((page, offset) => ({ ...page, page: priorPages.length + offset + 1 })),
    ];
    const priorPageExtractions = existingPageExtractions(archived);
    const nextPageExtractions = [...priorPageExtractions, ...input.pages.map((_, offset) => pendingPageExtraction(priorPages.length + offset + 1))];
    const readyPages = new Set(priorPageExtractions.filter(item => item.status === 'ready').map(item => item.page));
    const preservedDrafts = preserveReadyDrafts(archived.extraction.drafts, readyPages, true);
    const nextExtraction = pendingVisionExtraction('queued', {
      pageExtractions: nextPageExtractions,
      ...(preservedDrafts ? { preservedDrafts } : {}),
      ...(archived.extraction.paperProcess ? { preservedProcess: archived.extraction.paperProcess } : {}),
    });
    const autoTitleSuffix = `（共 ${priorPages.length} 页）`;
    const nextTitle = archived.title.endsWith(autoTitleSuffix)
      ? `${archived.title.slice(0, -autoTitleSuffix.length)}（共 ${nextOriginals.length} 页）`
      : archived.title;
    return intakeUpdateWrites(material, input.intakeId, document.ref.rev, {
      ...archived, title: nextTitle, originals: nextOriginals, requestedExtraction: 'vision_llm', extraction: nextExtraction,
    });
  },
});
