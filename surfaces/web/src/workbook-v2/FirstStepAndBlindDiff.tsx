import { useState } from 'react';

export type FirstStepPromptView = {
  readonly taskId: string;
  readonly promptConditions: readonly { readonly id: string; readonly text: string }[];
  readonly options: readonly { readonly id: string; readonly label: string }[];
};

export type FirstStepCommitPayload = {
  readonly selectedStepId: string;
  readonly highlightedConditionIds: readonly string[];
};

export type FirstStepEvaluationView = {
  readonly taskId: string;
  readonly verdict: 'correct' | 'incorrect' | 'unknown';
  readonly diagnosedStage: 'reading' | 'modeling' | 'strategy' | null;
  readonly explanation: string;
};

function failureStageLabel(stage: FirstStepEvaluationView['diagnosedStage']): string {
  if (stage === 'reading') return '疑似审题漏条件';
  if (stage === 'modeling') return '疑似概念建模偏差';
  if (stage === 'strategy') return '疑似策略路径偏差';
  return '建议复核入口条件';
}

/**
 * A2 · 只做第一步 + N5.1 可选题干条件高亮锚定（无自动提示雷达、前端不持有标答）
 */
export function FirstStepHighlightCard({
  spec,
  onSubmit,
}: {
  readonly spec: FirstStepPromptView;
  readonly onSubmit: (commit: FirstStepCommitPayload) => FirstStepEvaluationView | Promise<FirstStepEvaluationView>;
}) {
  const [highlighted, setHighlighted] = useState<readonly string[]>([]);
  const [selectedStepId, setSelectedStepId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<FirstStepEvaluationView | null>(null);

  const locked = busy || result !== null;

  const toggleCondition = (id: string) => {
    if (locked) return;
    setHighlighted((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
  };

  const lockCommit = async () => {
    if (!selectedStepId || locked) return;
    setBusy(true);
    setError('');
    try {
      const evalRes = await onSubmit({
        selectedStepId,
        highlightedConditionIds: highlighted,
      });
      setResult(evalRes);
    } catch {
      setError('首步核验暂未完成，请重试。');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="wbv2-card" aria-label="只做第一步与可选条件高亮">
      <header>
        <strong>只做第一步 · 选路微练</strong>
        <p>可轻点划出你认为关键的题干条件（纯可选，不强制），锁定首步入口后再揭晓。</p>
      </header>
      <div role="group" aria-label="可选题干条件高亮">
        {spec.promptConditions.map((cond) => {
          const active = highlighted.includes(cond.id);
          return (
            <button
              key={cond.id}
              type="button"
              disabled={locked}
              aria-pressed={active}
              onClick={() => toggleCondition(cond.id)}
              className={active ? 'wbv2-bt-chip wbv2-bt-chip--amber' : 'wbv2-bt-chip'}
            >
              {cond.text}
            </button>
          );
        })}
      </div>
      <ul>
        {spec.options.map((opt) => (
          <li key={opt.id}>
            <label>
              <input
                type="radio"
                name={`first-step-${spec.taskId}`}
                checked={selectedStepId === opt.id}
                disabled={locked}
                onChange={() => setSelectedStepId(opt.id)}
              />{' '}
              {opt.label}
            </label>
          </li>
        ))}
      </ul>
      <button
        type="button"
        className="wbv2-action"
        disabled={!selectedStepId || locked}
        onClick={() => void lockCommit()}
      >
        {busy ? '核验中…' : '锁定第一步'}
      </button>
      {error && <p role="alert">{error}</p>}
      {result && (
        <div role="status">
          <p>
            <strong>
              {result.verdict === 'correct'
                ? '首步入口合理'
                : result.verdict === 'unknown'
                  ? '存在多种理解（保守记为 unknown）'
                  : `入口偏离（${failureStageLabel(result.diagnosedStage)}）`}
            </strong>{' '}
            · {result.explanation}
          </p>
        </div>
      )}
    </section>
  );
}

export type BlindDiffDuelView = {
  readonly duelId: string;
  readonly prompt: string;
  readonly slots: readonly [
    { readonly slot: 'A'; readonly lines: readonly string[] },
    { readonly slot: 'B'; readonly lines: readonly string[] },
  ];
};

export type BlindDiffVerdictPayload = {
  readonly selectedDivergenceLine: number;
  readonly chosenValidSlot: 'A' | 'B';
};

export type BlindDiffEvaluationView = {
  readonly duelId: string;
  readonly divergenceHit: boolean;
  readonly verdictHit: boolean;
  readonly scoreNorm: number;
  readonly selfReflectionReveal: string | null;
};

/**
 * A8 · Owner 特赦 N2.4 双稿盲审对决（匿名并排对比，前端不持有作者映射，交后揭晓自省彩蛋）
 */
export function BlindDiffDuelCard({
  duel,
  onSubmit,
}: {
  readonly duel: BlindDiffDuelView;
  readonly onSubmit: (verdict: BlindDiffVerdictPayload) => BlindDiffEvaluationView | Promise<BlindDiffEvaluationView>;
}) {
  const [selectedLine, setSelectedLine] = useState<number | null>(null);
  const [chosenSlot, setChosenSlot] = useState<'A' | 'B' | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<BlindDiffEvaluationView | null>(null);

  const locked = busy || result !== null;
  const maxLines = Math.max(duel.slots[0].lines.length, duel.slots[1].lines.length);

  const lockVerdict = async () => {
    if (selectedLine === null || chosenSlot === null || locked) return;
    setBusy(true);
    setError('');
    try {
      const evalRes = await onSubmit({
        selectedDivergenceLine: selectedLine,
        chosenValidSlot: chosenSlot,
      });
      setResult(evalRes);
    } catch {
      setError('盲审裁决暂未提交成功，请重试。');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="wbv2-card" aria-label="双稿盲审对决">
      <header>
        <strong>双稿盲审对决（匿名对比）</strong>
        <p>{duel.prompt} · 先圈出两份匿名解法的关键分歧行并裁决哪份成立，锁定后再揭晓来源。</p>
      </header>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
        {duel.slots.map((slot) => (
          <div key={slot.slot}>
            <h4>匿名方案 {slot.slot}</h4>
            <ol>
              {slot.lines.map((line, idx) => (
                <li key={idx}>{line}</li>
              ))}
            </ol>
          </div>
        ))}
      </div>
      <div>
        <span>关键分歧行：</span>
        {Array.from({ length: maxLines }, (_, idx) => idx + 1).map((lineNo) => (
          <button
            key={lineNo}
            type="button"
            disabled={locked}
            aria-pressed={selectedLine === lineNo}
            onClick={() => setSelectedLine(lineNo)}
            className={selectedLine === lineNo ? 'wbv2-bt-chip wbv2-bt-chip--amber' : 'wbv2-bt-chip'}
          >
            第 {lineNo} 行
          </button>
        ))}
      </div>
      <div>
        <span>裁决更严谨的方案：</span>
        {(['A', 'B'] as const).map((slot) => (
          <label key={slot} style={{ marginRight: 12 }}>
            <input
              type="radio"
              name={`blind-diff-${duel.duelId}`}
              checked={chosenSlot === slot}
              disabled={locked}
              onChange={() => setChosenSlot(slot)}
            />{' '}
            方案 {slot}
          </label>
        ))}
      </div>
      <button
        type="button"
        className="wbv2-action"
        disabled={selectedLine === null || chosenSlot === null || locked}
        onClick={() => void lockVerdict()}
      >
        {busy ? '核验中…' : '锁定裁决并揭晓'}
      </button>
      {error && <p role="alert">{error}</p>}
      {result && (
        <div role="status">
          <p>
            <strong>
              {result.divergenceHit && result.verdictHit
                ? '分歧行与裁决双命中'
                : `得分率 ${Math.round(result.scoreNorm * 100)}%（分歧行${result.divergenceHit ? '命中' : '偏差'} · 裁决${result.verdictHit ? '命中' : '偏差'}）`}
            </strong>
          </p>
          {result.selfReflectionReveal && <p>{result.selfReflectionReveal}</p>}
        </div>
      )}
    </section>
  );
}
