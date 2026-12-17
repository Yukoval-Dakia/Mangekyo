import { useState } from 'react';
import { FeynmanRibbon, feynmanSeedPrompt, useFeynmanInvites, useLensFeynman } from '../feynman-ui';
import { openDeskLens, togglePenScratchLayer, type DeskLensSlot } from '../shell/desk-lens-events.ts';
import { Chip } from '../ui';
import { recordHintExposure, type HintExposureLevel, type LateralChannelWire } from './api.ts';
import './workbook-v2.css';

export type DignityPivotActionId =
  | 'lateral_angle' | 'one_step_scaffold' | 'defer_for_later'
  | 'stoploss_retest' | 'explain_now' | 'teach_companion' | 'pen_scratch';

export type DignityPivotAction = Readonly<{
  id: DignityPivotActionId; label: string; hint: string;
  intent: 'companion_prompt' | 'defer' | 'feynman' | 'pen_scratch';
  hintLevel?: HintExposureLevel; lateralChannel?: LateralChannelWire; deskLensSlot?: DeskLensSlot;
}>;

export const DIGNITY_PIVOT_ACTIONS: readonly DignityPivotAction[] = [
  {
    id: 'lateral_angle', label: '换个例子或画张图', hint: '用生活中的例子或图像启发思路',
    intent: 'companion_prompt', hintLevel: 'lateral_intuition', lateralChannel: 'life_analogy', deskLensSlot: 'companion',
  },
  {
    id: 'one_step_scaffold', label: '只提示这一步', hint: '只提示你卡住的这一步，不说答案',
    intent: 'companion_prompt', hintLevel: 'hint_l1', deskLensSlot: 'companion',
  },
  { id: 'defer_for_later', label: '先跳过', hint: '稍后再看这道题', intent: 'defer' },
  {
    id: 'stoploss_retest', label: '看思路，明天再练', hint: '先看解题思路，明天再独立做一道类似的题',
    intent: 'companion_prompt', hintLevel: 'solution', deskLensSlot: 'companion',
  },
  { id: 'teach_companion', label: '我来教同伴', hint: '试着讲给同伴听，用反例核对思路', intent: 'feynman', deskLensSlot: 'companion' },
  { id: 'pen_scratch', label: '手写草稿', hint: '打开手写草稿', intent: 'pen_scratch' },
];

export { buildFeynmanPhaseSteps } from '../feynman-ui';

// 课堂追问只能请求本轮讲解，没有预约或发放另一道题的回执。
const classroomExplanation: DignityPivotAction = {
  id: 'explain_now', label: '先看思路', hint: '本次只看讲解，未安排后续练习。',
  intent: 'companion_prompt', deskLensSlot: 'companion',
};

const PROMPT_HEAD: Partial<Record<DignityPivotActionId, (title: string) => string>> = {
  explain_now: t => `【温和止损·先看思路】请讲讲「${t}」该从哪里入手，提醒我容易出错的地方。让我自己完成剩下的步骤。`,
  lateral_angle: t => `【换个视角看·生活/图像角度】我在「${t}」想换个切入角。请用生活类比或几何图像帮我看清直觉与结构，只启发不剧透步骤或答案。`,
  one_step_scaffold: t => `【微支架·只给这一步】我在「${t}」当前这一步卡住了，请只给这一步的最小方向脚手架，绝不给出完整解法或答案。`,
  stoploss_retest: t => `【温和止损·约明日复测】我在「${t}」先止损保节奏：请帮我看清关键思路与易错边界，并约明天一道换参独立复测（本次讲解不计掌握度）。`,
  teach_companion: feynmanSeedPrompt,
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
  const allowed = useFeynmanInvites();
  const live = useLensFeynman(activeId === 'teach_companion');
  const actions = DIGNITY_PIVOT_ACTIONS.map(action =>
    context === 'classroom' && action.id === 'stoploss_retest' ? classroomExplanation : action,
  ).filter(
    a => (allowed || a.id !== 'teach_companion') &&
      (!hideDefer || a.id !== 'defer_for_later') && (!hidePenScratch || a.id !== 'pen_scratch'),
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
    if (shouldOpenLens && action.deskLensSlot && typeof window !== 'undefined') {
      openDeskLens(action.deskLensSlot, !onPromptCompanion ? { title, prompt: promptText } : undefined);
    }
    if (action.id === 'teach_companion') setNote('先讲讲你的思路，再一起看反例，最后独立做一道题。讲解不计入掌握度。');
    else if (action.id === 'explain_now') setNote(action.hint);
    else if (action.id === 'stoploss_retest') setNote('先看解题思路，明天再独立练一道同类题。');
  }

  return (
    <section className={`wbv2-pivot-bar${compact ? ' is-compact' : ''}`} aria-label="换种方式学习">
      <div className="wbv2-pivot-row">
        <span className="wbv2-scaffold-label">换种方式试试</span>
        {actions.map(action => (
          <Chip key={action.id} tone={activeId === action.id ? 'sage' : 'neutral'} selected={activeId === action.id}
            onClick={() => void handleAction(action)}>
            {busyId === action.id ? `${action.label}…` : action.label}
          </Chip>
        ))}
      </div>
      {allowed && <FeynmanRibbon feynman={live} />}
      {note && <p className="wbv2-pivot-note" role="status">{note}</p>}
    </section>
  );
}
