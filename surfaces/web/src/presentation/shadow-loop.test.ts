import { afterEach, expect, it, vi } from 'vitest';
import { artifactAssetResolver } from './shadow-loop.ts';

afterEach(() => { vi.unstubAllGlobals(); });

it('asset resolver identity is stable per session so parent re-renders cannot restart consumer effects', () => {
  expect(artifactAssetResolver('s1')).toBe(artifactAssetResolver('s1'));
  expect(artifactAssetResolver('s1')).not.toBe(artifactAssetResolver('s2'));
});

it('resolver reads bytes from the session asset endpoint and never fabricates audio', async () => {
  const blob = new Blob(['x'], { type: 'audio/wav' });
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, blob: async () => blob })));
  expect(await artifactAssetResolver('sess')('demo_a')).toBe(blob);
  expect((vi.mocked(fetch).mock.calls[0]![0] as string)).toBe('/api/artifacts/assets/demo_a?session=sess');
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, blob: async () => blob })));
  expect(await artifactAssetResolver('sess')('demo_a')).toBeNull();
});
