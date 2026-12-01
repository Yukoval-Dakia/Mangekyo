import { useState } from 'react';
import { activateUpdate, type UpdatesResponse } from './update-signal';

const dismissedKey = 'mangekyo:update-ready-dismissed';

/** Single line, 44px, dismissible; shown only when this tab's boot release differs from the served one. */
export function UpdateReadyBar({ stale, data }: { stale: boolean; data?: UpdatesResponse | undefined }) {
  const [hidden, setHidden] = useState(false);
  if (!stale) return null;
  const release = data?.current.releaseId ?? 'unknown';
  if (hidden || localStorage.getItem(dismissedKey) === release) return null;
  const dismiss = () => { localStorage.setItem(dismissedKey, release); setHidden(true); };
  return <div className="update-ready-bar" role="status">
    <span>{data ? `本机已切换到 v${data.current.version}，刷新后启用。` : '本机已切换到另一个版本，刷新后启用。'}</span>
    <button type="button" className="text-button" onClick={() => void activateUpdate()}>立即刷新启用新版</button>
    <button type="button" className="text-button" onClick={dismiss}>稍后我自己刷新</button>
  </div>;
}
