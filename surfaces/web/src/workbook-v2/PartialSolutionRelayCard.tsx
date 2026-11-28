import { useState } from 'react';

export type PartialSolutionRelayView = {
  readonly taskId: string;
  readonly prompt: string;
  readonly givenSteps: readonly { readonly stepId: string; readonly label: string; readonly body: string }[];
  readonly targetSlotPrompt: string;
  readonly options: readonly { readonly id: string; readonly label: string }[];
};

export type PartialSolutionRelayOutcome = {
  readonly taskId: string;
  readonly verdict: 'correct' | 'incorrect' | 'unknown';
  readonly givenStepsCredited: false;
  readonly helpExposure: boolean;
  readonly nextAction: 'fade_scaffold_reverify' | 'retry_target_step' | 'clarify_target';
  readonly explanation: string;
};

/**
 * A3 · 半成品接力卡片（明示已给支架不计掌握度，前端不持有标答）
 */
export function PartialSolutionRelayCard({
  spec,
  onSubmit,
  onRequestFadeReverify,
}: {
  readonly spec: PartialSolutionRelayView;
  readonly onSubmit: (
    payload: { readonly selectedOptionId: string },
  ) => PartialSolutionRelayOutcome | Promise<PartialSolutionRelayOutcome>;
  readonly onRequestFadeReverify?: () => void;
}) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [outcome, setOutcome] = useState<PartialSolutionRelayOutcome | null>(null);

  const locked = busy || outcome !== null;

  const submit = async () => {
    if (!selectedId || locked) return;
    setBusy(true);
    setError('');
    try {
      const res = await onSubmit({ selectedOptionId: selectedId });
      setOutcome(res);
    } catch {
      setError('接力核验暂未完成，请重试。');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="wbv2-card" aria-label="半成品接力微练">
      <header>
        <strong>半成品接力 · 卡点工序微练</strong>
        <p>{spec.prompt}</p>
      </header>
      <div aria-label="已给前置步骤支架">
        <small>已给步骤（仅作支架，不计入能力掌握度）：</small>
        <ol>
          {spec.givenSteps.map((step) => (
            <li key={step.stepId}>
              <strong>{step.label}</strong>：{step.body}
            </li>
          ))}
        </ol>
      </div>
      <div>
        <p>
          <strong>待接力工序：</strong>
          {spec.targetSlotPrompt}
        </p>
        <ul>
          {spec.options.map((opt) => (
            <li key={opt.id}>
              <label>
                <input
                  type="radio"
                  name={`relay-${spec.taskId}`}
                  checked={selectedId === opt.id}
                  disabled={locked}
                  onChange={() => setSelectedId(opt.id)}
                />{' '}
                {opt.label}
              </label>
            </li>
          ))}
        </ul>
      </div>
      <button
        type="button"
        className="wbv2-action"
        disabled={!selectedId || locked}
        onClick={() => void submit()}
      >
        {busy ? '核验中…' : '提交当前接力步骤'}
      </button>
      {error && <p role="alert">{error}</p>}
      {outcome && (
        <div role="status">
          <p>
            <strong>
              {outcome.verdict === 'correct'
                ? outcome.helpExposure
                  ? '步骤匹配（支架含提示，记为曝光辅助）'
                  : '目标工序接力成功'
                : outcome.verdict === 'unknown'
                  ? '存在合理歧义（记为 unknown）'
                  : '目标工序存在偏差'}
            </strong>{' '}
            · {outcome.explanation}
          </p>
          {outcome.nextAction === 'fade_scaffold_reverify' && onRequestFadeReverify && (
            <button type="button" className="wbv2-action" onClick={onRequestFadeReverify}>
              进入撤支架新变式复验
            </button>
          )}
        </div>
      )}
    </section>
  );
}
