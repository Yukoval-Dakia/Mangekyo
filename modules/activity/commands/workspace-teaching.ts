import { defineCommand, type FactWrite } from '@mangekyo/kernel';
import { IntakeLearningConflict, isSealedIntake } from '@mangekyo/module-capture/views/intake-document';
import intake from '@mangekyo/module-capture/facts/intake';
import { materialType, storagePurpose } from '../views/library-values.ts';
import { studyTurn, turnResearchPurpose } from '../views/turn-values.ts';
import { isWorkbookAnswerDisplay } from '../views/workbook-presentation.ts';
import { workbookPresentationType } from '../views/workbook-presentation-values.ts';
import { workbookPaperType, workbookResearchPurpose } from '../views/workbook-values.ts';
import entryFact from '../facts/workspace-entry.ts';
import passageAnnotation from '../facts/passage-annotation.ts';
import { setWorkspaceTeachingCommand, workspaceShareableTypes } from '../views/workspace-entry-values.ts';
import { isOwnWordsClaim } from '../views/takeaway-values.ts';
import { setWorkspaceTeachingInput } from './workspace/inputs.ts';

export default defineCommand({
  type: setWorkspaceTeachingCommand, destructive: true,
  schema: { parse: setWorkspaceTeachingInput },
  write: async (ctx, input): Promise<readonly FactWrite[]> => {
    const current = await ctx.read.fact(input.id, { mode: 'following' });
    if (current.ref.rev !== input.expectedRev) throw new Error(`Fact revision conflict: ${input.id}`);
    const { use } = input;
    const revokingTurn = !input.enabled && current.type === 'activity.studyTurn' && studyTurn(current.value).caseId === 'companion';
    const sharingAnswerDisplay = use === 'teaching' && current.type === workbookPresentationType && isWorkbookAnswerDisplay(current.value);
    const sharingPassageAnnotation = use === 'teaching' && current.type === passageAnnotation.type;
    const sharingPin = use === 'teaching' && current.type === 'companion.claim' && isOwnWordsClaim(current.value);
    if (!sharingPin && !revokingTurn && !sharingAnswerDisplay && !sharingPassageAnnotation &&
        !workspaceShareableTypes.includes(current.type)) {
      throw new Error('这类记录不能从工作区开放。');
    }
    if (!revokingTurn && use === workbookResearchPurpose && current.type !== workbookPaperType &&
        !(current.type === entryFact.type && entryFact.schema.parse(current.value).kind === 'question')) {
      throw new Error('只能选择试卷或来源题的后台用途。');
    }
    const targets = [current];
    if ('intakeId' in input && input.intakeId !== undefined) {
      if (current.type !== materialType) throw new Error('只有材料可以关联交入记录。');
      const intakeFact = await ctx.read.fact(input.intakeId, { mode: 'following' });
      const doc = intakeFact.type === intake.type && intake.schema.parse(intakeFact.value);
      if (!doc || doc.materialId !== current.ref.id) {
        throw new Error('材料与交入记录不匹配。');
      }
      if (input.enabled && isSealedIntake(doc.title) && doc.purposePreset !== 'learning') {
        throw new IntakeLearningConflict('请在原件详情中核对用途并确认解封。');
      }
      targets.push(intakeFact);
    }
    return targets.flatMap((fact): FactWrite[] => {
      if (input.enabled && fact.purpose.includes('turn-only')) throw new Error('仅本轮使用的内容不能开放后续用途。');
      if (fact.purpose.includes('all')) throw new Error('这条记录允许全部用途，请先明确其他用途。');
      if (fact.purpose.includes(use) === input.enabled) return [];
      const purpose = input.enabled ? [...fact.purpose, use] : fact.purpose.filter(item => item !== use);
      return [{
        kind: 'set_purpose', id: fact.ref.id, expectedRev: fact.ref.rev,
        purpose: purpose.length ? purpose : [storagePurpose],
        ...(revokingTurn && use === turnResearchPurpose ? { scopedPurpose: use } : {}),
      }];
    });
  },
});
