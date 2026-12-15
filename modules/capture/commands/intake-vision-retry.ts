import { defineCommand } from '@mangekyo/kernel';
import {
  intakeDocumentPages, IntakeVisionRetryConflict, interruptedVisionExtraction, isSealedIntake,
  pendingPageExtraction, pendingVisionExtraction,
  retryableVisionPages, retryVisionIntakeCommand, retryVisionIntakeInput,
} from '../views/intake-document.ts';
import { intakeUpdateWrites, queueVisionPages, readEditableIntake } from './intake/updates.ts';

export default defineCommand({
  type: retryVisionIntakeCommand,
  destructive: true,
  schema: { parse: retryVisionIntakeInput },
  async write(ctx, input) {
    const { document, material, archived: current } = await readEditableIntake(
      ctx, input, msg => new IntakeVisionRetryConflict(msg), '原文版本已经变更，请刷新后再重试视觉识别。',
    );
    // 宿主在同一写事务内核对任务已结束，才允许从遗留的 pending 开启新一轮。
    const recovering = current.requestedExtraction === 'vision_llm' && current.extraction.status === 'pending';
    const archived = recovering
      ? { ...current, extraction: interruptedVisionExtraction(current, '上次识别已中止。') } : current;
    const confirm = isSealedIntake(archived.title) || archived.extraction.requiresVisionConsent;
    if (confirm && (!input.visionConsent || input.expectedMaterialRev === undefined ||
        ![material, document].every(source => source.purpose.includes('teaching')))) {
      throw new IntakeVisionRetryConflict('请核对原件的教学用途和识别接收方，再确认重试。');
    }
    if (archived.extraction.status === 'corrected' || archived.extraction.method === 'learner') {
      throw new IntakeVisionRetryConflict('这份文字已由你手动更正，无法自动重跑覆盖。');
    }
    const retryable = retryableVisionPages(archived);
    if (!retryable.length) throw new IntakeVisionRetryConflict('当前交入记录不处于可重试视觉识别的状态。');

    const allPages = intakeDocumentPages(archived);
    const targetPages = input.pages ?? retryable;
    if (archived.extraction.requiresVisionConsent && targetPages.some(page => !retryable.includes(page))) {
      throw new IntakeVisionRetryConflict('请只重试尚未成功的页面。');
    }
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
      nextExtraction = queueVisionPages(archived.extraction, nextPageExtractions, 'retry');
    } else if (input.pages?.some(page => page !== 1)) {
      throw new IntakeVisionRetryConflict('单页试卷仅支持重试第 1 页。');
    }
    return intakeUpdateWrites(material, input.intakeId, document.ref.rev, {
      ...archived, requestedExtraction: 'vision_llm', extraction: nextExtraction,
      ...(input.visionConsent && { visionConsent: input.visionConsent }),
    });
  },
});
