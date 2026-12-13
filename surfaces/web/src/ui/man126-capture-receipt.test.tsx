// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { clickElement, flushMicrotasks, mountComponent, setInputValue, type MountedHarness } from '../__tests__/dom-harness.ts';
import { clearPendingCompanionBacktrace, consumePendingCompanionBacktrace } from '../shell/desk-lens-events.ts';
import { latestKey } from '../deletion-watermark.ts';
import { UnifiedCaptureSheet } from './UnifiedCaptureSheet.tsx';

const id = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const conceptId = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const pageId = '01ARZ3NDEKTSV4RRFFQ69G5FAY';
const path = '/api/materials/' + id;
const original = { mediaType: 'text/plain' };
const json = (body: unknown) => new Response(JSON.stringify(body), {
  headers: { 'Content-Type': 'application/json', 'X-Deletion-Watermark': '0' },
});
const sealed = {
  id, original, title: '速记', purposePreset: 'save_only', revision: 1, teaching: false,
  captureReceipt: { state: 'saved_only', canUpgradeToLearning: true },
};
const learning = (branch: 'green' | 'yellow' | 'trace' | 'question', pending = false) => {
  const practice = branch === 'trace' || branch === 'question';
  const fullText = practice ? branch === 'trace' ? 'TypeError: 未定义' : '第一题，求导数' : '讲义：函数变化率';
  return {
    ...sealed, teaching: true, revision: 3, purposePreset: 'learning', fullText: pending ? null : fullText,
    extraction: { status: pending ? 'pending' : 'ok' },
    captureReceipt: {
      state: 'learning', extractionPending: pending, linked: false,
      fragmentKind: practice ? branch === 'trace' ? 'error_trace' : 'single_question' : 'lecture_excerpt',
      fragmentLabel: practice ? branch === 'trace' ? '报错排障' : '单道题目' : '讲义节选',
      matchedConcept: { id: conceptId, title: '导数', isNewTopic: false },
      suggestedActions: practice ? [
        { kind: 'practice_focus', label: branch === 'trace' ? '立刻排这一处' : '立刻练这一处' },
        { kind: 'link_concept_bundle', label: '收进概念包' },
      ] : [
        {
          kind: 'merge_textbook', pageId, pageRev: 4, label: '并入《微积分》活教材',
          autonomy: branch === 'yellow' ? 'yellow_l2' : 'green_l1',
        },
        { kind: 'companion_decompose', label: '带进同伴拆解' },
      ],
    },
  };
};
let view: MountedHarness;
const navigate = vi.fn();
const calls: { url: string; body: unknown }[] = [];
const replies = new Map<string, unknown>();
const panel = () => view.container.querySelector('.m3-capture-receipt')!;
const click = async (label: string) => {
  const el = Array.from(panel().querySelectorAll('button')).find(b => b.textContent?.includes(label));
  expect(el, label).toBeTruthy();
  await clickElement(el!);
  await flushMicrotasks();
};
async function submit(data: typeof sealed | ReturnType<typeof learning>) {
  replies.set('/api/intake', data);
  view = await mountComponent(createElement(UnifiedCaptureSheet, {
    embedded: true, onNavigate: navigate, defaultPurpose: data === sealed ? 'save_only' : 'learning',
  }));
  const root = view.container;
  expect(root.querySelectorAll('select, input:not([type="file"])')).toHaveLength(0);
  expect(root.querySelector('.purpose-capsule')).toBeTruthy();
  expect(root.querySelectorAll('textarea')).toHaveLength(1);
  await setInputValue(root.querySelector('textarea')!, '速记');
  await clickElement(root.querySelector('button[type="submit"]')!);
  await flushMicrotasks();
  expect((calls.find(c => c.url === '/api/intake')?.body as FormData).get('purposePreset')).toBe(data.purposePreset);
}
beforeEach(() => {
  localStorage.clear();
  navigate.mockClear();
  calls.length = 0;
  replies.clear();
  replies.set('/api/lifecycle', { watermark: '0', tombstones: [] });
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push({ url, body: typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body });
    if (url.startsWith('/api/bus/query?')) return json({ items: [{ id: pageId, kind: 'concept', title: '极限' }] });
    if (!replies.has(url)) throw new Error('未预期的请求 ' + url);
    return json(replies.get(url));
  });
});
afterEach(async () => {
  await view?.unmount();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  clearPendingCompanionBacktrace();
});

it('disables the voice capsule during care pause and confirms an edited draft in the shared receipt', async () => {
  const stop = vi.fn();
  const getUserMedia = vi.fn(async () => ({ getTracks: () => [{ stop }] }));
  const processor = {
    connect: vi.fn(), disconnect: vi.fn(),
    onaudioprocess: null as ((event: { inputBuffer: { getChannelData(): Float32Array } }) => void) | null,
  };
  class TestAudioContext {
    sampleRate = 16_000;
    state = 'running';
    destination = {};
    resume = async () => {};
    close = async () => {};
    createScriptProcessor = () => processor;
    createMediaStreamSource = () => ({ connect: vi.fn() });
  }
  vi.stubGlobal('AudioContext', TestAudioContext);
  vi.stubGlobal('FileReader', undefined);
  vi.stubGlobal('navigator', { onLine: true, mediaDevices: { getUserMedia } });
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  replies.set('/api/care/support', { pause: { active: true } });
  const audioRef = '7f30d926-6e45-4432-9fd8-12bb58c18bdb';
  replies.set('/api/intake/voice', { audioRef, transcript: '我还没有想通。' });
  replies.set('/api/intake/voice/confirm', {
    ...learning('question', true), kind: 'voice', blocks: [{ id: 'transcript', text: '我想确认导数的符号。' }],
  });
  replies.set(path, { ...learning('question'), kind: 'voice' });
  view = await mountComponent(createElement(UnifiedCaptureSheet, { embedded: true, defaultPurpose: 'learning' }));
  const button = (label: string) => Array.from(view.container.querySelectorAll('button'))
    .find(el => el.textContent?.includes(label))!;
  const capsule = button('说一段');
  expect(capsule.disabled).toBe(true);
  expect(view.container.textContent).toContain('照护暂停期间可继续打字');
  expect(getUserMedia).not.toHaveBeenCalled();
  replies.set('/api/care/support', { pause: { active: false } });
  await act(async () => { window.dispatchEvent(new Event('mangekyo:care-pause-changed')); });
  expect(capsule.disabled).toBe(false);
  Object.defineProperty(capsule, 'setPointerCapture', { value: vi.fn() });
  const pointer = (kind: 'pointerdown' | 'pointerup') => act(async () => {
    capsule.dispatchEvent(new PointerEvent(kind, { bubbles: true, button: 0, pointerId: 1, isPrimary: true }));
  });
  await pointer('pointerdown');
  expect(getUserMedia).toHaveBeenCalledTimes(1);
  processor.onaudioprocess?.({ inputBuffer: { getChannelData: () => new Float32Array(1600) } });
  expect(calls.some(({ url }) => url.startsWith('/api/intake/voice'))).toBe(false);
  await pointer('pointerup');
  await flushMicrotasks();
  expect(stop).toHaveBeenCalled();
  const draft = view.container.querySelector<HTMLTextAreaElement>('.m3-capture-voice-draft textarea')!;
  expect(draft.value).toBe('我还没有想通。');
  expect(calls.some(({ url }) => url === '/api/intake/voice/confirm')).toBe(false);
  await setInputValue(draft, '我想确认导数的符号。');
  await clickElement(button('就这样收下'));
  await flushMicrotasks();
  expect(calls.find(({ url }) => url === '/api/intake/voice/confirm')?.body).toEqual({
    audioRef, transcript: '我想确认导数的符号。',
    transcriptConfirmed: true, purposePreset: 'learning', deletionWatermark: '0',
  });
  expect(document.querySelector('dialog[open]')).toBeNull();
  expect(view.container.textContent).not.toContain('是否保存录音');
  expect(view.container.querySelector('.m3-capture-voice-draft')).toBeNull();
  expect(panel().textContent).toContain('已收好，可以开始学习');
  expect(panel().textContent).toContain('已匹配到概念包「导数」');
});

it('默认仅保存，无学习动作，明确授权后在原处显示题目与概念，可入包、改挂、带原题去同伴', async () => {
  await submit(sealed);
  const el = panel();
  expect(el.textContent).toContain('已仅保存原件');
  expect(el.querySelectorAll('button')).toHaveLength(2);
  expect(calls.map(c => c.url)).toEqual(['/api/lifecycle', '/api/intake']);
  const next = learning('question');
  replies.set(path + '/enable-learning', next);
  await click('现在让教研团吸收');
  expect(calls.at(-1)?.body).toEqual({ expectedRev: 1 });
  expect(panel()).toBe(el);
  expect(el.textContent).toContain('单道题目');
  expect(el.textContent).toContain('已匹配到概念包「导数」');
  expect(el.textContent).not.toContain('打开材料');
  const linked = { ...next.captureReceipt, linked: true };
  replies.set(path + '/receipt-concept', { ...next, captureReceipt: linked });
  await click('收进概念包');
  expect(calls.at(-1)?.body).toMatchObject({ conceptId, expectedRev: 3 });
  expect(el.textContent).toContain('已收进概念包「导数」');
  replies.set(path + '/receipt-concept', {
    ...next, captureReceipt: { ...linked, matchedConcept: { id: pageId, title: '极限', isNewTopic: false } },
  });
  await click('改挂');
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 25)); });
  await clickElement(document.querySelector('.sop-row')!);
  expect(calls.at(-1)?.body).toMatchObject({ conceptId: pageId });
  expect(el.textContent).toContain('已收进概念包「极限」');
  await click('立刻练这一处');
  expect(consumePendingCompanionBacktrace()).toMatchObject({ anchorText: next.fullText, conceptId: pageId });
  expect(navigate).not.toHaveBeenCalled();
});

it('报错直接带原段进同伴，不跳材料详情', async () => {
  const next = learning('trace');
  await submit(next);
  await click('立刻排这一处');
  expect(consumePendingCompanionBacktrace()).toMatchObject({ anchorText: next.fullText, prompt: expect.stringContaining('报错') });
  expect(navigate).not.toHaveBeenCalled();
});

it('讲义可以带原文拆解，绿灯并入后使用宿主的撤回令牌', async () => {
  const next = learning('green');
  await submit(next);
  await click('带进同伴拆解');
  expect(consumePendingCompanionBacktrace()).toMatchObject({ anchorText: next.fullText, conceptId });
  replies.set(path + '/receipt-textbook', { pageId, undo_token: 'undo:once' });
  await click('并入《微积分》活教材');
  expect(calls.at(-1)?.body).toMatchObject({ pageId, pageRev: 4, expectedRev: 3, conceptId });
  const url = '/api/textbooks/' + pageId + '/undo';
  replies.set(url, { status: 'reverted' });
  await click('撤回');
  expect(calls.at(-1)).toEqual({ url, body: { undo_token: 'undo:once' } });
  expect(panel().textContent).toContain('已撤回');
});

it('保护页展示待审差异，用户采纳前不提交决定', async () => {
  await submit(learning('yellow'));
  replies.set(path + '/receipt-textbook', { pageId, proposalId: 'proposal', before: '本人笔记', addition: '新增内容', blockId: 'b' });
  await click('并入《微积分》活教材');
  expect(panel().textContent).toContain('本人笔记');
  expect(panel().querySelector('ins')?.textContent).toContain('新增内容');
  expect(calls.at(-1)?.url).toBe(path + '/receipt-textbook');
  const url = '/api/textbooks/' + pageId + '/proposals/proposal';
  replies.set(url, { status: 'accepted' });
  await click('采纳新增段落');
  expect(calls.at(-1)).toEqual({ url, body: { blockIds: ['b'] } });
});

it('识别结果原地更新，收好了只收起回执，不取消耐久作业', async () => {
  vi.useFakeTimers();
  await submit(learning('green', true));
  expect(panel().textContent).toContain('正在识别');
  replies.set(path, { ...learning('question'), revision: 4 });
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  expect(panel().textContent).toContain('单道题目');
  await click('收好了');
  expect(panel()).toBeNull();
  expect(calls.at(-1)?.url).toBe(path);
});

it('排队中即可收起，不发取消请求或跳转', async () => {
  vi.useFakeTimers();
  await submit(learning('green', true));
  await click('收好了');
  await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
  expect(panel()).toBeNull();
  expect(calls.map(c => c.url)).toEqual(['/api/lifecycle', '/api/intake']);
  expect(navigate).not.toHaveBeenCalled();
});

it('另一处擦除后清空回执并停止进度读取', async () => {
  vi.useFakeTimers();
  await submit(learning('green', true));
  expect(panel()).toBeTruthy();
  await act(async () => {
    localStorage.setItem(latestKey, '1');
    window.dispatchEvent(new Event(latestKey));
  });
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(panel()).toBeNull();
  expect(calls.map(c => c.url)).toEqual(['/api/lifecycle', '/api/intake']);
});
