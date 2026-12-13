import { describe, expect, it } from 'vitest';
import {
  buildCaptureLearnabilityReceipt, classifyCaptureFragment, matchCaptureConcept,
} from './views/capture-receipt.ts';
import type { IntakeExtraction, IntakeOriginal } from './views/intake-document.ts';

const original = (mediaType: IntakeOriginal['mediaType'] = 'text/plain'): IntakeOriginal => ({
  name: 'note.txt', mediaType, size: 128, sha256: 'a'.repeat(64),
});

const okExtraction = (text: string): IntakeExtraction => ({
  status: 'ok', method: 'utf8', text, error: null, warnings: [], pages: null, truncated: false, characterCount: text.length,
});

const pendingExtraction = (): IntakeExtraction => ({
  status: 'pending', method: 'vision_llm', text: '', error: null, warnings: [], pages: null, truncated: false, characterCount: 0,
  stage: 'queued',
});

const receiptFor = (input: Parameters<typeof buildCaptureLearnabilityReceipt>[0]) => buildCaptureLearnabilityReceipt(input);

const learningReceipt = (
  text: string,
  extras?: Partial<Parameters<typeof buildCaptureLearnabilityReceipt>[0]>,
  note?: string,
) =>
  receiptFor({
    learningUse: true,
    document: {
      purposePreset: 'learning', title: '课堂片段', extraction: okExtraction(text), original: original(),
      ...(note ? { learnerNote: note } : {}),
    },
    ...extras,
  });

describe('MAN-126 capture learnability receipt', () => {
  it('D06 硬边界：仅保存未授权学习时零抽取、零概念匹配、零动作，仅保留可升级通道', () => {
    const receipt = receiptFor({
      learningUse: false,
      get concepts(): never { throw new Error('不应读取目录'); },
      document: {
        purposePreset: 'save_only', title: '错题', original: original(),
        get extraction(): never { throw new Error('不应读取原文'); },
      },
    });
    expect(receiptFor({
      learningUse: true, document: { purposePreset: 'save_only', title: '原件', extraction: okExtraction('题目'), original: original() },
    }).state).toBe('saved_only');
    expect(receipt).toEqual({
      state: 'saved_only', canUpgradeToLearning: true, fragmentKind: null, matchedConcept: null,
      extractionPending: false, suggestedActions: [],
    });
  });

  it('报错排障：错误信号成簇时分类为 error_trace', () => {
    const text = 'TypeError: undefined is not a function\n  at Object.run (app.js:12:3)\n 报错信息如上，崩溃在初始化阶段';
    expect(classifyCaptureFragment({ text, learnerNote: '', title: 't', mediaType: 'text/plain' })).toBe('error_trace');
    const receipt = learningReceipt(text);
    expect(receipt.state).toBe('learning');
    if (receipt.state !== 'learning') return;
    expect(receipt.fragmentKind).toBe('error_trace');
  });

  it('单道题目：编号题干与选项/求证信号分类为 single_question', () => {
    const text = '第 12 题 已知函数 f(x)=x²-2x+1，求 f(3) 的值。';
    expect(classifyCaptureFragment({ text, learnerNote: '', title: 't', mediaType: 'text/plain' })).toBe('single_question');
  });

  it('讲义节选：讲义/定理/课件信号分类为 lecture_excerpt', () => {
    const text = '讲义第 3 节：定理——等差数列前 n 项和公式推导，例 2 见教材必修一。';
    expect(classifyCaptureFragment({ text, learnerNote: '', title: 't', mediaType: 'text/plain' })).toBe('lecture_excerpt');
  });

  it('公开长文：纯链接或长篇无结构文本分类为 public_longform', () => {
    expect(classifyCaptureFragment({ text: 'https://example.com/deep-dive', learnerNote: '', title: 't', mediaType: 'text/plain' }))
      .toBe('public_longform');
    const prose = '这是一段关于学习方法的公开讨论。'.repeat(24);
    expect(classifyCaptureFragment({ text: prose, learnerNote: '', title: 't', mediaType: 'text/plain' })).toBe('public_longform');
  });

  it('口述困惑：学习者备注表达困惑且无印制品结构时分类为 spoken_confusion', () => {
    const receipt = learningReceipt('', {}, '老师今天讲的那个递推我不懂，为什么要先凑出公比？');
    if (receipt.state !== 'learning') throw new Error('expect learning receipt');
    expect(receipt.fragmentKind).toBe('spoken_confusion');
  });

  it('概念匹配：题名或别名命中（最长优先），未命中给出干净的临时新主题', () => {
    const concepts = [
      { id: 'C1', title: '二次函数', aliases: ['抛物线'] },
      { id: 'C2', title: '二次函数最值', aliases: [] },
    ];
    const hit = matchCaptureConcept('已知二次函数最值的求法如下', 't', concepts);
    expect(hit).toEqual({ id: 'C2', title: '二次函数最值', isNewTopic: false });
    const aliasHit = matchCaptureConcept('这条抛物线的对称轴怎么求', 't', concepts);
    expect(aliasHit.id).toBe('C1');
    const miss = matchCaptureConcept('', '错题整理', concepts);
    expect(miss.isNewTopic).toBe(true);
    expect(miss.id).toBeNull();
    expect(miss.title.length).toBeGreaterThan(0);
    expect(miss.title.length).toBeLessThanOrEqual(24);
  });

  it('题目/报错分支给出 ≤2 个直接动作：练排 + 收进概念包', () => {
    const receipt = learningReceipt('第 12 题 已知二次函数 f(x)=x²，求 f(2)。', {
      concepts: [{ id: 'C1', title: '二次函数' }],
    });
    if (receipt.state !== 'learning') throw new Error('expect learning receipt');
    expect(receipt.suggestedActions.length).toBeLessThanOrEqual(2);
    expect(receipt.suggestedActions.length).toBeGreaterThan(0);
    expect(receipt.suggestedActions[0]?.kind).toBe('practice_focus');
    expect(receipt.suggestedActions[1]?.kind).toBe('link_concept_bundle');
    expect(receipt.matchedConcept.id).toBe('C1');
  });

  it('讲义/长文/口述分支给出 ≤2 个直接动作：并入活教材 + 同伴拆解', () => {
    const receipt = learningReceipt('讲义：定理——向量点积的几何意义，例 1。', {});
    if (receipt.state !== 'learning') throw new Error('expect learning receipt');
    expect(receipt.suggestedActions.length).toBe(2);
    expect(receipt.suggestedActions.map(a => a.kind)).toEqual(['merge_textbook', 'companion_decompose']);
  });

  it('并入活教材：非 sticky 绿灯 L1 可撤回，命中本人编辑 sticky 转黄灯 L2 待审', () => {
    const page = { id: 'B', title: '向量', rev: 1, blockId: 'a' };
    const green = learningReceipt('讲义：定理——向量点积。', { book: { ...page, sticky: false } });
    const yellow = learningReceipt('讲义：定理——向量点积。', { book: { ...page, sticky: true } });
    if (green.state !== 'learning' || yellow.state !== 'learning') throw new Error('expect learning receipt');
    const greenMerge = green.suggestedActions.find(a => a.kind === 'merge_textbook');
    const yellowMerge = yellow.suggestedActions.find(a => a.kind === 'merge_textbook');
    expect(greenMerge && 'autonomy' in greenMerge && greenMerge.autonomy).toBe('green_l1');
    expect(yellowMerge && 'autonomy' in yellowMerge && yellowMerge.autonomy).toBe('yellow_l2');
  });

  it('识别排队时 extractionPending 为真，回执仍可在原文可见范围内给出分类', () => {
    const receipt = receiptFor({
      learningUse: true,
      document: {
        purposePreset: 'learning', title: '拍照板书', extraction: pendingExtraction(), original: original('image/png'),
        learnerNote: '这页例题我不太会',
      },
    });
    if (receipt.state !== 'learning') throw new Error('expect learning receipt');
    expect(receipt.extractionPending).toBe(true);
  });
});
