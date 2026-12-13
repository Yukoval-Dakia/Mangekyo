import { isRecord, type FactSnapshot } from '@mangekyo/kernel/host-api';
import { captureSourceType, sourceEnvelope } from '@mangekyo/module-capture/views/source';
import { grantsPurpose } from './read-support.ts';

export function voiceSource(fact: FactSnapshot) {
  if (fact.type !== captureSourceType || !isRecord(fact.value) || fact.value.kind !== 'voice') return null;
  return sourceEnvelope(fact.value);
}

export function projectVoiceSource(fact: FactSnapshot, source: NonNullable<ReturnType<typeof voiceSource>>) {
  const blocks = source.unit.blocks.flatMap(({ id, body }) =>
    body.layer === 'source' && body.status === 'known' ? [{ id, text: body.text }] : [],
  );
  const teaching = grantsPurpose(fact.purpose, 'teaching');
  return {
    id: fact.ref.id, revision: fact.ref.rev, title: source.unit.title, kind: 'voice' as const,
    text: blocks.map(block => block.text).join('\n'), blocks, teaching,
    purposePreset: teaching ? 'learning' as const : 'save_only' as const,
    ...(source.recordedAt ? { savedAt: source.recordedAt } : {}),
  };
}
