import { useState, type FormEvent } from 'react';
import { createAuthSession, formatLearnerError } from '../api';
import { Mark } from '../icons';

export interface AuthGateProps {
  readonly hint?: string | undefined;
  readonly onUnlocked: () => void;
}

export function AuthGate({ hint, onUnlocked }: AuthGateProps) {
  const [token, setToken] = useState('');
  const [revealed, setRevealed] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    const trimmed = token.trim();
    if (!trimmed) {
      setError('请输入主设备配置的配对令牌。');
      return;
    }
    setSubmitting(true);
    setError('');
    try {
      await createAuthSession(trimmed);
      setToken('');
      onUnlocked();
    } catch (err) {
      setError(formatLearnerError(err, '配对令牌不正确，请核对后重试。'));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="m3-scrim auth-gate" data-open="true" role="dialog" aria-modal="true"
      aria-labelledby="auth-gate-title" style={{ zIndex: 1400, display: 'grid', placeItems: 'center', padding: 16 }}>
      <form className="m3-card" data-tone="lowest" data-pad="comfortable"
        style={{ width: 'min(440px, 100%)', display: 'grid', gap: 14 }} onSubmit={e => void handleSubmit(e)}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <Mark />
          <h2 id="auth-gate-title" style={{ margin: 0, fontSize: 20, fontWeight: 680 }}>设备配对登录</h2>
        </div>
        <p className="field-help" style={{ margin: 0 }}>
          {hint || '这台 Mangekyō 开启了访问令牌保护。输入主设备配置的配对令牌即可安全解锁。'}
        </p>
        <label className="field" style={{ marginTop: 4 }}>
          <span>配对令牌</span>
          <input
            type={revealed ? 'text' : 'password'} value={token} onChange={e => setToken(e.target.value)}
            placeholder="输入 MANGEKYO_ACCESS_TOKEN" autoComplete="current-password" autoFocus disabled={submitting}
          />
        </label>
        {error && <p className="error-text" role="alert" style={{ margin: 0 }}>{error}</p>}
        <div className="dialog-actions" style={{ marginTop: 4, justifyContent: 'space-between' }}>
          <button type="button" className="text-button" onClick={() => setRevealed(v => !v)} disabled={submitting}>
            {revealed ? '隐藏令牌' : '显示令牌'}
          </button>
          <button type="submit" className="primary-button" disabled={submitting || !token.trim()}>
            {submitting ? '正在配对…' : '配对并解锁'}
          </button>
        </div>
      </form>
    </div>
  );
}
