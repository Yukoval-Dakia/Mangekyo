import { defineCommand, factId, stableId, turnOnlyPurpose, type FactWrite } from '@mangekyo/kernel';
import { intakeDocument, intakeFactType } from '@mangekyo/module-capture/facts/intake-document';
import { creation, studyTurn, turnResearchPurpose } from '../values.ts';
import { materialType, storagePurpose } from '../library-values.ts';

export default defineCommand({
  type: 'activity.submitTurn', destructive: true, schema: creation(studyTurn),
  async write(ctx, { id, data }): Promise<readonly FactWrite[]> {
    if (!data.turnOnly) return [{ kind: 'create', id, factType: 'activity.studyTurn', data,
      purpose: data.allowBackgroundUnderstanding ? [storagePurpose, 'teaching', turnResearchPurpose] : ['teaching'] }];
    const attachment = data.attachment;
    if (!attachment || id !== data.sessionId) throw new Error('本轮材料与会话标识不匹配。');
    const mode = { mode: 'following' } as const;
    const material = await ctx.read.fact(attachment.id, mode);
    const source = await ctx.read.fact(factId(stableId('intake-document', attachment.id)), mode);
    if (material.type !== materialType || source.type !== intakeFactType ||
        [material, source].some(fact => !fact.purpose.includes('turn-only') || fact.purpose.length !== 2 ||
          !fact.purpose.includes(storagePurpose))) {
      throw new Error('仅本轮材料已绑定其他回合，或原件已不可用。');
    }
    const doc = intakeDocument(source.value);
    if (doc.purposePreset !== 'turn_only' || doc.materialId !== attachment.id || doc.title !== attachment.title ||
        !doc.extraction.text.includes(attachment.text)) throw new Error('选段与原件不匹配。');
    const scope = turnOnlyPurpose(id);
    return [
      ...[material, source].map(fact => ({
        kind: 'set_purpose' as const, id: fact.ref.id, expectedRev: fact.ref.rev,
        purpose: [...fact.purpose, scope], scopedPurpose: scope,
      })),
      { kind: 'create', id, factType: 'activity.studyTurn', data, purpose: [scope] },
    ];
  },
});
