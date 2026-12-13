import { useState } from 'react';
import type { InteractionPrompt } from '@mangekyo/presentation-runtime/mkx';
import { apiPost, formatLearnerError } from '../../api';
import type { StructuredBankAnswerRow } from '../../shared/safe-values';
import { Button } from '../../ui';
import { useVisualMode } from '../visual-mode';
import { MkxBlock } from './MkxBlock';

export function Interaction({ prompt, onDone }: { prompt: InteractionPrompt; onDone: () => void }) {
  const visualMode = useVisualMode(prompt.visualMode);
  const [answers, setAnswers] = useState<StructuredBankAnswerRow[]>([]);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const complete = prompt.slots.every(slot => slot.fields.every(field =>
    answers.some(a => a.slotId === slot.slotId && a.path === field.path && String(a.value.value ?? '').trim())));
  async function respond(skipped: boolean) {
    if (sending) return;
    setSending(true);
    setError('');
    try {
      await apiPost(`/interactions/${encodeURIComponent(prompt.checkId)}/respond`, skipped ? { skipped: true } : { answers });
      onDone();
    } catch (err) {
      setError(formatLearnerError(err, '没能提交，请重试或直接发消息。'));
      setSending(false);
    }
  }
  return <div className="mkx-interaction">
    <MkxBlock mode="prompt" id={prompt.checkId} source={prompt.promptMkx} declaredSlots={prompt.slots}
      fallback={prompt.fallback} visualMode={visualMode} slotValues={answers} readOnly={sending}
      onSlotChange={(slotId, path, value) => setAnswers(rows => [
        ...rows.filter(row => row.slotId !== slotId || row.path !== path), { slotId, path, value },
      ])} />
    <Button type="button" size="sm" disabled={!complete || sending} onClick={() => void respond(false)}>提交回答</Button>
    {prompt.skippable && <Button type="button" size="sm" variant="text" disabled={sending}
      onClick={() => void respond(true)}>跳过</Button>}
    {error && <p role="alert">{error}</p>}
  </div>;
}
