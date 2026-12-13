import { factId, readFactsWithRevs, readable, type Db } from '@mangekyo/kernel/host-api';
import { intakeDocument, intakeFactType, materialType } from '@mangekyo/module-capture/views/intake-document';
import { intakeIdFor } from '../core/intake-lifecycle.ts';
import { stableId, studioHost, ulidExact } from '../core/identity.ts';

// Explicit UI command. Ordinary messages, including numbered questions, always go to chat.
export function requestedOriginalAnswer(value: unknown) {
  if (typeof value !== 'string') return null;
  const match = /^\[更正原答\] (\d{1,4}) ([A-H]|[+-]?\d+(?:\.\d+)?)(?: -> ([A-H]|[+-]?\d+(?:\.\d+)?))?$/u.exec(value);
  if (!match || match[2] === match[3]) return null;
  return { number: match[1]!, text: match[3] ?? match[2]!, previous: match[3] ? match[2] : undefined };
}

export const correctionUnavailable = (message = '请打开原卷，在对应题卡上核对并更正原答。') =>
  ({ kind: 'intake-correction' as const, message });

export function previewOriginalAnswer(
  db: Db, requestId: string, intent: NonNullable<ReturnType<typeof requestedOriginalAnswer>>, attachment: unknown,
) {
  const selected = attachment && typeof attachment === 'object' && 'id' in attachment ? attachment.id : undefined;
  if (attachment !== undefined && (typeof selected !== 'string' || !ulidExact.test(selected))) return correctionUnavailable();
  const host = studioHost(db);
  return host.snapshot(async tx => {
    const read = host.read(tx, 'teaching');
    const documents = await readFactsWithRevs(tx, {
      types: [intakeFactType], purpose: 'teaching',
      ...(typeof selected === 'string' ? { ids: [intakeIdFor(factId(selected))] } : {}),
    });
    let target;
    for (const row of documents) {
      const doc = intakeDocument(row.data);
      if (doc.blindDrop || doc.purposePreset === 'turn_only' || intakeIdFor(doc.materialId) !== row.id) continue;
      const matches = doc.extraction.drafts?.questions.filter(q => q.questionNumber.normalize('NFKC').trim() === intent.number);
      if (!matches?.length) continue;
      const material = await readable(() => read.fact(doc.materialId, { mode: 'following', requirePurpose: 'storage' }));
      if (material?.type !== materialType) continue;
      if (target || matches.length > 1) return correctionUnavailable('找到了多道同号题。请打开那份原卷，再核对原答。');
      target = { doc, row, question: matches[0]!, material };
    }
    if (!target) return correctionUnavailable();
    const { doc, row, question, material } = target;
    const original = question.studentAnswer.text?.trim();
    if (doc.extraction.status === 'pending' || question.parts?.length || question.studentAnswer.status !== 'present' || !original)
      return correctionUnavailable();
    if (intent.previous && original.toUpperCase() !== intent.previous)
      return correctionUnavailable('题卡上的原答与描述不一致。请先打开原卷核对。');
    if (original.toUpperCase() === intent.text) return correctionUnavailable('题卡已记录这个原答，无需更正。');
    if (question.options.length && !question.options.some(option => option.label?.trim().toUpperCase() === intent.text))
      return correctionUnavailable('这个选项不在题卡里。请先打开原卷核对。');
    return {
      kind: 'intake-correction' as const,
      proposal: {
        materialId: doc.materialId, title: doc.title, number: question.questionNumber, original,
        edit: {
          draftId: question.draftId, text: intent.text, expectedRev: row.currentRev,
          requestId: stableId('confirmed-original-answer', requestId, row.id, String(row.currentRev), question.draftId, intent.text),
          companionBasis: { materialEpoch: material.accessEpoch, intakeEpoch: row.accessEpoch },
        },
      },
    };
  });
}
