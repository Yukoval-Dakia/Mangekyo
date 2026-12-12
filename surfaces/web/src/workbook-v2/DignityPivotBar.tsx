import { useState } from 'react';
import { formatLearnerError } from '../api.ts';
import { teachCompanionMarker } from '../conversation.ts';
import { submitCognitiveRebuttal } from '../memory-overview/memory-overview-data.ts';
import { openDeskLens, togglePenScratchLayer, type BacktraceLensPayload, type DeskLensSlot } from '../shell/desk-lens-events.ts';
import { Button, Chip } from '../ui';
import { recordHintExposure, type HintExposureLevel, type LateralChannelWire } from './api.ts';
import type { ExamTimeValueState } from './types.ts';
import './workbook-v2.css';

export type DignityPivotActionId =
  | 'lateral_angle' | 'one_step_scaffold' | 'defer_for_later'
  | 'stoploss_retest' | 'teach_companion' | 'pen_scratch';

export type DignityPivotAction = Readonly<{
  id: DignityPivotActionId; label: string; hint: string;
  intent: 'companion_prompt' | 'defer' | 'feynman' | 'pen_scratch';
  hintLevel?: HintExposureLevel; lateralChannel?: LateralChannelWire; deskLensSlot?: DeskLensSlot;
}>;

export const DIGNITY_PIVOT_ACTIONS: readonly DignityPivotAction[] = [
  {
    id: 'lateral_angle', label: '换个生活/图像角度', hint: '零剧透类比或图像切入',
    intent: 'companion_prompt', hintLevel: 'lateral_intuition', lateralChannel: 'life_analogy', deskLensSlot: 'companion',
  },
  {
    id: 'one_step_scaffold', label: '只要这一步脚手架', hint: '只点拨当前卡步，不泄答案',
    intent: 'companion_prompt', hintLevel: 'hint_l1', deskLensSlot: 'companion',
  },
  { id: 'defer_for_later', label: '先跳过·稍后回看', hint: '无负担先保节奏，稍后再看', intent: 'defer' },
  {
    id: 'stoploss_retest', label: '止损看清思路·约明日复测', hint: '体面止损并约次日换参独立复测',
    intent: 'companion_prompt', hintLevel: 'solution', deskLensSlot: 'companion',
  },
  { id: 'teach_companion', label: '我来教同伴', hint: '启动四轮结构化费曼反驳协议', intent: 'feynman', deskLensSlot: 'companion' },
  { id: 'pen_scratch', label: '手写草稿', hint: '打开触控笔/手写草稿层', intent: 'pen_scratch' },
];

export type FeynmanStepPhase = 'paraphrase' | 'counterexample' | 'defense' | 'independent_check';
export type FeynmanPhaseStep = Readonly<{
  round: 1 | 2 | 3 | 4; phase: FeynmanStepPhase; label: string;
  description: string; spoilerGuarded: true; status: 'done' | 'current' | 'upcoming';
}>;

const FEYNMAN_DEFS: readonly Omit<FeynmanPhaseStep, 'status'>[] = [
  { round: 1, phase: 'paraphrase', label: '1. 忠实复述', description: '复述你的推理，只点出 1 个隐藏前提', spoilerGuarded: true },
  { round: 2, phase: 'counterexample', label: '2. 边界反例', description: '构造 1 个极限或反例挑战该前提', spoilerGuarded: true },
  { round: 3, phase: 'defense', label: '3. 修正辩护', description: '诚实评估你的修补，不讨好不敷衍', spoilerGuarded: true },
  { round: 4, phase: 'independent_check', label: '4. 独立检验', description: '防剧透独立迁移题，讲解不计掌握度', spoilerGuarded: true },
];

export function buildFeynmanPhaseSteps(activeRound: 1 | 2 | 3 | 4 = 1): readonly FeynmanPhaseStep[] {
  return FEYNMAN_DEFS.map(step => ({
    ...step, status: step.round < activeRound ? 'done' : step.round === activeRound ? 'current' : 'upcoming',
  }));
}

const PROMPT_HEAD: Partial<Record<DignityPivotActionId, (title: string) => string>> = {
  lateral_angle: t => `【换个视角看·生活/图像角度】我在「${t}」想换个切入角。请用生活类比或几何图像帮我看清直觉与结构，只启发不剧透步骤或答案。`,
  one_step_scaffold: t => `【微支架·只给这一步】我在「${t}」当前这一步卡住了，请只给这一步的最小方向脚手架，绝不给出完整解法或答案。`,
  stoploss_retest: t => `【温和止损·约明日复测】我在「${t}」先止损保节奏：请帮我看清关键思路与易错边界，并约明天一道换参独立复测（本次讲解不计掌握度）。`,
  teach_companion: t => `${teachCompanionMarker}我想用自己的话把「${t}」的思路讲给你听，请按四轮费曼反驳协议先忠实复述并只追问 1 个隐藏前提。`,
};

export function buildDignityPivotPrompt(
  actionId: DignityPivotActionId,
  ctx: { readonly title: string; readonly prompt?: string | undefined; readonly draft?: string | undefined },
): string {
  const head = PROMPT_HEAD[actionId]?.(ctx.title);
  if (!head) return '';
  const stem = ctx.prompt?.replace(/\s+/g, ' ').trim().slice(0, 220);
  const draft = ctx.draft?.replace(/\s+/g, ' ').trim().slice(0, 160);
  return [head, stem ? `题干/段落：${stem}` : '', draft ? `我目前的思路：${draft}` : ''].filter(Boolean).join('\n');
}

export type MicroProbeChoice = 'careless_slip' | 'concept_misconception';
export type MicroProbeOutcome = Readonly<{
  choice: MicroProbeChoice; rebuttalKind?: 'careless_slip'; deskLensSlot?: 'backtrace' | 'companion';
  inflatesMastery: false; suggestedByPacing: boolean; summary: string;
}>;

export function classifyMicroProbeOutcome(input: {
  readonly choice: MicroProbeChoice; readonly title: string;
  readonly timeValueState?: ExamTimeValueState | undefined;
  readonly tenSecondCheck?: string | undefined; readonly hasBacktraceTarget?: boolean | undefined;
}): MicroProbeOutcome {
  if (input.choice === 'careless_slip') {
    return {
      choice: 'careless_slip', rebuttalKind: 'careless_slip', inflatesMastery: false,
      suggestedByPacing: input.timeValueState === 'fast-slip',
      summary: `已记为笔误/手滑：不把「${input.title}」当作概念盲区从零重讲，也不会虚增掌握度。`,
    };
  }
  const slot: 'backtrace' | 'companion' = input.hasBacktraceTarget ? 'backtrace' : 'companion';
  return {
    choice: 'concept_misconception', deskLensSlot: slot, inflatesMastery: false,
    suggestedByPacing: input.timeValueState === 'time-sink',
    summary: slot === 'backtrace'
      ? `已标为概念偏差：已在右侧透镜打开「${input.title}」的历史对照与定向概念拆解（不自动改写掌握度）。`
      : `已标为概念偏差：请右侧同伴围绕「${input.title}」做定向概念拆解（不自动改写掌握度）。`,
  };
}

export type DignityPivotBarProps = Readonly<{
  context: 'workbook' | 'classroom'; itemId: string; title: string;
  prompt?: string | undefined; draft?: string | undefined; paperId?: string | undefined; paperRev?: number | undefined;
  disabled?: boolean | undefined; hideDefer?: boolean | undefined; hidePenScratch?: boolean | undefined;
  openLensOnPrompt?: boolean | undefined; compact?: boolean | undefined;
  onPromptCompanion?:
    | ((p: { readonly actionId: DignityPivotActionId; readonly label: string; readonly prompt: string }) => void)
    | undefined;
  onDefer?: (() => void) | undefined; onOpenPenScratch?: (() => void) | undefined;
}>;

export function DignityPivotBar({
  context, itemId, title, prompt, draft, paperId, paperRev, disabled = false, hideDefer = false,
  hidePenScratch = false, openLensOnPrompt, compact = false, onPromptCompanion, onDefer, onOpenPenScratch,
}: DignityPivotBarProps) {
  const [activeId, setActiveId] = useState<DignityPivotActionId | null>(null);
  const [busyId, setBusyId] = useState<DignityPivotActionId | null>(null);
  const [note, setNote] = useState('');
  const shouldOpenLens = openLensOnPrompt ?? (context === 'workbook' || !onPromptCompanion);
  const actions = DIGNITY_PIVOT_ACTIONS.filter(
    a => (!hideDefer || a.id !== 'defer_for_later') && (!hidePenScratch || a.id !== 'pen_scratch'),
  );

  async function handleAction(action: DignityPivotAction) {
    if (disabled || busyId) return;
    setActiveId(action.id);
    setNote('');
    if (action.id === 'pen_scratch') {
      if (onOpenPenScratch) onOpenPenScratch();
      else if (typeof window !== 'undefined') togglePenScratchLayer(true);
      setNote('已打开手写草稿层，可自由演算或涂画。');
      return;
    }
    if (action.id === 'defer_for_later') {
      onDefer?.();
      setNote('已记下稍后回看，先跳过保持节奏，回来再攻不扣分。');
      return;
    }
    if (action.hintLevel && paperId && paperRev !== undefined) {
      setBusyId(action.id);
      try {
        await recordHintExposure(paperId, {
          paperRev, itemId, level: action.hintLevel, companionPrompt: true,
          ...(action.lateralChannel ? { channel: action.lateralChannel } : {}),
        });
      } catch { /* non-blocking exposure log */ } finally {
        setBusyId(null);
      }
    }
    const promptText = buildDignityPivotPrompt(action.id, { title, prompt, draft });
    onPromptCompanion?.({ actionId: action.id, label: action.label, prompt: promptText });
    if (shouldOpenLens && action.deskLensSlot && typeof window !== 'undefined') openDeskLens(action.deskLensSlot);
    if (action.id === 'teach_companion') setNote('已切入四轮费曼反驳协议：讲清思路后经反例与独立题验证，不以讲解虚增掌握度。');
    else if (action.id === 'stoploss_retest') setNote('已切换温和止损：先看清关键思路，明日安排换参独立复测。');
  }

  return (
    <section className={`wbv2-pivot-bar${compact ? ' is-compact' : ''}`} aria-label="尊严安全阀与学习切角">
      <div className="wbv2-pivot-row">
        <span className="wbv2-scaffold-label">换种方式推进</span>
        {actions.map(action => (
          <Chip key={action.id} tone={activeId === action.id ? 'sage' : 'neutral'} selected={activeId === action.id}
            onClick={() => void handleAction(action)}>
            {busyId === action.id ? `${action.label}…` : action.label}
          </Chip>
        ))}
      </div>
      {activeId === 'teach_companion' && (
        <ol className="wbv2-feynman-steps" aria-label="费曼反驳四轮协议">
          {buildFeynmanPhaseSteps(1).map(step => (
            <li key={step.phase} data-status={step.status}><strong>{step.label}</strong><span>{step.description}</span></li>
          ))}
        </ol>
      )}
      {note && <p className="wbv2-pivot-note" role="status">{note}</p>}
    </section>
  );
}

export type SlipMisconceptionMicroProbeProps = Readonly<{
  itemId: string; conceptId?: string | undefined; title: string; prompt?: string | undefined;
  paperId?: string | undefined; attemptId?: string | undefined; verdict: 'incorrect' | 'partial' | 'wrong';
  timeValueState?: ExamTimeValueState | undefined; tenSecondCheck?: string | undefined;
  mistakeSummary?: string | undefined; onRequestConceptSurgery?: ((prompt: string) => void) | undefined;
}>;

export function SlipMisconceptionMicroProbe({
  itemId, conceptId, title, prompt, paperId, attemptId, verdict,
  timeValueState, tenSecondCheck, mistakeSummary, onRequestConceptSurgery,
}: SlipMisconceptionMicroProbeProps) {
  const [dismissed, setDismissed] = useState(false);
  const [selected, setSelected] = useState<MicroProbeChoice | null>(null);
  const [busy, setBusy] = useState(false);
  const [statusText, setStatusText] = useState('');
  const [error, setError] = useState('');
  if (dismissed) return null;

  const hasBacktraceTarget = Boolean(paperId || conceptId);
  const checkCue = tenSecondCheck?.trim() || (timeValueState === 'fast-slip'
    ? '这题用时较短，先花 10 秒核对题干条件、符号与单位，看是手滑还是思路分叉。' : undefined);
  const surgeryPrompt = [
    `【概念偏差·定向拆解】我在「${title}」出现了思路卡壳或旧直觉误导，请帮我用反例与最小锚点做定向概念拆解（不要把这次对话记作掌握）。`,
    prompt ? `题干：${prompt.replace(/\s+/g, ' ').trim().slice(0, 200)}` : '',
    mistakeSummary ? `错因线索：${mistakeSummary.slice(0, 160)}` : '',
  ].filter(Boolean).join('\n');

  async function pickSlip() {
    if (busy) return;
    setBusy(true);
    setError('');
    const outcome = classifyMicroProbeOutcome({ choice: 'careless_slip', title, timeValueState, tenSecondCheck });
    try {
      const receipt = await submitCognitiveRebuttal({ kind: 'careless_slip', conceptId: conceptId ?? itemId, title });
      setSelected('careless_slip');
      setStatusText(receipt || outcome.summary);
    } catch (caught) {
      setError(formatLearnerError(caught, '暂时未能保存手滑归因，可稍后重试。'));
    } finally {
      setBusy(false);
    }
  }

  function pickMisconception() {
    if (busy) return;
    setError('');
    const outcome = classifyMicroProbeOutcome({
      choice: 'concept_misconception', title, timeValueState, tenSecondCheck, hasBacktraceTarget,
    });
    setSelected('concept_misconception');
    setStatusText(outcome.summary);
    const payload: BacktraceLensPayload = {
      title: `${title} · 概念偏差回溯`, itemId,
      ...(conceptId ? { conceptId, conceptTitle: title } : {}), ...(prompt ? { prompt } : {}),
      ...(paperId ? { paperId } : {}), ...(attemptId ? { attemptId } : {}),
      ...(mistakeSummary ? { mistakeSummary } : {}), ...(tenSecondCheck ? { anchorText: tenSecondCheck } : {}),
    };
    if (outcome.deskLensSlot === 'backtrace' && typeof window !== 'undefined') openDeskLens('backtrace', payload);
    else {
      onRequestConceptSurgery?.(surgeryPrompt);
      if (typeof window !== 'undefined' && !onRequestConceptSurgery) openDeskLens('companion', payload);
    }
  }

  return (
    <aside className="wbv2-micro-probe" aria-label="10 秒手滑与概念偏差微探针">
      <div className="wbv2-micro-probe-head">
        <div className="wbv2-code-meta">
          <Chip tone="info">10 秒微探针</Chip>
          <strong>{verdict === 'partial' ? '这题差一点，更像哪种原因？' : '这题偏了，更像哪种原因？'}</strong>
          {timeValueState === 'fast-slip' && <Chip tone="amber">快错信号</Chip>}
        </div>
        <Button variant="text" size="sm" onClick={() => setDismissed(true)} aria-label="关闭 10 秒微探针">暂不分流</Button>
      </div>
      {checkCue && <p className="wbv2-micro-probe-cue">10 秒自检：{checkCue}</p>}
      <div className="wbv2-micro-probe-actions" role="group" aria-label="错因快速分流">
        <Button variant={selected === 'careless_slip' ? 'tonal' : 'outlined'} size="sm" loading={busy} disabled={busy}
          onClick={() => void pickSlip()}>笔误/看错条件 · 手滑</Button>
        <Button variant={selected === 'concept_misconception' ? 'tonal' : 'outlined'} size="sm" disabled={busy}
          onClick={pickMisconception}>思路卡壳/旧直觉误导 · 概念偏差</Button>
        {selected === 'concept_misconception' && hasBacktraceTarget && onRequestConceptSurgery && (
          <Button variant="text" size="sm" onClick={() => onRequestConceptSurgery(surgeryPrompt)}>请同伴同步做概念拆解</Button>
        )}
      </div>
      {statusText && <p className="wbv2-pivot-note" role="status">{statusText}</p>}
      {error && <p className="wbv2-error" role="alert">{error}</p>}
    </aside>
  );
}
