import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  apiJson,
  AUTH_REQUIRED_EVENT,
  AUTH_RESTORED_EVENT,
  createAuthSession,
  isAuthRequired,
  type Turn,
} from '../api.ts';
import { MaterialOriginal, type IntakeMetadata } from '../intake.tsx';
import type { ChatLink, Resource } from '../workspace.tsx';
import { AgentThinkingSteps, TurnFootnote } from './AgentThinkingSteps.tsx';
import { AuthGate } from './AuthGate.tsx';
import {
  callModelName,
  callRoutingDetails,
  callTokenText,
  summarizeUsageTokens,
} from './aiActivity.ts';
import { AppShell, destinations } from './AppShell.tsx';
import { CarePauseNotice } from './CarePauseNotice.tsx';
import { ClassroomHandoutPane } from '../ClassroomHandoutPane.tsx';
import { humanizeAgentStepLabel } from '../learning-labels.ts';
import { CompanionCorePane, DEFAULT_SPOILER_LABEL, resolveSpoilerShield, UnifiedDeskLens } from './DeskLens.tsx';
import { formatUserBubbleText } from './CompanionThreadParts.tsx';
import {
  resolveTurnCitations,
  stripCitationsText,
  stripPendingCiteTail,
  transformCitationsToMarkdown,
} from './inline-citations.ts';
import { isPenScratchRoute, PenScratchLayer, shouldActivatePenScratch, strokePathD } from './PenScratchLayer.tsx';
import { UpdateReadyBar } from './UpdateReadyBar.tsx';
import { DESKTOP_QUERY, DialogHost } from '../ui/DialogHost.tsx';

const stubChats: Resource<ChatLink[]> = { data: [], error: false, reload() {} };
const noop = () => {};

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

    const html = renderToStaticMarkup(createElement(AppShell, {
      route: '/classroom', active: '/classroom', breadcrumb: ['课堂'], settings: undefined, chats: stubChats, materials: [],
      onNavigate: noop, onOpenSettings: noop, onSavedMaterial: noop, running: true, children: createElement('p', null, '课堂正文'),
    }));
    expect(html).toContain('href="/today"');
    expect(html).toContain('href="/classroom"');
    expect(html).toContain('aria-current="page"');
    expect(html).toContain('href="/companion"');
    expect(html).toContain('href="/materials"');
    expect(html).toContain('href="/me"');
    expect(html).toContain('aria-label="交入材料"');
    expect(html).toContain('class="side-rail"');
    expect(html).toContain('class="mobile-nav"');
    expect(html).toContain('class="mobile-capture-fab"');
    expect(html).not.toContain('top-mobile-capture');
    expect(html).toContain('课堂正文');
  });

  it('hides side-rail, mobile-nav, and mobile-capture-fab in focus mode on paper and classroom session routes', () => {
    const html = renderToStaticMarkup(createElement(AppShell, {
      route: `/papers/${ULID_A}`, active: '/materials', breadcrumb: ['材料', '试卷'], settings: undefined, chats: stubChats,
      materials: [], onNavigate: noop, onOpenSettings: noop, onSavedMaterial: noop, running: false,
      children: createElement('div', null, '专注答卷'),
    }));
    expect(html).toContain('data-focus="true"');
    expect(html).not.toContain('class="side-rail"');
    expect(html).not.toContain('class="mobile-nav"');
    expect(html).not.toContain('class="mobile-capture-fab"');
    expect(html).toContain('返回材料');
  });

  it('MAN-72 hides global Companion drawer switch on classroom room routes to prevent dual AI sidebars', () => {
    const roomHtml = renderToStaticMarkup(createElement(AppShell, {
      route: `/classroom/${ULID_A}`, active: '/classroom', breadcrumb: ['课堂', '全反射'], settings: undefined, chats: stubChats,
      materials: [], onNavigate: noop, onOpenSettings: noop, onSavedMaterial: noop, running: false,
      children: createElement('div', null, '随堂课堂'),
    }));
    expect(roomHtml).not.toContain('class="drawer-switch"');
    const shelfHtml = renderToStaticMarkup(createElement(AppShell, {
      route: '/classroom', active: '/classroom', breadcrumb: ['课堂'], settings: undefined, chats: stubChats,
      materials: [], onNavigate: noop, onOpenSettings: noop, onSavedMaterial: noop, running: false,
      children: createElement('div', null, '课程架'),
    }));
    expect(shelfHtml).toContain('class="drawer-switch"');
  });
});

describe('MAN-58 UnifiedDeskLens, 880px docking & PenScratchLayer', () => {
  it('docks DialogHost natively at >=880px without scrim', () => {
    expect(DESKTOP_QUERY).toBe('(min-width: 880px)');
    const origWindow = globalThis.window;
    vi.stubGlobal('window', {
      matchMedia: (q: string) => ({ matches: q === '(min-width: 880px)', addEventListener() {}, removeEventListener() {} }),
    });
    try {
      const dockedHtml = renderToStaticMarkup(createElement(DialogHost, {
        open: true, variant: 'side', dockable: true, showScrim: false, dataSpoilerShield: true,
        title: '桌面透镜', onClose() {}, children: createElement('p', null, '侧停内容'),
      }));
      expect(dockedHtml).toContain('role="complementary"');
      expect(dockedHtml).toContain('data-docked="true"');
      expect(dockedHtml).toContain('data-spoiler-shield="true"');
      expect(dockedHtml).not.toContain('class="m3-scrim"');
    } finally {
      vi.unstubAllGlobals();
      if (origWindow) globalThis.window = origWindow;
    }
  });

  it('mounts all 3 DeskLens slots without unmounting, renders backtrace evidence, and applies spoiler-shield border', () => {
    expect(resolveSpoilerShield(`/papers/${ULID_A}`).active).toBe(true);
    expect(resolveSpoilerShield(`/classroom/${ULID_A}`).active).toBe(true);
    expect(resolveSpoilerShield('/today').active).toBe(false);
    expect(resolveSpoilerShield(`/papers/${ULID_A}`, { active: false }).active).toBe(false);

    const html = renderToStaticMarkup(createElement(UnifiedDeskLens, {
      open: true, slot: 'backtrace', onSlotChange() {}, onClose() {}, route: `/papers/${ULID_A}`,
      pageLabel: '答题书桌', settings: undefined, chats: stubChats, onNavigate() {}, onOpenSettings() {},
      onNavigateOriginal() {}, onReturnNavigate() {}, onAskFromBacktrace() {},
      backtrace: {
        title: '动量守恒受力遗漏', conceptId: ULID_B, conceptTitle: '动量守恒条件',
        mistakeSummary: '忽略了斜面外力分量', summary: '只有系统合外力为零时总动量才守恒。',
      },
    }));
    expect(html).toContain('role="tablist"');
    expect(html).toContain('aria-label="同伴" hidden=""');
    expect(html).toContain('aria-label="参考材料" hidden=""');
    expect(html).toContain('aria-label="双轨溯源"');
    expect(html).not.toContain('aria-label="双轨溯源" hidden=""');
    expect(html).toContain('data-spoiler-shield="true"');
    expect(html).toContain(DEFAULT_SPOILER_LABEL);
    expect(html).toContain('动量守恒受力遗漏');
    expect(html).toContain('带着溯源问同伴');
    expect(html).toContain('跳至教材概念');
  });

  it('gates PenScratchLayer strictly to study routes and pointerType === "pen" without hijacking touch or mouse', () => {
    expect(isPenScratchRoute(`/papers/${ULID_A}`)).toBe(true);
    expect(isPenScratchRoute(`/classroom/${ULID_A}`)).toBe(true);
    expect(isPenScratchRoute('/materials')).toBe(true);
    expect(isPenScratchRoute('/textbooks/1')).toBe(true);
    expect(isPenScratchRoute('/today')).toBe(false);
    expect(shouldActivatePenScratch({ pointerType: 'pen' })).toBe(true);
    expect(shouldActivatePenScratch({ pointerType: 'touch' })).toBe(false);
    expect(shouldActivatePenScratch({ pointerType: 'mouse' })).toBe(false);
    expect(strokePathD([{ x: 10, y: 20, p: 0.5 }, { x: 20, y: 30, p: 0.6 }])).toContain('M 10.0 20.0 Q');
    expect(renderToStaticMarkup(createElement(PenScratchLayer, { route: `/papers/${ULID_A}` }))).toBe('');

    const activeHtml = renderToStaticMarkup(createElement(PenScratchLayer, { route: `/papers/${ULID_A}`, initialOpen: true }));
    expect(activeHtml).toContain('data-pen-scratch="open"');
    expect(activeHtml).toContain('黑笔');
    expect(activeHtml).toContain('红笔');
    expect(activeHtml).toContain('撤销');
    expect(activeHtml).toContain('清空');
    expect(activeHtml).toContain('aria-label="关闭草稿层"');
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
    expect(careHtml).toContain('提醒已暂停，安心歇一歇。');
    expect(careHtml).toContain('恢复学习节奏');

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
    expect(transformCitationsToMarkdown('文本[[cite: bad-slug]]与[^]残留。', resolved.byId)).toBe('文本与残留。');
    expect(stripCitationsText('文本[[cite:not-ulid]][^]收尾')).toBe('文本收尾');
  });

  it('MAN-72 & MAN-73: handout labels, no pivot on explanations, clean bubbles, scrubbed JSON, unlocked failed composer', () => {
    const handoutHtml = renderToStaticMarkup(createElement(ClassroomHandoutPane, {
      room: {
        id: ULID_A, rev: 2, version: 2, topic: '牛顿定律', minutes: 15, sessionId: ULID_B, status: 'active',
        steps: [], activeStepId: null,
        handout: {
          version: 2, rev: 2,
          blocks: [
            { id: 'b1', kind: 'explanation', title: '直觉画面', status: 'presented', markdown: '力是改变运动状态的原因。' },
            {
              id: 'b2', kind: 'question', title: '自测题', status: 'unpresented',
              questionRef: { id: ULID_A, rev: 1, source: 'inline' },
              snapshot: { prompt: '合力为零时加速度为多少？', kind: 'short-answer' },
            },
            {
              id: 'b3', kind: 'question', title: '真题演练', status: 'unpresented',
              questionRef: { id: ULID_B, rev: 1, source: 'iqdb' },
              snapshot: { prompt: '已知质量 m=2kg...', kind: 'short-answer' },
            },
          ],
        },
      },
      focusedBlockId: 'b1', onFocusBlock: noop, onRoomUpdated: noop, onArchive: async () => true, archiving: false,
    }));
    expect(handoutHtml).toContain('随堂检验');
    expect(handoutHtml).toContain('题库真题');
    expect(handoutHtml).toContain('本课讲义');
    expect(handoutHtml).not.toContain('已呈现 · 冻结');
    expect(handoutHtml).not.toContain('活讲义 · 第');
    // Explanation block must not render DignityPivotBar; only the 2 unanswered question blocks render it
    expect((handoutHtml.match(/wbv2-pivot-bar/g) ?? []).length).toBe(2);

    const pivotDisplay = formatUserBubbleText(
      '【换个视角看·生活/图像角度】我在「第 1 题」想换个切入角。请用生活类比或几何图像帮我看清直觉与结构，只启发不剧透步骤或答案。\n我目前的思路：先画受力图',
    );
    expect(pivotDisplay.badge).toBe('换个视角看');
    expect(pivotDisplay.text).toContain('第 1 题');
    expect(pivotDisplay.text).toContain('先画受力图');
    expect(pivotDisplay.text).not.toContain('不剧透');

    expect(humanizeAgentStepLabel('read_context: {"ok":false,"code":"invalid_args","message":"bad"}')).toBe('正在回顾相关学习记录');
    expect(humanizeAgentStepLabel('{"ok":false,"code":"invalid_args"}', '已核对相关学习资料')).toBe('已核对相关学习资料');

    const failedComposerHtml = renderToStaticMarkup(createElement(CompanionCorePane, {
      mode: 'page',
      initial: {
        id: ULID_A, caseId: 'companion', currentTurnId: ULID_B, status: 'failed',
        pendingAnswer: '刚才发的消息', error: 'model timeout', turns: [],
      },
      settings: {
        activeProviderId: 'p1',
        providers: [{ id: 'p1', label: 'Test', protocol: 'openai', baseUrl: 'http://127.0.0.1/v1', model: 'm',
          reasoningEffort: 'low', hasApiKey: true, accountRevision: '00000000-0000-4000-8000-000000000001' }],
        mcpServers: [],
      } as never,
    }));
    expect(failedComposerHtml).toContain('重新发送');
    expect(failedComposerHtml).not.toMatch(/<textarea[^>]*disabled/);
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
      '已自动切换备用模型',
      '超时',
      '已复用 50.0%',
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

  it('renders AuthGate, dispatches auth events on 401/session pair, and renders unseal action for sealed exams', async () => {
    const gateHtml = renderToStaticMarkup(createElement(AuthGate, { onUnlocked() {} }));
    expect(gateHtml).toContain('设备配对登录');
    expect(gateHtml).toContain('配对并解锁');

    const sealedReceipt: IntakeMetadata = {
      id: ULID_A,
      title: '【考后封存】物理期中卷',
      revision: 1,
      purposePreset: 'save_only',
      teaching: false,
      text: '',
      characterCount: 0,
      truncated: false,
      fullText: null,
      extraction: {
        status: 'failed', method: 'learner', error: '按所选用途仅保留原件，未安排识别。',
        warnings: [], pages: null, truncated: false, characterCount: 0,
      },
      original: { name: 'midterm.jpg', mediaType: 'image/jpeg', size: 1024, sha256: 'a'.repeat(64) },
      corrected: false,
      intakeStatus: 'ready',
      canRetryVision: false,
    };
    const intakeHtml = renderToStaticMarkup(createElement(MaterialOriginal, { id: ULID_A, receipt: sealedReceipt }));
    expect(intakeHtml).toContain('aria-label="原件与识别文字"');
    expect(intakeHtml).toContain('我准备好了，解封复盘');
    expect(intakeHtml).not.toContain('没有自动识别出文字');
    for (const backgroundResearch of ['private', 'allowed'] as const) {
      const receipt: IntakeMetadata = {
        ...sealedReceipt, title: '复习笔记', backgroundResearch, extraction: { ...sealedReceipt.extraction, status: 'ok' },
      };
      const html = renderToStaticMarkup(createElement(MaterialOriginal, { id: ULID_A, receipt }));
      expect(html).toContain('已识别文字');
      expect(html).toContain('教研团会按你修改后的文字继续帮你整理。');
      expect(html.includes('开启后，教研团')).toBe(backgroundResearch === 'private');
    }

    const dispatched: string[] = [];
    const origWindow = globalThis.window;
    const origFetch = globalThis.fetch;
    vi.stubGlobal('window', {
      dispatchEvent: (ev: Event) => {
        dispatched.push(ev.type);
        return true;
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const headers = { 'Content-Type': 'application/json' };
        return url === '/api/auth/session'
          ? new Response(JSON.stringify({ authenticated: true, required: true }), { status: 200, headers })
          : new Response(JSON.stringify({ error: '需要有效访问令牌。' }), { status: 401, headers });
      }),
    );
    try {
      await expect(apiJson('/settings')).rejects.toMatchObject({ status: 401 });
      expect(isAuthRequired()).toBe(true);
      expect(dispatched).toContain(AUTH_REQUIRED_EVENT);
      await createAuthSession('valid-token');
      expect(isAuthRequired()).toBe(false);
      expect(dispatched).toContain(AUTH_RESTORED_EVENT);
    } finally {
      vi.unstubAllGlobals();
      if (origWindow) globalThis.window = origWindow;
      globalThis.fetch = origFetch;
    }
  });
});
