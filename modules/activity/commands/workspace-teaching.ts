import {
  defineCommand, isFactMemoryHeld, KernelCommandError, readAvailable, type FactWrite, type ReadContext,
} from '@mangekyo/kernel';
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
import {
  AssetBasisError, assetType, parseAsset,
} from '@mangekyo/module-content/views/asset-contract';
import { resolveTeachingConcept, unheldSourceRead } from '@mangekyo/module-content/views/intake-question-graph';
import { sourceUse } from '@mangekyo/module-content/views/knowledge-edge';
import { classroomType } from '../views/classroom-values.ts';
import { optionalRecord, tryFactId } from '../views/validation.ts';
import { setWorkspaceTeachingInput } from './workspace/inputs.ts';

async function pinnedConcept(read: ReadContext, value: unknown) {
  const scope = optionalRecord(optionalRecord(value)?.scope);
  const paper = tryFactId(optionalRecord(scope?.anchor)?.paperId);
  if (!paper || !Array.isArray(scope?.basis) || scope.basis.length !== 2) return;
  const [concept, attempt] = scope.basis.map(sourceUse);
  if (!concept || !attempt || concept.id !== scope.object) return;
  const guarded = unheldSourceRead(read);
  const current = (id: typeof paper) => guarded.fact(id, { mode: 'following' });
  try {
    return await readAvailable(async () => {
      const source = await current(attempt.id);
      if (source.type !== 'activity.workbookAttempt' || source.ref.rev !== attempt.rev ||
          source.accessEpoch !== attempt.accessEpoch || optionalRecord(source.value)?.paperId !== paper ||
          (await current(paper)).type !== workbookPaperType) return;
      const fact = await current(concept.id);
      if (fact.type !== assetType || fact.ref.rev < concept.rev || fact.accessEpoch !== concept.accessEpoch ||
          fact.accessEpoch !== '0' || fact.purpose.length !== 1 || fact.purpose[0] !== 'storage') return;
      const pinned = await guarded.fact(concept.id, { mode: 'pinned', rev: concept.rev });
      return resolveTeachingConcept(guarded, concept.accessEpoch, pinned, fact, parseAsset(pinned.value));
    });
  } catch (error) {
    if (error instanceof AssetBasisError) return;
    throw error;
  }
}

export default defineCommand({
  type: setWorkspaceTeachingCommand, destructive: true,
  schema: { parse: setWorkspaceTeachingInput },
  write: async (ctx, input): Promise<readonly FactWrite[]> => {
    const current = await ctx.read.fact(input.id, { mode: 'following' });
    if (current.ref.rev !== input.expectedRev) {
      throw new KernelCommandError('revision_conflict', `Fact revision conflict: ${input.id}`);
    }
    const { use } = input;
    const revokingTurn = !input.enabled && current.type === 'activity.studyTurn' && studyTurn(current.value).caseId === 'companion';
    const sharingAnswerDisplay = use === 'teaching' && current.type === workbookPresentationType && isWorkbookAnswerDisplay(current.value);
    const sharingPassageAnnotation = use === 'teaching' && current.type === passageAnnotation.type;
    const sharingPin = use === 'teaching' && current.type === 'companion.claim' && isOwnWordsClaim(current.value);
    const classroom = use === 'teaching' && current.type === classroomType;
    if (!classroom && !sharingPin && !revokingTurn && !sharingAnswerDisplay && !sharingPassageAnnotation &&
        !workspaceShareableTypes.includes(current.type)) {
      throw new Error('这类记录不能从工作区开放。');
    }
    if (!revokingTurn && use === workbookResearchPurpose && current.type !== workbookPaperType &&
        !(current.type === entryFact.type && entryFact.schema.parse(current.value).kind === 'question')) {
      throw new Error('只能选择试卷或来源题的后台用途。');
    }
    const targets = [current];
    const concept = sharingPin && input.enabled && !await isFactMemoryHeld(ctx.read, current.ref.id)
      ? await pinnedConcept(ctx.read, current.value) : undefined;
    if (input.rebindConcept) {
      if (!concept || concept.bound) return [];
      const { id, rev } = concept.current.ref;
      return [{ kind: 'correct', id, expectedRev: rev, data: concept.rebound }];
    }
    if (concept?.bound) targets.push(concept.current);
    if ('intakeId' in input && input.intakeId !== undefined) {
      if (current.type !== materialType) throw new Error('只有材料可以关联交入记录。');
      const intakeFact = await ctx.read.fact(input.intakeId, { mode: 'following' });
      const doc = intakeFact.type === intake.type && intake.schema.parse(intakeFact.value);
      if (!doc || doc.materialId !== current.ref.id) {
        throw new Error('材料与交入记录不匹配。');
      }
      if (input.enabled && isSealedIntake(doc.title) && doc.purposePreset !== 'learning') {
        throw new IntakeLearningConflict('请在原件详情中核对用途并确认解封。', 'sealed_source_requires_unseal');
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
