import { useEffect, useState } from 'react';
import { api, ApiError } from '../api';
import { Banner, Button, SurfaceCard } from '../ui';

type Persona = { addressAs: string; temporaryFullSupportUntil?: string };
type PersonaResponse = { persona: Persona };
type AutonomyResponse = { decision?: { readiness?: string } };

export function personaSummaryText(readiness?: string) {
  switch (readiness) {
    case 'solo_ready': return '最近你常能独立解题，我会先留些时间让你自己核对。';
    case 'craft_first': return '最近你有了自己的解题办法，我会先提醒你试试熟悉的那一招。';
    case 'guided_fade': return '最近你能独立走完几步，我会少提示一点，等你需要再接上。';
    case 'full_support': return '我会陪你把第一步拆小，卡住时先换个直观的例子。';
    default: return '我会跟着你的节奏走，你在写时就安静等着。';
  }
}

export function CompanionPersonaCard() {
  const [persona, setPersona] = useState<Persona>();
  const [address, setAddress] = useState('');
  const [readiness, setReadiness] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    const options = { signal: controller.signal, cache: 'no-store' as const };
    void api<PersonaResponse>('/me/persona', options).then(res => {
      if (controller.signal.aborted) return;
      setPersona(res.persona);
      setAddress(res.persona.addressAs);
    }).catch(() => { if (!controller.signal.aborted) setError('暂时无法读取称呼和陪伴设置。'); });
    return () => controller.abort();
  }, []);

  const until = persona?.temporaryFullSupportUntil;
  useEffect(() => {
    if (until) return;
    const controller = new AbortController();
    const zone = encodeURIComponent(Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
    void api<AutonomyResponse>(`/learner/autonomy-readiness?timeZone=${zone}`, { signal: controller.signal, cache: 'no-store' }).then(res => {
      if (!controller.signal.aborted) setReadiness(res.decision?.readiness);
    }).catch(() => {});
    return () => controller.abort();
  }, [until]);
  useEffect(() => {
    if (!until) return;
    const timer = setTimeout(() => {
      setPersona(prev => prev?.temporaryFullSupportUntil === until ? { addressAs: prev.addressAs } : prev);
    }, Math.max(0, Date.parse(until) - Date.now()));
    return () => clearTimeout(timer);
  }, [until]);

  async function save(body: { updateAddress: string } | { temporaryFullSupport: boolean } | { restoreBaseline: true }) {
    if (!persona || saving) return;
    setSaving(true);
    setError('');
    try {
      const result = await api<PersonaResponse>('/me/persona', { method: 'PUT', body });
      setPersona(result.persona);
      if ('updateAddress' in body) setAddress(result.persona.addressAs);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '暂时无法保存，请稍后重试。');
    } finally {
      setSaving(false);
    }
  }

  const disabled = !persona || saving;
  const active = Boolean(until && Date.parse(until) > Date.now());
  return (
    <SurfaceCard as="section" className="me-v2-card me-v2-persona-form" aria-labelledby="persona-card-title">
      <h2 id="persona-card-title">同伴表达风格</h2>
      {error && <Banner tone="danger">{error}</Banner>}
      <div className="me-v2-card-head">
        <label className="field">
          <span>希望怎么称呼你（可选）</span>
          <input value={address} maxLength={24} disabled={disabled} placeholder="你" onChange={e => setAddress(e.target.value)} />
        </label>
        <Button type="button" size="sm" variant="tonal" disabled={disabled || address === persona?.addressAs}
          onClick={() => void save({ updateAddress: address.trim() })}>保存称呼</Button>
      </div>
      <div className="me-v2-card-head">
        <p className="me-v2-foot">{active ? '今天我会多示范一步，卡住时先不追问。' : personaSummaryText(readiness)}</p>
        <Button type="button" size="sm" variant="text" disabled={disabled}
          onClick={() => void save({ restoreBaseline: true })}>不对？恢复自然基线</Button>
      </div>
      <div className="me-v2-card-head">
        <Button type="button" variant={active ? 'filled' : 'tonal'} size="sm" disabled={disabled} aria-pressed={active}
          onClick={() => void save({ temporaryFullSupport: !active })}>今天累了，多托我一点</Button>
        <span className="me-v2-foot">{active ? '已开启，随时可关闭' : '开启后 24 小时自动恢复'}</span>
      </div>
    </SurfaceCard>
  );
}
