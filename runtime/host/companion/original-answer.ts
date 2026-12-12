import { factId, readFactsWithRevs, readable, type Db } from '@mangekyo/kernel/host-api';
import { intakeDocument, intakeFactType, materialType } from '@mangekyo/module-capture/views/intake-document';
import { intakeIdFor } from '../core/intake-lifecycle.ts';
import { stableId, studioHost, ulidExact } from '../core/identity.ts';

// Only an explicit first-person correction, never a request for the correct solution.
const correction = /^第\s*(\d{1,4})\s*题[，,：:\s]*(?:(?<choice>我选的是)|我当时(?:选|填|写)的(?:是|应是)|(?:我的?)?原答(?:案)?(?:应是|应该是|是|改成|改为))[：:\s]*/u;
const values = /^([A-H]|[+-]?\d+(?:\.\d+)?)(?:[，,\s]*不是\s*([A-H]|[+-]?\d+(?:\.\d+)?))?(?:[，,\s]+(?:请)?帮我改(?:过来|一下))?[。.!！]?$/u;

export function requestedOriginalAnswer(value: unknown) {
  if (typeof value !== 'string' || value.length > 4000) return null;
  const text = value.trim().normalize('NFKC');
  const match = correction.exec(text);
  if (!match) return null;
  const answer = values.exec(text.slice(match[0].length).toUpperCase());
  if (!answer || (match.groups?.choice && !answer[2]) || answer[1] === answer[2]) return null;
  return { number: match[1]!, text: answer[1]!, previous: answer[2] };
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
