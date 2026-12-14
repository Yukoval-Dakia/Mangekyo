import { defineFact } from '@mangekyo/kernel';
import { recordVoiceHabit, type VoiceHabitRecord } from '../views/critique-project.ts';
import { list, record, text } from '../views/parse.ts';

function parse(value: unknown): VoiceHabitRecord {
  const raw = record(value);
  return recordVoiceHabit([], {
    id: text(raw.id, '习气标识'), trait: text(raw.trait, '表达习气'),
    guardrailNote: text(raw.guardrailNote, '声音护栏说明'),
    evidenceProjectIds: list(raw.evidenceProjectIds).map(id => text(id, '作品标识')),
    observedAt: text(raw.observedAt, '记录时间'),
  })[0]!;
}

export default defineFact({ type: 'content.voiceHabit', schema: { parse } });
