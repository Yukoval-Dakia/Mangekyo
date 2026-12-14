import { defineCommand } from '@mangekyo/kernel';
import {
  intakeDocument, intakeFactType, intakeResearchPermission, intakeResearchPurpose, IntakeResearchConflict,
  isSealedIntake, materialType, setIntakeResearchCommand,
} from '../views/intake-document.ts';

export default defineCommand({
  type: setIntakeResearchCommand,
  destructive: true,
  schema: { parse: intakeResearchPermission },
  async write(ctx, input) {
    const material = await ctx.read.fact(input.materialId, { mode: 'following' });
    const fact = await ctx.read.fact(input.intakeId, { mode: 'following' });
    if (material.type !== materialType || fact.type !== intakeFactType || fact.ref.rev !== input.expectedRev)
      throw new IntakeResearchConflict('原件版本已变更，请刷新后重试。');
    const { materialId, extraction, purposePreset, title } = intakeDocument(fact.value);
    if (extraction.status === 'pending')
      throw new IntakeResearchConflict('当前原件正在识别中，请等待本轮识别完成后再调整后台用途。');
    if (input.enabled && isSealedIntake(title) && purposePreset !== 'learning')
      throw new IntakeResearchConflict('请先核对封存材料的用途。');
    if (input.enabled && purposePreset === 'turn_only')
      throw new IntakeResearchConflict('仅本轮使用的原件不能开放后台用途。');
    if (materialId !== input.materialId || (input.enabled && purposePreset !== 'learning' && (extraction.status !== 'corrected' || extraction.method !== 'learner')))
      throw new IntakeResearchConflict('请先保存本人更正的文字。');
    if (fact.purpose.includes('all')) throw new IntakeResearchConflict('这份原件已设置为全部用途。');
    if (fact.purpose.includes(intakeResearchPurpose) === input.enabled) return [];
    const purpose = input.enabled
      ? [...fact.purpose, intakeResearchPurpose]
      : fact.purpose.filter(use => use !== intakeResearchPurpose);
    return [{ kind: 'set_purpose', id: fact.ref.id, expectedRev: fact.ref.rev, purpose }];
  },
});
