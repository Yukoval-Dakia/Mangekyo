import { defineCommand } from '@mangekyo/kernel';
import {
  canRetryVisionExtraction, intakeDocumentPages, intakeUpdateWrites, IntakeVisionRetryConflict,
  pendingPageExtraction, pendingVisionExtraction, preserveReadyDrafts, readEditableIntake,
  retryableVisionPages, retryVisionIntakeCommand, retryVisionIntakeInput,
} from '../views/intake-document.ts';

export default defineCommand({
  type: retryVisionIntakeCommand,
  destructive: true,
  schema: { parse: retryVisionIntakeInput },
  async write(ctx, input) {
    const { document, material, archived } = await readEditableIntake(
      ctx, input, msg => new IntakeVisionRetryConflict(msg), '原文版本已经变更，请刷新后再重试视觉识别。',
    );
    if (archived.extraction.status === 'corrected' || archived.extraction.method === 'learner') {
      throw new IntakeVisionRetryConflict('这份文字已由你手动更正，无法自动重跑覆盖。');
    }
    if (!canRetryVisionExtraction(archived)) throw new IntakeVisionRetryConflict('当前交入记录不处于可重试视觉识别的状态。');

    const allPages = intakeDocumentPages(archived);
    const targetPages = input.pages ?? retryableVisionPages(archived);
    const overwritesLearnerAnswer = archived.extraction.drafts?.questions.some(question =>
      (archived.original.mediaType === 'application/pdf' || targetPages.includes(question.pageNumber ?? 1)) &&
      (question.studentAnswer.learnerCorrected || question.parts?.some(part => part.studentAnswer?.learnerCorrected)));
    if (overwritesLearnerAnswer) {
      throw new IntakeVisionRetryConflict(archived.original.mediaType === 'application/pdf'
        ? 'PDF 只能整卷重新识别。这份卷已保存本人更正的原答。'
        : '请保留已由你更正原答的页面，选择其他页重新识别。');
    }

    let nextExtraction = pendingVisionExtraction('queued');
    if (allPages.length > 1) {
      if (targetPages.length === 0 || targetPages.some(page => page < 1 || page > allPages.length)) {
        throw new IntakeVisionRetryConflict('指定重试页码超出当前试卷页数范围。');
      }
      const targetSet = new Set(targetPages);
      const existingByPage = new Map((archived.extraction.pageExtractions ?? []).map(item => [item.page, item]));
      const nextPageExtractions = allPages.map(page => {
        const current = existingByPage.get(page.page);
        return !targetSet.has(page.page) && current && current.status !== 'pending' ? current : pendingPageExtraction(page.page);
      });
      const readyPages = new Set(nextPageExtractions.filter(item => item.status === 'ready').map(item => item.page));
      const preservedDrafts = preserveReadyDrafts(archived.extraction.drafts, readyPages);
      nextExtraction = pendingVisionExtraction('queued', {
        pageExtractions: nextPageExtractions,
        ...(preservedDrafts ? { preservedDrafts } : {}),
        preservedProcess: archived.extraction.paperProcess?.filter(page => readyPages.has(page.page)) ?? [],
      });
    } else if (input.pages?.some(page => page !== 1)) {
      throw new IntakeVisionRetryConflict('单页试卷仅支持重试第 1 页。');
    }
    return intakeUpdateWrites(material, input.intakeId, document.ref.rev, {
      ...archived, requestedExtraction: 'vision_llm', extraction: nextExtraction,
    });
  },
});
