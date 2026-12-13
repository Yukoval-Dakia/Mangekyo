import { defineCommand, stableId } from '@mangekyo/kernel';
import {
  enableIntakeLearningCommand, intakeDocument, intakeDocumentPages, intakeFactType, intakeLearningInput,
  IntakeLearningConflict, intakePurposes, intakeResearchPurpose, materialType, pendingVisionExtraction,
} from '../views/intake-document.ts';
import { captureSourceType, sourceEnvelope } from '../views/source.ts';
import { visionOcrSupports } from '../views/vision-paper-ocr.ts';
export default defineCommand({
  type: enableIntakeLearningCommand,
  destructive: true,
  schema: { parse: intakeLearningInput },
  async write(ctx, input) {
    const material = await ctx.read.fact(input.materialId, { mode: 'following' });
    if (material.type === captureSourceType && input.intakeId === material.ref.id) {
      const source = sourceEnvelope(material.value);
      if (source.kind !== 'url' || input.phase !== 'authorize' || material.ref.rev !== input.expectedRev ||
          material.purpose.length !== 1 || material.purpose[0] !== 'storage' ||
          (source.unit.title.startsWith('【考后封存】') && !input.unsealConfirmed)) {
        throw new IntakeLearningConflict('链接版本或用途已变化，请核对后再试。');
      }
      return [{ kind: 'set_purpose', id: material.ref.id, expectedRev: material.ref.rev, purpose: ['storage', 'teaching'] }];
    }
    const fact = await ctx.read.fact(input.intakeId, { mode: 'following' });
    if (material.type !== materialType || fact.type !== intakeFactType || fact.ref.rev !== input.expectedRev ||
        fact.ref.id !== stableId('intake-document', material.ref.id)) {
      throw new IntakeLearningConflict('原件版本已变更，请刷新后重试。');
    }
    const doc = intakeDocument(fact.value);
    if (doc.materialId !== material.ref.id || (doc.purposePreset !== undefined && doc.purposePreset !== 'save_only')) {
      throw new IntakeLearningConflict('当前原件无法从仅保存切换到学习用途。');
    }
    if (doc.title.startsWith('【考后封存】') && input.unsealConfirmed !== true) {
      throw new IntakeLearningConflict('这份考后封存材料尚未确认解封，请先确认准备好了再解封复盘。');
    }
    if (input.phase === 'activate') {
      if ([material, fact].some(source => !source.purpose.includes('teaching'))) {
        throw new IntakeLearningConflict('学习用途未确认，请刷新后重试。');
      }
      const media = doc.original.mediaType;
      const queue = !doc.extraction.text.trim() && !doc.extraction.drafts && !doc.extraction.paperProcess?.length &&
        (media === 'application/pdf' || visionOcrSupports(media));
      const pages = intakeDocumentPages(doc).length;
      const queued = queue
        ? {
          requestedExtraction: 'vision_llm' as const,
          extraction: pendingVisionExtraction('queued', pages > 1 ? { pageCount: pages } : undefined),
        }
        : {};
      return [{ kind: 'correct', id: fact.ref.id, expectedRev: fact.ref.rev, data: { ...doc, purposePreset: 'learning', ...queued } }];
    }
    const purposes = intakePurposes('learning');
    return [material, fact].map(source => ({
      kind: 'set_purpose' as const, id: source.ref.id, expectedRev: source.ref.rev,
      purpose: [...new Set([...source.purpose, ...purposes.filter(use => source === fact || use !== intakeResearchPurpose)])],
    }));
  },
});
