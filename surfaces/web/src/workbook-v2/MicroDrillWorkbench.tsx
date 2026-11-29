import { useEffect, useState } from 'react';
import { api } from '../api';
import { SensoryAnchorLab, type SensoryAnchorPrompt, type SensoryEvaluationOutcome } from '../sensory-anchor-lab';
import {
  BlindDiffDuelCard,
  FirstStepHighlightCard,
  type BlindDiffDuelView,
  type BlindDiffEvaluationView,
  type FirstStepEvaluationView,
  type FirstStepPromptView,
} from './FirstStepAndBlindDiff';
import {
  PartialSolutionRelayCard,
  type PartialSolutionRelayOutcome,
  type PartialSolutionRelayView,
} from './PartialSolutionRelayCard';
import {
  DualSourceCorroborationCard,
  type DualSourceCorroborationView,
  type DualSourceEvaluationView,
} from './DualSourceCorroborationCard';
import {
  PredictAndVerifyCard,
  type PredictAndVerifyOutcomeView,
  type PredictAndVerifyView,
} from './PredictAndVerifyCard';

type DrillTab = 'first_step' | 'partial_relay' | 'dual_source' | 'predict_verify' | 'sensory_anchor' | 'blind_diff';

type MicroDrillCatalog = {
  readonly firstStep: readonly FirstStepPromptView[];
  readonly partialRelay: readonly PartialSolutionRelayView[];
  readonly dualSource: readonly DualSourceCorroborationView[];
  readonly predictVerify: readonly PredictAndVerifyView[];
  readonly sensoryAnchor: readonly { readonly taskId: string; readonly prompt: string; readonly task: SensoryAnchorPrompt }[];
  readonly blindDiff: readonly BlindDiffDuelView[];
};

export type TodayAsymmetricRecipeSummary = {
  readonly recipeId: string;
  readonly subjectLabel: string;
  readonly totalBudgetMinutes: number;
  readonly tracks: readonly {
    readonly track: 'memory' | 'fluency' | 'construction' | 'context_input';
    readonly maxMinutes: number;
    readonly revisitDays: number;
    readonly enabled: boolean;
  }[];
};

const TABS: readonly { readonly id: DrillTab; readonly label: string }[] = [
  { id: 'first_step', label: 'A2 只做第一步' },
  { id: 'partial_relay', label: 'A3 半成品接力' },
  { id: 'dual_source', label: 'A5 双源鉴证' },
  { id: 'predict_verify', label: 'A6 先锁预测' },
  { id: 'sensory_anchor', label: 'A7 2D 感官锚点' },
  { id: 'blind_diff', label: 'A8 双稿盲审' },
];

const TRACK_LABELS: Record<'memory' | 'fluency' | 'construction' | 'context_input', string> = {
  memory: '记忆提取',
  fluency: '熟练执行',
  construction: '建构综合',
  context_input: '语境输入（不写掌握）',
};

/**
 * Unified 6-form Micro-Drill Workbench + S3 Asymmetric Curriculum Recipe Strip.
 * Fetches strictly answer-key-free prompts from GET /api/activities/micro-drill/catalog
 * and delegates deterministic grading to POST /api/activities/micro-drill/evaluate.
 */
export function MicroDrillWorkbench({
  recipe,
}: {
  readonly recipe?: TodayAsymmetricRecipeSummary | null | undefined;
}) {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<DrillTab>('first_step');
  const [catalog, setCatalog] = useState<MicroDrillCatalog | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open || catalog || loading) return;
    let alive = true;
    setLoading(true);
    setError('');
    api<MicroDrillCatalog>('/activities/micro-drill/catalog')
      .then((data) => {
        if (alive) setCatalog(data);
      })
      .catch(() => {
        if (alive) setError('微练题单暂未加载，请稍后重试。');
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [open, catalog, loading]);

  const evaluate = <T,>(kind: DrillTab, taskId: string, payload: unknown) =>
    api<T>('/activities/micro-drill/evaluate', { method: 'POST', body: { kind, taskId, payload } });

  return (
    <section className="tv2-section" aria-label="非对称课程配方与多形态微练工作台">
      <div className="tv2-section-head">
        <h3>多形态微练工作台</h3>
        <button type="button" className="wbv2-action" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          {open ? '收起微练台' : '打开 6 形态微练'}
        </button>
      </div>

      {recipe && (
        <div className="wbv2-card" aria-label="今日非对称学科配方">
          <strong>{recipe.subjectLabel}</strong>
          <p className="tv2-muted">
            每日总预算 {recipe.totalBudgetMinutes} 分钟 ·{' '}
            {recipe.tracks
              .filter((t) => t.enabled)
              .map((t) => `${TRACK_LABELS[t.track]} ≤${t.maxMinutes}m（每 ${t.revisitDays} 天复访）`)
              .join(' ｜ ')}
          </p>
        </div>
      )}

      {open && (
        <div>
          <div role="tablist" aria-label="微练活动形态" style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 10 }}>
            {TABS.map((item) => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={tab === item.id}
                className={tab === item.id ? 'wbv2-bt-chip wbv2-bt-chip--amber' : 'wbv2-bt-chip'}
                onClick={() => setTab(item.id)}
              >
                {item.label}
              </button>
            ))}
          </div>

          {loading && <p className="tv2-muted">正在加载无剧透微练题面…</p>}
          {error && <p role="alert">{error}</p>}

          {catalog && tab === 'first_step' && catalog.firstStep[0] && (
            <FirstStepHighlightCard
              key={catalog.firstStep[0].taskId}
              spec={catalog.firstStep[0]}
              onSubmit={(payload) => evaluate<FirstStepEvaluationView>('first_step', catalog.firstStep[0]!.taskId, payload)}
            />
          )}
          {catalog && tab === 'partial_relay' && catalog.partialRelay[0] && (
            <PartialSolutionRelayCard
              key={catalog.partialRelay[0].taskId}
              spec={catalog.partialRelay[0]}
              onSubmit={(payload) => evaluate<PartialSolutionRelayOutcome>('partial_relay', catalog.partialRelay[0]!.taskId, payload)}
            />
          )}
          {catalog && tab === 'dual_source' && catalog.dualSource[0] && (
            <DualSourceCorroborationCard
              key={catalog.dualSource[0].taskId}
              task={catalog.dualSource[0]}
              onSubmit={(payload) => evaluate<DualSourceEvaluationView>('dual_source', catalog.dualSource[0]!.taskId, payload)}
            />
          )}
          {catalog && tab === 'predict_verify' && catalog.predictVerify[0] && (
            <PredictAndVerifyCard
              key={catalog.predictVerify[0].taskId}
              spec={catalog.predictVerify[0]}
              onSubmit={(payload) => evaluate<PredictAndVerifyOutcomeView>('predict_verify', catalog.predictVerify[0]!.taskId, payload)}
            />
          )}
          {catalog && tab === 'sensory_anchor' && catalog.sensoryAnchor[0] && (
            <SensoryAnchorLab
              key={catalog.sensoryAnchor[0].taskId}
              task={catalog.sensoryAnchor[0].task}
              prompt={catalog.sensoryAnchor[0].prompt}
              onSubmit={(submission, mode) =>
                evaluate<SensoryEvaluationOutcome>('sensory_anchor', catalog.sensoryAnchor[0]!.taskId, { submission, mode })
              }
            />
          )}
          {catalog && tab === 'blind_diff' && catalog.blindDiff[0] && (
            <BlindDiffDuelCard
              key={catalog.blindDiff[0].duelId}
              duel={catalog.blindDiff[0]}
              onSubmit={(payload) => evaluate<BlindDiffEvaluationView>('blind_diff', catalog.blindDiff[0]!.duelId, payload)}
            />
          )}
        </div>
      )}
    </section>
  );
}
