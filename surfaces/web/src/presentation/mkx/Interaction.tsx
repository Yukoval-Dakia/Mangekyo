import { useMemo, useState } from 'react';
import type { InteractionPrompt } from '@mangekyo/contracts/presentation';
import { apiPost, formatLearnerError, type InteractionSummary } from '../../api';
import { readStringList, type StructuredBankAnswerRow } from '../../shared/safe-values';
import { Button } from '../../ui';
import { useVisualMode } from '../visual-mode';
import { interactionCheck } from './interaction-completeness';
import { MkxBlock } from './MkxBlock';

export type InteractionReceipt = { prompt: InteractionPrompt } & (
  | { state: 'submitted'; answers: readonly StructuredBankAnswerRow[] }
  | { state: 'skipped' }
);

type Receipt = InteractionReceipt | InteractionSummary;

function ReceiptCard({ receipt, index }: { receipt: Receipt; index: number | null }) {
  const { state } = receipt;
  const prompt = 'prompt' in receipt ? receipt.prompt : undefined;
  const visualMode = useVisualMode(prompt?.visualMode);
  const [expanded, setExpanded] = useState(false);
  return <section className="mkx-interaction" data-state={state} aria-label="互动小测">
    <div className="mkx-interaction-heading">
      <strong>{index !== null && `追问 ${index + 1} · `}{state === 'submitted' ? '已提交' : '已跳过'}</strong>
      {state === 'submitted' && <Button type="button" variant="text" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {expanded ? '收起作答' : '回看作答'}
      </Button>}
    </div>
    {expanded && 'prompt' in receipt && receipt.state === 'submitted' ?
      <MkxBlock mode="prompt" id={receipt.prompt.checkId} source={receipt.prompt.promptMkx} declaredSlots={receipt.prompt.slots}
        fallback={receipt.prompt.fallback} visualMode={visualMode} slotValues={receipt.answers} readOnly /> :
      <p className={expanded ? undefined : 'mkx-interaction-summary'}>
        {'prompt' in receipt ? receipt.prompt.fallback : receipt.promptSummary}
      </p>}
    {expanded && 'promptSummary' in receipt && state === 'submitted' &&
      <div style={{ whiteSpace: 'pre-wrap' }}>{receipt.answers.join('\n') || '仅保留追问摘要'}</div>}
  </section>;
}

export function InteractionReceipts({ items }: { items: readonly Receipt[] | undefined }) {
  return items?.map((item, index) => <ReceiptCard key={'prompt' in item ? item.prompt.checkId : item.checkId}
    receipt={item} index={items.length > 1 ? index : null} />);
}

export function Interaction({ prompt, onDone }: { prompt: InteractionPrompt; onDone: (result: InteractionReceipt) => void }) {
  const visualMode = useVisualMode(prompt.visualMode);
  const [answers, setAnswers] = useState<StructuredBankAnswerRow[]>([]);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const check = useMemo(() => interactionCheck(prompt), [prompt]);
  const hint = check(answers);
  async function respond(skipped: boolean) {
    if (sending || (!skipped && hint)) return;
    setSending(true);
    setError('');
    try {
      await apiPost(`/interactions/${encodeURIComponent(prompt.checkId)}/respond`, skipped ? { skipped: true } : { answers });
      onDone(skipped ? { prompt, state: 'skipped' } : { prompt, state: 'submitted', answers });
    } catch (err) {
      setError(formatLearnerError(err, '没能提交，请重试或直接发消息。'));
      setSending(false);
    }
  }
  return <section className="mkx-interaction" data-state="pending" aria-label="互动小测">
    <div className="mkx-interaction-heading"><strong>互动小测</strong></div>
    <MkxBlock mode="prompt" id={prompt.checkId} source={prompt.promptMkx} declaredSlots={prompt.slots}
      fallback={prompt.fallback} visualMode={visualMode} slotValues={answers} readOnly={sending}
      onSlotChange={(slotId, path, value) => setAnswers(rows => [
        ...rows.filter(row => row.slotId !== slotId || row.path !== path), { slotId, path, value },
      ])} />
    <div className="mkx-interaction-actions">
      <span role="status">{sending ? '正在提交…' : hint}</span>
      <div>
        {prompt.skippable && <Button type="button" variant="text" disabled={sending}
          onClick={() => void respond(true)}>跳过</Button>}
        <Button type="button" variant="filled" disabled={!!hint || sending} onClick={() => void respond(false)}>提交回答</Button>
      </div>
    </div>
    {error && <p role="alert">{error}</p>}
  </section>;
}

const choiceSlots = [{ slotId: 'choice', fields: [{ path: '', kind: 'structured' }] }] as const;

export function ChoicePrompt<T extends string>({ label, choices, busy, selected, onSelect }: {
  label: string;
  choices: readonly (readonly [T, string])[];
  busy: boolean;
  selected?: T | null;
  onSelect: (value: T) => void;
}) {
  // Keep OCR text out of the markup, including strings that look like MKX tags.
  const labels = new Map(choices.map(([, text], index) => ['opt_' + index, text]));
  const ids = [...labels.keys()];
  const source = '<ChoiceGroup bindSlot="choice" maxSelect="1">' +
    ids.map(id => '<Choice value="' + id + '"/>').join('') + '</ChoiceGroup>';
  const picked = ids[choices.findIndex(([key]) => key === selected)];
  return <MkxBlock mode="prompt" declaredSlots={choiceSlots} source={source} choiceLabels={labels} fallback={label}
    readOnly={busy} slotValues={{ choice: { kind: 'structured', value: { kind: 'selection', ids: picked ? [picked] : [] } } }}
    onSlotChange={(_, __, value) => {
      if (value.kind !== 'structured') return;
      const [id] = readStringList(value.value.ids);
      const choice = id && choices[ids.indexOf(id)];
      if (choice) onSelect(choice[0]);
    }} />;
}
