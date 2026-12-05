import { useState } from 'react';
import { isImeComposing } from '../ui/ime';

export type TraceStepEntry = {
  readonly step: string;
  readonly value?: string | undefined;
};

export function parseTraceSteps(raw: unknown): TraceStepEntry[] {
  if (!Array.isArray(raw)) return [];
  const steps: TraceStepEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as { step?: unknown; value?: unknown };
    if (typeof rec.step !== 'string') continue;
    const value = rec.value === undefined || rec.value === null ? undefined : String(rec.value);
    steps.push({ step: rec.step, ...(value !== undefined ? { value } : {}) });
  }
  return steps;
}

export function TraceInputEditor({
  label,
  steps,
  disabled,
  onChange,
}: {
  readonly label: string;
  readonly steps: readonly TraceStepEntry[];
  readonly disabled: boolean;
  readonly onChange: (next: readonly TraceStepEntry[]) => void;
}) {
  const [draftStep, setDraftStep] = useState('');
  const [draftValue, setDraftValue] = useState('');

  function commit(next: readonly TraceStepEntry[]) {
    onChange(next);
  }

  function addStep() {
    const clean = draftStep.trim();
    if (!clean || disabled) return;
    const val = draftValue.trim();
    commit([...steps, { step: clean, ...(val ? { value: val } : {}) }]);
    setDraftStep('');
    setDraftValue('');
  }

  function updateStep(index: number, patch: Partial<TraceStepEntry>) {
    const next = steps.map((entry, idx) => (idx === index ? { ...entry, ...patch } : entry));
    commit(next);
  }

  function moveStep(index: number, delta: -1 | 1) {
    const target = index + delta;
    if (target < 0 || target >= steps.length) return;
    const next = [...steps];
    const [picked] = next.splice(index, 1);
    next.splice(target, 0, picked!);
    commit(next);
  }

  function removeStep(index: number) {
    commit(steps.filter((_, idx) => idx !== index));
  }

  return (
    <div className="wbv2-trace-editor" role="group" aria-label={`${label} 过程步骤`}>
      {steps.length > 0 && (
        <ol className="wbv2-trace-list">
          {steps.map((entry, index) => (
            <li key={index} className="wbv2-trace-row">
              <span className="wbv2-trace-index">{index + 1}.</span>
              <input
                type="text"
                value={entry.step}
                disabled={disabled}
                aria-label={`第 ${index + 1} 步描述`}
                placeholder="步骤说明"
                onChange={(event) => updateStep(index, { step: event.currentTarget.value })}
              />
              <input
                type="text"
                value={entry.value ?? ''}
                disabled={disabled}
                aria-label={`第 ${index + 1} 步数值或结果`}
                placeholder="中间结果（选填）"
                onChange={(event) => {
                  const v = event.currentTarget.value;
                  updateStep(index, { value: v.length ? v : undefined });
                }}
              />
              <div className="wbv2-trace-actions">
                <button
                  type="button"
                  className="text-button"
                  disabled={disabled || index === 0}
                  onClick={() => moveStep(index, -1)}
                >
                  上移
                </button>
                <button
                  type="button"
                  className="text-button"
                  disabled={disabled || index === steps.length - 1}
                  onClick={() => moveStep(index, 1)}
                >
                  下移
                </button>
                <button
                  type="button"
                  className="text-button danger"
                  disabled={disabled}
                  onClick={() => removeStep(index)}
                >
                  删除
                </button>
              </div>
            </li>
          ))}
        </ol>
      )}
      <div className="wbv2-trace-add">
        <input
          type="text"
          value={draftStep}
          disabled={disabled}
          aria-label={`添加 ${label} 过程步骤`}
          placeholder="输入下一步推导或构造操作…"
          onChange={(event) => setDraftStep(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !isImeComposing(event)) {
              event.preventDefault();
              addStep();
            }
          }}
        />
        <input
          type="text"
          value={draftValue}
          disabled={disabled}
          aria-label="中间数值或表达式（选填）"
          placeholder="中间结果（选填）"
          onChange={(event) => setDraftValue(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !isImeComposing(event)) {
              event.preventDefault();
              addStep();
            }
          }}
        />
        <button
          type="button"
          className="tonal-button"
          disabled={disabled || !draftStep.trim()}
          onClick={addStep}
        >
          添加步骤
        </button>
      </div>
    </div>
  );
}
