import { mkdtempSync, writeFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCredentialVault } from '@mangekyo/executor-connectors';
import { afterEach, describe, expect, it, vi } from 'vitest';

const root = mkdtempSync(join(tmpdir(), 'mangekyo-tts-settings-'));
process.env.MANGEKYO_TTS_SETTINGS_FILE = join(root, 'tts.json');
process.env.MANGEKYO_SETTINGS_FILE = join(root, 'provider.json');
process.env.MANGEKYO_WORKSPACE_ACCESS_FILE = join(root, 'workspace-access.json');

const { getTtsSettings, resolveTtsRuntimeConfig, saveTtsSettings, defaultTtsSettings } = await import('../tts-route.ts');

afterEach(() => {
  delete process.env.MANGEKYO_TTS_BASE_URL;
  delete process.env.MANGEKYO_TTS_API_KEY;
  delete process.env.MANGEKYO_VAULT_MASTER_KEY;
  rmSync(join(root, 'workspace-access.json'), { force: true });
});

type Grant = Readonly<{ enabled: boolean; baseUrl: string; credentialRevision: string }>;
function writeGrants(routes: Readonly<Record<string, Grant>>) {
  writeFileSync(join(root, 'workspace-access.json'), JSON.stringify({
    version: 1,
    routes: Object.fromEntries(Object.entries(routes).map(([id, route], index) => [
      id, { ...route, protocol: 'openai', revision: `grant-${index}-${id}` },
    ])),
  }));
}

describe('cloud TTS settings', () => {
  it('keeps API keys only in the encrypted vault and merges partial updates', async () => {
    const first = await saveTtsSettings({ mode: 'custom', baseUrl: 'https://tts.example/v1/', model: 'mimo-v2.5-tts', voice: '冰糖', apiKey: 'sk-secret', instructions: '温和沉稳', format: 'opus', speed: 1.2 });
    expect(first).toMatchObject({ mode: 'custom', baseUrl: 'https://tts.example/v1', model: 'mimo-v2.5-tts', voice: '冰糖', speed: 1.2, format: 'opus', instructions: '温和沉稳', hasApiKey: true, available: true, resolvedSource: 'custom', resolvedProtocol: 'mimo-tts', resolvedBaseUrl: 'https://tts.example/v1' });
    expect(JSON.stringify(first)).not.toContain('sk-secret');
    expect(readFileSync(join(root, 'provider.json'), 'utf8')).not.toContain('sk-secret');
    const vault = createCredentialVault({ dir: join(root, 'vault') });
    expect(vault.getSync('llm-providers')).toMatchObject({ ttsApiKey: 'sk-secret' });
    expect(existsSync(join(root, 'tts.json'))).toBe(false);

    const updated = await saveTtsSettings({ enabled: false });
    expect(updated).toMatchObject({ enabled: false, voice: '冰糖', available: false });
    expect((await resolveTtsRuntimeConfig().catch((e: unknown) => e) as Error).message).toBe('tts_disabled');
    expect(defaultTtsSettings()).toMatchObject({ mode: 'inherit', model: 'gpt-4o-mini-tts', voice: 'alloy' });
    await expect(saveTtsSettings({ speed: 0.1 })).rejects.toMatchObject({ status: 400 });
    await expect(saveTtsSettings({ baseUrl: 'not-a-url' })).rejects.toMatchObject({ status: 400 });

    const cleared = await saveTtsSettings({ clearApiKey: true });
    expect(cleared).toMatchObject({ hasApiKey: false, available: false, resolvedSource: 'unconfigured' });
    expect(vault.getSync('llm-providers')).not.toHaveProperty('ttsApiKey');
  });

  it('inherits only the active OpenAI-compatible provider and never an Anthropic provider', async () => {
    await saveTtsSettings({ enabled: true, mode: 'inherit', protocol: 'auto', baseUrl: '', model: 'gpt-4o-mini-tts', voice: 'alloy', speed: 1, format: 'mp3', instructions: '', clearApiKey: true });
    writeFileSync(join(root, 'provider.json'), JSON.stringify({
      providers: [
        { id: 'claude', label: 'Anthropic', baseUrl: 'https://api.anthropic.com', protocol: 'anthropic', model: 'claude', reasoningEffort: 'low', apiKey: '' },
        { id: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', protocol: 'openai', model: 'gpt-4.1', reasoningEffort: 'low', apiKey: '' },
      ].map(p => ({ ...p, credentialRevision: `${p.id}-cred` })),
      activeProviderId: 'openai', mcpServers: [], allowSearch: false,
    }));
    writeGrants({ openai: { enabled: true, baseUrl: 'https://api.openai.com/v1', credentialRevision: 'openai-cred' } });
    const vaultDir = join(root, 'vault');
    const vault = createCredentialVault({ dir: vaultDir });
    vault.setSync('llm-providers', { providerKeys: { openai: 'llm-secret' }, mcpTokens: {} });
    const resolved = await resolveTtsRuntimeConfig();
    expect(resolved).toMatchObject({ source: 'inherited', baseUrl: 'https://api.openai.com/v1', apiKey: 'llm-secret', resolvedProtocol: 'openai-speech' });
    const settingsPath = join(root, 'provider.json');
    const configured = JSON.parse(readFileSync(settingsPath, 'utf8'));
    writeFileSync(settingsPath, JSON.stringify({ ...configured, activeProviderId: 'claude', routes: { tts: 'openai' } }));
    expect(await resolveTtsRuntimeConfig()).toMatchObject({ source: 'inherited', model: 'gpt-4.1', resolvedProtocol: 'openai-speech' });

    writeFileSync(join(root, 'provider.json'), JSON.stringify({
      providers: [{ id: 'claude', label: 'Anthropic', baseUrl: 'https://api.anthropic.com', protocol: 'anthropic', model: 'claude', reasoningEffort: 'low', apiKey: '' }],
      activeProviderId: 'claude', mcpServers: [], allowSearch: false,
    }));
    await expect(resolveTtsRuntimeConfig()).rejects.toMatchObject({ code: 'tts_unconfigured' });
    process.env.MANGEKYO_TTS_BASE_URL = 'https://env-tts.example/v1';
    process.env.MANGEKYO_TTS_API_KEY = 'env-secret';
    const env = await resolveTtsRuntimeConfig();
    expect(env).toMatchObject({ source: 'env', baseUrl: 'https://env-tts.example/v1', apiKey: 'env-secret' });
    expect((await getTtsSettings()).resolvedSource).toBe('env');
  });

  it('uses only granted inherit providers and refuses speech without a workspace grant', async () => {
    await saveTtsSettings({
      enabled: true, mode: 'inherit', protocol: 'auto', baseUrl: '', model: 'gpt-4o-mini-tts', voice: 'alloy',
      speed: 1, format: 'mp3', instructions: '', clearApiKey: true,
    });
    const provider = (id: string, baseUrl: string) => ({
      id, label: id, baseUrl, protocol: 'openai', model: 'gpt-4o', reasoningEffort: 'low', apiKey: '',
      credentialRevision: `${id}-cred`,
    });
    const providers = [
      provider('primary', 'https://api.primary.example/v1'),
      provider('backup', 'https://api.backup.example/v1'),
    ];
    writeFileSync(join(root, 'provider.json'),
      JSON.stringify({ providers, activeProviderId: 'primary', mcpServers: [], allowSearch: false }));
    createCredentialVault({ dir: join(root, 'vault') }).setSync('llm-providers', {
      providerKeys: { primary: 'primary-secret', backup: 'backup-secret' }, mcpTokens: {},
    });

    await expect(resolveTtsRuntimeConfig()).rejects.toMatchObject({ code: 'tts_unconfigured' });
    await expect(getTtsSettings()).resolves.toMatchObject({ available: false, resolvedSource: 'unconfigured' });
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      return response(Buffer.from('should-not-send'));
    };
    await withServer(fetchImpl, async origin => {
      const denied = await speak(origin, { text: '未授权的学习文本' });
      expect(denied.status).toBe(503);
      expect(await denied.json()).toMatchObject({ code: 'tts_unconfigured' });
    });
    expect(calls).toBe(0);

    writeGrants({
      primary: { enabled: false, baseUrl: 'https://api.primary.example/v1', credentialRevision: 'primary-cred' },
      backup: { enabled: true, baseUrl: 'https://api.backup.example/v1', credentialRevision: 'backup-cred' },
    });
    expect(await resolveTtsRuntimeConfig()).toMatchObject({ source: 'inherited', baseUrl: 'https://api.backup.example/v1' });

    writeGrants({
      primary: { enabled: true, baseUrl: 'https://api.primary.example/v1', credentialRevision: 'primary-cred' },
      backup: { enabled: true, baseUrl: 'https://api.backup.example/v1', credentialRevision: 'backup-stale' },
    });
    expect(await resolveTtsRuntimeConfig()).toMatchObject({ source: 'inherited', baseUrl: 'https://api.primary.example/v1' });
    await withServer(fetchImpl, async origin => {
      const request = { text: '撤权后不得读取已有缓存' };
      expect((await speak(origin, request)).headers.get('x-tts-cache')).toBe('miss');
      expect((await speak(origin, request)).headers.get('x-tts-cache')).toBe('hit');
      writeGrants({});
      const denied = await speak(origin, request);
      expect(denied.status).toBe(503);
      expect(await denied.json()).toMatchObject({ code: 'tts_unconfigured' });
      expect(calls).toBe(1);
    });
  });
});

type FetchResult = { url: string; body: Record<string, unknown>; authorization?: string | undefined };
function response(body: unknown, status = 200) {
  return new Response(body instanceof Buffer || body instanceof Uint8Array ? body : typeof body === 'string' ? body : JSON.stringify(body), { status });
}
async function withServer<T>(fetchImpl: typeof fetch, run: (origin: string) => Promise<T>, upstreamIp = '93.184.216.34', carePaused = async () => false) {
  const { createHostCoreHttp } = await import('../../companion/http.ts');
  const { createTtsRoutePack } = await import('../tts-route.ts');
  const { createServer } = await import('node:net');
  const port = await new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const assigned = (probe.address() as { port: number }).port;
      probe.close(() => resolve(assigned));
    });
  });
  const server = createHostCoreHttp({ port, routePacks: [createTtsRoutePack({ carePaused, fetchImpl, lookup: async () => [{ address: upstreamIp }], cacheDir: join(root, 'cache') })] });
  await new Promise<void>(resolve => server.listen(port, '127.0.0.1', resolve));
  try { return await run(`http://127.0.0.1:${port}`); }
  finally { await new Promise<void>(resolve => server.close(() => resolve())); }
}
const speak = (origin: string, input: Record<string, unknown>, accept = 'audio/*') =>
  fetch(`${origin}/api/tts/speak`, { method: 'POST', headers: { 'content-type': 'application/json', accept }, body: JSON.stringify(input) });

describe('cloud TTS synthesis route', () => {
  it('returns a calm 503 when unconfigured, synthesizes via OpenAI, caches audio, and redacts auth failures', async () => {
    await saveTtsSettings({ enabled: true, mode: 'inherit', protocol: 'auto', baseUrl: '', model: 'gpt-4o-mini-tts', voice: 'alloy', speed: 1, format: 'mp3', instructions: '', clearApiKey: true });
    writeFileSync(join(root, 'provider.json'), JSON.stringify({ baseUrl: 'http://127.0.0.1:3425/v1', apiKey: '' }));
    let calls = 0;
    const audio = Buffer.from('fake-mp3-bytes');
    const fetchImpl: typeof fetch = async input => {
      calls += 1;
      return calls === 1 ? response('denied', 401) : response(audio);
    };
    await withServer(fetchImpl, async origin => {
      const missing = await speak(origin, { text: '你好' });
      expect(missing.status).toBe(503);
      const missingJson = await missing.json() as { error: string };
      expect(missingJson).toMatchObject({
        code: 'tts_unconfigured',
        error: '尚未开启语音朗读服务，请前往「我 → 偏好与隐私 → 模型配置」开启语音服务，现在可继续查看文字版。',
      });
      expect(missingJson.error).not.toContain('我 → 设置');
      expect(missingJson.error).not.toContain('OpenAI 兼容语音接口');
      expect(calls).toBe(0);

      process.env.MANGEKYO_TTS_BASE_URL = 'https://env-tts.example/v1';
      process.env.MANGEKYO_TTS_API_KEY = 'env-secret';
      const denied = await speak(origin, { text: '第一句' });
      expect(denied.status).toBe(502);
      const deniedJson = await denied.json();
      expect(deniedJson).toMatchObject({ code: 'tts_upstream_auth' });
      expect(JSON.stringify(deniedJson)).not.toContain('env-secret');

      const first = await speak(origin, { text: '第一句', voice: 'nova', speed: 1.1, instructions: '温和' });
      expect(first.status).toBe(200);
      expect(first.headers.get('content-type')).toBe('audio/mpeg');
      expect(first.headers.get('x-tts-cache')).toBe('miss');
      expect(first.headers.get('x-tts-protocol')).toBe('openai-speech');
      expect(Buffer.from(await first.arrayBuffer())).toEqual(audio);
      const cached = await speak(origin, { text: '第一句', voice: 'nova', speed: 1.1, instructions: '温和' });
      expect(cached.headers.get('x-tts-cache')).toBe('hit');
      expect(calls).toBe(2);
      expect((await speak(origin, { text: '' })).status).toBe(400);
    });
    const callsSeen: FetchResult[] = [];
    const inspecting: typeof fetch = async (input, init) => {
      callsSeen.push({ url: String(input), body: JSON.parse(String(init?.body)), authorization: new Headers(init?.headers).get('authorization') ?? undefined });
      return response(audio);
    };
    await withServer(inspecting, async origin => {
      await speak(origin, { text: '第二句', format: 'wav' });
    });
    expect(callsSeen[0]).toMatchObject({ url: 'https://env-tts.example/v1/audio/speech', authorization: 'Bearer env-secret' });
    expect(callsSeen[0]?.body).toMatchObject({ model: 'gpt-4o-mini-tts', input: '第二句', voice: 'alloy', response_format: 'wav' });
    await withServer(inspecting, async origin => {
      expect((await speak(origin, { text: '内网地址' })).status).toBe(502);
    }, '169.254.169.254');
    expect(callsSeen).toHaveLength(1);
  });

  it('uses official MiMo messages, decodes base64 audio, and caches it', async () => {
    const wav = Buffer.from('RIFFmimo');
    const calls: FetchResult[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), body: JSON.parse(String(init?.body)), authorization: new Headers(init?.headers).get('authorization') ?? undefined });
      return response({ choices: [{ message: { audio: { data: `data:audio/wav;base64,${wav.toString('base64')}` } } }] });
    };
    writeFileSync(join(root, 'provider.json'), JSON.stringify({ baseUrl: 'http://127.0.0.1:3425/v1' }));
    writeFileSync(join(root, 'tts.json'), JSON.stringify({ ...defaultTtsSettings(), mode: 'custom',
      baseUrl: 'https://api.xiaomimimo.com/v1', model: 'mimo-v2.5-tts', voice: '冰糖', format: 'opus', instructions: '温和沉稳' }));
    const vault = createCredentialVault({ dir: join(root, 'vault') });
    vault.setSync('cloud-tts', { apiKey: 'mimo-secret' });
    const [settings, concurrent] = await Promise.all([getTtsSettings(), getTtsSettings()]);
    expect(settings).toEqual(concurrent);
    expect(settings).toMatchObject({ hasApiKey: true, model: 'mimo-v2.5-tts', voice: '冰糖' });
    expect(JSON.stringify(settings)).not.toContain('mimo-secret');
    expect(JSON.parse(readFileSync(join(root, 'provider.json'), 'utf8')).tts).toMatchObject({ voice: '冰糖' });
    expect(vault.getSync('llm-providers')).toMatchObject({ ttsApiKey: 'mimo-secret' });
    expect(existsSync(join(root, 'tts.json'))).toBe(false);
    expect(vault.getSync('cloud-tts')).toBeNull();
    await withServer(fetchImpl, async origin => {
      const first = await speak(origin, { text: '请朗读这句话。' });
      expect(first.status).toBe(200);
      expect(first.headers.get('content-type')).toBe('audio/wav');
      expect(first.headers.get('x-tts-cache')).toBe('miss');
      expect(first.headers.get('x-tts-protocol')).toBe('mimo-tts');
      expect(Buffer.from(await first.arrayBuffer())).toEqual(wav);
      const hit = await speak(origin, { text: '请朗读这句话。' });
      expect(hit.headers.get('x-tts-cache')).toBe('hit');
      expect(calls).toHaveLength(1);
    });
    expect(calls[0]).toMatchObject({ url: 'https://api.xiaomimimo.com/v1/chat/completions', authorization: 'Bearer mimo-secret' });
    expect(calls[0]?.body).toMatchObject({
      model: 'mimo-v2.5-tts',
      messages: [{ role: 'user', content: '温和沉稳' }, { role: 'assistant', content: '请朗读这句话。' }],
      audio: { format: 'wav', voice: '冰糖' },
    });

    await saveTtsSettings({ protocol: 'mimo-tts', model: 'mimo-v2.5-tts-voicedesign', instructions: '', format: 'mp3' });
    await withServer(fetchImpl, async origin => {
      expect((await speak(origin, { text: '设计声线。', instructions: '轻声细语', speed: 1.2 })).status).toBe(200);
    });
    const latest = calls.at(-1)?.body as { audio?: Record<string, unknown>; messages?: { role: string; content: string }[] };
    expect(latest.messages?.at(-1)).toEqual({ role: 'assistant', content: '设计声线。' });
    expect(latest.messages?.[0]?.content).toContain('轻声细语');
    expect(latest.messages?.[0]?.content).toContain('1.2倍');
    expect(latest.audio).toEqual({ format: 'mp3' });
  });
});

it('negotiates true MiMo PCM, waits for a valid first chunk and refuses paused or storage-only speech', async () => {
  await saveTtsSettings({ mode: 'custom', baseUrl: 'https://mimo.example/v1', model: 'mimo-v2.5-tts', protocol: 'mimo-tts', voice: '冰糖', format: 'mp3', apiKey: 'test-key' });
  const accept = 'application/vnd.mangekyo.pcm-stream';
  const frame = (data: string) => 'data: ' + JSON.stringify({ choices: [{ delta: { audio: { data } } }] }) + '\r\n\r\n';
  const done = 'data: [DONE]\r\n\r\n';
  const pcm = Buffer.alloc(16_386, 7);
  const upstreamDone = Promise.withResolvers<void>();
  let paused = false, calls = 0;
  const fetchImpl: typeof fetch = async (_url, init) => {
    calls += 1;
    const request = JSON.parse(String(init?.body));
    if (!request.stream) return response({ choices: [{ message: { audio: { data: 'AQI=' } } }] });
    expect(request).toMatchObject({ stream: true, audio: { format: 'pcm16', voice: '冰糖' } });
    const text = request.messages.at(-1).content;
    const data = frame('') + (text === 'invalid-first' ? frame('AQ==') : frame(pcm.toString('base64')) + (text === 'broken' ? frame('AQL=') : text === 'pcm' ? '' : done));
    return new Response(new ReadableStream({ start(controller) {
      for (const part of [data.slice(0, 7), data.slice(7, 91), data.slice(91)]) controller.enqueue(new TextEncoder().encode(part));
      if (text === 'pcm') void upstreamDone.promise.then(() => { controller.enqueue(new TextEncoder().encode(done)); controller.close(); });
      else controller.close();
    } }), { headers: { 'content-type': 'text/event-stream' } });
  };
  await withServer(fetchImpl, async origin => {
    const frames = async (response: Response) => {
      const bytes = Buffer.from(await response.arrayBuffer());
      const result: [number, Buffer][] = [];
      for (let i = 0; i < bytes.length;) {
        const end = i + 5 + bytes.readUInt32BE(i + 1);
        expect(end).toBeLessThanOrEqual(bytes.length);
        result.push([bytes[i]!, bytes.subarray(i + 5, end)]);
        i = end;
      }
      return result;
    };
    const first = await speak(origin, { text: 'pcm', purpose: 'turn_only' }, accept);
    expect(first.status).toBe(200);
    expect(Object.fromEntries(first.headers)).toMatchObject({ 'content-type': accept, vary: 'Accept', 'cache-control': 'no-store, no-transform',
      'x-audio-format': 'pcm16le;rate=24000;channels=1', 'x-tts-protocol': 'mimo-tts' });
    upstreamDone.resolve();
    expect(await frames(first)).toEqual([[0, pcm.subarray(0, 16_378)], [0, pcm.subarray(16_378)], [1, Buffer.alloc(0)]]);
    expect((await frames(await speak(origin, { text: 'broken' }, accept))).at(-1)).toEqual([2, Buffer.from('tts_stream_failed')]);
    expect(await (await speak(origin, { text: 'invalid-first' }, accept)).json()).toMatchObject({ code: 'tts_upstream_invalid' });
    expect((await speak(origin, { text: 'pcm', purpose: 'turn_only' })).status).toBe(409);
    expect((await speak(origin, { text: 'pcm' }, accept + ';q=0')).headers.get('content-type')).toBe('audio/mpeg');
    expect((await speak(origin, { text: 'pcm' }, accept)).headers.get('x-tts-cache')).toBe('hit');
    expect((await speak(origin, { text: 'saved', purpose: 'save_only' }, accept)).status).toBe(403);
    paused = true;
    expect((await speak(origin, { text: 'pcm' }, accept)).status).toBe(409);
    expect(calls).toBe(4);
  }, '198.19.12.34', async () => paused);
});

it('sends MiMo ASR WAV input and rejects recording retention before fetch', async () => {
  const { transcribeSpeech } = await import('@mangekyo/executor-llm-transport/speech');
  vi.stubEnv('MANGEKYO_SPEECH_BASE_URL', 'http://127.0.0.1:9000/v1');
  vi.stubEnv('MANGEKYO_SPEECH_MODEL', 'mimo-v2.5-asr');
  const upstream = vi.fn(async () => response({ choices: [{ message: { content: ' 可编辑的文字 ' } }] }));
  vi.stubGlobal('fetch', upstream);
  try {
    const input = { audio: 'AQI=', mimeType: 'audio/wav' };
    const args = [new AbortController().signal, (_: number, __: string, code: string) => new Error(code)] as const;
    await expect(transcribeSpeech({ ...input, retainAudio: true }, ...args)).rejects.toThrow('audio_retention_unsupported');
    await expect(transcribeSpeech(input, ...args)).resolves.toEqual({ text: '可编辑的文字' });
    const [[url, init]] = upstream.mock.calls as unknown as [[URL | string, RequestInit]];
    expect(new URL(String(url)).pathname).toBe('/v1/chat/completions');
    expect(JSON.parse(String(init.body))).toMatchObject({ model: 'mimo-v2.5-asr', asr_options: { language: 'auto' },
      messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: 'data:audio/wav;base64,AQI=' } }] }] });
  } finally { vi.unstubAllGlobals(); vi.unstubAllEnvs(); }
});
