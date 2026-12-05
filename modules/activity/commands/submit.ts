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
    if (material.type !== materialType || source.type !== intakeFactType)
      throw new Error('原件已不可用。');
    const doc = intakeDocument(source.value);
    const selection = attachment.selection;
    const once = selection?.once === true;
    const facts = [material, source];
    if (selection && (material.ref.rev !== selection.materialRev || source.ref.rev !== selection.intakeRev))
      throw new Error('原件版本已变化，请重新选段。');
    const validPurpose = once
      ? (doc.purposePreset === 'save_only' || doc.purposePreset === undefined) &&
        !doc.title.startsWith('【考后封存】') && facts.every(fact => fact.purpose.includes(storagePurpose) &&
          !fact.purpose.some(use => ['teaching', 'all', 'turn-only'].includes(use)))
      : doc.purposePreset === 'turn_only' && facts.every(fact => fact.purpose.length === 2 &&
        fact.purpose.includes('turn-only') && fact.purpose.includes(storagePurpose));
    if (!validPurpose || doc.materialId !== attachment.id || doc.title !== attachment.title ||
        !doc.extraction.text.includes(attachment.text)) throw new Error('选段与原件或本轮授权不匹配。');
    const scope = turnOnlyPurpose(id);
    return [
      ...facts.map(fact => ({
        kind: 'set_purpose' as const, id: fact.ref.id, expectedRev: fact.ref.rev,
        purpose: [...fact.purpose, scope], scopedPurpose: scope,
      })),
      { kind: 'create', id, factType: 'activity.studyTurn', data, purpose: [scope] },
    ];
  },
});
