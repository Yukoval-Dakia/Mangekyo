import { defineCommand } from '@mangekyo/kernel';
import { compact } from '../views/parse.ts';
import { failedPageExtraction } from '../facts/intake/extraction.ts';
import {
  appendIntakePagesCommand, appendIntakePagesInput, IntakeAppendPagesConflict,
  intakeDocumentPages, isSealedIntake, maxIntakePhotoPages, pendingPageExtraction,
  type IntakeDocument, type IntakePageExtraction, type IntakePageOriginal,
} from '../views/intake-document.ts';
import { intakeUpdateWrites, queueVisionPages, readEditableIntake } from './intake/updates.ts';
import { visionOcrSupports } from '../views/vision-paper-ocr.ts';

function existingPageExtractions(archived: IntakeDocument): readonly IntakePageExtraction[] {
  const pages = intakeDocumentPages(archived);
  if (archived.extraction.pageExtractions?.length === pages.length) return archived.extraction.pageExtractions;
  if (pages.length > 1) return pages.map(page => pendingPageExtraction(page.page));
  const { extraction } = archived;
  const artifact = compact({ artifactKind: extraction.artifactKind, spatialAnchors: extraction.spatialAnchors });
  if (extraction.status === 'failed' && (extraction.method === 'vision_llm' || extraction.method === 'vision_fallback')) {
    return [failedPageExtraction(1, extraction.method, extraction.error ?? '视觉识别失败。')];
  }
  if (extraction.method === 'vision_fallback' || extraction.stage === 'fallback') {
    return [{
      ...artifact, page: 1, status: 'fallback', method: 'vision_fallback', text: extraction.text,
      error: null, warnings: extraction.warnings, questionCount: 0,
    }];
  }
  if (extraction.method === 'vision_llm' && (extraction.status === 'ok' || extraction.status === 'partial')) {
    return [compact({
      ...artifact, page: 1, status: 'ready' as const, method: 'vision_llm' as const,
      text: extraction.text, error: null, warnings: extraction.warnings,
      questionCount: extraction.drafts?.questions.length ?? 0, paperTitle: extraction.drafts?.paperTitle, subject: extraction.drafts?.subject,
      chapterTitle: extraction.drafts?.chapterTitle, chapterId: extraction.drafts?.chapterId,
    })];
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
    const sealed = isSealedIntake(archived.title);
    if (sealed && (input.expectedMaterialRev === undefined ||
        ![material, document].every(source => source.purpose.includes('teaching')))) {
      throw new IntakeAppendPagesConflict('请核对原件的教学用途和版本，再续拍加页。');
    }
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
    if (priorPages.length + input.pages.length > maxIntakePhotoPages) throw new IntakeAppendPagesConflict(`同一份拍卷最多合并 ${maxIntakePhotoPages} 页照片。`);

    const nextOriginals: IntakePageOriginal[] = [...priorPages, ...input.pages.map((page, offset) => ({ ...page, page: priorPages.length + offset + 1 }))];
    const priorPageExtractions = existingPageExtractions(archived);
    const nextPageExtractions = [...priorPageExtractions, ...input.pages.map((_, offset) => pendingPageExtraction(priorPages.length + offset + 1))];
    const nextExtraction = queueVisionPages(archived.extraction, nextPageExtractions, 'append');
    const autoTitleSuffix = `（共 ${priorPages.length} 页）`;
    const nextTitle = archived.title.endsWith(autoTitleSuffix)
      ? `${archived.title.slice(0, -autoTitleSuffix.length)}（共 ${nextOriginals.length} 页）` : archived.title;
    // 旧确认仅针对当时已有的页面。新页先在本机尝试，外发需重新确认。
    const { visionConsent, ...prior } = archived;
    const requiresConsent = visionConsent || archived.extraction.requiresVisionConsent;
    return intakeUpdateWrites(material, input.intakeId, document.ref.rev, {
      ...prior, title: nextTitle, originals: nextOriginals, requestedExtraction: 'vision_llm',
      extraction: requiresConsent ? { ...nextExtraction, requiresVisionConsent: true } : nextExtraction,
    });
  },
});
