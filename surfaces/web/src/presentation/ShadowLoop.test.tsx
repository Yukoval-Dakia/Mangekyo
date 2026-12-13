// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { clickElement, mountComponent } from '../__tests__/dom-harness';
import { ShadowLoop } from './ShadowLoop';

class Recorder {
  static isTypeSupported = () => true;
  state = 'inactive';
  mimeType = 'audio/webm';
  ondataavailable?: (event: { data: Blob }) => void;
  onstop?: () => void;

  start() { this.state = 'recording'; }
  stop() {
    this.state = 'inactive';
    this.ondataavailable?.({ data: new Blob(['local only']) });
    this.onstop?.();
  }
}

afterEach(() => vi.unstubAllGlobals());

it.each([
  ['这句我读对了', 'correct', undefined],
  ['还差口气', 'needs_work', undefined],
  ['还差口气', 'needs_work', '停顿在 cold 前。'],
])('提交「%s」，仅展示收到的差异指认', async (label, rating, difference) => {
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }) } });
  vi.stubGlobal('MediaRecorder', Recorder);
  vi.stubGlobal('AudioContext', class {
    async decodeAudioData() { return { duration: 1.2 }; }
    async close() {}
  });
  const mountId = '01ARZ3NDEKTSV4RRFFQ69G5FA0';
  const calls: unknown[] = [];
  const headers = { 'X-Deletion-Watermark': '0' };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/lifecycle') return Response.json({ watermark: '0', tombstones: [] }, { headers });
    if (init?.method !== 'POST') return Response.json([]);
    calls.push(JSON.parse(String(init.body)));
    return Response.json({ observation: { id: 'observation', mountId, nodeId: 'n', note: '' }, difference }, { headers });
  }));
  const view = await mountComponent(
    <ShadowLoop sessionId="session" mountId={mountId} nodeId="n" label="The river is cold."
      assetId="demo" resolve={() => new Blob(['demo'])} />,
  );
  const button = (text: string) => [...view.container.querySelectorAll('button')].find(el => el.textContent?.trim() === text);
  try {
    expect(button('这句我读对了')).toBeUndefined();
    await clickElement(button('跟读一遍')!);
    await clickElement(button('停止录音')!);
    expect(button('连播对比')).toBeDefined();
    expect(button('这句我读对了')).toBeDefined();
    expect(button('还差口气')).toBeDefined();
    await clickElement(button(label)!);
    expect(calls).toEqual([{ requestId: expect.any(String), mountId, nodeId: 'n', rating, deletionWatermark: '0' }]);
    expect(button(label)?.getAttribute('aria-pressed')).toBe('true');
    expect(view.container.textContent).not.toMatch(/[%％★☆]|准确度|流利度|评分|仪表盘|重音/);
    if (difference) expect(view.container.textContent).toContain(difference);
    else expect(view.container.textContent).not.toContain('停顿');
  } finally { await view.unmount(); }
});
