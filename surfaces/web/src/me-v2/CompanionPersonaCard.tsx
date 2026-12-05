import { useEffect, useState } from 'react';
import { api, ApiError } from '../api';
import { Banner, Button, Chip, SurfaceCard } from '../ui';

type PersonaTone = 'warm' | 'direct' | 'calm' | 'playful';
type PersonaStrictness = 'gentle' | 'balanced' | 'rigorous';
type PersonaHintPacing = 'socratic' | 'gradual' | 'direct';

type CompanionPersona = {
  addressAs: string;
  tone: PersonaTone;
  strictness: PersonaStrictness;
  hintPacing: PersonaHintPacing;
  note?: string;
};

type PersonaResponse = {
  persona: CompanionPersona;
  revision: number;
  promptPreview: string;
  redlineNote?: string;
};

const TONE_OPTIONS: { value: PersonaTone; label: string }[] = [
  { value: 'warm', label: '温暖平等' },
  { value: 'direct', label: '直截了当' },
  { value: 'calm', label: '沉稳克制' },
  { value: 'playful', label: '轻松风趣' },
];
const STRICTNESS_OPTIONS: { value: PersonaStrictness; label: string }[] = [
  { value: 'gentle', label: '温和鼓励' },
  { value: 'balanced', label: '平衡客观' },
  { value: 'rigorous', label: '严谨较真' },
];
const PACING_OPTIONS: { value: PersonaHintPacing; label: string }[] = [
  { value: 'socratic', label: '追问引导' },
  { value: 'gradual', label: '阶梯渐进' },
  { value: 'direct', label: '精炼直给' },
];

export function CompanionPersonaCard() {
  const [persona, setPersona] = useState<CompanionPersona>({
    addressAs: '你', tone: 'warm', strictness: 'balanced', hintPacing: 'gradual', note: '',
  });
  const [preview, setPreview] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    api<PersonaResponse>('/me/persona', { signal: controller.signal, cache: 'no-store' })
      .then(res => {
        if (controller.signal.aborted) return;
        setPersona({ ...res.persona, note: res.persona.note ?? '' });
        setPreview(res.promptPreview);
      })
      .catch(() => {})
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, []);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError('');
    setSavedNotice('');
    try {
      const payload: Record<string, string> = {
        addressAs: persona.addressAs.trim() || '你',
        tone: persona.tone,
        strictness: persona.strictness,
        hintPacing: persona.hintPacing,
      };
      if (persona.note?.trim()) payload.note = persona.note.trim();
      const res = await api<PersonaResponse>('/me/persona', {
        method: 'PUT',
        body: payload,
      });
      setPersona({ ...res.persona, note: res.persona.note ?? '' });
      setPreview(res.promptPreview);
      setSavedNotice('同伴表达风格已保存，即时生效于同伴、课堂与活教材。');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '暂时无法保存同伴表达风格。');
    } finally {
      setSaving(false);
    }
  }

  return (
    <SurfaceCard as="section" className="me-v2-card" aria-labelledby="persona-card-title">
      <div className="me-v2-card-head">
        <div>
          <h2 id="persona-card-title">同伴表达风格</h2>
          <p className="me-v2-card-sub">自定义称呼、语气、严格度与提示节奏。仅调表达，不改防剧透与安全红线。</p>
        </div>
        <Chip tone="neutral">B1 表达层 · 安全红线锁定</Chip>
      </div>
      {error && <Banner tone="danger">{error}</Banner>}
      {savedNotice && <Banner tone="sage">{savedNotice}</Banner>}
      <form className="me-v2-persona-form" onSubmit={save}>
        <div className="me-v2-persona-grid">
          <label className="field">
            <span>称呼</span>
            <input
              value={persona.addressAs}
              maxLength={24}
              disabled={loading || saving}
              placeholder="例如：你 / 小林"
              onChange={e => setPersona(p => ({ ...p, addressAs: e.currentTarget.value }))}
            />
          </label>
          <label className="field">
            <span>语气</span>
            <select
              value={persona.tone}
              disabled={loading || saving}
              onChange={e => setPersona(p => ({ ...p, tone: e.currentTarget.value as PersonaTone }))}
            >
              {TONE_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          </label>
          <label className="field">
            <span>严格度</span>
            <select
              value={persona.strictness}
              disabled={loading || saving}
              onChange={e => setPersona(p => ({ ...p, strictness: e.currentTarget.value as PersonaStrictness }))}
            >
              {STRICTNESS_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          </label>
          <label className="field">
            <span>提示节奏</span>
            <select
              value={persona.hintPacing}
              disabled={loading || saving}
              onChange={e => setPersona(p => ({ ...p, hintPacing: e.currentTarget.value as PersonaHintPacing }))}
            >
              {PACING_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          </label>
        </div>
        <label className="field">
          <span>一句补充（可选）</span>
          <input
            value={persona.note ?? ''}
            maxLength={90}
            disabled={loading || saving}
            placeholder="例如：先用生活类比开场，少用感叹号"
            onChange={e => setPersona(p => ({ ...p, note: e.currentTarget.value }))}
          />
        </label>
        <div className="me-v2-card-head">
          <p className="me-v2-foot">{preview || '保存后将在 B1 表达区块注入当前风格，绝不绕过防剧透与安全边界。'}</p>
          <Button type="submit" variant="filled" size="sm" disabled={loading || saving}>
            {saving ? '保存中…' : '保存风格'}
          </Button>
        </div>
      </form>
    </SurfaceCard>
  );
}
