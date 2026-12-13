// @vitest-environment happy-dom
import { act, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clickElement, mountComponent, setInputValue } from '../__tests__/dom-harness.ts';
import * as transport from '../api';
import { consumePendingCompanionBacktrace } from '../shell/desk-lens-events';
import { OPEN_PEN_SCRATCH_EVENT, notifyPenScratchState } from '../shell/desk-lens-events.ts';
import { FocusedQuestionCard, parseObjectiveChoices } from './FocusedQuestionCard.tsx';
import { WorkbookBottomDock } from './WorkbookChrome.tsx';
import * as workbookApi from './api.ts';
import type { FocusedQuestion } from './types.ts';

const CHOICE_QUESTION: FocusedQuestion = {
  id: 'q-choice-1',
  kind: 'exact',
  selfCheck: false,
  prompt: '下列关于动量守恒的说法正确的是（ ）\nA. 只要速度不变就守恒\nB. 系统合外力为零时总动量守恒\nC. 仅弹性碰撞守恒\nD. 以上都不对',
};

describe('MAN-77 workbook focus experience', () => {
  beforeEach(() => {
    vi.spyOn(transport, 'api').mockImplementation(async path =>
      path === '/care/support' ? { pause: { active: false } } : { campaignArc: { phase: 'steady' } });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('MAN-321 交卷后只允许冻结文本时排版题干公式，隔离外链、附加材料和批阅工具', async () => {
    const question: FocusedQuestion = {
      id: 'physics', kind: 'numeric', unit: null,
      prompt: '导轨间距为 $L_1=L$、\\\\(L_2=2L\\\\)，求 $v_1 / v_2$。\n[参考](https://example.org/)\n' +
        '$x\r\r![题图](https://example.org/q.png)\r\ry$',
      blocks: [{ kind: 'text', id: 'extra', text: '未授权的结构化材料' }],
    };
    const submittedAnswer = '$2$ ![作答](https://example.org/answer.png)';
    const view = await mountComponent(
      <FocusedQuestionCard paperId="paper-1" index={0} total={1} question={question}
        answer="" onAnswer={() => {}} submitted frozenTextOnly submittedAnswer={submittedAnswer}
        reviewAttachments={[{ originalId: 'photo', rev: 1, url: '/attachment.png', available: true }]}
        assessEligible onAssess={() => {}}
        assessmentDestination={{ model: 'model', baseUrl: 'https://example.org', authorized: true, scope: 'paper' }} />,
    );
    try {
      const prompt = view.container.querySelector('.wbv2-prompt')!;
      expect(prompt.querySelectorAll('.katex')).toHaveLength(3);
      expect(prompt.textContent).not.toContain('$L_1=L$');
      expect(prompt.textContent).not.toContain('$v_1 / v_2$');
      expect(view.container.querySelector('.wbv2-feedback-value')?.textContent).toBe(submittedAnswer);
      expect(view.container.textContent).not.toContain('未授权的结构化材料');
      expect(view.container.querySelector('img, a, .iqdb-blocks, .wbv2-review-attach, button')).toBeNull();
    } finally { await view.unmount(); }
  });

  it('MAN-150 订正记录确认后才邀请，用题干开启同伴讲解', async () => {
    const card = (recorded: boolean) => (
      <FocusedQuestionCard paperId="paper-1" index={0} total={1} question={CHOICE_QUESTION}
        answer="A" onAnswer={() => {}} submitted correction={{ attemptRev: 1, recorded }} />
    );
    const view = await mountComponent(card(false));
    const invite = () => view.container.querySelector('[data-feynman-invite="correction"]');
    try {
      expect(invite()).toBeNull();
      await view.rerender(card(true));
      expect(invite()?.textContent).toBe('用自己的话讲给同伴听');
      await clickElement(invite()!);
      expect(consumePendingCompanionBacktrace()?.anchorText).toContain('动量守恒');
    } finally { await view.unmount(); }
  });

  it('MAN-222 逐级请求，错题项或失败回执不展开，切换卷版清空已读内容', async () => {
    const call = vi.spyOn(workbookApi, 'recordHintExposure');
    const card = (rev: number) => (
      <FocusedQuestionCard paperId="paper-1" paperRev={rev} index={0} total={1} question={CHOICE_QUESTION}
        answer="" onAnswer={() => {}} scratch="" onScratchChange={() => {}} submitted={false}
        hintLadder={{ l1: '方向提示正文', available: ['l2', 'solution'] }} />
    );
    const view = await mountComponent(card(1));
    const clickNext = () => clickElement(view.container.querySelector<HTMLButtonElement>('.wbv2-hint-ladder button')!);
    const receipt = { recorded: true as const, itemId: CHOICE_QUESTION.id, paperRev: 1, id: 'help' };
    try {
      expect(view.container.textContent).not.toContain('查看 L2');
      call.mockResolvedValueOnce({ ...receipt, level: 'hint_l1', text: '方向提示正文' });
      await clickNext();
      expect(view.container.textContent).toContain('方向提示正文');
      call.mockResolvedValueOnce({ ...receipt, itemId: 'other', level: 'hint_l2', text: '错题内容' });
      await clickNext();
      expect(view.container.textContent).not.toContain('错题内容');
      expect(view.container.textContent).not.toContain('查看 L3');
      call.mockResolvedValueOnce({ ...receipt, level: 'hint_l2', text: '第二步正文' });
      await clickNext();
      expect(view.container.textContent).toContain('第二步正文');
      call.mockRejectedValueOnce(new Error('offline'));
      await clickNext();
      expect(view.container.textContent).toContain('请稍后重试');
      call.mockResolvedValueOnce({ ...receipt, level: 'solution', text: '完整解答正文' });
      await clickNext();
      expect(view.container.textContent).toContain('完整解答正文');
      await view.rerender(card(2));
      expect(view.container.textContent).not.toContain('完整解答正文');
    } finally { await view.unmount(); }
  });

  it('parses multi-line, inline, and non-choice exact question prompts safely', () => {
    expect(parseObjectiveChoices(CHOICE_QUESTION.prompt).map(c => c.label)).toEqual(['A', 'B', 'C', 'D']);
    expect(parseObjectiveChoices('请选择：\n（A）甲\n（B）乙\n（C）丙')).toEqual([
      { label: 'A', text: '甲' },
      { label: 'B', text: '乙' },
      { label: 'C', text: '丙' },
    ]);
    expect(parseObjectiveChoices('求值：A. $1$  B. $2$  C. $3$  D. $4$').map(c => [c.label, c.text])).toEqual([
      ['A', '$1$'],
      ['B', '$2$'],
      ['C', '$3$'],
      ['D', '$4$'],
    ]);
    expect(parseObjectiveChoices('已知 $A = 2, B = 3$，求 $A + B$ 的值。')).toEqual([]);
  });

  it('converges overlapping scratch controls into one mutually exclusive text/pen switcher and removes duplicate lateral bar', async () => {
    const penEvents: boolean[] = [];
    const onPenEvent = (event: Event) => {
      const open = (event as CustomEvent<{ open?: boolean }>).detail?.open;
      if (typeof open === 'boolean') penEvents.push(open);
    };
    window.addEventListener(OPEN_PEN_SCRATCH_EVENT, onPenEvent);

    try {
      const view = await mountComponent(
        <FocusedQuestionCard
          paperId="paper-1"
          paperRev={1}
          index={0}
          total={3}
          question={CHOICE_QUESTION}
          answer=""
          onAnswer={() => {}}
          scratch=""
          onScratchChange={() => {}}
          submitted={false}
        />,
      );

      // Duplicate lateral intuition bar and duplicate DignityPivotBar pen-scratch chip are gone.
      expect(view.container.textContent).not.toContain('换个视角看（不剧透步骤）');
      expect(view.container.querySelector('.wbv2-lateral-bar')).toBeNull();
      const pivotBar = view.container.querySelector('.wbv2-pivot-bar');
      expect(pivotBar?.textContent).not.toContain('手写草稿');

      // Single scratch toggle opens text scratch drawer only (ensures SVG pen layer is closed).
      const scratchToggle = Array.from(view.container.querySelectorAll('button')).find(b => b.textContent?.includes('草稿纸'))!;
      expect(scratchToggle).toBeTruthy();
      expect(view.container.querySelector('textarea[aria-label="本题演草纸"]')).toBeNull();

      await clickElement(scratchToggle);
      expect(view.container.querySelector('textarea[aria-label="本题演草纸"]')).not.toBeNull();
      expect(penEvents.at(-1)).toBe(false);

      // Switching to pen mode closes text scratch drawer and opens SVG pen layer mutually exclusively.
      const penBtn = Array.from(view.container.querySelectorAll('.wbv2-scratch-head button')).find(b => b.textContent === '手写草稿')!;
      await clickElement(penBtn);
      expect(view.container.querySelector('textarea[aria-label="本题演草纸"]')).toBeNull();
      expect(penEvents.at(-1)).toBe(true);

      // Closing pen layer from outside syncs toggle back to closed state.
      await act(async () => {
        notifyPenScratchState(false);
      });
      expect(scratchToggle.getAttribute('aria-expanded')).toBe('false');
      await view.unmount();
    } finally {
      window.removeEventListener(OPEN_PEN_SCRATCH_EVENT, onPenEvent);
    }
  });

  it('renders clickable A/B/C/D choice cards for objective exact questions while preserving manual input fallback', async () => {
    function Harness() {
      const [answer, setAnswer] = useState('');
      return (
        <FocusedQuestionCard
          paperId="paper-1"
          paperRev={1}
          index={0}
          total={1}
          question={CHOICE_QUESTION}
          answer={answer}
          onAnswer={(_, val) => setAnswer(val)}
          submitted={false}
        />
      );
    }

    const view = await mountComponent(<Harness />);
    const radios = Array.from(view.container.querySelectorAll<HTMLButtonElement>('[role="radio"]'));
    expect(radios).toHaveLength(4);
    expect(radios.map(r => r.querySelector('.wbv2-choice-key')?.textContent)).toEqual(['A', 'B', 'C', 'D']);

    await clickElement(radios[1]!);
    expect(radios[1]!.getAttribute('aria-checked')).toBe('true');
    const manualInput = view.container.querySelector<HTMLInputElement>('input[aria-label="答案"]')!;
    expect(manualInput.value).toBe('B');

    // Manual input fallback remains editable (e.g. multi-select or custom entry).
    await setInputValue(manualInput, 'BC');
    expect(manualInput.value).toBe('BC');
    expect(radios[1]!.getAttribute('aria-checked')).toBe('false');

    await view.unmount();
  });

  it('renders sticky bottom dock with prev/next navigation, position indicator, flag, and submit actions', async () => {
    const onGo = vi.fn();
    const onToggleFlag = vi.fn();
    const onBeginSubmit = vi.fn();
    const questions: FocusedQuestion[] = [
      CHOICE_QUESTION,
      { id: 'q2', kind: 'numeric', unit: 'm/s', prompt: '求速度' },
      { id: 'q3', kind: 'exact', selfCheck: false, prompt: '填空题' },
    ];
    const view = await mountComponent(
      <WorkbookBottomDock
        questions={questions}
        currentId="q2"
        index={1}
        total={3}
        lock={{ uploading: 0, failed: 0, locked: false, blockedItemIds: [] }}
        queuedOffline={false}
        error=""
        frozen={false}
        busy={false}
        watermarkNotice={null}
        flagged={false}
        submissionBlocked={false}
        preSubmitOpen={false}
        onGo={onGo}
        onToggleFlag={onToggleFlag}
        onBeginSubmit={onBeginSubmit}
      />,
    );

    const dock = view.container.querySelector('.wbv2-bottom-dock');
    expect(dock).not.toBeNull();
    expect(dock?.querySelector('.wbv2-dock-pos')?.textContent).toBe('2 / 3');
    const buttons = Array.from(dock!.querySelectorAll('button'));
    await clickElement(buttons.find(b => b.textContent?.includes('上一题'))!);
    await clickElement(buttons.find(b => b.textContent?.includes('下一题'))!);
    await clickElement(buttons.find(b => b.textContent === '存疑')!);
    await clickElement(buttons.find(b => b.textContent === '交卷')!);

    expect(onGo).toHaveBeenNthCalledWith(1, 0, true);
    expect(onGo).toHaveBeenNthCalledWith(2, 2, true);
    expect(onToggleFlag).toHaveBeenCalledWith('q2');
    expect(onBeginSubmit).toHaveBeenCalledTimes(1);

    await view.unmount();
  });
});
