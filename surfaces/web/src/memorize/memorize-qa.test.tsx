// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { clickElement, flushMicrotasks, mountComponent } from '../__tests__/dom-harness.ts';
import type { MemorizeOutcome, SessionCard } from './api';
import { AnkiImportDialog } from './AnkiImportDialog';
import { SessionStage } from './SessionStage';
import {
  advanceQueue, maskRecognitionGloss, summarizeSessionProgress, summarizeTodayMemorize,
} from './session-model';
import { VocabLibraryPanel } from '../materials-v2/VocabLibraryPanel';
import { ReadyMemorizeItem } from '../today-v2/TodayTasks';

const apiMocks = vi.hoisted(() => ({
  previewVocabImport: vi.fn(),
  fetchMemorize: vi.fn(),
}));

vi.mock('./api', async importOriginal => {
  const actual = await importOriginal<typeof import('./api')>();
  return {
    ...actual,
    previewVocabImport: apiMocks.previewVocabImport,
    fetchMemorize: apiMocks.fetchMemorize,
  };
});

function makeSession(cards: readonly SessionCard[], overrides: Partial<ReturnType<typeof import('./useMemorizeSession').useMemorizeSession>> = {}) {
  return {
    load: { state: 'ready' as const },
    card: cards[0],
    cards,
    index: 0,
    progress: new Map(),
    done: false,
    total: cards.length,
    day: '2026-12-09',
    source: { kind: 'deck', label: '高二物理电磁学' },
    reportError: '',
    stoppingLine: null,
    settle: vi.fn<(outcome: MemorizeOutcome) => void>(),
    useHint: vi.fn(),
    retryReports: vi.fn(),
    reload: vi.fn(),
    compressionReceipt: undefined,
    compressionFallback: undefined,
    ...overrides,
  };
}

describe('MAN-104 interactive DOM: science Q&A flip-card, FormulaText import preview, library labels & Today', () => {
  it('理科含 LaTeX 问答卡走正面提问→翻卡核对背面，无倒置四选一、无双返回按钮、翻开后无残留看提示', async () => {
    const physicsCard: SessionCard = {
      key: 'faraday',
      head: '法拉第电磁感应定律的表达式是什么？',
      lang: 'zh',
      gloss: '$E = -n\\frac{d\\Phi}{dt}$',
      example: '注意负号表示楞次定律的方向含义',
      origin: 'imported',
      mode: 'recall',
      kind: 'formula',
    };
    const settle = vi.fn();
    const view = await mountComponent(
      <SessionStage session={makeSession([physicsCard], { settle })} fromHref="/today" onExit={vi.fn()} />,
    );

    expect(view.container.querySelector('.recite-back')).toBeNull();
    expect(view.container.textContent).not.toContain('退出本组');
    expect(view.container.querySelectorAll('.recite-choice')).toHaveLength(0);
    expect(view.container.textContent).toContain('公式');
    expect(view.container.textContent).not.toContain('词汇');
    expect(view.container.querySelector('.recite-recall-front')?.textContent).toContain('法拉第电磁感应定律的表达式是什么？');
    expect(view.container.querySelector('.recite-recall-back')).toBeNull();
    expect(view.container.querySelector('.recite-hint')).not.toBeNull();

    const flipBtn = view.container.querySelector('.recite-recall-flip')!;
    await clickElement(flipBtn);
    await flushMicrotasks();

    expect(view.container.querySelector('.recite-recall-back')).not.toBeNull();
    expect(view.container.querySelector('.recite-recall-back .recite-math')).not.toBeNull();
    expect(view.container.querySelector('.recite-hint')).toBeNull();

    const okBtn = Array.from(view.container.querySelectorAll('.recite-recall-actions button')).find(b => b.textContent === '独立想对了')!;
    await clickElement(okBtn);
    expect(settle).toHaveBeenCalledWith('correct');
    await view.unmount();
  });

  it('英文词汇卡保留 recognize 四选一，答错后立即隐藏看提示按钮', async () => {
    const vocabCard: SessionCard = {
      key: 'mitigate',
      head: 'mitigate',
      lang: 'en',
      gloss: 'v. 减轻，缓和',
      origin: 'imported',
      mode: 'recognize',
      distractors: ['alleviate', 'aggravate', 'escalate'],
    };
    const view = await mountComponent(
      <SessionStage session={makeSession([vocabCard], { source: { kind: 'deck', label: '核心词书' } })} fromHref="/materials?tab=memorize" onExit={vi.fn()} />,
    );

    expect(view.container.querySelectorAll('.recite-choice')).toHaveLength(4);
    expect(view.container.querySelector('.recite-hint')).not.toBeNull();

    const wrongBtn = Array.from(view.container.querySelectorAll('.recite-choice')).find(b => b.textContent !== 'mitigate')!;
    await clickElement(wrongBtn);

    expect(view.container.querySelector('.recite-reveal')).not.toBeNull();
    expect(view.container.querySelector('.recite-hint')).toBeNull();
    await view.unmount();
  });

  it('AnkiImportDialog 预览使用 FormulaText 渲染公式、自动识别问答卡且保留今日编排开关与确认按钮', async () => {
    apiMocks.previewVocabImport.mockResolvedValueOnce({
      previewToken: 'a'.repeat(32),
      deckName: '高二物理电磁学',
      lang: 'zh',
      counts: { total: 4, merged: 0, skipped: 0, kept: 4 },
      warnings: [],
      sample: [
        { head: '法拉第电磁感应定律的表达式是什么？', gloss: '$E = -n\\frac{d\\Phi}{dt}$', hasAudio: false },
        { head: '楞次定律的内容是什么？', gloss: '感应电流的磁场总是阻碍磁通量的变化', hasAudio: false },
      ],
      mapping: { head: 'Front', gloss: 'Back' },
    });
    const fakeFile = new File(['dummy'], 'physics.apkg', { type: 'application/octet-stream' });
    const view = await mountComponent(<AnkiImportDialog onClose={vi.fn()} onImported={vi.fn()} initialFile={fakeFile} />);
    await flushMicrotasks(8);

    const dialog = view.container.querySelector('dialog.vocab-import-dialog');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('问答 / 概念卡');
    expect(dialog?.querySelector('.vocab-sample .recite-math')).not.toBeNull();
    expect(dialog?.querySelector('input[role="switch"]')).not.toBeNull();
    expect(dialog?.textContent).toContain('加入今日任务编排');
    expect(dialog?.textContent).toContain('确认导入 4 条');
    await view.unmount();
  });

  it('VocabLibraryPanel 按卡包类型显示「记忆卡 / 4 张」与「4 词」，Today ReadyMemorizeItem 展示导入卡包到期数', async () => {
    apiMocks.fetchMemorize.mockResolvedValueOnce({
      day: '2026-12-09',
      personal: [],
      decks: [
        { id: '01ARZ3NDEKTSV4RRFFQ69G5FAV', title: '高二物理电磁学', lang: 'zh', entryCount: 4, mediaCount: 0, enabled: true, learned: 1, dueCount: 3, deckKind: 'qa', hasAudio: false, hasExamples: false },
        { id: '01ARZ3NDEKTSV4RRFFQ69G5FAW', title: 'TOEFL 核心词', lang: 'en', entryCount: 40, mediaCount: 0, enabled: true, learned: 10, dueCount: 12, deckKind: 'vocab', hasAudio: false, hasExamples: true },
      ],
    });
    const lib = await mountComponent(<VocabLibraryPanel />);
    await flushMicrotasks(8);

    const cards = Array.from(lib.container.querySelectorAll('.vocab-deck'));
    expect(cards).toHaveLength(2);
    expect(cards[0]?.textContent).toContain('记忆卡');
    expect(cards[0]?.textContent).toContain('4 张');
    expect(cards[0]?.textContent).not.toContain('4 词');
    expect(cards[0]?.textContent).toContain('已掌握 1/4');
    expect(cards[1]?.textContent).toContain('40 词');
    expect(cards[1]?.textContent).toContain('已在语境认出 10/40');
    await lib.unmount();

    const summary = summarizeTodayMemorize({
      day: '2026-12-09',
      personal: [],
      decks: [
        { id: '01ARZ3NDEKTSV4RRFFQ69G5FAV', title: '高二物理电磁学', lang: 'zh', entryCount: 4, mediaCount: 0, enabled: true, learned: 0, dueCount: 4, deckKind: 'qa', hasAudio: false, hasExamples: false },
      ],
    }, false)!;
    const todayCard = await mountComponent(<ReadyMemorizeItem summary={summary} featured />);
    expect(todayCard.container.textContent).toContain('记忆卡');
    expect(todayCard.container.textContent).toContain('复习「高二物理电磁学」· 4 张');
    expect(todayCard.container.textContent).not.toContain('词汇记忆');
    expect(todayCard.container.querySelector('a')?.getAttribute('href')).toBe('/memorize/session?deck=01ARZ3NDEKTSV4RRFFQ69G5FAV&from=/today');
    await todayCard.unmount();
  });

  it('MAN-131: masks answer word in recognize gloss, advances requeue progress monotonically, and labels mixed decks honestly', async () => {
    const ambiguousCard: SessionCard = {
      key: 'ambiguous',
      head: 'ambiguous',
      lang: 'en',
      gloss: "adj. 模棱两可的；含糊不清的 — The author's attitude remains subtly ambiguous. Ambiguous phrasing misleads.",
      origin: 'imported',
      mode: 'recognize',
      distractors: ['mitigate', 'pragmatic', 'ephemeral'],
    };
    expect(maskRecognitionGloss(ambiguousCard)).not.toMatch(/ambiguous/i);
    expect(maskRecognitionGloss(ambiguousCard)).toContain('____');
    expect(maskRecognitionGloss({ head: 'mitigate', gloss: 'v. 减轻 — Policies mitigating flood risk.', lang: 'en' })).not.toMatch(/mitigat/i);

    const view = await mountComponent(
      <SessionStage session={makeSession([ambiguousCard])} fromHref="/today" onExit={vi.fn()} />,
    );
    const defText = view.container.querySelector('.recite-definition')?.textContent ?? '';
    expect(defText).toContain('____');
    expect(defText.toLowerCase()).not.toContain('ambiguous');
    await view.unmount();

    const deck8: SessionCard[] = Array.from({ length: 8 }, (_, i) => ({
      key: `w${i}`, head: `word${i}`, lang: 'en', gloss: `释义 ${i}`, origin: 'imported', mode: 'recognize',
      distractors: ['d1', 'd2', 'd3'],
    }));
    let cards: readonly SessionCard[] = deck8;
    let progress = new Map();
    let idx = 0;
    const seenLabels: string[] = [];
    const seenPercents: number[] = [];
    for (let step = 0; step < 5; step++) {
      const s = summarizeSessionProgress(cards, progress, idx);
      seenLabels.push(s.label);
      seenPercents.push(s.percent);
      const next = advanceQueue(cards, progress, idx, 'revealed');
      cards = next.cards;
      progress = new Map(next.progress);
      idx = next.next ?? idx;
    }
    expect(seenLabels).toEqual([
      '1 / 8',
      '2 / 8 · 1 张稍后再见',
      '3 / 8 · 2 张稍后再见',
      '4 / 8 · 3 张稍后再见',
      '5 / 8 · 4 张稍后再见',
    ]);
    for (let i = 1; i < seenPercents.length; i++) expect(seenPercents[i]!).toBeGreaterThan(seenPercents[i - 1]!);

    // After missing remaining 3 cards, revisit pass shows 回队巩固 chip and decreases remaining count
    for (let step = 0; step < 3; step++) {
      const next = advanceQueue(cards, progress, idx, 'revealed');
      cards = next.cards;
      progress = new Map(next.progress);
      idx = next.next ?? idx;
    }
    const revisit = summarizeSessionProgress(cards, progress, idx);
    expect(revisit.isRevisit).toBe(true);
    expect(revisit.label).toBe('回队巩固 · 剩 8 张');
    const revisitView = await mountComponent(
      <SessionStage session={makeSession(cards, { card: cards[idx]!, index: idx, progress })} fromHref="/today" onExit={vi.fn()} />,
    );
    expect(revisitView.container.textContent).toContain('回队巩固');
    expect(revisitView.container.querySelector('.recite-progress')?.textContent).toContain('回队巩固 · 剩 8 张');
    await revisitView.unmount();

    apiMocks.fetchMemorize.mockResolvedValueOnce({
      day: '2026-12-09',
      personal: [],
      decks: [
        { id: '01ARZ3NDEKTSV4RRFFQ69G5FAX', title: '高三历史+英语混合包', lang: 'mixed', entryCount: 25, mediaCount: 0, enabled: true, learned: 4, dueCount: 21, deckKind: 'mixed', hasAudio: false, hasExamples: true },
      ],
    });
    const lib = await mountComponent(<VocabLibraryPanel />);
    await flushMicrotasks(8);
    const mixedCard = lib.container.querySelector('.vocab-deck')?.textContent ?? '';
    expect(mixedCard).toContain('混合卡包');
    expect(mixedCard).toContain('中英混合');
    expect(mixedCard).toContain('25 张');
    expect(mixedCard).not.toContain('25 词');
    expect(mixedCard).toContain('已过卡 4/25');
    await lib.unmount();
  });
});
