import { defineCommand, stableId } from '@mangekyo/kernel';
import {
  enableIntakeLearningCommand, intakeDocument, intakeDocumentPages, intakeFactType, intakeLearningInput,
  IntakeLearningConflict, intakePurposes, intakeResearchPurpose, isSealedIntake, materialType, needsIntakeVision, pendingVisionExtraction,
} from '../views/intake-document.ts';
import { captureSourceType, sourceEnvelope } from '../views/source.ts';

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
          (isSealedIntake(source.unit.title) && (!input.unsealConfirmed || !input.teachingConfirmed))) {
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
    const sealed = isSealedIntake(doc.title);
    const queue = needsIntakeVision(doc);
    const activate = input.phase === 'activate';
    if (sealed && (!input.unsealConfirmed || !input.teachingConfirmed || input.backgroundResearch === undefined ||
        input.expectedMaterialRev === undefined || (queue && !input.visionConsent))) {
      throw new IntakeLearningConflict('请先核对原件、教学和后台教研用途，再确认解封。', 'sealed_source_requires_unseal');
    }
    if (input.expectedMaterialRev !== undefined && material.ref.rev !== input.expectedMaterialRev + Number(activate)) {
      throw new IntakeLearningConflict('材料版本已变化，请刷新后重新确认。', 'intake_version_conflict');
    }
    const research = input.backgroundResearch ?? !sealed;
    if (activate) {
      if ([material, fact].some(source => !source.purpose.includes('teaching')) ||
          fact.purpose.includes(intakeResearchPurpose) !== research) {
        throw new IntakeLearningConflict('学习用途未确认，请刷新后重试。');
      }
      const pages = intakeDocumentPages(doc).length;
      const queued = queue
        ? {
          requestedExtraction: 'vision_llm' as const,
          ...(input.visionConsent && { visionConsent: input.visionConsent }),
          extraction: pendingVisionExtraction('queued', pages > 1 ? { pageCount: pages } : undefined),
        }
        : {};
      return [{ kind: 'correct', id: fact.ref.id, expectedRev: fact.ref.rev, data: { ...doc, purposePreset: 'learning', ...queued } }];
    }
    const teaching = intakePurposes('learning').filter(use => use !== intakeResearchPurpose);
    if (sealed && [material, fact].some(source => source.purpose.some(use =>
      use !== 'storage' && !(source === fact && use === intakeResearchPurpose)))) {
      throw new IntakeLearningConflict('封存用途已变化，请刷新后重新确认。');
    }
    return [material, fact].map(source => {
      const allowed = source === fact && research ? intakePurposes('learning') : teaching;
      const prior = source.purpose.filter(use => use !== intakeResearchPurpose);
      return { kind: 'set_purpose' as const, id: source.ref.id, expectedRev: source.ref.rev, purpose: [...new Set([...prior, ...allowed])] };
    });
  },
});
