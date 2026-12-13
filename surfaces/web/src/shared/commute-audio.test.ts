import { afterEach, expect, it, vi } from 'vitest';
import * as deletion from '../deletion-watermark';
import { saveOfflineCommute } from './cloud-tts';
import type { CommuteMode } from './commute-audio';

const cue = { promptText: '先看什么？', pauseSec: 4, revealText: '先看适用条件。' };
const segments = [
  { segmentId: 'intro', spokenText: '开场。' },
  { segmentId: 's', spokenText: '完整串讲。', retrievalCue: cue },
];
const save = (mode?: CommuteMode) => saveOfflineCommute('episode', 'UTC', segments, '0', new AbortController().signal, mode);

function setup(size = 8, current = segments) {
  const put = vi.fn<(_key: string, response: Response) => Promise<void>>().mockResolvedValue(undefined);
  vi.stubGlobal('caches', { open: async () => ({ match: async () => undefined, put }) });
  vi.stubGlobal('localStorage', { getItem: () => '0', setItem: vi.fn() });
  vi.spyOn(deletion, 'synchronizeDeletion').mockResolvedValue('0');
  vi.stubGlobal('OfflineAudioContext', class {
    async decodeAudioData() {
      return { length: 1 };
    }
  });
  const requests: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    if (url === '/api/tts/settings') return Response.json({ voiceConfigId: 'v1' });
    if (url === '/api/care/support') return Response.json({ pause: { active: false } });
    if (url.startsWith('/api/today/commute-audio?')) return Response.json({ version: 'commute-audio@2', segments: current });
    if (url !== '/api/tts/speak') throw new Error(url);
    const body = JSON.parse(String(init.body));
    requests.push(body.text);
    return new Response(new Uint8Array(size), { headers: { 'content-type': 'audio/mpeg', 'x-tts-config': 'v1' } });
  }));
  return { put, requests };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each([
  { mode: undefined, ids: ['intro', 's:prompt', 's:reveal'], texts: ['开场。', cue.promptText, cue.revealText] },
  { mode: 'listen' as const, ids: ['intro', 's'], texts: ['开场。', '完整串讲。'] },
])('保存整集时按播放模式预拉和记录缓存键 $ids', async ({ mode, ids, texts }) => {
  const { put, requests } = setup();
  await save(mode);
  expect(requests).toEqual(texts);
  expect(put).toHaveBeenCalledOnce();
  const response = put.mock.calls[0]![1];
  const manifest = JSON.parse(decodeURIComponent(response.headers.get('x-episode')!));
  expect(manifest.parts.map(([id]: [string]) => id)).toEqual(ids);
  expect((await response.blob()).size).toBe(ids.length * 8);
});

it('问句和揭晓共用整集 8 MiB，超出时不覆盖旧缓存', async () => {
  const { put } = setup(3 * 1024 * 1024);
  await expect(save()).rejects.toThrow('8 MiB');
  expect(put).not.toHaveBeenCalled();
});

it('宿主更新揭晓后拒绝合成过期文本，保留旧缓存', async () => {
  const changed = { ...segments[1]!, retrievalCue: { ...cue, revealText: '新内容。' } };
  const { put, requests } = setup(8, [segments[0]!, changed]);
  await expect(save()).rejects.toThrow('本段内容已变化');
  expect(requests).toEqual(['开场。', cue.promptText]);
  expect(put).not.toHaveBeenCalled();
});
