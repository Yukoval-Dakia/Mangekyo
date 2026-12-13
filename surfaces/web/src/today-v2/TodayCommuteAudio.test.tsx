// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { clickElement, mountComponent, type MountedHarness } from '../__tests__/dom-harness';
import * as clientStore from '../offline/client-store';
import { cloudAudioPlayer } from '../shared/cloud-tts';
import { TodayCommuteAudio } from './TodayCommuteAudio';
import type { CommuteAudioBriefing } from './today-types';

const cue = { promptText: '使用动量守恒前要检查什么？', pauseSec: 4, revealText: '先看系统所受合外力是否为零。' };
const original = { segmentId: 's', title: '动量守恒', spokenText: '完整的动量守恒串讲。' };
const briefing: CommuteAudioBriefing = {
  version: 'commute-audio@2',
  totalEstimatedSec: 120,
  mediaSession: { title: '通勤', artist: '老师', album: '串讲', bookmarkActionLabel: '记一下这里' },
  segments: [
    { segmentId: 'start', title: '开场', spokenText: '早上好。' },
    { ...original, retrievalCue: cue },
    { segmentId: 'end', title: '收尾', spokenText: '明天见。' },
  ],
};
const handlers = new Map<string, MediaSessionActionHandler>();
let view: MountedHarness;
const play = vi.fn<typeof cloudAudioPlayer.play>();
const notes: unknown[] = [];
const spoken = () => play.mock.calls.map(([text, opts]) => [text, opts?.commute?.segmentId]);
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const end = (index: number, completed = true) => act(async () => {
  play.mock.calls[index]![1]!.onEnded!(completed);
});
const click = (label: string) => clickElement([...view.container.querySelectorAll('button')].find(b => b.textContent === label)!);

async function start(data = briefing) {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    if (url === '/api/organizer/notes') {
      notes.push(JSON.parse(String(init.body)));
      return Response.json({ id: 'note' });
    }
    return Response.json(data);
  }));
  view = await mountComponent(
    <TodayCommuteAudio timeZone="UTC" offline={false} generation="0" onCompanionHandoff={() => {}} />,
  );
  await clickElement(view.container.querySelector('[aria-expanded]')!);
  await click('听 5 分钟通勤串讲');
  await end(0);
}

async function reachGap() {
  await start();
  await end(1);
  expect(view.container.textContent).toContain('留 4 秒在脑中顺一遍…');
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(clientStore, 'readGuardedValue').mockResolvedValue(null);
  vi.spyOn(clientStore, 'writeGuardedValue').mockResolvedValue();
  vi.spyOn(cloudAudioPlayer, 'prepare').mockReturnValue(false);
  play.mockReset().mockImplementation(async () => {
    cloudAudioPlayer.stop();
    return { ok: true, fromCache: false };
  });
  vi.spyOn(cloudAudioPlayer, 'play').mockImplementation(play);
  Object.defineProperty(navigator, 'mediaSession', {
    configurable: true,
    value: {
      setActionHandler(action: string, handler: MediaSessionActionHandler | null) {
        if (handler) handlers.set(action, handler);
        else handlers.delete(action);
      },
    },
  });
});

afterEach(async () => {
  await view?.unmount();
  Reflect.deleteProperty(navigator, 'mediaSession');
  handlers.clear();
  notes.length = 0;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  localStorage.clear();
});

it('默认问一句，问完才开始完整的四秒静默，揭晓结束才接下一段', async () => {
  await start();
  expect(view.container.textContent).toContain('边听边想（停 4 秒）');
  await advance(5000);
  expect(spoken()).toEqual([['早上好。', 'start'], [cue.promptText, 's:prompt']]);
  await end(1);
  await advance(3999);
  expect(view.container.textContent).toContain('留 4 秒在脑中顺一遍…');
  expect(play).toHaveBeenCalledTimes(2);
  await advance(1);
  expect(spoken().at(-1)).toEqual([cue.revealText, 's:reveal']);
  expect(view.container.textContent).not.toContain('留 4 秒');
  await end(2);
  expect(spoken().at(-1)).toEqual(['明天见。', 'end']);
  expect(notes).toHaveLength(0);
});

it.each(['停止', '上一段', '下一段', '3. 收尾', '暂停通勤串讲', '边听边想（停 4 秒）', '卸载', '外部中断'])(
  '静默中%s会清理计时器并丢弃过期回调',
  async action => {
    await reachGap();
    await advance(1200);
    if (action === '卸载') await view.unmount();
    else if (action === '外部中断') await act(async () => cloudAudioPlayer.stop());
    else await click(action);
    const count = play.mock.calls.length;
    await end(1);
    await advance(10000);
    expect(play).toHaveBeenCalledTimes(count);
    expect(spoken().flat()).not.toContain(cue.revealText);
    if (action === '暂停通勤串讲') {
      await click('继续通勤串讲');
      await advance(2799);
      expect(play).toHaveBeenCalledTimes(count);
      await advance(1);
      expect(spoken().at(-1)).toEqual([cue.revealText, 's:reveal']);
    }
  },
);

it('停顿时记一下保留原文并继续，耳机下一曲记下当前段再切段', async () => {
  await reachGap();
  await clickElement(view.container.querySelector('.is-active .tv2-commute-seg-head button:last-child')!);
  expect(notes).toMatchObject([{ title: '通勤书签 · 动量守恒', markdown: original.spokenText }]);
  expect(view.container.textContent).toContain('留 4 秒');
  await act(async () => handlers.get('nexttrack')!({ action: 'nexttrack' }));
  expect(notes).toHaveLength(2);
  expect(notes[1]).toMatchObject({ markdown: original.spokenText });
  await advance(5000);
  expect(spoken().slice(2)).toEqual([['明天见。', 'end']]);
});

it('切换纯静听立即直读原文，重挂载后沿用偏好与原缓存键', async () => {
  await reachGap();
  await click('边听边想（停 4 秒）');
  expect(spoken().at(-1)).toEqual([original.spokenText, 's']);
  await view.unmount();
  play.mockClear();
  await start();
  expect(view.container.textContent).toContain('纯静听');
  expect(spoken().at(-1)).toEqual([original.spokenText, 's']);
});

it('旧串讲没有回想提示时直接播放原文', async () => {
  await start({ ...briefing, segments: [briefing.segments[0]!, original] });
  expect(spoken().at(-1)).toEqual([original.spokenText, 's']);
});

it('只有旧音频缓存时自动回退原文，跳过停顿', async () => {
  play.mockResolvedValueOnce({ ok: true, fromCache: true }).mockImplementationOnce(async (_, options) => {
    options?.onEnded?.(false);
    return { ok: false, reason: 'offline', message: '离线' };
  });
  await start();
  expect(spoken().at(-1)).toEqual([original.spokenText, 's']);
  await end(2);
  expect(spoken().at(-1)).toEqual(['明天见。', 'end']);
});

it('问句播放失败不会启动静默或继续播报', async () => {
  await start();
  await end(1, false);
  await advance(5000);
  expect(play).toHaveBeenCalledTimes(2);
  expect(view.container.textContent).not.toContain('留 4 秒');
});

it('按段落给的秒数等待，静默时不在当前段提前展示原文', async () => {
  const segment = { ...original, retrievalCue: { ...cue, pauseSec: 3 } };
  await start({ ...briefing, segments: [briefing.segments[0]!, segment] });
  await end(1);
  expect(view.container.textContent).toContain('留 3 秒在脑中顺一遍…');
  expect(view.container.textContent).not.toContain(original.spokenText);
  await advance(2999);
  expect(play).toHaveBeenCalledTimes(2);
  await advance(1);
  expect(spoken().at(-1)).toEqual([cue.revealText, 's:reveal']);
});

it('偏好存储不可用时仍可切到纯静听', async () => {
  const denied = () => { throw new Error('存储已禁用'); };
  vi.spyOn(localStorage, 'getItem').mockImplementation(denied);
  vi.spyOn(localStorage, 'setItem').mockImplementation(denied);
  await start();
  await click('边听边想（停 4 秒）');
  expect(spoken().at(-1)).toEqual([original.spokenText, 's']);
});

it('切段后迟到的问句结束回调和播放错误不能影响新段', async () => {
  let fail: (error: Error) => void;
  play.mockResolvedValueOnce({ ok: true, fromCache: false }).mockImplementationOnce(() =>
    new Promise((_, reject) => { fail = reject; }),
  );
  await start();
  await click('下一段');
  await end(1);
  await act(async () => fail(new Error('过期播放错误')));
  await advance(5000);
  expect(spoken().slice(2)).toEqual([['明天见。', 'end']]);
  expect(view.container.textContent).toContain('暂停通勤串讲');
});
