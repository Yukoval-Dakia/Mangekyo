import { useEffect, useState, type FormEvent } from 'react';
import { api, ApiError } from '../api';
import { Banner, Button, SurfaceCard } from '../ui';

/** Legacy `tone` / `strictness` / `hintPacing` stay readable but are never shown or edited here (MAN-146). */
type CompanionPersona = {
  addressAs: string;
  tone?: string;
  strictness?: string;
  hintPacing?: string;
  note?: string;
  temporaryFullSupportUntil?: string;
};
type PersonaResponse = { persona: CompanionPersona; temporaryFullSupportActive?: boolean };
const AUTONOMY_BASELINE_LABEL = '同伴近期按你最近的独立作答，自然拿捏提示分寸';

function isLegacyStyle(p: CompanionPersona): boolean {
  return p.tone !== undefined || p.strictness !== undefined || p.hintPacing !== undefined;
}

/** One natural-Chinese read-only glimpse of the footing the companion has been learning; never exposes prompt syntax. */
export function personaSummaryText(persona: Pick<CompanionPersona, 'addressAs' | 'tone' | 'strictness' | 'hintPacing'>): string {
  const addressAs = persona.addressAs.trim() || '你';
  if (!isLegacyStyle(persona)) return `同伴称呼你为「${addressAs}」，提示的分寸随你近期的独立作答自然调节，不用手动设置。`;
  return `同伴称呼你为「${addressAs}」。你之前手动选过语气、严格度与提示节奏，现在同伴已改为自己拿捏分寸。`;
}

export function CompanionPersonaCard() {
  const [persona, setPersona] = useState<CompanionPersona>({ addressAs: '你' });
  const [status, setStatus] = useState({ loading: true, saving: false, saved: '', error: '' });
  const [fullSupport, setFullSupport] = useState(false);
  const [supportBusy, setSupportBusy] = useState(false);
  const legacyStyle = isLegacyStyle(persona);

  useEffect(() => {
    const controller = new AbortController();
    api<PersonaResponse>('/me/persona', { signal: controller.signal, cache: 'no-store' })
      .then(res => {
        if (controller.signal.aborted) return;
        setPersona({ ...res.persona, note: res.persona.note ?? '' });
        setFullSupport(res.temporaryFullSupportActive === true);
      })
      .catch(() => {})
      .finally(() => { if (!controller.signal.aborted) setStatus(s => ({ ...s, loading: false })); });
    return () => controller.abort();
  }, []);

  async function persist(body: Record<string, unknown>, onSaved: (res: PersonaResponse) => void) {
    const res = await api<PersonaResponse>('/me/persona', { method: 'PUT', body });
    setPersona({ ...res.persona, note: res.persona.note ?? '' });
    setFullSupport(res.temporaryFullSupportActive === true);
    onSaved(res);
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    setStatus(s => ({ ...s, saving: true, error: '', saved: '' }));
    try {
      await persist({ addressAs: persona.addressAs.trim() || '你' }, () =>
        setStatus({ loading: false, saving: false, saved: '称呼已保存，同伴、课堂与活教材即时生效。', error: '' }),
      );
    } catch (err) {
      setStatus(s => ({ ...s, saving: false, error: err instanceof ApiError ? err.message : '暂时无法保存称呼。' }));
    }
  }

  async function restoreNaturalBaseline() {
    if (supportBusy) return;
    setSupportBusy(true);
    setStatus(s => ({ ...s, error: '', saved: '' }));
    try {
      await persist({ addressAs: persona.addressAs.trim() || '你', ...(persona.note?.trim() ? { note: persona.note.trim() } : {}) }, () =>
        setStatus({ loading: false, saving: false, saved: '已恢复自然基线：同伴按你近期的独立作答自己拿捏分寸。', error: '' }),
      );
    } catch (err) {
      setStatus(s => ({ ...s, error: err instanceof ApiError ? err.message : '暂时无法恢复自然基线。' }));
    } finally { setSupportBusy(false); }
  }

  async function toggleFullSupport() {
    if (supportBusy || status.loading) return;
    setSupportBusy(true);
    setStatus(s => ({ ...s, error: '', saved: '' }));
    try {
      await persist({ temporaryFullSupport: !fullSupport }, res =>
        setStatus({ loading: false, saving: false, saved: res.temporaryFullSupportActive ? '好，今天多托你一点。24 小时后自动回到平常节奏。' : '已回到平常节奏。', error: '' }),
      );
    } catch (err) {
      setStatus(s => ({ ...s, error: err instanceof ApiError ? err.message : '暂时无法切换，请稍后再试。' }));
    } finally { setSupportBusy(false); }
  }

  const disabled = status.loading || status.saving;
  return (
    <SurfaceCard as="section" className="me-v2-card" aria-labelledby="persona-card-title">
      <div className="me-v2-card-head">
        <div>
          <h2 id="persona-card-title">同伴怎么陪你</h2>
          <p className="me-v2-card-sub">同伴的分寸由它自己随你近期的独立作答习得，不需要你调参数。</p>
        </div>
      </div>
      {status.error && <Banner tone="danger">{status.error}</Banner>}
      {status.saved && <Banner tone="sage">{status.saved}</Banner>}
      <form className="me-v2-persona-form" onSubmit={save}>
        <label className="field">
          <span>希望怎么称呼你（可选）</span>
          <input value={persona.addressAs} maxLength={24} disabled={disabled} placeholder="例如：你 / 小林" onChange={e => setPersona(p => ({ ...p, addressAs: e.currentTarget.value }))} />
        </label>
        <div className="me-v2-card-head">
          <p className="me-v2-foot">{personaSummaryText(persona)}</p>
          <Button type="submit" variant="filled" size="sm" disabled={disabled}>{status.saving ? '保存中…' : '保存称呼'}</Button>
        </div>
      </form>
      <div className="me-v2-card-head" aria-label="同伴分寸">
        <p className="me-v2-foot">{AUTONOMY_BASELINE_LABEL}{fullSupport ? '；今天临时切到完整帮助，24 小时内自动回弹。' : '。'}</p>
        {legacyStyle && (
          <Button type="button" variant="text" size="sm" disabled={supportBusy} onClick={() => void restoreNaturalBaseline()}>
            不对？恢复自然基线
          </Button>
        )}
      </div>
      <div className="me-v2-card-head" aria-label="临时完整帮助">
        <p className="me-v2-foot">{fullSupport ? '今天先多托我一点，明天这个时候自动回到平常节奏。' : '累了或状态不好时，可临时让同伴多托你一点。'}</p>
        <Button type="button" variant={fullSupport ? 'filled' : 'tonal'} size="sm" loading={supportBusy} onClick={() => void toggleFullSupport()}>
          {fullSupport ? '回到平常节奏' : '今天累了，多托我一点'}
        </Button>
      </div>
    </SurfaceCard>
  );
}
