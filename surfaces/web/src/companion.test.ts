/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';

import {
  canSteerCompanionTurn, Companion, isTurnOnlySession, LegacyReadOnlyChat, materialSections, providerDisplayName,
} from './companion.tsx';
import { playReadAloudChunk, ReadAloud, ReadAloudPurposeContext } from './classroom-voice.tsx';
import { normalizeKnowledgeGraphResponse } from './knowledge-graph/normalize';
import { FacultyDeskCard } from './me-v2/FacultyDeskCard.tsx';
import { cloudAudioPlayer } from './shared/cloud-tts';
import { PendingThreadTurn } from './shell/CompanionThreadParts.tsx';
import type { Route } from './model-route';
import type { Settings } from './api';

const companionCss = readFileSync(new URL('./companion.css', import.meta.url), 'utf8');
const productionSources = Object.entries(import.meta.glob('./**/*.{ts,tsx}', { query: '?raw', import: 'default', eager: true }))
  .filter(([path]) => !path.includes('.test.'));

const settings = {
  providers: [
    { id: 'cloud', label: '课堂云助手', baseUrl: 'https://api.openai.example/v1',
      model: 'm', protocol: 'openai', reasoningEffort: 'low', hasKey: true },
  ],
} as unknown as Settings;

const route = {
  providerId: 'cloud', model: 'm', protocol: 'openai', baseUrl: 'https://api.openai.example/v1', reasoningEffort: 'low',
} as const satisfies Route;

it('keeps astral characters intact at UTF-16 excerpt boundaries', () => {
  const text = 'a'.repeat(2999) + '🙂' + 'b'.repeat(3000);
  const sections = materialSections(text);
  expect(sections.every(section => !/\p{Surrogate}/u.test(section.text))).toBe(true);
  expect(sections.flatMap(section => [...section.text]).length).toBe([...text].length);
});

it('names the receiving service without exposing the model slug', () => {
  expect(providerDisplayName(settings, route)).toBe('课堂云助手');
  expect(providerDisplayName(undefined, { ...route, baseUrl: 'http://127.0.0.1:11434/v1' })).toBe('本机模型');
  expect(providerDisplayName(undefined, route)).toBe('api.openai.example');
  expect(providerDisplayName(undefined, undefined)).toBeNull();
});

it.each(['[::1]', '[fd01::1]', '10.1.2.3', '172.31.1.2', '192.168.1.3', 'gateway.local', 'gateway', 'relay.example:3425'])(
  'MAN-341 内网或转发入口 %s 只展示可读模型名', host => {
    const target = { ...route, baseUrl: `http://${host}/v1`, model: 'auto/group/flash' };
    expect(providerDisplayName(undefined, target)).toBe('当前已配置的同伴模型（flash）');
    expect(providerDisplayName(undefined, { ...target, model: 'm' })).toBe('当前已配置的同伴模型');
  },
);

it.each([':3425', '127.0.0.1:3425/v1', 'localhost', '[::1]', 'host.docker.internal'])(
  'MAN-341 简写的服务地址 %s 也不显示内部路由', baseUrl => {
    expect(providerDisplayName(undefined, { ...route, baseUrl, model: 'group/flash' })).toBe('当前已配置的同伴模型（flash）');
  },
);

it('MAN-341 历史代理依次采用当前模型、已存模型、标签中的模型', () => {
  const provider = { ...settings.providers[0]!, vendorName: '本地代理', label: '旧服务 · group/flash', model: 'auto/pro' };
  const saved = { ...settings, providers: [provider] };
  expect(providerDisplayName(saved, { ...route, model: 'qwen2.5:14b' })).toBe('当前已配置的同伴模型（qwen2.5:14b）');
  expect(providerDisplayName(saved, route)).toBe('当前已配置的同伴模型（pro）');
  const legacy = { ...provider, vendorName: '', label: '本地代理 · group/flash', model: '' };
  expect(providerDisplayName({ ...settings, providers: [legacy] }, route)).toBe('当前已配置的同伴模型（flash）');
});

it('MAN-341 公网模型保留名称和服务商命名空间，只有模型标识时补上域名', () => {
  const display = (label: string) => providerDisplayName({ ...settings, providers: [{ ...settings.providers[0]!, label }] }, route);
  expect(display('OpenRouter · anthropic/claude-sonnet')).toBe('OpenRouter · anthropic/claude-sonnet');
  expect(display('DeepSeek · auto-deepseek')).toBe('DeepSeek · auto-deepseek');
  expect(display('auto/group/flash')).toBe('api.openai.example · flash');
});

it('keeps internal graph and question proposals out of learner review', () => {
  const pendingProposals = ['createKnowledgeEdge', 'proposeQuestionMeta', 'mergeKnowledgeEntity']
    .map(command => ({ proposalId: command, commandType: `content.${command}` }));
  expect(normalizeKnowledgeGraphResponse({ pendingProposals }).pendingProposals.map(item => item.id)).toEqual(['mergeKnowledgeEntity']);
});

it('detects turn_only privacy sessions and passes purpose=turn_only to cloudAudioPlayer.play', () => {
  expect(isTurnOnlySession({ session: { privacyProfile: 'turn_only' } })).toBe(true);
  expect(isTurnOnlySession({ source: { turnOnly: true } })).toBe(true);
  expect(isTurnOnlySession({ attachment: { selection: { once: true } } })).toBe(true);
  expect(isTurnOnlySession({ turn: { turnOnly: true } })).toBe(true);
  expect(isTurnOnlySession({ session: { privacyProfile: 'standard' } })).toBe(false);

  const prevAudio = globalThis.Audio;
  Object.defineProperty(globalThis, 'Audio', { value: function MockAudio() {}, configurable: true, writable: true });
  const playSpy = vi.spyOn(cloudAudioPlayer, 'play').mockResolvedValue({ ok: true, fromCache: false });
  try {
    expect(playReadAloudChunk('隐私回复正文', 'turn_only', () => {})).toBe(true);
    expect(playSpy).toHaveBeenLastCalledWith('隐私回复正文', expect.objectContaining({ purpose: 'turn_only' }));

    expect(playReadAloudChunk('普通回复正文', undefined, () => {})).toBe(true);
    const lastOpts = playSpy.mock.calls.at(-1)?.[1] as Record<string, unknown> | undefined;
    expect(lastOpts?.purpose).toBeUndefined();

    const html = renderToStaticMarkup(
      createElement(
        ReadAloudPurposeContext.Provider,
        { value: 'turn_only' },
        createElement(ReadAloud, { text: '隐私朗读段落' }),
      ),
    );
    expect(html).toContain('朗读回复');
  } finally {
    playSpy.mockRestore();
    Object.defineProperty(globalThis, 'Audio', { value: prevAudio, configurable: true, writable: true });
  }
});

it('unlocks in-turn steer for pending companion turns and renders delivered steer notes', () => {
  const base = {
    mode: 'companion',
    pending: true,
    sessionId: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
    sessionStatus: 'pending',
    currentTurnId: '01ARZ3NDEKTSV4RRFFQ69G5FAW',
    unavailable: false,
    cancelling: false,
    hasRetry: false,
  };
  expect(canSteerCompanionTurn(base)).toBe(true);
  expect(canSteerCompanionTurn({ ...base, mode: 'riding' })).toBe(false);
  expect(canSteerCompanionTurn({ ...base, sessionStatus: 'ready' })).toBe(false);
  expect(canSteerCompanionTurn({ ...base, cancelling: true })).toBe(false);
  expect(canSteerCompanionTurn({ ...base, currentTurnId: null })).toBe(false);

  const html = renderToStaticMarkup(
    createElement(PendingThreadTurn, {
      variant: 'page',
      chat: {
        session: { status: 'pending', currentTurnId: base.currentTurnId, pendingAnswer: '原问题' },
        liveToolSteps: [],
        liveArtifactPreviews: [],
        applySnapshot() {},
      } as unknown as Parameters<typeof PendingThreadTurn>[0]['chat'],
      progress: '同伴正在回复…',
      pendingMounts: [],
      steers: [{ id: 's1', text: '补充条件：忽略空气阻力' }],
    }),
  );
  expect(html).toContain('中途插话已送达');
  expect(html).toContain('补充条件：忽略空气阻力');
});

it('renders AI-Native FacultyDeskCard without heavy creation forms', () => {
  const html = renderToStaticMarkup(createElement(FacultyDeskCard));
  expect(html).toContain('教研团工作台');
  expect(html).toContain('立即整理');
  expect(html).toContain('长期嘱托');
  expect(html).toContain('确认回复中的草案后生效');
  expect(html).not.toContain('<select');
  expect(html).toContain('教学法实证本');
  expect(html).toContain('aria-label="教研团备课草稿"');
  expect(html).toContain('教研团备课草稿（0）');
  expect(html).toContain('暂时没有需要你查看的备课草稿。');
  expect(html).not.toContain('<form');
});

it('renders Companion new-chat button as a live reset trigger and reacts to live search params', () => {
  const chats = { data: [{ id: 's-old', title: '旧对话', caseId: 'companion' }], error: false, reload() {} };
  const freshHtml = renderToStaticMarkup(
    createElement(Companion, { search: '', navSeq: 1, settings, chats, onNavigate() {} }),
  );
  expect(freshHtml).toContain('<button');
  expect(freshHtml).toContain('新对话');
  expect(freshHtml).toContain('旧对话');

  const linkedHtml = renderToStaticMarkup(
    createElement(Companion, { search: '?session=s-old', navSeq: 2, settings, chats, onNavigate() {} }),
  );
  expect(linkedHtml).toContain('开始新对话');
});

it('renders legacy riding sessions as read-only archives without a reply composer', () => {
  const chats = { data: [{ id: 's-ride', title: '旧版起步对话', caseId: 'riding' }], error: false, reload() {} };
  const html = renderToStaticMarkup(
    createElement(LegacyReadOnlyChat, {
      session: {
        id: 's-ride',
        caseId: 'riding',
        status: 'ready',
        turns: [{
          turnId: 't1',
          answer: '我的历史提问',
          message: '这是历史回复内容',
          rationale: '',
          evidenceIds: [],
          action: 'companion_reply',
          reads: [],
          model: 'm',
        }],
      },
      chats,
      onNewChat() {},
    }),
  );
  expect(html).toContain('这段旧版对话已归档为只读记录');
  expect(html).toContain('我的历史提问');
  expect(html).toContain('这是历史回复内容');
  expect(html).toContain('开始新对话');
  expect(html).not.toContain('<textarea');
  expect(html).not.toContain('<form');
});

it('reserves a readable tail gap above the sticky companion composer at desktop and mobile widths', () => {
  expect(companionCss).toMatch(/\.personal-chat \.chat-thread \{[^}]*padding-bottom: var\(--companion-composer-clearance\)/u);
  expect(Number(companionCss.match(
    /\.personal-chat \{ --companion-composer-clearance: (\d+)px;/u)?.[1])).toBeGreaterThanOrEqual(112);
  expect(Number(companionCss.match(
    /--companion-composer-clearance: calc\((\d+)px \+ env\(safe-area-inset-bottom\)\)/u,
  )?.[1])).toBeGreaterThan(120);
  expect(companionCss).toMatch(/@media \(max-width: 839px\) \{[\s\S]*?--companion-composer-clearance: calc\(/u);
});

it('keeps every production web source free of the legacy privacy label and browser speech synthesis', () => {
  expect(productionSources.filter(([, source]) => source.includes(['控制', '与隐私'].join(''))).map(([path]) => path)).toEqual([]);
  expect(productionSources.filter(([, source]) => source.includes('speechSynthesis')).map(([path]) => path)).toEqual([]);
});
