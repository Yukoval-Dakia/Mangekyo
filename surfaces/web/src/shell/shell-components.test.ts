import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Turn } from '../api.ts';
import type { ChatLink, Resource } from '../workspace.tsx';
import { AgentThinkingSteps, TurnFootnote } from './AgentThinkingSteps.tsx';
import {
  callModelName,
  callRoutingDetails,
  callTokenText,
  summarizeUsageTokens,
} from './aiActivity.ts';
import { AppShell, destinations } from './AppShell.tsx';
import { CarePauseNotice } from './CarePauseNotice.tsx';
import {
  resolveTurnCitations,
  stripCitationsText,
  stripPendingCiteTail,
  transformCitationsToMarkdown,
} from './inline-citations.ts';
import { UpdateReadyBar } from './UpdateReadyBar.tsx';

const stubChats: Resource<ChatLink[]> = {
  data: [],
  error: false,
  reload() {},
};

const ULID_A = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const ULID_B = '01ARZ3NDEKTSV4RRFFQ69G5FAW';

const baseTurn: Turn = {
  turnId: 'turn-1',
  action: 'companion_reply',
  answer: '请解释动量守恒',
  message: `根据[[cite:${ULID_A}]]，合外力为零时总动量守恒。\`[[cite:${ULID_B}]]\``,
  rationale: `参考了 ${ULID_A} 的实验结论`,
  reads: [{ id: ULID_A, title: '动量守恒讲义', text: '系统不受外力时总动量保持不变。' }],
  evidenceIds: [ULID_A],
  writes: [],
  trace: ['read_context', 'run_calculation'],
  model: 'claude-sonnet',
  workspaceBasis: [
    { id: ULID_A, rev: 1, epoch: '1', type: 'content.textbookPage', kind: 'textbook', title: '动量守恒讲义' },
    { id: ULID_B, rev: 1, epoch: '1', type: 'activity.textMaterial', kind: 'material', title: '碰撞实验记录' },
  ],
};

describe('AppShell navigation & product invariants', () => {
  it('retains all 5 canonical top-level tabs including /classroom plus global capture', () => {
    expect(destinations.map((d) => [d.path, d.text])).toEqual([
      ['/today', '今天'],
      ['/classroom', '课堂'],
      ['/companion', '同伴'],
      ['/materials', '材料'],
      ['/me', '我'],
    ]);

    const html = renderToStaticMarkup(
      createElement(AppShell, {
        route: '/classroom',
        active: '/classroom',
        breadcrumb: ['课堂'],
        settings: undefined,
        chats: stubChats,
        materials: [],
        onNavigate() {},
        onOpenSettings() {},
        onSavedMaterial() {},
        running: true,
        children: createElement('p', null, '课堂正文'),
      }),
    );
    expect(html).toContain('href="/today"');
    expect(html).toContain('href="/classroom"');
    expect(html).toContain('aria-current="page"');
    expect(html).toContain('href="/companion"');
    expect(html).toContain('href="/materials"');
    expect(html).toContain('href="/me"');
    expect(html).toContain('aria-label="交入材料"');
    expect(html).toContain('class="side-rail"');
    expect(html).toContain('class="mobile-nav"');
    expect(html).toContain('课堂正文');
  });

  it('hides side-rail and mobile-nav in focus mode on paper and classroom session routes', () => {
    const html = renderToStaticMarkup(
      createElement(AppShell, {
        route: `/papers/${ULID_A}`,
        active: '/materials',
        breadcrumb: ['材料', '试卷'],
        settings: undefined,
        chats: stubChats,
        materials: [],
        onNavigate() {},
        onOpenSettings() {},
        onSavedMaterial() {},
        running: false,
        children: createElement('div', null, '专注答卷'),
      }),
    );
    expect(html).toContain('data-focus="true"');
    expect(html).not.toContain('class="side-rail"');
    expect(html).not.toContain('class="mobile-nav"');
    expect(html).toContain('返回材料');
  });
});

describe('AgentThinkingSteps, TurnFootnote, CarePauseNotice & UpdateReadyBar', () => {
  it('isolates completed turns from shared live chat state and renders live capsule when pending', () => {
    const doneHtml = renderToStaticMarkup(
      createElement(AgentThinkingSteps, {
        turn: baseTurn,
        chat: { progressLabel: '正在思考新问题…', liveToolSteps: [{ id: '1', name: 'x', label: '泄露步骤', status: 'running' }] },
        progress: '不应出现',
      }),
    );
    expect(doneHtml).toContain('已参考 2 步过程');
    expect(doneHtml).not.toContain('泄露步骤');
    expect(doneHtml).not.toContain('不应出现');

    const liveHtml = renderToStaticMarkup(
      createElement(AgentThinkingSteps, {
        chat: {
          liveToolSteps: [
            { id: '1', name: 'read_context', label: 'read_context', status: 'done', durationMs: 320 },
            { id: '2', name: 'run_calculation', label: 'run_calculation', status: 'running' },
          ],
        },
      }),
    );
    expect(liveHtml).toContain('正在验算关键步骤');
    expect(liveHtml).toContain('1/2');
    expect(liveHtml).toContain('过程');
  });

  it('renders TurnFootnote basis preview, CarePauseNotice, and UpdateReadyBar', () => {
    const footHtml = renderToStaticMarkup(createElement(TurnFootnote, { turn: baseTurn }));
    expect(footHtml).toContain('依据：');
    expect(footHtml).toContain('教材·动量守恒讲义');

    const careHtml = renderToStaticMarkup(createElement(CarePauseNotice, {}));
    expect(careHtml).toContain('关怀暂停已开启');
    expect(careHtml).toContain('已暂时静音 24 小时催练与付费后台教研');

    const origStorage = globalThis.localStorage;
    Object.defineProperty(globalThis, 'localStorage', {
      value: { getItem: () => null, setItem: () => {} },
      configurable: true,
      writable: true,
    });
    try {
      const staleHtml = renderToStaticMarkup(createElement(UpdateReadyBar, { stale: true }));
      expect(staleHtml).toContain('本机已切换到另一个版本');
    } finally {
      Object.defineProperty(globalThis, 'localStorage', { value: origStorage, configurable: true, writable: true });
    }
  });
});

describe('inline-citations & aiActivity helpers', () => {
  it('resolves citations outside code spans and transforms/strips markers accurately', () => {
    const resolved = resolveTurnCitations(baseTurn);
    expect(resolved.cited.map((c) => c.id)).toEqual([ULID_A]);
    expect(resolved.background.map((c) => c.id)).toEqual([ULID_B]);

    const md = transformCitationsToMarkdown(baseTurn.message, resolved.byId);
    expect(md).toContain(`[1](#mk-cite-${ULID_A})`);
    expect(md).toContain(`\`[[cite:${ULID_B}]]\``);

    expect(stripPendingCiteTail('推导完成[[cite:01ARZ')).toBe('推导完成');
    expect(stripCitationsText(`结论[[cite:${ULID_A}]]结束`)).toBe('结论结束');
  });

  it('formats aiActivity model names, routing details, and token summaries', () => {
    const calls = [
      { id: 'c1', model: 'gpt-5', promptTokens: 1200, completionTokens: 300, fallbackHop: 1, fallbackReason: 'timeout', cacheHitRate: 0.5 },
      { id: 'c2', route: 'claude-sonnet', totalTokens: 500 },
      { id: 'c3', model: 'unknown' },
    ];
    expect(callModelName(calls[0]!)).toBe('gpt-5');
    expect(callModelName(calls[2]!)).toBeNull();
    expect(callRoutingDetails(calls[0]!).filter(Boolean)).toEqual([
      '第 1 次备用路由',
      '超时',
      '缓存命中 50.0%',
    ]);
    expect(callTokenText(calls[0]!)).toBe('↑1,200 / ↓300');
    expect(callTokenText(calls[1]!)).toBe('500 tokens');
    expect(summarizeUsageTokens(calls)).toEqual({
      total: 2000,
      prompt: 1200,
      completion: 300,
      modelNames: ['gpt-5', 'claude-sonnet'],
      countedCalls: 2,
    });
  });
});
