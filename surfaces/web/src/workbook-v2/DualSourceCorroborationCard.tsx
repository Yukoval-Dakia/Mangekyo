import { useState } from 'react';

export type CorroborationRelationView = 'supports' | 'contradicts' | 'scope_mismatch' | 'insufficient';

export type DualSourceCorroborationView = {
  readonly taskId: string;
  readonly claim: string;
  readonly sourceA: {
    readonly sourceId: string;
    readonly title: string;
    readonly rev: number;
    readonly spans: readonly { readonly spanId: string; readonly label: string; readonly quote: string }[];
  };
  readonly sourceB: {
    readonly sourceId: string;
    readonly title: string;
    readonly rev: number;
    readonly spans: readonly { readonly spanId: string; readonly label: string; readonly quote: string }[];
  };
};

export type DualSourceEvaluationView = {
  readonly taskId: string;
  readonly verdict: 'correct' | 'incorrect' | 'unknown';
  readonly diagnosis: 'verified_corroboration' | 'not_read' | 'over_inferred' | 'open_interpretation';
  readonly explanation: string;
};

const RELATION_LABELS: readonly { readonly id: CorroborationRelationView; readonly label: string }[] = [
  { id: 'supports', label: '相互印证' },
  { id: 'contradicts', label: '直接冲突' },
  { id: 'scope_mismatch', label: '适用边界不一致（推过头）' },
  { id: 'insufficient', label: '依据不足' },
];

/**
 * Wave E · A5 双源原件鉴证卡片（并列冻结原件，前端不持有标答键，拆分没读到 vs 推过头）
 */
export function DualSourceCorroborationCard({
  task,
  onSubmit,
}: {
  readonly task: DualSourceCorroborationView;
  readonly onSubmit: (payload: {
    readonly selectedAnchorAId: string;
    readonly selectedAnchorBId: string;
    readonly selectedRelation: CorroborationRelationView;
  }) => DualSourceEvaluationView | Promise<DualSourceEvaluationView>;
}) {
  const [anchorA, setAnchorA] = useState<string | null>(null);
  const [anchorB, setAnchorB] = useState<string | null>(null);
  const [relation, setRelation] = useState<CorroborationRelationView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<DualSourceEvaluationView | null>(null);

  const locked = busy || result !== null;

  const submit = async () => {
    if (!anchorA || !anchorB || !relation || locked) return;
    setBusy(true);
    setError('');
    try {
      setResult(await onSubmit({ selectedAnchorAId: anchorA, selectedAnchorBId: anchorB, selectedRelation: relation }));
    } catch {
      setError('双源鉴证核验暂未完成，请重试。');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="wbv2-card" aria-label="双源原件鉴证">
      <header>
        <strong>双源原件鉴证 · 精确引文与关系核对</strong>
        <p>{task.claim}</p>
      </header>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
        <div>
          <h4>
            原件 A：{task.sourceA.title}（v{task.sourceA.rev}）
          </h4>
          {task.sourceA.spans.map((span) => (
            <button
              key={span.spanId}
              type="button"
              disabled={locked}
              aria-pressed={anchorA === span.spanId}
              onClick={() => setAnchorA(span.spanId)}
              className={anchorA === span.spanId ? 'wbv2-bt-chip wbv2-bt-chip--amber' : 'wbv2-bt-chip'}
            >
              {span.label}：{span.quote}
            </button>
          ))}
        </div>
        <div>
          <h4>
            原件 B：{task.sourceB.title}（v{task.sourceB.rev}）
          </h4>
          {task.sourceB.spans.map((span) => (
            <button
              key={span.spanId}
              type="button"
              disabled={locked}
              aria-pressed={anchorB === span.spanId}
              onClick={() => setAnchorB(span.spanId)}
              className={anchorB === span.spanId ? 'wbv2-bt-chip wbv2-bt-chip--amber' : 'wbv2-bt-chip'}
            >
              {span.label}：{span.quote}
            </button>
          ))}
        </div>
      </div>
      <div role="group" aria-label="判定两处原件关系">
        {RELATION_LABELS.map((item) => (
          <label key={item.id} style={{ marginRight: 12 }}>
            <input
              type="radio"
              name={`corroboration-${task.taskId}`}
              checked={relation === item.id}
              disabled={locked}
              onChange={() => setRelation(item.id)}
            />{' '}
            {item.label}
          </label>
        ))}
      </div>
      <button
        type="button"
        className="wbv2-action"
        disabled={!anchorA || !anchorB || !relation || locked}
        onClick={() => void submit()}
      >
        {busy ? '核验中…' : '锁定引文与关系判定'}
      </button>
      {error && <p role="alert">{error}</p>}
      {result && (
        <div role="status">
          <p>
            <strong>
              {result.diagnosis === 'verified_corroboration'
                ? '引文与关系双命中'
                : result.diagnosis === 'not_read'
                  ? '定位偏差（疑似没读到关键原句）'
                  : result.diagnosis === 'over_inferred'
                    ? '引文准确但关系偏差（疑似推过头）'
                    : '开放解读（保守记为 unknown）'}
            </strong>{' '}
            · {result.explanation}
          </p>
        </div>
      )}
    </section>
  );
}
