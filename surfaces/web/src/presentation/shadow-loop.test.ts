import { afterEach, describe, expect, it, vi } from 'vitest';
import { artifactAssetResolver } from './shadow-loop.ts';
import { inferSpeechLang, matchLocalVoice, pickLocalVoice } from '../shared/local-speech';
import { exerciseView } from '../../../shared/presentation/mount.ts';
import { validateArtifact } from '../../../shared/presentation/index.ts';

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

describe('本机朗读声音选择（绝不静默回落网络合成、绝不跨语种硬读）', () => {
  it('完整标签精确匹配优先，default 声音优先', () => {
    const voices = [
      { lang: 'en-US', localService: true, default: false, name: 'a' },
      { lang: 'en_US', localService: true, default: true, name: 'b' },
    ];
    expect(matchLocalVoice(voices, 'en-US')?.name).toBe('b');
  });

  it('主语种前缀匹配可匹配区域变体', () => {
    const voices = [{ lang: 'en-GB', localService: true, default: false, name: 'uk' }];
    expect(matchLocalVoice(voices, 'en')?.name).toBe('uk');
  });

  it('绝不使用非 localService 的网络声音', () => {
    const voices = [{ lang: 'en-US', localService: false, default: true, name: 'cloud' }];
    expect(matchLocalVoice(voices, 'en-US')).toBeUndefined();
    expect(pickLocalVoice(voices, 'Hello world.')).toBeUndefined();
  });

  it('绝不跨语种硬读：中文声音不读英文原句', () => {
    const voices = [{ lang: 'zh-CN', localService: true, default: true, name: 'zh' }];
    expect(pickLocalVoice(voices, 'The river is cold.')).toBeUndefined();
    expect(matchLocalVoice(voices, 'en-US')).toBeUndefined();
  });

  it('文本脚本推断：假名/谚文/汉字/拉丁字母', () => {
    expect(inferSpeechLang('The river is cold.')).toBe('en');
    expect(inferSpeechLang('川は冷たい')).toBe('ja');
    expect(inferSpeechLang('강은 차갑다')).toBe('ko');
    expect(inferSpeechLang('河水很冷')).toBe('zh');
    expect(inferSpeechLang('123456')).toBeNull();
    expect(inferSpeechLang('!?!')).toBeNull();
  });

  it('节点显式 lang 优先于文本推断', () => {
    const voices = [{ lang: 'fr-FR', localService: true, default: true, name: 'fr' }];
    expect(pickLocalVoice(voices, 'Bonjour le monde.', 'fr-FR')?.name).toBe('fr');
  });

  it('没有匹配本机声音时返回 undefined（界面对应 unavailable，绝不置空 voice 直接 speak）', () => {
    expect(matchLocalVoice([], 'en')).toBeUndefined();
    expect(pickLocalVoice([], 'Hello.')).toBeUndefined();
  });
});

describe('未授权媒体的分媒质降级', () => {
  const view = {
    version: 1 as const, id: 'v', revision: 'r1', title: 't', fallback: 'f',
    sections: [{
      id: 's', title: 's', layout: 'stack' as const,
      nodes: [
        { kind: 'asset' as const, id: 'n-audio', label: 'The river is cold.', assetId: 'demo_x', media: 'audio' as const },
        { kind: 'asset' as const, id: 'n-image', label: '图', assetId: 'demo_img', media: 'image' as const },
      ],
    }],
  };

  it('未获授权的音频降级为无 assetId 的 shadow 节点', () => {
    const out = exerciseView(view, null, []);
    const audio = out.sections[0]!.nodes[0]!;
    expect(audio).toMatchObject({ kind: 'shadow', id: 'n-audio', label: 'The river is cold.' });
    expect(audio).not.toHaveProperty('assetId');
  });

  it('未获授权的图像保持降级为文字提示', () => {
    const out = exerciseView(view, null, []);
    expect(out.sections[0]!.nodes[1]).toMatchObject({ kind: 'text', text: expect.stringContaining('媒体尚未授权') });
  });

  it('已获授权的音频 asset 节点保持原样', () => {
    const out = exerciseView(view, null, ['demo_x']);
    expect(out.sections[0]!.nodes[0]).toMatchObject({ kind: 'asset', assetId: 'demo_x', media: 'audio' });
  });

  it('作品校验接受带可选 lang 的 shadow 节点，且绝不允许 assetId', () => {
    const shadowView = {
      version: 1, id: 'sv', revision: 'r1', title: '跟读', fallback: 'The river is cold.',
      sections: [{
        id: 's', title: '示范', layout: 'stack',
        nodes: [
          { kind: 'shadow', id: 'n-shadow', label: 'The river is cold.', lang: 'en-US' },
          { kind: 'range', id: 'n-range', label: 'r', unit: 'u', values: [0, 1], initial: 0 },
          { kind: 'action', id: 'n-act', label: '提交', inputs: ['n-range'], intent: 'submit' },
        ],
      }],
    };
    expect(validateArtifact(shadowView).ok).toBe(true);
    const invalid = {
      ...shadowView,
      sections: [{
        ...shadowView.sections[0]!,
        nodes: [{ kind: 'shadow', id: 'n-shadow', label: 'x', assetId: 'demo_x' }, ...shadowView.sections[0]!.nodes.slice(1)],
      }],
    };
    expect(validateArtifact(invalid).ok).toBe(false);
  });
});
