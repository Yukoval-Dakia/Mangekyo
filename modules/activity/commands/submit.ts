import { defineCommand, factId, stableId, turnOnlyPurpose, type FactWrite } from '@mangekyo/kernel';
import { intakeDocument, intakeFactType } from '@mangekyo/module-capture/views/intake-document';
import { textbookPageFrom, textbookPageType } from '@mangekyo/module-content/views/textbook-page';
import { materialType, storagePurpose } from '../views/library-values.ts';
import { creation, isStudyCaseId } from '../views/study-values.ts';
import { studyTurn, turnResearchPurpose } from '../views/turn-values.ts';

export default defineCommand({
  type: 'activity.submitTurn', destructive: true, schema: creation(studyTurn),
  async write(ctx, { id, data }): Promise<readonly FactWrite[]> {
    if (!isStudyCaseId(data.caseId)) throw new Error('对话类型无效。');
    if (data.textbookAsk) {
      const { pageId, rev, accessEpoch, blockId } = data.textbookAsk;
      const fact = await ctx.read.fact(pageId, { mode: 'following' });
      const page = fact.type === textbookPageType && textbookPageFrom(fact);
      if (!page || page.archived || fact.ref.rev !== rev || fact.accessEpoch !== accessEpoch ||
          !page.blocks.some(block => block.id === blockId)) throw new Error('教材追问位置已变化，请重新打开教材。');
    }
    if (!data.turnOnly) {
      return [{
        kind: 'create', id, factType: 'activity.studyTurn',
        data: data.caseId === 'companion' ? { ...data, submittedAtMs: Date.now() } : data,
        purpose: data.allowBackgroundUnderstanding ? [storagePurpose, 'teaching', turnResearchPurpose] : ['teaching'],
      }];
    }
    const { attachment } = data;
    if (!attachment || id !== data.sessionId) throw new Error('本轮材料与会话标识不匹配。');
    const mode = { mode: 'following' } as const;
    const material = await ctx.read.fact(attachment.id, mode);
    const source = await ctx.read.fact(factId(stableId('intake-document', attachment.id)), mode);
    if (material.type !== materialType || source.type !== intakeFactType) throw new Error('原件已不可用。');
    const doc = intakeDocument(source.value);
    const { selection } = attachment;
    const facts = [material, source];
    if (selection && (material.ref.rev !== selection.materialRev || source.ref.rev !== selection.intakeRev)) {
      throw new Error('原件版本已变化，请重新选段。');
    }
    const validPurpose = selection?.once === true
      ? (doc.purposePreset === 'save_only' || doc.purposePreset === undefined) && !doc.title.startsWith('【考后封存】') &&
        facts.every(f => f.purpose.includes(storagePurpose) && !f.purpose.some(u => ['teaching', 'all', 'turn-only'].includes(u)))
      : doc.purposePreset === 'turn_only' &&
        facts.every(f => f.purpose.length === 2 && f.purpose.includes('turn-only') && f.purpose.includes(storagePurpose));
    if (!validPurpose || doc.materialId !== attachment.id || doc.title !== attachment.title ||
        !doc.extraction.text.includes(attachment.text)) throw new Error('选段与原件或本轮授权不匹配。');
    const scope = turnOnlyPurpose(id);
    return [
      ...facts.map(f => ({ kind: 'set_purpose' as const, id: f.ref.id, expectedRev: f.ref.rev, purpose: [...f.purpose, scope], scopedPurpose: scope })),
      { kind: 'create', id, factType: 'activity.studyTurn', data, purpose: [scope] },
    ];
  },
});
