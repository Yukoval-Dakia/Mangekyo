import { useEffect, useState, type FormEvent } from 'react';
import { api, ApiError } from '../api';
import { Banner, Button, SurfaceCard } from '../ui';

type CompanionPersona = {
  addressAs: string;
  tone: 'warm' | 'direct' | 'calm' | 'playful';
  strictness: 'gentle' | 'balanced' | 'rigorous';
  hintPacing: 'socratic' | 'gradual' | 'direct';
  note?: string;
};
type PersonaResponse = { persona: CompanionPersona };

const SELECT_FIELDS = [
  { key: 'tone', label: '语气', options: [['warm', '温暖平等'], ['direct', '直截了当'], ['calm', '沉稳克制'], ['playful', '轻松风趣']] },
  { key: 'strictness', label: '严格度', options: [['gentle', '温和鼓励'], ['balanced', '平衡客观'], ['rigorous', '严谨较真']] },
  { key: 'hintPacing', label: '提示节奏', options: [['socratic', '追问引导'], ['gradual', '阶梯渐进'], ['direct', '精炼直给']] },
] as const;

function personaSummary(persona: CompanionPersona): string {
  const labels = SELECT_FIELDS.map(f => f.options.find(([v]) => v === persona[f.key])?.[1] ?? '');
  const parts = [`称呼「${persona.addressAs.trim() || '你'}」`, ...labels.filter(Boolean)];
  if (persona.note?.trim()) parts.push(persona.note.trim());
  return `当前风格：${parts.join(' · ')}（保存后立即生效于同伴、课堂与活教材）。`;
}

export function CompanionPersonaCard() {
  const [persona, setPersona] = useState<CompanionPersona>({
    addressAs: '你', tone: 'warm', strictness: 'balanced', hintPacing: 'gradual', note: '',
  });
  const [status, setStatus] = useState({ loading: true, saving: false, saved: '', error: '' });

  useEffect(() => {
    const controller = new AbortController();
    api<PersonaResponse>('/me/persona', { signal: controller.signal, cache: 'no-store' })
      .then(res => {
        if (controller.signal.aborted) return;
        setPersona({ ...res.persona, note: res.persona.note ?? '' });
      })
      .catch(() => {})
      .finally(() => { if (!controller.signal.aborted) setStatus(s => ({ ...s, loading: false })); });
    return () => controller.abort();
  }, []);

  async function save(e: FormEvent) {
    e.preventDefault();
    setStatus(s => ({ ...s, saving: true, error: '', saved: '' }));
    try {
      const res = await api<PersonaResponse>('/me/persona', {
        method: 'PUT',
        body: {
          addressAs: persona.addressAs.trim() || '你',
          tone: persona.tone,
          strictness: persona.strictness,
          hintPacing: persona.hintPacing,
          ...(persona.note?.trim() ? { note: persona.note.trim() } : {}),
        },
      });
      setPersona({ ...res.persona, note: res.persona.note ?? '' });
      setStatus({ loading: false, saving: false, saved: '同伴表达风格已保存，即时生效于同伴、课堂与活教材。', error: '' });
    } catch (err) {
      setStatus(s => ({ ...s, saving: false, error: err instanceof ApiError ? err.message : '暂时无法保存同伴表达风格。' }));
    }
  }

  const disabled = status.loading || status.saving;
  return (
    <SurfaceCard as="section" className="me-v2-card" aria-labelledby="persona-card-title">
      <div className="me-v2-card-head">
        <div>
          <h2 id="persona-card-title">同伴表达风格</h2>
          <p className="me-v2-card-sub">自定义称呼、语气、严格度与提示节奏，只调整表达方式，不改变引导原则。</p>
        </div>
      </div>
      {status.error && <Banner tone="danger">{status.error}</Banner>}
      {status.saved && <Banner tone="sage">{status.saved}</Banner>}
      <form className="me-v2-persona-form" onSubmit={save}>
        <div className="me-v2-persona-grid">
          <label className="field">
            <span>称呼</span>
            <input value={persona.addressAs} maxLength={24} disabled={disabled} placeholder="例如：你 / 小林" onChange={e => setPersona(p => ({ ...p, addressAs: e.currentTarget.value }))} />
          </label>
          {SELECT_FIELDS.map(field => (
            <label key={field.key} className="field">
              <span>{field.label}</span>
              <select value={persona[field.key]} disabled={disabled} onChange={e => setPersona(p => ({ ...p, [field.key]: e.currentTarget.value }))}>
                {field.options.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
              </select>
            </label>
          ))}
        </div>
        <label className="field">
          <span>一句补充（可选）</span>
          <input value={persona.note ?? ''} maxLength={90} disabled={disabled} placeholder="例如：先用生活类比开场，少用感叹号" onChange={e => setPersona(p => ({ ...p, note: e.currentTarget.value }))} />
        </label>
        <div className="me-v2-card-head">
          <p className="me-v2-foot">{personaSummary(persona)}</p>
          <Button type="submit" variant="filled" size="sm" disabled={disabled}>{status.saving ? '保存中…' : '保存风格'}</Button>
        </div>
      </form>
    </SurfaceCard>
  );
}
