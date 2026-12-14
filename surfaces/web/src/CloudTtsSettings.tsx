import { useEffect, useRef, useState } from 'react';
import { ApiError, api } from './api';
import { CloudAudioPlayer, fetchTtsSettings, invalidateTtsSettingsCache, type TtsSettingsPublic } from './shared/cloud-tts';
import { Button, Chip, ConnectedGroup } from './ui';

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

function voiceMessage(message: string, fallback: string) {
  if (/鉴权|api key/i.test(message)) return '请检查语音服务密钥，再试一次。';
  if (/https?|协议|tts|\/audio\/speech/i.test(message)) return fallback;
  return message;
}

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
        setStatus('请检查独立语音服务的地址是否完整。');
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
      setStatus(error instanceof ApiError
        ? voiceMessage(error.message, '请核对语音服务的地址和类型，再试一次。')
        : '现在无法保存语音设置。');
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
    setStatus(result.ok
      ? (result.fromCache ? '正在播放上次保存的朗读。' : '正在播放云端朗读。')
      : voiceMessage(result.message, '暂时无法试听，请检查语音设置后再试。'));
    setBusy(false);
  }
  const mimo = draft.protocol === 'mimo-tts' || draft.model.toLowerCase().includes('mimo');
  if (loading)
    return (
      <section className="settings-section" aria-label="云端语音朗读">
        <p role="status">正在读取云端语音设置…</p>
      </section>
    );
  return (
    <section className="settings-section" aria-labelledby="cloud-tts-title">
      <div className="settings-section-heading">
        <div>
          <h3 id="cloud-tts-title">云端语音朗读</h3>
          <p className="field-help">听过的内容可以保存下来，离线时也能听。暂时无法朗读时，你可以继续看文字。</p>
        </div>
      </div>
      <label className="settings-toggle settings-card">
        <span>
          <strong>开启云端朗读</strong>
          <small>{saved?.available ? '语音服务已就绪' : '尚未配置可用云端语音服务'}</small>
        </span>
        <input type="checkbox" role="switch" checked={draft.enabled} onChange={e => patch({ enabled: e.target.checked })} />
      </label>
      <div className="settings-card active">
        <div className="settings-card-body">
          <div className="field">
            <span>语音来源</span>
            <ConnectedGroup size="sm" roving ariaLabel="语音来源" value={draft.mode} onChange={mode => patch({ mode })}
              options={[
                { value: 'inherit', label: '当前模型服务（推荐）' },
                { value: 'custom', label: '独立语音服务' },
              ]} />
          </div>
          {saved?.available && <div className="settings-cap-badges">
            <Chip tone="sage">
              {saved.resolvedSource === 'inherited'
                ? `已复用：${saved.resolvedLabel || '当前模型服务'}`
                : saved.resolvedSource === 'custom'
                  ? '已配置独立语音服务'
                  : '使用系统提供的语音服务'}
            </Chip>
          </div>}
          <div className="settings-grid">
            <div className="field">
              <span>语音服务类型</span>
              <ConnectedGroup size="sm" roving ariaLabel="语音服务类型" value={draft.protocol} onChange={protocol => patch({ protocol })}
                options={[
                  { value: 'auto', label: '自动识别' },
                  { value: 'openai-speech', label: '通用语音' },
                  { value: 'mimo-tts', label: '小米 MiMo' },
                ]} />
            </div>
            <div className="field">
              <span>音频格式</span>
              <ConnectedGroup size="sm" roving ariaLabel="音频格式" value={draft.format} onChange={format => patch({ format })}
                options={[
                  { value: 'mp3', label: 'MP3' },
                  { value: 'wav', label: 'WAV' },
                  { value: 'opus', label: 'Opus' },
                ]} />
            </div>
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
                <span>独立语音服务地址</span>
                <input
                  type="url"
                  required={draft.enabled}
                  value={draft.baseUrl}
                  placeholder="粘贴服务商提供的地址"
                  onChange={e => patch({ baseUrl: e.target.value })}
                />
              </label>
              <label className="field">
                <span>语音服务密钥</span>
                <div className="settings-secret-row">
                  <input
                    type="password"
                    autoComplete="new-password"
                    value={apiKey}
                    disabled={clearApiKey}
                    placeholder={saved?.hasApiKey ? '已安全保存 · 输入新密钥可替换' : '粘贴服务商提供的密钥'}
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
              <input value={draft.model} placeholder="填写服务商提供的模型名称" onChange={e => patch({ model: e.target.value })} />
            </label>
            <label className="field">
              <span>音色</span>
              <input value={draft.voice} placeholder="填写音色名称" onChange={e => patch({ voice: e.target.value })} />
            </label>
          </div>
          <p className="field-help">
            {mimo
              ? '小米 MiMo 可以试试冰糖、茉莉、苏打或白桦。'
              : '选用预设可以自动填好语音模型和音色。也可以填写语音服务支持的其他音色。'}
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
