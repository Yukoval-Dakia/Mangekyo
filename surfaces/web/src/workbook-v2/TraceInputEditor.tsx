import { useState, type KeyboardEvent } from 'react';
import { isRecord, readArray } from '../shared/safe-values.ts';
import { isImeComposing } from '../ui/ime';

export type TraceStepEntry = { readonly step: string; readonly value?: string | undefined };

export function parseTraceSteps(raw: unknown): TraceStepEntry[] {
  return readArray<TraceStepEntry>(raw, item => {
    if (!isRecord(item) || typeof item.step !== 'string') return null;
    const value = item.value == null ? undefined : String(item.value);
    return { step: item.step, ...(value !== undefined ? { value } : {}) };
  });
}

export function TraceInputEditor({
  label, steps, disabled, onChange,
}: {
  readonly label: string;
  readonly steps: readonly TraceStepEntry[];
  readonly disabled: boolean;
  readonly onChange: (next: readonly TraceStepEntry[]) => void;
}) {
  const [draftStep, setDraftStep] = useState('');
  const [draftValue, setDraftValue] = useState('');

  function addStep() {
    const clean = draftStep.trim();
    if (!clean || disabled) return;
    const val = draftValue.trim();
    onChange([...steps, { step: clean, ...(val ? { value: val } : {}) }]);
    setDraftStep('');
    setDraftValue('');
  }

  function moveStep(index: number, delta: -1 | 1) {
    const target = index + delta;
    if (target < 0 || target >= steps.length) return;
    const next = [...steps];
    [next[index], next[target]] = [next[target]!, next[index]!];
    onChange(next);
  }

  const onEnter = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter' && !isImeComposing(event)) { event.preventDefault(); addStep(); }
  };

  return (
    <div className="wbv2-trace-editor" role="group" aria-label={`${label} 过程步骤`}>
      {steps.length > 0 && (
        <ol className="wbv2-trace-list">
          {steps.map((entry, index) => (
            <li key={index} className="wbv2-trace-row">
              <span className="wbv2-trace-index">{index + 1}.</span>
              <input
                type="text" value={entry.step} disabled={disabled} aria-label={`第 ${index + 1} 步描述`} placeholder="步骤说明"
                onChange={e => onChange(steps.map((s, i) => (i === index ? { ...s, step: e.currentTarget.value } : s)))}
              />
              <input
                type="text" value={entry.value ?? ''} disabled={disabled} aria-label={`第 ${index + 1} 步数值或结果`} placeholder="中间结果（选填）"
                onChange={e => {
                  const v = e.currentTarget.value;
                  onChange(steps.map((s, i) => (i === index ? { ...s, value: v.length ? v : undefined } : s)));
                }}
              />
              <div className="wbv2-trace-actions">
                <button type="button" className="text-button" disabled={disabled || index === 0} onClick={() => moveStep(index, -1)}>上移</button>
                <button type="button" className="text-button" disabled={disabled || index === steps.length - 1} onClick={() => moveStep(index, 1)}>下移</button>
                <button type="button" className="text-button danger" disabled={disabled} onClick={() => onChange(steps.filter((_, i) => i !== index))}>删除</button>
              </div>
            </li>
          ))}
        </ol>
      )}
      <div className="wbv2-trace-add">
        <input type="text" value={draftStep} disabled={disabled} aria-label={`添加 ${label} 过程步骤`}
          placeholder="输入下一步推导或构造操作…" onChange={e => setDraftStep(e.currentTarget.value)} onKeyDown={onEnter} />
        <input type="text" value={draftValue} disabled={disabled} aria-label="中间数值或表达式（选填）"
          placeholder="中间结果（选填）" onChange={e => setDraftValue(e.currentTarget.value)} onKeyDown={onEnter} />
        <button type="button" className="tonal-button" disabled={disabled || !draftStep.trim()} onClick={addStep}>添加步骤</button>
      </div>
    </div>
  );
}
