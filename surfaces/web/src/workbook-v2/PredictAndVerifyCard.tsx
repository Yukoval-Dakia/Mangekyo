import { useState } from 'react';

export type PredictAndVerifyView = {
  readonly taskId: string;
  readonly prompt: string;
  readonly predictionOptions: readonly { readonly id: string; readonly label: string }[];
  readonly outputFields: readonly { readonly checkId: string; readonly label: string; readonly placeholder?: string }[];
};

export type PredictAndVerifyOutcomeView = {
  readonly taskId: string;
  readonly verdict: 'correct' | 'incorrect' | 'unknown';
  readonly predictionHit: boolean;
  readonly allChecksPassed: boolean;
  readonly scoreNorm: number;
  readonly helpExposure: boolean;
  readonly writesObserved: boolean;
  readonly checkResults: readonly { readonly checkId: string; readonly label: string; readonly passed: boolean }[];
  readonly explanation: string;
};

/**
 * Wave E · A6 先锁预测、按契约验收工件（首交静默锁定预测与输出，揭幕后才开放探索且不写独立掌握度）
 */
export function PredictAndVerifyCard({
  spec,
  onSubmit,
}: {
  readonly spec: PredictAndVerifyView;
  readonly onSubmit: (payload: {
    readonly phase: 'initial_locked_commit' | 'post_reveal_exploration';
    readonly lockedPredictionId: string;
    readonly observedOutputs: Readonly<Record<string, string>>;
  }) => PredictAndVerifyOutcomeView | Promise<PredictAndVerifyOutcomeView>;
}) {
  const [predictionId, setPredictionId] = useState<string | null>(null);
  const [outputs, setOutputs] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [initialResult, setInitialResult] = useState<PredictAndVerifyOutcomeView | null>(null);
  const [exploreResult, setExploreResult] = useState<PredictAndVerifyOutcomeView | null>(null);

  const phase: 'initial_locked_commit' | 'post_reveal_exploration' =
    initialResult === null ? 'initial_locked_commit' : 'post_reveal_exploration';

  const submit = async () => {
    if (!predictionId || busy) return;
    setBusy(true);
    setError('');
    try {
      const res = await onSubmit({ phase, lockedPredictionId: predictionId, observedOutputs: outputs });
      if (phase === 'initial_locked_commit') setInitialResult(res);
      else setExploreResult(res);
    } catch {
      setError('契约验收暂未完成，请重试。');
    } finally {
      setBusy(false);
    }
  };

  const activeResult = exploreResult ?? initialResult;

  return (
    <section className="wbv2-card" aria-label="先锁预测按契约验收">
      <header>
        <strong>先锁预测 · 按契约验收工件</strong>
        <p>
          {spec.prompt}
          {phase === 'post_reveal_exploration'
            ? '（当前为揭幕后探索态：复测结果记入曝光，不修改独立掌握度）'
            : '（首交前隐藏验收用例，先锁定预测与工件输出）'}
        </p>
      </header>
      <div>
        <span>1. 先锁定你的结果预测：</span>
        <ul>
          {spec.predictionOptions.map((opt) => (
            <li key={opt.id}>
              <label>
                <input
                  type="radio"
                  name={`predict-${spec.taskId}`}
                  checked={predictionId === opt.id}
                  disabled={busy}
                  onChange={() => setPredictionId(opt.id)}
                />{' '}
                {opt.label}
              </label>
            </li>
          ))}
        </ul>
      </div>
      <div>
        <span>2. 提交待验收输出：</span>
        {spec.outputFields.map((field) => (
          <label key={field.checkId} style={{ display: 'block', marginTop: 6 }}>
            {field.label}：
            <input
              type="text"
              disabled={busy}
              placeholder={field.placeholder ?? '输入预期输出'}
              value={outputs[field.checkId] ?? ''}
              onChange={(e) => setOutputs((prev) => ({ ...prev, [field.checkId]: e.target.value }))}
            />
          </label>
        ))}
      </div>
      <button type="button" className="wbv2-action" disabled={!predictionId || busy} onClick={() => void submit()}>
        {busy ? '验收中…' : phase === 'initial_locked_commit' ? '锁定预测并按契约验收' : '揭幕后探索复测（不计独立掌握）'}
      </button>
      {error && <p role="alert">{error}</p>}
      {activeResult && (
        <div role="status">
          <p>
            <strong>
              {activeResult.verdict === 'correct'
                ? '预测与隐藏契约全部通过'
                : activeResult.verdict === 'unknown'
                  ? '上游失灵（归因保留为 unknown）'
                  : `得分率 ${Math.round(activeResult.scoreNorm * 100)}%`}
            </strong>{' '}
            · {activeResult.writesObserved ? '已计入独立证据' : '未计入独立掌握度'} · {activeResult.explanation}
          </p>
          <ul>
            {activeResult.checkResults.map((chk) => (
              <li key={chk.checkId}>
                {chk.passed ? '✓' : '✗'} {chk.label}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
