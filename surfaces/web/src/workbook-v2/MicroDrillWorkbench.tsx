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

export type RecipePresetKey = 'language' | 'chemistry' | 'mathematics';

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

export type TodayAsymmetricAllocationSummary = {
  readonly recipeId: string;
  readonly totalMinutesUsed: number;
  readonly totalBudgetMinutes: number;
  readonly minutesByTrack: Readonly<Record<'memory' | 'fluency' | 'construction' | 'context_input', number>>;
  readonly supplyGapTracks: readonly ('memory' | 'fluency' | 'construction' | 'context_input')[];
  readonly itemCount: number;
};

const RECIPE_PRESET_OPTIONS: readonly { readonly preset: RecipePresetKey; readonly recipeId: string; readonly label: string }[] = [
  { preset: 'mathematics', recipeId: 'preset-mathematics', label: '数学' },
  { preset: 'chemistry', recipeId: 'preset-chemistry', label: '化学' },
  { preset: 'language', recipeId: 'preset-language', label: '语言' },
];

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

function recommendedTabForRecipe(recipeId?: string): DrillTab {
  if (recipeId === 'preset-chemistry') return 'sensory_anchor';
  if (recipeId === 'preset-language') return 'dual_source';
  return 'first_step';
}

/**
 * Unified 6-form Micro-Drill Workbench + S3 Asymmetric Curriculum Recipe Strip.
 * Fetches strictly answer-key-free prompts from GET /api/activities/micro-drill/catalog
 * and delegates deterministic grading to POST /api/activities/micro-drill/evaluate.
 */
export function MicroDrillWorkbench({
  recipe,
  allocation,
  locked = false,
  onSelectRecipePreset,
}: {
  readonly recipe?: TodayAsymmetricRecipeSummary | null | undefined;
  readonly allocation?: TodayAsymmetricAllocationSummary | null | undefined;
  readonly locked?: boolean;
  readonly onSelectRecipePreset?: (preset: RecipePresetKey) => void;
}) {
  const recommendedTab = recommendedTabForRecipe(recipe?.recipeId);
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<DrillTab>(recommendedTab);
  const [userPickedTab, setUserPickedTab] = useState(false);
  const [itemIndexByTab, setItemIndexByTab] = useState<Readonly<Record<DrillTab, number>>>({
    first_step: 0,
    partial_relay: 0,
    dual_source: 0,
    predict_verify: 0,
    sensory_anchor: 0,
    blind_diff: 0,
  });
  const [catalog, setCatalog] = useState<MicroDrillCatalog | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!userPickedTab) setTab(recommendedTab);
  }, [recommendedTab, userPickedTab]);

  useEffect(() => {
    if (!open || catalog) return;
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
  }, [open, catalog]);

  const evaluate = <T,>(kind: DrillTab, taskId: string, payload: unknown) =>
    api<T>('/activities/micro-drill/evaluate', { method: 'POST', body: { kind, taskId, payload } });

  const tabLength = !catalog
    ? 0
    : tab === 'first_step'
      ? catalog.firstStep.length
      : tab === 'partial_relay'
        ? catalog.partialRelay.length
        : tab === 'dual_source'
          ? catalog.dualSource.length
          : tab === 'predict_verify'
            ? catalog.predictVerify.length
            : tab === 'sensory_anchor'
              ? catalog.sensoryAnchor.length
              : catalog.blindDiff.length;
  const activeIdx = tabLength > 0 ? itemIndexByTab[tab] % tabLength : 0;
  const cycleItem = (delta: number) => {
    if (tabLength <= 1) return;
    setItemIndexByTab((prev) => ({
      ...prev,
      [tab]: (prev[tab] + delta + tabLength) % tabLength,
    }));
  };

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
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <strong>{recipe.subjectLabel}</strong>
            {onSelectRecipePreset && (
              <div role="group" aria-label="切换学科配方" style={{ display: 'flex', gap: 6 }}>
                {RECIPE_PRESET_OPTIONS.map((opt) => {
                  const active = recipe.recipeId === opt.recipeId;
                  return (
                    <button
                      key={opt.preset}
                      type="button"
                      aria-pressed={active}
                      disabled={locked}
                      className={active ? 'wbv2-bt-chip wbv2-bt-chip--amber' : 'wbv2-bt-chip'}
                      onClick={() => {
                        if (!active) onSelectRecipePreset(opt.preset);
                      }}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
          <p className="tv2-muted">
            每日总预算 {recipe.totalBudgetMinutes} 分钟
            {allocation ? ` · 今日已配 ${allocation.totalMinutesUsed} 分钟（${allocation.itemCount} 项）` : ''}
          </p>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 6 }}>
            {recipe.tracks
              .filter((t) => t.enabled)
              .map((t) => {
                const used = allocation?.minutesByTrack[t.track] ?? 0;
                const gap = allocation?.supplyGapTracks.includes(t.track) ?? false;
                return (
                  <span key={t.track} className="wbv2-bt-chip">
                    {TRACK_LABELS[t.track]} {allocation ? `${used}/${t.maxMinutes}m` : `≤${t.maxMinutes}m`}
                    {` · 每${t.revisitDays}天`}
                    {gap ? ' · 缺料' : ''}
                  </span>
                );
              })}
          </div>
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
                onClick={() => {
                  setUserPickedTab(true);
                  setTab(item.id);
                }}
              >
                {item.label}
                {item.id === recommendedTab ? ' · 推荐' : ''}
              </button>
            ))}
          </div>

          {catalog && tabLength > 1 && (
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
              <span className="tv2-muted">
                当前形态第 {activeIdx + 1} / {tabLength} 题
              </span>
              <div style={{ display: 'flex', gap: 6 }}>
                <button type="button" className="wbv2-bt-link" onClick={() => cycleItem(-1)}>
                  上一题
                </button>
                <button type="button" className="wbv2-bt-link" onClick={() => cycleItem(1)}>
                  换一题
                </button>
              </div>
            </div>
          )}

          {loading && <p className="tv2-muted">正在加载无剧透微练题面…</p>}
          {error && <p role="alert">{error}</p>}

          {catalog && tab === 'first_step' && catalog.firstStep[activeIdx] && (
            <FirstStepHighlightCard
              key={catalog.firstStep[activeIdx].taskId}
              spec={catalog.firstStep[activeIdx]}
              onSubmit={(payload) => evaluate<FirstStepEvaluationView>('first_step', catalog.firstStep[activeIdx]!.taskId, payload)}
            />
          )}
          {catalog && tab === 'partial_relay' && catalog.partialRelay[activeIdx] && (
            <PartialSolutionRelayCard
              key={catalog.partialRelay[activeIdx].taskId}
              spec={catalog.partialRelay[activeIdx]}
              onSubmit={(payload) => evaluate<PartialSolutionRelayOutcome>('partial_relay', catalog.partialRelay[activeIdx]!.taskId, payload)}
            />
          )}
          {catalog && tab === 'dual_source' && catalog.dualSource[activeIdx] && (
            <DualSourceCorroborationCard
              key={catalog.dualSource[activeIdx].taskId}
              task={catalog.dualSource[activeIdx]}
              onSubmit={(payload) => evaluate<DualSourceEvaluationView>('dual_source', catalog.dualSource[activeIdx]!.taskId, payload)}
            />
          )}
          {catalog && tab === 'predict_verify' && catalog.predictVerify[activeIdx] && (
            <PredictAndVerifyCard
              key={catalog.predictVerify[activeIdx].taskId}
              spec={catalog.predictVerify[activeIdx]}
              onSubmit={(payload) => evaluate<PredictAndVerifyOutcomeView>('predict_verify', catalog.predictVerify[activeIdx]!.taskId, payload)}
            />
          )}
          {catalog && tab === 'sensory_anchor' && catalog.sensoryAnchor[activeIdx] && (
            <SensoryAnchorLab
              key={catalog.sensoryAnchor[activeIdx].taskId}
              task={catalog.sensoryAnchor[activeIdx].task}
              prompt={catalog.sensoryAnchor[activeIdx].prompt}
              onSubmit={(submission, mode) =>
                evaluate<SensoryEvaluationOutcome>('sensory_anchor', catalog.sensoryAnchor[activeIdx]!.taskId, { submission, mode })
              }
            />
          )}
          {catalog && tab === 'blind_diff' && catalog.blindDiff[activeIdx] && (
            <BlindDiffDuelCard
              key={catalog.blindDiff[activeIdx].duelId}
              duel={catalog.blindDiff[activeIdx]}
              onSubmit={(payload) => evaluate<BlindDiffEvaluationView>('blind_diff', catalog.blindDiff[activeIdx]!.duelId, payload)}
            />
          )}
        </div>
      )}
    </section>
  );
}
