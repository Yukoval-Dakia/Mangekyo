import { useEffect, useState } from 'react';
import { type Turn } from '../api';
import { changeStandingDirective, postDirective } from '../standing-directives';
import { Banner, Button } from '../ui';

export function StandingDirectiveCard({ draft, sessionId, turnId }: {
  draft: NonNullable<Turn['standingDirectiveDraft']>; sessionId: string; turnId: string;
}) {
  const [closed, setClosed] = useState(false);
  const [busy, setBusy] = useState(false);
  const { draftId, expiresAtMs } = draft;
  useEffect(() => {
    const timer = setTimeout(() => setClosed(true), Math.max(0, expiresAtMs - Date.now()));
    return () => clearTimeout(timer);
  }, [expiresAtMs]);
  if (closed || !(expiresAtMs > Date.now())) return null;
  const ref = { sessionId, turnId, draftId };
  const confirm = async () => {
    if (busy || Date.now() >= expiresAtMs) return;
    setBusy(true);
    const result = await changeStandingDirective({ ...ref, action: 'create' }, '长期嘱托已生效。');
    if (result.ok) setClosed(true);
    setBusy(false);
  };
  const dismiss = () => {
    setClosed(true);
    void postDirective({ ...ref, action: 'dismiss' }).catch(() => {});
  };
  return (
    <Banner tone="amber" className="standing-directive-card">
      <div><strong>长期嘱托草案</strong>　{draft.text}</div>
      <div className="standing-directive-actions">
        <Button type="button" size="sm" variant="tonal" disabled={busy} onClick={confirm}>生效这条嘱托</Button>
        <Button type="button" size="sm" variant="text" disabled={busy} onClick={dismiss}>只当这轮聊聊</Button>
      </div>
    </Banner>
  );
}
