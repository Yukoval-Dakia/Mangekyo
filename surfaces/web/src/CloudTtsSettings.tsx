import { useEffect, useRef, useState } from 'react';
import { ApiError, api } from './api';
import { CloudAudioPlayer, fetchTtsSettings, invalidateTtsSettingsCache, type TtsSettingsPublic } from './shared/cloud-tts';
import { Button, Chip } from './ui';

type Draft = Omit<
  TtsSettingsPublic,
  'hasApiKey' | 'available' | 'resolvedSource' | 'resolvedProtocol' | 'resolvedBaseUrl' | 'resolvedLabel'
>;
const defaults: Draft = {
  enabled: true,
  mode: 'inherit',
  baseUrl: '',
  protocol: 'auto',
  model: 'gpt-4o-mini-tts',
  voice: 'alloy',
  speed: 1,
  format: 'mp3',
  instructions: '',
};

export function CloudTtsSettings() {
  const [saved, setSaved] = useState<TtsSettingsPublic | null>(null);
  const [draft, setDraft] = useState<Draft>(defaults);
  const [apiKey, setApiKey] = useState('');
  const [clearApiKey, setClearApiKey] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [failed, setFailed] = useState(false);
  const player = useRef(new CloudAudioPlayer());
  useEffect(() => {
    let active = true;
    void fetchTtsSettings(true).then(value => {
      if (!active) return;
      setLoading(false);
      if (!value) {
        setFailed(true);
        return;
      }
      setSaved(value);
      const {
        hasApiKey: _key,
        available: _available,
        resolvedSource: _source,
        resolvedProtocol: _protocol,
        resolvedBaseUrl: _url,
        resolvedLabel: _label,
        ...next
      } = value;
      setDraft({ ...defaults, ...next });
    });
    return () => {
      active = false;
      player.current.stop();
    };
  }, []);
  const patch = (next: Partial<Draft>) => {
    setDraft(current => ({ ...current, ...next }));
    setStatus('');
    setFailed(false);
  };

  async function save() {
    if (busy) return;
    if (draft.mode === 'custom' && draft.enabled) {
      try {
        const url = new URL(draft.baseUrl);
        if (!['http:', 'https:'].includes(url.protocol)) throw new Error();
      } catch {
        setFailed(true);
        setStatus('请填写有效的独立 TTS 接口地址。');
        return;
      }
    }
    setBusy(true);
    setStatus('');
    setFailed(false);
    try {
      const result = await api<TtsSettingsPublic>('/tts/settings', {
        method: 'POST',
        body: { ...draft, ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}), clearApiKey },
      });
      setSaved(result);
      setApiKey('');
      setClearApiKey(false);
      invalidateTtsSettingsCache();
      setStatus('语音设置已保存。');
    } catch (error) {
      setFailed(true);
      setStatus(error instanceof ApiError ? error.message : '现在无法保存语音设置。');
    } finally {
      setBusy(false);
    }
  }

  async function preview() {
    if (busy) return;
    setBusy(true);
    setStatus('');
    setFailed(false);
    const result = await player.current.play('今天也从容地学会一个要点。', {
      voice: draft.voice,
      speed: draft.speed,
      format: draft.format,
      instructions: draft.instructions || undefined,
    });
    setFailed(!result.ok);
    setStatus(result.ok ? (result.fromCache ? '试听成功，正在播放已缓存的云端音频。' : '试听成功，正在播放云端人声。') : result.message);
    setBusy(false);
  }
  const mimo = draft.protocol === 'mimo-tts' || draft.model.toLowerCase().includes('mimo');
  if (loading)
    return (
      <section className="settings-section" aria-label="云端语音合成">
        <p role="status">正在读取云端语音设置…</p>
      </section>
    );
  return (
    <section className="settings-section" aria-labelledby="cloud-tts-title">
      <div className="settings-section-heading">
        <div>
          <h3 id="cloud-tts-title">云端语音合成（TTS）</h3>
          <p className="field-help">自然云端人声；已听过的音频可离线缓存，无法使用时安静切为文字跟读。</p>
        </div>
      </div>
      <label className="settings-toggle settings-card">
        <span>
          <strong>启用云端语音合成</strong>
          <small>{saved?.available ? saved.resolvedLabel || '云端接口已就绪' : '尚未配置可用 OpenAI 兼容接口'}</small>
        </span>
        <input type="checkbox" role="switch" checked={draft.enabled} onChange={e => patch({ enabled: e.target.checked })} />
      </label>
      <div className="settings-card active">
        <div className="settings-card-body">
          <label className="field">
            <span>接口来源</span>
            <select value={draft.mode} onChange={e => patch({ mode: e.target.value as Draft['mode'] })}>
              <option value="inherit">复用当前 OpenAI 兼容模型接口（推荐）</option>
              <option value="custom">独立配置 TTS 接口</option>
            </select>
          </label>
          <div className="settings-cap-badges">
            <Chip tone={saved?.available ? 'sage' : 'amber'}>
              {saved?.resolvedSource === 'inherited'
                ? `已复用：${saved.resolvedLabel || 'OpenAI 兼容接口'}`
                : saved?.resolvedSource === 'custom'
                  ? '已配置独立接口'
                  : '尚未配置可用 OpenAI 兼容接口'}
            </Chip>
          </div>
          <div className="settings-grid">
            <label className="field">
              <span>协议</span>
              <select value={draft.protocol} onChange={e => patch({ protocol: e.target.value as Draft['protocol'] })}>
                <option value="auto">自动识别</option>
                <option value="openai-speech">OpenAI /audio/speech</option>
                <option value="mimo-tts">小米 MiMo TTS</option>
              </select>
            </label>
            <label className="field">
              <span>输出格式</span>
              <select value={draft.format} onChange={e => patch({ format: e.target.value as Draft['format'] })}>
                <option value="mp3">MP3</option>
                <option value="wav">WAV</option>
                <option value="opus">Opus</option>
              </select>
            </label>
          </div>
          <div className="settings-presets" role="group" aria-label="云端语音快捷预设">
            <span className="field-help">快捷预设：</span>
            <Chip onClick={() => patch({ protocol: 'openai-speech', model: 'gpt-4o-mini-tts', voice: 'alloy', format: 'mp3' })}>
              OpenAI 预设
            </Chip>
            <Chip
              onClick={() =>
                patch({
                  protocol: 'mimo-tts',
                  ...(draft.mode === 'custom' ? { baseUrl: 'https://api.xiaomimimo.com/v1' } : {}),
                  model: 'mimo-v2.5-tts',
                  voice: '冰糖',
                  format: 'wav',
                })
              }
            >
              小米 MiMo 预设
            </Chip>
          </div>
          {draft.mode === 'custom' && (
            <>
              <label className="field">
                <span>独立 TTS 接口地址</span>
                <input
                  type="url"
                  required={draft.enabled}
                  value={draft.baseUrl}
                  placeholder="https://api.openai.com/v1"
                  onChange={e => patch({ baseUrl: e.target.value })}
                />
              </label>
              <label className="field">
                <span>API 密钥</span>
                <div className="settings-secret-row">
                  <input
                    type="password"
                    autoComplete="new-password"
                    value={apiKey}
                    disabled={clearApiKey}
                    placeholder={saved?.hasApiKey ? '已安全保存 · 输入新密钥可替换' : '粘贴 API 密钥'}
                    onChange={e => {
                      setApiKey(e.target.value);
                      setClearApiKey(false);
                    }}
                  />
                  {saved?.hasApiKey && (
                    <Button
                      variant="text"
                      size="sm"
                      onClick={() => {
                        setClearApiKey(v => !v);
                        setApiKey('');
                      }}
                    >
                      {clearApiKey ? '保留已有密钥' : '清除密钥'}
                    </Button>
                  )}
                </div>
              </label>
            </>
          )}
          <div className="settings-grid">
            <label className="field">
              <span>语音模型</span>
              <input value={draft.model} placeholder="gpt-4o-mini-tts" onChange={e => patch({ model: e.target.value })} />
            </label>
            <label className="field">
              <span>音色</span>
              <input value={draft.voice} placeholder="alloy" onChange={e => patch({ voice: e.target.value })} />
            </label>
          </div>
          <p className="field-help">
            {mimo
              ? 'MiMo 模型可用 mimo-v2.5-tts；音色：mimo_default / 冰糖 / 茉莉 / 苏打 / 白桦 / Mia / Chloe。'
              : '支持 tts-1 / CosyVoice 等 OpenAI /v1/audio/speech 兼容模型；音色：alloy / coral / nova / sage 或自定义。'}
          </p>
          <label className="field">
            <span>语速（0.5–2.0）</span>
            <input
              type="number"
              min={0.5}
              max={2}
              step={0.05}
              value={draft.speed}
              onChange={e => {
                const speed = Number(e.target.value);
                if (Number.isFinite(speed)) patch({ speed: Math.max(0.5, Math.min(2, speed)) });
              }}
            />
          </label>
          <label className="field">
            <span>发音风格提示（选填）</span>
            <input
              maxLength={1000}
              value={draft.instructions}
              placeholder="温和沉稳、吐字清晰的中文伴读风格"
              onChange={e => patch({ instructions: e.target.value })}
            />
          </label>
          <div className="settings-card-actions">
            <Button variant="filled" size="sm" disabled={busy} onClick={() => void save()}>
              保存语音设置
            </Button>
            <Button variant="tonal" size="sm" disabled={busy} onClick={() => void preview()}>
              试听一句
            </Button>
          </div>
          {status && (
            <p role={failed ? 'alert' : 'status'} className={failed ? 'error-text' : 'field-help'}>
              {status}
            </p>
          )}
        </div>
      </div>
    </section>
  );
}
