import { describe, expect, it, vi } from 'vitest';
import { hasCachedCloudAudio, synthesizeCloudAudio } from './cloud-tts';

describe('cloud tts client', () => {
  it('serves cached audio without network', async () => {
    const put = vi.fn(); const match = vi.fn().mockResolvedValue(new Response(new Blob(['a'])));
    vi.stubGlobal('caches', { open: vi.fn().mockResolvedValue({ match, put }) });
    vi.stubGlobal('fetch', vi.fn());
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
    const result = await synthesizeCloudAudio('你好', { format: 'mp3' });
    expect(result).toMatchObject({ ok: true, fromCache: true });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('returns offline immediately when uncached and offline', async () => {
    vi.stubGlobal('caches', { open: vi.fn().mockResolvedValue({ match: vi.fn(), put: vi.fn() }) });
    vi.stubGlobal('fetch', vi.fn());
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
    expect(await synthesizeCloudAudio('离线句')).toMatchObject({ ok: false, reason: 'offline' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('stores successful audio for offline playback', async () => {
    const put = vi.fn(); const match = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('caches', { open: vi.fn().mockResolvedValue({ match, put }) });
    Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(new Blob(['x'], { type: 'audio/mpeg' }), { status: 200 })));
    expect(await synthesizeCloudAudio('你好')).toMatchObject({ ok: true, fromCache: false });
    expect(put).toHaveBeenCalledOnce();
  });

  it('maps unconfigured and ordinary failures distinctly', async () => {
    vi.stubGlobal('caches', undefined);
    Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'no', code: 'tts_unconfigured' }), { status: 503 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'bad' }), { status: 500 })));
    expect(await synthesizeCloudAudio('一')).toMatchObject({ reason: 'unconfigured' });
    expect(await synthesizeCloudAudio('二')).toMatchObject({ reason: 'failed' });
  });

  it('detects cache misses honestly', async () => {
    vi.stubGlobal('caches', { open: vi.fn().mockResolvedValue({ match: vi.fn().mockResolvedValue(undefined) }) });
    expect(await hasCachedCloudAudio('不存在')).toBe(false);
  });
});
