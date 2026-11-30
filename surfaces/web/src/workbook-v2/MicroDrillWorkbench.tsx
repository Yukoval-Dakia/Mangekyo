import { useEffect, useRef, useState } from 'react';
import { api, requestId } from '../api';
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

type MicroDrillTodayProgress = {
  readonly day: string;
  readonly completedTaskIds: readonly string[];
  readonly completedCount: number;
  readonly totalTaskCount: number;
  readonly passedTaskIds: readonly string[];
  readonly recentFaultStages: readonly string[];
};

type PersonalMeta = {
  readonly origin?: 'personal_mistake';
  readonly sourceConceptTitle?: string;
};

type MicroDrillCatalog = {
  readonly firstStep: readonly (FirstStepPromptView & PersonalMeta)[];
  readonly partialRelay: readonly (PartialSolutionRelayView & PersonalMeta)[];
  readonly dualSource: readonly DualSourceCorroborationView[];
  readonly predictVerify: readonly PredictAndVerifyView[];
  readonly sensoryAnchor: readonly { readonly taskId: string; readonly prompt: string; readonly task: SensoryAnchorPrompt }[];
  readonly blindDiff: readonly BlindDiffDuelView[];
  readonly completedTaskIds?: readonly string[];
  readonly todayProgress?: MicroDrillTodayProgress;
};

export type CurriculumTrackKey = 'memory' | 'fluency' | 'construction' | 'context_input';

export type TodayAsymmetricTrackRule = {
  readonly track: CurriculumTrackKey;
  readonly maxMinutes: number;
  readonly minMinutes?: number;
  readonly revisitDays: number;
  readonly enabled: boolean;
};

export type TodayAsymmetricRecipeSummary = {
  readonly recipeId: string;
  readonly subjectLabel: string;
  readonly studyStage?: string;
  readonly targetLevel?: string;
  readonly totalBudgetMinutes: number;
  readonly inScopeTopics?: readonly string[];
  readonly tracks: readonly TodayAsymmetricTrackRule[];
};

export type TodayAsymmetricAllocationSummary = {
  readonly recipeId: string;
  readonly totalMinutesUsed: number;
  readonly totalBudgetMinutes: number;
  readonly minutesByTrack: Readonly<Record<CurriculumTrackKey, number>>;
  readonly supplyGapTracks: readonly CurriculumTrackKey[];
  readonly itemCount: number;
};

const ALL_TRACKS: readonly CurriculumTrackKey[] = ['memory', 'fluency', 'construction', 'context_input'];

type RecipeStarterTemplate = {
  readonly key: string;
  readonly shortLabel: string;
  readonly recipe: TodayAsymmetricRecipeSummary;
};

const RECIPE_STARTER_TEMPLATES: readonly RecipeStarterTemplate[] = [
  {
    key: 'balanced',
    shortLabel: '均衡探索',
    recipe: {
      recipeId: 'template-balanced',
      subjectLabel: '均衡探索（四轨均衡，按需微调）',
      totalBudgetMinutes: 45,
      tracks: [
        { track: 'memory', maxMinutes: 10, minMinutes: 5, revisitDays: 1, enabled: true },
        { track: 'fluency', maxMinutes: 15, minMinutes: 5, revisitDays: 2, enabled: true },
        { track: 'construction', maxMinutes: 15, minMinutes: 5, revisitDays: 2, enabled: true },
        { track: 'context_input', maxMinutes: 10, revisitDays: 2, enabled: true },
      ],
    },
  },
  {
    key: 'derivation_heavy',
    shortLabel: '推演求解',
    recipe: {
      recipeId: 'template-derivation-heavy',
      subjectLabel: '推演求解（薄记忆轨 + 执行熟练与综合建构主预算）',
      totalBudgetMinutes: 50,
      tracks: [
        { track: 'memory', maxMinutes: 6, revisitDays: 3, enabled: true },
        { track: 'fluency', maxMinutes: 20, minMinutes: 8, revisitDays: 1, enabled: true },
        { track: 'construction', maxMinutes: 24, minMinutes: 10, revisitDays: 2, enabled: true },
        { track: 'context_input', maxMinutes: 0, revisitDays: 7, enabled: false },
      ],
    },
  },
  {
    key: 'mechanism_synthesis',
    shortLabel: '概念机理',
    recipe: {
      recipeId: 'template-mechanism-synthesis',
      subjectLabel: '概念机理（性质记忆并行原理建构）',
      totalBudgetMinutes: 45,
      tracks: [
        { track: 'memory', maxMinutes: 12, minMinutes: 4, revisitDays: 1, enabled: true },
        { track: 'construction', maxMinutes: 20, minMinutes: 8, revisitDays: 2, enabled: true },
        { track: 'fluency', maxMinutes: 13, revisitDays: 2, enabled: true },
        { track: 'context_input', maxMinutes: 0, revisitDays: 7, enabled: false },
      ],
    },
  },
  {
    key: 'immersion_output',
    shortLabel: '语境沉浸',
    recipe: {
      recipeId: 'template-immersion-output',
      subjectLabel: '语境沉浸（高频提取 + 语境输入 + 周期建构输出）',
      totalBudgetMinutes: 40,
      tracks: [
        { track: 'memory', maxMinutes: 15, minMinutes: 5, revisitDays: 1, enabled: true },
        { track: 'context_input', maxMinutes: 15, minMinutes: 5, revisitDays: 1, enabled: true },
        { track: 'fluency', maxMinutes: 10, revisitDays: 2, enabled: true },
        { track: 'construction', maxMinutes: 15, revisitDays: 7, enabled: true },
      ],
    },
  },
];

const TEMPLATE_DEFAULT_LABELS = new Set(RECIPE_STARTER_TEMPLATES.map((t) => t.recipe.subjectLabel));

const TABS: readonly { readonly id: DrillTab; readonly label: string }[] = [
  { id: 'first_step', label: '只做第一步' },
  { id: 'partial_relay', label: '接着解下去' },
  { id: 'dual_source', label: '对照两份资料' },
  { id: 'predict_verify', label: '先做预测' },
  { id: 'sensory_anchor', label: '动手观察' },
  { id: 'blind_diff', label: '比较两份解法' },
];

const TRACK_LABELS: Record<CurriculumTrackKey, string> = {
  memory: '记忆提取',
  fluency: '熟练执行',
  construction: '建构综合',
  context_input: '语境输入（不写掌握）',
};

function recommendedTabForRecipe(recipe?: TodayAsymmetricRecipeSummary | null): DrillTab {
  if (!recipe) return 'first_step';
  const budgetOf = (track: CurriculumTrackKey) => {
    const rule = recipe.tracks.find((item) => item.track === track && item.enabled);
    return rule ? rule.maxMinutes : 0;
  };
  const memory = budgetOf('memory');
  const fluency = budgetOf('fluency');
  const construction = budgetOf('construction');
  const contextInput = budgetOf('context_input');
  if (contextInput >= 10 && contextInput >= fluency) return 'dual_source';
  if (memory >= 10 && construction >= 15) return 'sensory_anchor';
  if (fluency > construction && fluency > 0) return 'partial_relay';
  return 'first_step';
}

function normalizeDraft(recipe: TodayAsymmetricRecipeSummary): TodayAsymmetricRecipeSummary {
  const byTrack = new Map(recipe.tracks.map((item) => [item.track, item]));
  const tracks: TodayAsymmetricTrackRule[] = ALL_TRACKS.map((track) => {
    const existing = byTrack.get(track);
    if (existing) return { ...existing };
    return { track, maxMinutes: 0, revisitDays: 7, enabled: false };
  });
  return { ...recipe, tracks };
}

/**
 * Unified 6-form Micro-Drill Workbench + Data-Driven S3 Asymmetric Track Recipe Editor.
 * Fetches strictly answer-key-free prompts from GET /api/activities/micro-drill/catalog
 * and delegates deterministic grading to POST /api/activities/micro-drill/evaluate.
 */
export function MicroDrillWorkbench({
  day,
  recipe,
  allocation,
  locked = false,
  onSaveRecipe,
}: {
  readonly day?: string | undefined;
  readonly recipe?: TodayAsymmetricRecipeSummary | null | undefined;
  readonly allocation?: TodayAsymmetricAllocationSummary | null | undefined;
  readonly locked?: boolean;
  readonly onSaveRecipe?: (recipe: TodayAsymmetricRecipeSummary) => void;
}) {
  const recommendedTab = recommendedTabForRecipe(recipe);
  const [open, setOpen] = useState(false);
  const [editingRecipe, setEditingRecipe] = useState(false);
  const [draft, setDraft] = useState<TodayAsymmetricRecipeSummary | null>(() => (recipe ? normalizeDraft(recipe) : null));
  const [recipeError, setRecipeError] = useState('');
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
  const [loadedDay, setLoadedDay] = useState<string | null>(null);
  const [completedIds, setCompletedIds] = useState<readonly string[]>([]);
  const [loading, setLoading] = useState(false);
  const [catalogRetry, retryCatalog] = useState(0);
  const [error, setError] = useState('');
  const localTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
  const activeDayKey = day ?? '';

  useEffect(() => {
    if (!userPickedTab) setTab(recommendedTab);
  }, [recommendedTab, userPickedTab]);

  useEffect(() => {
    if (!editingRecipe && recipe) {
      setDraft(normalizeDraft(recipe));
      setRecipeError('');
    }
  }, [editingRecipe, recipe]);

  useEffect(() => {
    const staleDay = Boolean(activeDayKey && loadedDay !== null && loadedDay !== activeDayKey);
    if (catalog && !staleDay) return;
    if (!catalog && !open && error) return;
    let alive = true;
    setLoading(true);
    setError('');
    api<MicroDrillCatalog>(`/activities/micro-drill/catalog?timeZone=${encodeURIComponent(localTimeZone)}`)
      .then((data) => {
        if (!alive) return;
        setCatalog(data);
        setLoadedDay(activeDayKey || data.todayProgress?.day || '');
        setCompletedIds(data.completedTaskIds ?? data.todayProgress?.completedTaskIds ?? []);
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
  }, [activeDayKey, catalog, loadedDay, localTimeZone, open, catalogRetry]);

  const pendingEvaluations = useRef(new Map<string, string>());
  const reviewedTasks = useRef(new Set<string>());
  const [practiceRound, setPracticeRound] = useState(0);
  const [microResult, setMicroResult] = useState<{ taskId: string; round: number }>();

  const evaluate = async <T,>(kind: DrillTab, taskId: string, payload: unknown): Promise<T> => {
    const explore = completedIds.includes(taskId) || reviewedTasks.current.has(`${activeDayKey}:${taskId}`);
    const mode = explore ? 'explore' : 'formal';
    const key = JSON.stringify([activeDayKey, kind, taskId, mode, payload]);
    const id = pendingEvaluations.current.get(key) ?? requestId();
    pendingEvaluations.current.set(key, id);
    const result = await api<T & { readonly persisted?: boolean }>('/activities/micro-drill/evaluate', {
      method: 'POST',
      body: { kind, taskId, payload, mode, requestId: id, timeZone: localTimeZone },
    });
    pendingEvaluations.current.delete(key);
    reviewedTasks.current.add(`${activeDayKey}:${taskId}`);
    setMicroResult({ taskId, round: practiceRound });
    if (result && typeof result === 'object' && result.persisted === true) {
      setCompletedIds(prev => prev.includes(taskId) ? prev : [...prev, taskId]);
    }
    return result;
  };

  const completedSet = new Set(completedIds);
  const totalTaskCount =
    catalog?.todayProgress?.totalTaskCount ??
    (catalog
      ? catalog.firstStep.length +
        catalog.partialRelay.length +
        catalog.dualSource.length +
        catalog.predictVerify.length +
        catalog.sensoryAnchor.length +
        catalog.blindDiff.length
      : 0);
  const taskIdsOfTab = (t: DrillTab): readonly string[] => {
    if (!catalog) return [];
    if (t === 'first_step') return catalog.firstStep.map((item) => item.taskId);
    if (t === 'partial_relay') return catalog.partialRelay.map((item) => item.taskId);
    if (t === 'dual_source') return catalog.dualSource.map((item) => item.taskId);
    if (t === 'predict_verify') return catalog.predictVerify.map((item) => item.taskId);
    if (t === 'sensory_anchor') return catalog.sensoryAnchor.map((item) => item.taskId);
    return catalog.blindDiff.map((item) => item.duelId);
  };
  const activeTabTaskIds = taskIdsOfTab(tab);
  const tabLength = activeTabTaskIds.length;
  const activeIdx = tabLength > 0 ? itemIndexByTab[tab] % tabLength : 0;
  const activeTaskId = tabLength > 0 ? activeTabTaskIds[activeIdx] : undefined;
  const activeCompleted = Boolean(activeTaskId && completedSet.has(activeTaskId));
  const activePersonalMeta: PersonalMeta | undefined =
    catalog && tab === 'first_step'
      ? catalog.firstStep[activeIdx]
      : catalog && tab === 'partial_relay'
        ? catalog.partialRelay[activeIdx]
        : undefined;
  const cycleItem = (delta: number) => {
    if (tabLength <= 1) return;
    setItemIndexByTab((prev) => ({
      ...prev,
      [tab]: (prev[tab] + delta + tabLength) % tabLength,
    }));
  };

  return (
    <section className="tv2-section" aria-label="微动作练习曲">
      <div className="tv2-section-head">
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
          <h3>微动作练习曲</h3>
          {totalTaskCount > 0 && (
            <span className={completedIds.length > 0 ? 'wbv2-bt-chip wbv2-bt-chip--ok' : 'wbv2-bt-chip'}>
              今日微练 {completedIds.length}/{totalTaskCount}
            </span>
          )}
        </div>
        <button type="button" className="wbv2-action" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          {open ? '收起微练' : '打开微练'}
        </button>
      </div>

      {recipe && (
        <div className="wbv2-card" aria-label="今日非对称学习轨道配方">
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <strong>{recipe.subjectLabel}</strong>
            {onSaveRecipe && (
              <button
                type="button"
                aria-expanded={editingRecipe}
                disabled={locked}
                className={editingRecipe ? 'wbv2-bt-chip wbv2-bt-chip--amber' : 'wbv2-bt-chip'}
                onClick={() => {
                  if (!editingRecipe) {
                    setDraft(normalizeDraft(recipe));
                    setRecipeError('');
                  }
                  setEditingRecipe((prev) => !prev);
                }}
              >
                {editingRecipe ? '收起配方设置' : '调整四轨配方'}
              </button>
            )}
          </div>
          <p className="tv2-muted">
            每日总预算 {recipe.totalBudgetMinutes} 分钟
            {allocation && allocation.totalBudgetMinutes < recipe.totalBudgetMinutes
              ? `（本次可用 ${allocation.totalBudgetMinutes} 分钟）`
              : ''}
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

          {editingRecipe && draft && onSaveRecipe && (
            <div style={{ marginTop: 10, paddingTop: 10, borderTop: '1px solid var(--border, currentColor)' }}>
              <div role="group" aria-label="按认知结构载入起步模板" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, marginBottom: 8 }}>
                <span className="tv2-muted">起步结构：</span>
                {RECIPE_STARTER_TEMPLATES.map((tpl) => {
                  const active = draft.recipeId === tpl.recipe.recipeId;
                  return (
                    <button
                      key={tpl.key}
                      type="button"
                      aria-pressed={active}
                      disabled={locked}
                      className={active ? 'wbv2-bt-chip wbv2-bt-chip--amber' : 'wbv2-bt-chip'}
                      onClick={() => {
                        const trimmed = draft.subjectLabel.trim();
                        const keepCustomLabel =
                          trimmed.length > 0 &&
                          !TEMPLATE_DEFAULT_LABELS.has(trimmed) &&
                          draft.recipeId !== 'default-goal-balanced';
                        setDraft(
                          normalizeDraft({
                            ...tpl.recipe,
                            ...(keepCustomLabel ? { subjectLabel: trimmed } : {}),
                          }),
                        );
                        setRecipeError('');
                      }}
                    >
                      {tpl.shortLabel}
                    </button>
                  );
                })}
              </div>

              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 8 }}>
                <label style={{ flex: '1 1 200px', display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <span className="tv2-muted">学科 / 主题名称（任意领域）</span>
                  <input
                    type="text"
                    value={draft.subjectLabel}
                    disabled={locked}
                    maxLength={160}
                    placeholder="如：量子力学、民法实务、Rust 异步系统、雅思阅读…"
                    onChange={(e) => {
                      setDraft((prev) => (prev ? { ...prev, recipeId: 'custom-recipe', subjectLabel: e.target.value } : prev));
                      setRecipeError('');
                    }}
                  />
                </label>
                <label style={{ width: 110, display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <span className="tv2-muted">每日预算（分）</span>
                  <input
                    type="number"
                    min={5}
                    max={720}
                    value={draft.totalBudgetMinutes === 0 ? '' : draft.totalBudgetMinutes}
                    disabled={locked}
                    onChange={(e) => {
                      const raw = e.target.value.trim();
                      const next = raw === '' ? 0 : Math.max(0, Math.min(720, Math.floor(Number(raw) || 0)));
                      setDraft((prev) => (prev ? { ...prev, recipeId: 'custom-recipe', totalBudgetMinutes: next } : prev));
                      setRecipeError('');
                    }}
                  />
                </label>
              </div>

              <div style={{ display: 'grid', gap: 6, marginBottom: 8 }}>
                {draft.tracks.map((trackRule) => (
                  <div
                    key={trackRule.track}
                    style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}
                  >
                    <label style={{ minWidth: 155, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                      <input
                        type="checkbox"
                        checked={trackRule.enabled}
                        disabled={locked}
                        onChange={(e) => {
                          const enabled = e.target.checked;
                          setDraft((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  recipeId: 'custom-recipe',
                                  tracks: prev.tracks.map((item) =>
                                    item.track === trackRule.track
                                      ? {
                                          ...item,
                                          enabled,
                                          maxMinutes: enabled && item.maxMinutes === 0 ? 10 : item.maxMinutes,
                                        }
                                      : item,
                                  ),
                                }
                              : prev,
                          );
                          setRecipeError('');
                        }}
                      />
                      <span>{TRACK_LABELS[trackRule.track]}</span>
                    </label>
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                      <span className="tv2-muted">上限</span>
                      <input
                        type="number"
                        min={0}
                        max={720}
                        style={{ width: 64 }}
                        disabled={locked || !trackRule.enabled}
                        value={trackRule.maxMinutes}
                        onChange={(e) => {
                          const maxMinutes = Math.max(0, Math.min(720, Math.floor(Number(e.target.value) || 0)));
                          setDraft((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  recipeId: 'custom-recipe',
                                  tracks: prev.tracks.map((item) =>
                                    item.track === trackRule.track
                                      ? {
                                          ...item,
                                          maxMinutes,
                                          ...(item.minMinutes !== undefined
                                            ? { minMinutes: Math.min(item.minMinutes, maxMinutes) }
                                            : {}),
                                        }
                                      : item,
                                  ),
                                }
                              : prev,
                          );
                          setRecipeError('');
                        }}
                      />
                      <span className="tv2-muted">分</span>
                    </label>
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                      <span className="tv2-muted">每</span>
                      <input
                        type="number"
                        min={1}
                        max={90}
                        style={{ width: 52 }}
                        disabled={locked || !trackRule.enabled}
                        value={trackRule.revisitDays === 0 ? '' : trackRule.revisitDays}
                        onChange={(e) => {
                          const raw = e.target.value.trim();
                          const revisitDays = raw === '' ? 0 : Math.max(0, Math.min(90, Math.floor(Number(raw) || 0)));
                          setDraft((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  recipeId: 'custom-recipe',
                                  tracks: prev.tracks.map((item) =>
                                    item.track === trackRule.track ? { ...item, revisitDays } : item,
                                  ),
                                }
                              : prev,
                          );
                          setRecipeError('');
                        }}
                      />
                      <span className="tv2-muted">天复访</span>
                    </label>
                  </div>
                ))}
              </div>

              {recipeError && <p role="alert">{recipeError}</p>}

              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  type="button"
                  className="wbv2-action"
                  disabled={locked}
                  onClick={() => {
                    const label = draft.subjectLabel.trim();
                    if (!label) {
                      setRecipeError('请填写学科或学习主题名称。');
                      return;
                    }
                    if (!Number.isInteger(draft.totalBudgetMinutes) || draft.totalBudgetMinutes < 5 || draft.totalBudgetMinutes > 720) {
                      setRecipeError('每日总预算需在 5 至 720 分钟之间。');
                      return;
                    }
                    if (draft.tracks.some((item) => item.enabled && (!Number.isInteger(item.revisitDays) || item.revisitDays < 1 || item.revisitDays > 90))) {
                      setRecipeError('已启用轨道的复访周期需在 1 至 90 天之间。');
                      return;
                    }
                    const normalizedTracks = draft.tracks.map((item) => {
                      const maxMinutes = Math.max(0, Math.min(720, Math.floor(item.maxMinutes)));
                      const minMinutes =
                        item.minMinutes === undefined ? undefined : Math.max(0, Math.min(maxMinutes, Math.floor(item.minMinutes)));
                      const revisitDays = Math.max(1, Math.min(90, Math.floor(item.revisitDays)));
                      return {
                        track: item.track,
                        maxMinutes,
                        ...(minMinutes !== undefined ? { minMinutes } : {}),
                        revisitDays,
                        enabled: item.enabled,
                      };
                    });
                    if (!normalizedTracks.some((item) => item.enabled && item.maxMinutes > 0)) {
                      setRecipeError('至少需要启用一条时长大于 0 分钟的轨道。');
                      return;
                    }
                    onSaveRecipe({
                      ...draft,
                      recipeId: draft.recipeId.trim() || 'custom-recipe',
                      subjectLabel: label,
                      totalBudgetMinutes: Math.max(5, Math.min(720, Math.floor(draft.totalBudgetMinutes))),
                      tracks: normalizedTracks,
                    });
                    setEditingRecipe(false);
                    setRecipeError('');
                  }}
                >
                  保存配方
                </button>
                <button
                  type="button"
                  className="wbv2-bt-chip"
                  disabled={locked}
                  onClick={() => {
                    setDraft(normalizeDraft(recipe));
                    setEditingRecipe(false);
                    setRecipeError('');
                  }}
                >
                  取消
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {open && (
        <div>
          <div role="group" aria-label="微练活动" style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 10 }}>
            {TABS.map((item) => {
              const ids = taskIdsOfTab(item.id);
              const doneCount = ids.filter((id) => completedSet.has(id)).length;
              return (
                <button
                  key={item.id}
                  type="button"
                  aria-pressed={tab === item.id}
                  className={tab === item.id ? 'wbv2-bt-chip wbv2-bt-chip--amber' : doneCount > 0 ? 'wbv2-bt-chip wbv2-bt-chip--ok' : 'wbv2-bt-chip'}
                  onClick={() => {
                    setUserPickedTab(true);
                    setTab(item.id);
                  }}
                >
                  {item.label}
                  {doneCount > 0 ? ` (${doneCount}/${ids.length})` : ''}
                  {item.id === recommendedTab ? ' · 推荐' : ''}
                </button>
              );
            })}
          </div>

          {catalog && tabLength > 0 && (
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
                <span className="tv2-muted">
                  当前形态第 {activeIdx + 1} / {tabLength} 题
                </span>
                {activePersonalMeta?.origin === 'personal_mistake' && (
                  <span className="wbv2-bt-chip wbv2-bt-chip--amber">
                    来自你的错题 · {activePersonalMeta.sourceConceptTitle ?? '近期错题'}
                  </span>
                )}
                {activeCompleted && <span className="wbv2-bt-chip wbv2-bt-chip--ok">今日已完成</span>}
              </div>
              {tabLength > 1 && (
                <div style={{ display: 'flex', gap: 6 }}>
                  <button type="button" className="wbv2-bt-link" onClick={() => cycleItem(-1)}>
                    上一题
                  </button>
                  <button type="button" className="wbv2-bt-link" onClick={() => cycleItem(1)}>
                    换一题
                  </button>
                </div>
              )}
            </div>
          )}

          {loading && <p className="tv2-muted">正在准备微练…</p>}
          {error && <p role="alert">{error}
            <button type="button" className="text-button" onClick={() => retryCatalog(number => number + 1)}>重新加载</button>
          </p>}

          {catalog && tab === 'first_step' && catalog.firstStep[activeIdx] && (
            <FirstStepHighlightCard
              key={catalog.firstStep[activeIdx].taskId + ':' + practiceRound}
              spec={catalog.firstStep[activeIdx]}
              onSubmit={(payload) => evaluate<FirstStepEvaluationView>('first_step', catalog.firstStep[activeIdx]!.taskId, payload)}
            />
          )}
          {catalog && tab === 'partial_relay' && catalog.partialRelay[activeIdx] && (
            <PartialSolutionRelayCard
              key={catalog.partialRelay[activeIdx].taskId + ':' + practiceRound}
              spec={catalog.partialRelay[activeIdx]}
              onSubmit={(payload) => evaluate<PartialSolutionRelayOutcome>('partial_relay', catalog.partialRelay[activeIdx]!.taskId, payload)}
            />
          )}
          {catalog && tab === 'dual_source' && catalog.dualSource[activeIdx] && (
            <DualSourceCorroborationCard
              key={catalog.dualSource[activeIdx].taskId + ':' + practiceRound}
              task={catalog.dualSource[activeIdx]}
              onSubmit={(payload) => evaluate<DualSourceEvaluationView>('dual_source', catalog.dualSource[activeIdx]!.taskId, payload)}
            />
          )}
          {catalog && tab === 'predict_verify' && catalog.predictVerify[activeIdx] && (
            <PredictAndVerifyCard
              key={catalog.predictVerify[activeIdx].taskId + ':' + practiceRound}
              spec={catalog.predictVerify[activeIdx]}
              onSubmit={(payload) => evaluate<PredictAndVerifyOutcomeView>('predict_verify', catalog.predictVerify[activeIdx]!.taskId, payload)}
            />
          )}
          {catalog && tab === 'sensory_anchor' && catalog.sensoryAnchor[activeIdx] && (
            <SensoryAnchorLab
              key={catalog.sensoryAnchor[activeIdx].taskId + ':' + practiceRound}
              task={catalog.sensoryAnchor[activeIdx].task}
              prompt={catalog.sensoryAnchor[activeIdx].prompt}
              onSubmit={(submission, mode) =>
                evaluate<SensoryEvaluationOutcome>('sensory_anchor', catalog.sensoryAnchor[activeIdx]!.taskId, { submission, mode })
              }
            />
          )}
          {catalog && tab === 'blind_diff' && catalog.blindDiff[activeIdx] && (
            <BlindDiffDuelCard
              key={catalog.blindDiff[activeIdx].duelId + ':' + practiceRound}
              duel={catalog.blindDiff[activeIdx]}
              onSubmit={(payload) => evaluate<BlindDiffEvaluationView>('blind_diff', catalog.blindDiff[activeIdx]!.duelId, payload)}
            />
          )}
          {activeTaskId && microResult?.taskId === activeTaskId && microResult.round === practiceRound &&
            <div className="wbv2-review-buttons">
              {tabLength > 1 && <button type="button" className="tonal-button" onClick={() => cycleItem(1)}>下一道微练</button>}
              <button type="button" className="text-button" onClick={() => setPracticeRound(round => round + 1)}>再练一次（自查）</button>
            </div>
          }
        </div>
      )}
    </section>
  );
}
