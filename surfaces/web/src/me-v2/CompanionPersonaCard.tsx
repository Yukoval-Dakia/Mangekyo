import { useEffect, useState } from 'react';
import { api, ApiError } from '../api';
import { citeToCompanionDrawer } from '../shell/AppShell';
import { openDeskLens, setPendingCompanionDraft } from '../shell/desk-lens-events';
import { Banner, Button, Chip, Disclosure, SurfaceCard } from '../ui';

type PersonaTone = 'warm' | 'direct' | 'calm' | 'playful';
type PersonaStrictness = 'gentle' | 'balanced' | 'rigorous';
type PersonaHintPacing = 'socratic' | 'gradual' | 'direct';
type Persona = {
  addressAs: string;
  tone?: PersonaTone;
  strictness?: PersonaStrictness;
  hintPacing?: PersonaHintPacing;
  note?: string;
  temporaryFullSupportUntil?: string;
};
type PersonaResponse = { persona: Persona };
type AutonomyResponse = { decision?: { readiness?: string } };
type PersonaSaveBody =
  | { updateAddress: string }
  | { temporaryFullSupport: boolean }
  | { restoreBaseline: true }
  | { persona: Omit<Persona, 'temporaryFullSupportUntil'> };

type StylePreset = {
  readonly id: string;
  readonly label: string;
  readonly summary: string;
  readonly tone: PersonaTone;
  readonly strictness: PersonaStrictness;
  readonly hintPacing: PersonaHintPacing;
  readonly defaultNote?: string;
};

const STYLE_PRESETS: readonly StylePreset[] = [
  {
    id: 'direct',
    label: '直截了当少废话',
    summary: '直给抓重点，少铺垫，直接指明关键一步',
    tone: 'direct',
    strictness: 'rigorous',
    hintPacing: 'direct',
  },
  {
    id: 'socratic',
    label: '苏格拉底追问引导',
    summary: '用轻追问帮你自己想通，不抢答',
    tone: 'calm',
    strictness: 'balanced',
    hintPacing: 'socratic',
  },
  {
    id: 'intuition',
    label: '先给生活直觉再推导',
    summary: '先讲清直观例子，再一步步展开推导',
    tone: 'calm',
    strictness: 'balanced',
    hintPacing: 'gradual',
    defaultNote: '先给生活直觉再推导',
  },
  {
    id: 'gentle',
    label: '温柔鼓励不催促',
    summary: '语气温和有耐心，放慢节奏不给压迫感',
    tone: 'warm',
    strictness: 'gentle',
    hintPacing: 'gradual',
  },
];

const PRESET_DEFAULT_NOTES = new Set(
  STYLE_PRESETS.map(p => p.defaultNote).filter((v): v is string => Boolean(v)),
);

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
  const [note, setNote] = useState('');
  const [readiness, setReadiness] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    const options = { signal: controller.signal, cache: 'no-store' as const };
    void api<PersonaResponse>('/me/persona', options).then(res => {
      if (controller.signal.aborted) return;
      setPersona(res.persona);
      setAddress(res.persona.addressAs);
      setNote(res.persona.note ?? '');
    }).catch(() => { if (!controller.signal.aborted) setError('暂时无法读取称呼和陪伴设置。'); });
    return () => controller.abort();
  }, []);

  const until = persona?.temporaryFullSupportUntil;
  useEffect(() => {
    if (until) return;
    const controller = new AbortController();
    const zone = encodeURIComponent(Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
    void api<AutonomyResponse>(`/learner/autonomy-readiness?timeZone=${zone}`, {
      signal: controller.signal, cache: 'no-store',
    }).then(res => {
      if (!controller.signal.aborted) setReadiness(res.decision?.readiness);
    }).catch(() => {});
    return () => controller.abort();
  }, [until]);

  useEffect(() => {
    if (!until) return;
    const timer = setTimeout(() => {
      setPersona(prev => {
        if (prev?.temporaryFullSupportUntil !== until) return prev;
        const { temporaryFullSupportUntil: _expired, ...rest } = prev;
        return rest;
      });
    }, Math.max(0, Date.parse(until) - Date.now()));
    return () => clearTimeout(timer);
  }, [until]);

  async function save(body: PersonaSaveBody, savedNotice?: string) {
    if (!persona || saving) return;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const result = await api<PersonaResponse>('/me/persona', { method: 'PUT', body });
      setPersona(result.persona);
      setAddress(result.persona.addressAs);
      setNote(result.persona.note ?? '');
      if (savedNotice) setNotice(savedNotice);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '暂时无法保存，请稍后重试。');
    } finally {
      setSaving(false);
    }
  }

  function applyPreset(preset: StylePreset) {
    if (!persona || saving) return;
    const currentNote = (persona.note ?? '').trim();
    const nextNote = preset.defaultNote
      ?? (PRESET_DEFAULT_NOTES.has(currentNote) ? '' : currentNote);
    void save({
      persona: {
        addressAs: persona.addressAs,
        tone: preset.tone,
        strictness: preset.strictness,
        hintPacing: preset.hintPacing,
        ...(nextNote ? { note: nextNote } : {}),
      },
    }, `已切换为「${preset.label}」`);
  }

  function saveCustomDetails() {
    if (!persona || saving) return;
    const cleanAddress = address.trim() || '你';
    const cleanNote = note.trim();
    void save({
      persona: {
        addressAs: cleanAddress,
        ...(persona.tone ? { tone: persona.tone } : {}),
        ...(persona.strictness ? { strictness: persona.strictness } : {}),
        ...(persona.hintPacing ? { hintPacing: persona.hintPacing } : {}),
        ...(cleanNote ? { note: cleanNote } : {}),
      },
    }, '已保存个性要求');
  }

  const disabled = !persona || saving;
  const active = Boolean(until && Date.parse(until) > Date.now());
  const activePreset = STYLE_PRESETS.find(
    p => persona?.tone === p.tone
      && persona?.strictness === p.strictness
      && persona?.hintPacing === p.hintPacing,
  );
  const customDirty = address !== (persona?.addressAs ?? '') || note !== (persona?.note ?? '');

  function handoffPersonaToCopilot() {
    const title = '调整同伴表达风格';
    const topic = '同伴表达风格';
    const summaryParts = [
      activePreset ? `当前预设：${activePreset.label}` : '当前为自然基线',
      persona?.addressAs ? `称呼：${persona.addressAs}` : '',
      persona?.note ? `个性要求：${persona.note}` : '',
    ].filter(Boolean);
    const draftBody = '我想调整一下你平时讲题和提醒我的风格，比如语气、追问方式或直觉铺垫，请帮我确认后应用。';
    setPendingCompanionDraft({ title, topic, draft: draftBody });
    citeToCompanionDrawer({ title, topic, text: summaryParts.join(' · ') });
    openDeskLens('companion');
  }

  return (
    <SurfaceCard as="section" className="me-v2-card me-v2-persona-form" aria-labelledby="persona-card-title">
      <div className="me-v2-card-head">
        <div>
          <h2 id="persona-card-title">同伴表达风格</h2>
          <p className="me-v2-card-sub">点一个预设立刻生效，或直接和 Copilot 聊出最顺手的讲法。</p>
        </div>
        <Button type="button" size="sm" variant="tonal" disabled={!persona} onClick={handoffPersonaToCopilot}>
          和 Copilot 聊着调风格
        </Button>
      </div>
      {error && <Banner tone="danger">{error}</Banner>}
      <div className="me-v2-persona-chips" role="group" aria-label="同伴风格预设">
        {STYLE_PRESETS.map(preset => (
          <Chip
            key={preset.id}
            selected={activePreset?.id === preset.id}
            onClick={() => applyPreset(preset)}
          >
            {preset.label}
          </Chip>
        ))}
      </div>
      {notice && <p className="me-v2-foot" role="status">{notice}</p>}
      <div className="me-v2-card-head">
        <p className="me-v2-foot">
          {active ? '今天我会多示范一步，卡住时先不追问。'
            : activePreset ? activePreset.summary : personaSummaryText(readiness)}
        </p>
        <Button type="button" size="sm" variant="text" disabled={disabled}
          onClick={() => void save({ restoreBaseline: true }, '已恢复自然基线')}>
          不对？恢复自然基线
        </Button>
      </div>
      <div className="me-v2-card-head">
        <Button type="button" variant={active ? 'filled' : 'tonal'} size="sm" disabled={disabled}
          aria-pressed={active} onClick={() => void save({ temporaryFullSupport: !active })}>
          今天累了，多托我一点
        </Button>
        <span className="me-v2-foot">{active ? '已开启，随时可关闭' : '开启后 24 小时自动恢复'}</span>
      </div>
      <Disclosure variant="inline" summary="补充个性要求">
        <div className="me-v2-persona-custom">
          <label className="field">
            <span>希望怎么称呼你（可选）</span>
            <input
              value={address}
              maxLength={24}
              disabled={disabled}
              placeholder="你"
              onChange={e => setAddress(e.target.value)}
            />
          </label>
          <label className="field">
            <span>补充个性要求（可选，仅调表达不改防剧透红线）</span>
            <textarea
              value={note}
              maxLength={120}
              rows={3}
              disabled={disabled}
              placeholder="例如：遇到物理题先画受力直觉，别急着列方程"
              onChange={e => setNote(e.target.value)}
            />
          </label>
          <div className="me-v2-goal-actions">
            <Button
              type="button"
              size="sm"
              variant="filled"
              disabled={disabled || !customDirty}
              onClick={saveCustomDetails}
            >
              保存个性要求
            </Button>
          </div>
        </div>
      </Disclosure>
    </SurfaceCard>
  );
}
