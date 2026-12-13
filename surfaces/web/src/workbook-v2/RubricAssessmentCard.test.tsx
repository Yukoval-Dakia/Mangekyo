// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clickElement, mountComponent, setInputValue } from '../__tests__/dom-harness.ts';
import { anchoredSegments, OpenCritiquePanel, RubricAssessmentCard } from './RubricAssessmentCard.tsx';
import type { WorkbookV2Assessment, WorkbookV2Critique } from './types.ts';

const DRAFT = [
  '我设计用伏安法测定未知电阻的阻值，器材为 3V 电源、量程 0-0.6A 电流表与滑动变阻器。',
  '电路中我把滑动变阻器全部短接，直接让电流通过未知电阻，并预计电流约为 5A。',
  '实验只设置待测电阻一个组别，没有设置对照组，也没有记录环境温度。',
  '我认为一次读数即可得出结论，方案尽量追求器材组合的优雅与简洁。',
].join('\n');

const CRITIQUE: WorkbookV2Critique = {
  verifiableChecks: [
    {
      checkId: 'range', label: '器材量程与安全边界', state: 'gap',
      observation: '预计 5A 已超出 0-0.6A 电流表量程，且滑动变阻器被短接缺少限流保护。',
      anchor: { quote: '并预计电流约为 5A' }, followUpPrompt: '你打算把滑动变阻器接成限流还是分压？',
    },
    {
      checkId: 'control', label: '对照组缺失', state: 'gap',
      observation: '方案只设置待测电阻一个组别，缺少可比较的对照或重复测量安排。',
      anchor: { quote: '实验只设置待测电阻一个组别，没有设置对照组' }, followUpPrompt: '你准备增加哪一组对照？',
    },
    {
      checkId: 'variable', label: '控制变量冲突', state: 'unknown',
      observation: '原稿未记录环境温度，温度对电阻的影响无法从文本中核验，保持 unknown。',
    },
  ],
  ungradableDimensions: [
    { dimension: '方案优雅度', state: 'unknown', countsTowardMastery: false, reason: '方案优雅度属于主观审美判断，无法客观判分，保持 unknown，不计入掌握度。' },
    { dimension: '行文感染力', state: 'unknown', countsTowardMastery: false, reason: '行文感染力无法客观判分，保持 unknown，不计入掌握度。' },
  ],
};

const assessment = (critique?: WorkbookV2Critique): WorkbookV2Assessment => ({
  id: 'a1', questionId: 'q1', verdict: 'partial', feedback: '', evidence: [], ...(critique ? { critique } : {}),
});

const anchorButtons = (container: HTMLElement) =>
  Array.from(container.querySelectorAll<HTMLButtonElement>('.wbv2-critique-anchor'));

describe('MAN-107 RubricAssessmentCard 可核验 × unknown 双轨原位批注', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('物理分栏呈现「逐项核对」与「仅供参考，不打分」，且不渲染量规评分条或伪总分', async () => {
    const view = await mountComponent(<RubricAssessmentCard assessment={assessment(CRITIQUE)} draft={DRAFT} />);
    const tracks = Array.from(view.container.querySelectorAll<HTMLElement>('.wbv2-critique-track'));
    expect(tracks.map(track => track.getAttribute('aria-label'))).toEqual(['逐项核对', '仅供参考，不打分']);
    expect(view.container.textContent).toContain('方案优雅度');
    expect(view.container.textContent).toContain('不计入掌握度');
    expect(view.container.textContent).not.toContain('unknown');
    expect(view.container.textContent).not.toContain('得分');
    expect(view.container.querySelectorAll('svg, meter, progress')).toHaveLength(0);
    expect(anchorButtons(view.container)).toHaveLength(2);
    // 双轨面板右侧只呈现 unknown 原因，不出现任何打分控件
    const unknownTrack = tracks[1]!;
    expect(unknownTrack.querySelectorAll('input, textarea, button')).toHaveLength(0);
    await view.unmount();
  });

  it('点击原稿锚点展开该处的核对结果与 1 个想一想', async () => {
    const view = await mountComponent(<RubricAssessmentCard assessment={assessment(CRITIQUE)} draft={DRAFT} />);
    expect(view.container.querySelector('.wbv2-critique-detail')).toBeNull();
    const [first] = anchorButtons(view.container);
    expect(first!.textContent).toBe('并预计电流约为 5A');
    await clickElement(first!);
    const detail = view.container.querySelector('.wbv2-critique-detail');
    expect(detail).not.toBeNull();
    expect(detail!.textContent).toContain('核对结果');
    expect(detail!.textContent).toContain('预计 5A 已超出 0-0.6A 电流表量程');
    expect(detail!.textContent).toContain('想一想');
    expect(detail!.textContent).toContain('你打算把滑动变阻器接成限流还是分压？');
    expect(first!.getAttribute('aria-expanded')).toBe('true');
    // 无锚点的客观核查走「查看观察与追问」入口，同样保持 unknown
    const toggle = Array.from(view.container.querySelectorAll<HTMLButtonElement>('.wbv2-critique-check-toggle'))[0]!;
    await clickElement(toggle);
    expect(view.container.querySelector('.wbv2-critique-detail')!.textContent).toContain('温度对电阻的影响无法从文本中核验');
    await view.unmount();
  });

  it('单句修改后点击「只复核这处修改」只复核该条核查，并保留其余原稿', async () => {
    const onRecheck = vi.fn();
    const view = await mountComponent(
      <RubricAssessmentCard assessment={assessment(CRITIQUE)} draft={DRAFT} onRecheck={onRecheck} />,
    );
    const [first] = anchorButtons(view.container);
    await clickElement(first!);
    const textarea = view.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="修改这句原文"]')!;
    expect(textarea.value).toBe('并预计电流约为 5A');
    await setInputValue(textarea, '并预计电流约为 0.3A');
    const submit = Array.from(view.container.querySelectorAll('button')).find(button => button.textContent === '只复核这处修改')!;
    await clickElement(submit);

    expect(onRecheck).toHaveBeenCalledTimes(1);
    const [checkId, revisedAnswer] = onRecheck.mock.calls[0]! as [string, string];
    expect(checkId).toBe('range');
    expect(revisedAnswer).toContain('并预计电流约为 0.3A');
    expect(revisedAnswer).not.toContain('并预计电流约为 5A');
    // 其余原稿句段原样保留，零整套表单重填
    expect(revisedAnswer).toContain('实验只设置待测电阻一个组别，没有设置对照组');
    expect(revisedAnswer).toContain('我认为一次读数即可得出结论');
    expect(view.container.textContent).toContain('对照组缺失');
    await view.unmount();
  });

  it('复核忙碌时禁用单点复核动作，并展示已留存的修订轨迹', async () => {
    const trail: WorkbookV2Critique = {
      ...CRITIQUE,
      verifiableChecks: CRITIQUE.verifiableChecks.map(check =>
        check.checkId === 'range' ? { ...check, anchor: { quote: '并预计电流约为 0.3A' } } : check),
      rechecks: [{
        checkId: 'range', previousQuote: '并预计电流约为 5A', revisedQuote: '并预计电流约为 0.3A',
        state: 'met', observation: '已回落到量程内。', checkedAt: '2026-01-05T00:00:00.000Z',
      }],
    };
    const onRecheck = vi.fn();
    const view = await mountComponent(
      <RubricAssessmentCard assessment={assessment(trail)} draft={DRAFT} onRecheck={onRecheck} recheckBusy />,
    );
    expect(view.container.textContent).toContain('已复核 1 次');
    expect(anchorButtons(view.container)[0]?.textContent).toBe('并预计电流约为 0.3A');
    expect(anchorButtons(view.container)).toHaveLength(2);
    const [first] = anchorButtons(view.container);
    await clickElement(first!);
    const submit = Array.from(view.container.querySelectorAll('button')).find(button => button.textContent === '只复核这处修改')!;
    expect((submit as HTMLButtonElement).disabled).toBe(true);
    await clickElement(submit);
    expect(onRecheck).not.toHaveBeenCalled();
    await view.unmount();
  });

  it('原稿上最多高亮 3 处锚点，重叠或越界锚点不重复计入', async () => {
    const many: WorkbookV2Critique = {
      verifiableChecks: ['甲', '乙', '丙', '丁'].map((label, index) => ({
        checkId: `c${index}`, label: `核查${label}`, state: 'gap' as const,
        observation: `观察${label}`, anchor: { quote: `第${label}句` }, followUpPrompt: '怎么改？',
      })),
      ungradableDimensions: [],
    };
    const draft = '第甲句。第乙句。第丙句。第丁句。';
    expect(anchoredSegments(draft, many.verifiableChecks)).toHaveLength(3);
    expect(anchoredSegments('', many.verifiableChecks)).toHaveLength(0);
    const view = await mountComponent(<OpenCritiquePanel critique={many} draft={draft} />);
    expect(anchorButtons(view.container)).toHaveLength(3);
    expect(view.container.textContent).toContain('每轮最多 3 处原文批注');
    await view.unmount();
  });

  it('没有双轨批注时保持原有量规卡片行为不变', async () => {
    const plain: WorkbookV2Assessment = { ...assessment(), score: { earned: 1, maximum: 4 }, feedback: '已按评分标准完成评阅。' };
    const view = await mountComponent(<RubricAssessmentCard assessment={plain} />);
    expect(view.container.querySelector('.wbv2-critique')).toBeNull();
    expect(view.container.textContent).toContain('得分 1 / 4');
    expect(view.container.textContent).toContain('已完成批改。');
    await view.unmount();
  });
});
