import { commandId, learnerId, type FactSnapshot } from '@mangekyo/kernel';
import { captureEpoch, captureObject, captureRef, captureText } from '../../views/parse.ts';
import { captureSourceType, sourceEnvelope } from '../../views/source.ts';

export function parsePublicLinkRequest(input: unknown) {
  const row = captureObject(input);
  if (row.intent !== 'read-link' || (row.purpose !== 'learning' && row.purpose !== 'teaching')) {
    throw new Error('读取链接须由学习者明确请求并获准学习使用。');
  }
  return {
    intent: row.intent, learner: learnerId(captureText(row.learner, '学习者标识', 26)),
    requestId: commandId(captureText(row.requestId, '本次读取信息', 26)), target: captureRef(row.target),
    accessEpoch: captureEpoch(row.accessEpoch), purpose: row.purpose, recipient: captureText(row.recipient, '链接接收方标识', 200),
  } as const;
}

export function publicLinkUrl(fact: FactSnapshot | null, request: ReturnType<typeof parsePublicLinkRequest>) {
  if (fact?.type !== captureSourceType || fact.ref.learner !== request.learner ||
      fact.ref.id !== request.target.id || fact.ref.rev !== request.target.rev ||
      fact.accessEpoch !== request.accessEpoch || !fact.purpose.includes(request.purpose)) return null;
  const source = sourceEnvelope(fact.value);
  return source.kind === 'url' ? source.url ?? null : null;
}
