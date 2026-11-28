import { useState } from 'react';

export type SensoryEvalMode = 'formal' | 'draft';

export type SensoryAnchorPrompt =
  | { readonly kind: 'precipitate_timeline'; readonly frameCount: number }
  | { readonly kind: 'reagent_protocol' }
  | { readonly kind: 'vector_dial_2d' };

export type SensoryAnchorSubmission =
  | { readonly kind: 'precipitate_timeline'; readonly frames: readonly string[] }
  | { readonly kind: 'reagent_protocol'; readonly order: readonly string[]; readonly heated: boolean }
  | { readonly kind: 'vector_dial_2d'; readonly angleDeg: number };

export type SensoryEvaluationOutcome = {
  readonly kind: SensoryAnchorPrompt['kind'];
  readonly mode: SensoryEvalMode;
  readonly matched: boolean;
  readonly scoreNorm: number;
  readonly writesObserved: boolean;
  readonly facets: readonly { readonly facet: string; readonly passed: boolean; readonly detail: string }[];
};

type SwatchOption = { readonly id: string; readonly hex: string; readonly ariaLabel: string };

const DEFAULT_SWATCHES: readonly SwatchOption[] = [
  { id: 'white', hex: '#f4f4f0', ariaLabel: '色态 A' },
  { id: 'gray_green', hex: '#7f9b86', ariaLabel: '色态 B' },
  { id: 'red_brown', hex: '#8b3a2b', ariaLabel: '色态 C' },
  { id: 'light_yellow', hex: '#f2e088', ariaLabel: '色态 D' },
  { id: 'yellow', hex: '#e2b922', ariaLabel: '色态 E' },
  { id: 'blue', hex: '#3478c6', ariaLabel: '色态 F' },
];

export type SensoryAnchorLabProps = {
  readonly task: SensoryAnchorPrompt;
  readonly prompt: string;
  readonly mode?: SensoryEvalMode;
  readonly reagentChoices?: readonly { readonly id: string; readonly symbol: string }[];
  readonly swatches?: readonly SwatchOption[];
  readonly onSubmit: (
    submission: SensoryAnchorSubmission,
    mode: SensoryEvalMode,
  ) => SensoryEvaluationOutcome | Promise<SensoryEvaluationOutcome>;
};

/**
 * A7 (Owner-pardoned N3.3 Lean Edition) lightweight 2D SVG sensory anchor micro-practice widget.
 * Silent-first in formal mode: learner locks selection before deterministic 0-LLM facet feedback reveals,
 * and no expected answer key is ever shipped to browser component props.
 */
export function SensoryAnchorLab({
  task,
  prompt,
  mode = 'formal',
  reagentChoices = [
    { id: 'NaOH+CuSO4_mixed', symbol: 'NaOH + CuSO₄ (先混匀)' },
    { id: 'NaOH_first', symbol: '先加 NaOH' },
    { id: 'CuSO4_second', symbol: '后滴 CuSO₄' },
  ],
  swatches = DEFAULT_SWATCHES,
  onSubmit,
}: SensoryAnchorLabProps) {
  const [frames, setFrames] = useState<string[]>(() =>
    task.kind === 'precipitate_timeline' ? Array.from({ length: Math.max(1, task.frameCount) }, () => '') : [],
  );
  const [order, setOrder] = useState<string[]>([]);
  const [heated, setHeated] = useState(false);
  const [angleDeg, setAngleDeg] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [outcome, setOutcome] = useState<SensoryEvaluationOutcome | null>(null);

  const locked = busy || (mode === 'formal' && outcome !== null);

  async function submit() {
    if (locked) return;
    setBusy(true);
    setError('');
    try {
      const submission: SensoryAnchorSubmission =
        task.kind === 'precipitate_timeline'
          ? { kind: 'precipitate_timeline', frames }
          : task.kind === 'reagent_protocol'
            ? { kind: 'reagent_protocol', order, heated }
            : { kind: 'vector_dial_2d', angleDeg };
      const result = await onSubmit(submission, mode);
      setOutcome(result);
    } catch {
      setError('核验暂时未能完成，请重试。');
    } finally {
      setBusy(false);
    }
  }

  const rad = (angleDeg * Math.PI) / 180;
  const vx = 60 + Math.cos(rad) * 42;
  const vy = 60 - Math.sin(rad) * 42;

  return (
    <section className="study-cards" aria-label="2D 轻感官锚点微提取">
      <p>
        <strong>{mode === 'formal' ? '正式静音微提取' : '探索草稿模式（不计掌握度）'}</strong> · {prompt}
      </p>

      {task.kind === 'precipitate_timeline' && (
        <div>
          {frames.map((selected, idx) => (
            <div key={idx} role="group" aria-label={`时间轴第 ${idx + 1} 帧`}>
              <span>第 {idx + 1} 帧：</span>
              {swatches.map((sw) => (
                <button
                  key={sw.id}
                  type="button"
                  disabled={locked}
                  aria-label={sw.ariaLabel}
                  aria-pressed={selected === sw.id}
                  onClick={() => setFrames((prev) => prev.map((v, i) => (i === idx ? sw.id : v)))}
                  style={{
                    width: 28,
                    height: 28,
                    marginRight: 6,
                    borderRadius: 6,
                    background: sw.hex,
                    border: selected === sw.id ? '3px solid #111' : '1px solid #888',
                  }}
                />
              ))}
            </div>
          ))}
        </div>
      )}

      {task.kind === 'reagent_protocol' && (
        <div>
          <div>
            {reagentChoices.map((choice) => (
              <button
                key={choice.id}
                type="button"
                disabled={locked}
                onClick={() => setOrder((prev) => [...prev, choice.id])}
              >
                + {choice.symbol}
              </button>
            ))}
            <button type="button" disabled={locked} onClick={() => setOrder([])}>
              清空顺序
            </button>
          </div>
          <p>当前操作序列：{order.length ? order.join(' → ') : '未选择'}</p>
          <label>
            <input type="checkbox" disabled={locked} checked={heated} onChange={(e) => setHeated(e.target.checked)} />{' '}
            需要水浴/加热
          </label>
        </div>
      )}

      {task.kind === 'vector_dial_2d' && (
        <div>
          <svg width="120" height="120" viewBox="0 0 120 120" role="img" aria-label={`二维方向盘 ${angleDeg} 度`}>
            <circle cx="60" cy="60" r="48" fill="none" stroke="currentColor" strokeOpacity="0.3" />
            <line x1="60" y1="60" x2={vx} y2={vy} stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
            <circle cx={vx} cy={vy} r="4" fill="currentColor" />
          </svg>
          <label>
            方向角（0°–355°）：
            <input
              type="range"
              min={0}
              max={355}
              step={5}
              disabled={locked}
              value={angleDeg}
              onChange={(e) => setAngleDeg(Number(e.target.value))}
            />{' '}
            {angleDeg}°
          </label>
        </div>
      )}

      <div className="study-actions">
        <button type="button" className="primary-button" disabled={locked} onClick={() => void submit()}>
          {busy ? '核验中…' : mode === 'formal' ? '锁定并核验' : '试测（仅草稿）'}
        </button>
      </div>

      {error && <p role="alert">{error}</p>}

      {outcome && (
        <div role="status">
          <p>
            <strong>{outcome.matched ? '全部命中' : `部分偏差（得分率 ${Math.round(outcome.scoreNorm * 100)}%）`}</strong>
            {outcome.writesObserved ? ' · 记入 memory_discrimination 证据' : ' · 探索草稿不写掌握度'}
          </p>
          <ul>
            {outcome.facets.map((f) => (
              <li key={f.facet}>
                {f.passed ? '✓' : '✗'} {f.detail}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
