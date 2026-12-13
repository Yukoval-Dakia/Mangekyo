import { useEffect, useState } from 'react';
import { api, requestId } from '../api';
import { RESEARCH_SETTINGS_CHANGED_EVENT } from '../research';
import { handleInternalLinkClick, safeInternalHref } from '../shared/safe-navigation';
import { Button, Disclosure, SurfaceCard, useLiveResource } from '../ui';

import './overnight-digest.css';

export type OvernightDigestItem = {
  readonly id: string;
  readonly title: string;
  readonly did: string;
  readonly basis: string;
  readonly href: string;
  readonly rev: number; readonly undoToken: string; readonly changedAt: string;
};
export type OvernightDigestData = {
  readonly asOf: string;
  readonly outcomes?: readonly OvernightDigestItem[];
  readonly spentUsd: number;
  readonly paused: boolean;
  readonly carePaused?: boolean;
};
type Navigate = ((href: string) => void) | undefined;
const OVERNIGHT_DISPLAY_LIMIT = 2;

export const useOvernightDigest = (enabled = true) =>
  useLiveResource<OvernightDigestData>({ path: '/research/overnight-digest', enabled, refreshOnFocus: true, watchDeletionWatermark: true });

const money = (value: number) => `$${Math.max(0, Number.isFinite(value) ? value : 0).toFixed(2)}`;
const openLink = (href: string, onNavigate: Navigate) => (event: React.MouseEvent<HTMLAnchorElement>) => {
  handleInternalLinkClick(event, href, onNavigate);
};

function usableOutcomes(items: readonly OvernightDigestItem[]): readonly OvernightDigestItem[] {
  if (!Array.isArray(items)) return [];
  return items.filter(item =>
    item && [item.id, item.title, item.did, item.basis, item.undoToken].every(value =>
      typeof value === 'string' && value.trim().length > 0
    ) && safeInternalHref(item.href)
  );
}

type ResearchSettingsSnapshot = { readonly revision: number; readonly enabled: boolean };
/** 持久化原子撤销按钮：直连内核 `kernel.undoCommand`，24h 内跨页面刷新仍可还原。 */
function UndoButton({ token, onDone }: { readonly token: string; readonly onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [state, setState] = useState<'idle' | 'undone' | 'failed'>('idle');
  async function undo() {
    if (busy) return;
    setBusy(true);
    try {
      await api('/research/overnight-digest/undo', { method: 'POST', body: { requestId: requestId(), undo_token: token } });
      setState('undone');
      onDone();
    } catch { setState('failed'); } finally { setBusy(false); }
  }
  if (state === 'undone') return <span role="status">已还原</span>;
  return (
    <>
      <Button variant="text" size="sm" disabled={busy} onClick={() => void undo()}>{busy ? '处理中…' : '一键还原'}</Button>
      {state === 'failed' && <span role="alert">这条成果已有变化，请刷新后再试。</span>}
    </>
  );
}

function DigestItem({ item, onNavigate, onUndone }: {
  readonly item: OvernightDigestItem; readonly onNavigate: Navigate; readonly onUndone: () => void;
}) {
  return (
    <li className="overnight-digest-item">
      <div className="overnight-digest-copy"><strong>{item.did}「{item.title}」</strong><span>{item.basis}</span></div>
      <div className="overnight-digest-actions">
        <a href={item.href} onClick={openLink(item.href, onNavigate)}>打开</a>
        <UndoButton token={item.undoToken} onDone={onUndone} />
      </div>
    </li>
  );
}

function digestTime(items: readonly OvernightDigestItem[], now = new Date()) {
  const latest = Math.max(...items.map(item => Date.parse(item.changedAt)).filter(Number.isFinite));
  if (!Number.isFinite(latest) || latest > now.getTime()) return '';
  const day = new Date(latest).toDateString();
  if (day === now.toDateString()) return now.getTime() - latest < 5 * 60_000 ? '刚刚' : '稍早';
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  return day === yesterday.toDateString() ? '昨晚' : '之前';
}

/** 教研静默轻札：无成果不渲染；有成果折叠为单行，展开 ≤2 件，底角一键暂停/恢复。 */
export function OvernightDigestNote({ onNavigate }: { readonly onNavigate?: Navigate }) {
  const { data: digest, replace } = useOvernightDigest();
  const [undone, setUndone] = useState<readonly string[]>([]);
  const [pauseFailed, setPauseFailed] = useState(false);
  const [pauseBusy, setPauseBusy] = useState(false);
  const [, refreshClock] = useState(0);
  const hasOutcomes = Boolean(digest?.outcomes?.length);
  useEffect(() => {
    if (!hasOutcomes) return;
    const timer = window.setInterval(() => refreshClock(value => value + 1), 60_000);
    return () => window.clearInterval(timer);
  }, [hasOutcomes]);
  if (!digest) return null;
  const visible = usableOutcomes(digest.outcomes ?? [])
    .filter(item => !undone.includes(item.id))
    .slice(0, OVERNIGHT_DISPLAY_LIMIT);
  if (!visible.length) return null;
  const isPaused = digest.paused === true;
  const summaryText =
    `${digestTime(visible)}教研团替你备好了 ${visible.length} 件事 · 用去后台额度 ${money(digest.spentUsd)}（展开查看）`;
  async function togglePause() {
    if (!digest || pauseBusy || digest.carePaused) return;
    setPauseFailed(false);
    setPauseBusy(true);
    try {
      const current = await api<ResearchSettingsSnapshot>('/research/settings');
      const saved = await api<ResearchSettingsSnapshot>('/research/settings', {
        method: 'PUT',
        body: { requestId: requestId(), revision: current.revision, enabled: isPaused },
      });
      replace({ ...digest, paused: !saved.enabled });
      window.dispatchEvent(new CustomEvent(RESEARCH_SETTINGS_CHANGED_EVENT, { detail: saved.enabled }));
    } catch { setPauseFailed(true); } finally { setPauseBusy(false); }
  }
  return (
    <SurfaceCard as="section" tone="lowest" pad="compact" className="overnight-digest-note" aria-label="教研小记">
      <Disclosure
        variant="inline"
        summary={summaryText}
      >
        <ol className="overnight-digest-list">
          {visible.map(item => (
            <DigestItem key={item.id} item={item} onNavigate={onNavigate} onUndone={() => setUndone(prior => [...prior, item.id])} />
          ))}
        </ol>
      </Disclosure>
      <div className="overnight-digest-pause">
        {digest.carePaused ? <span>安心暂停期间，后台教研已暂停</span> : (
          <Button variant="text" size="sm" disabled={pauseBusy} onClick={() => void togglePause()}>
            {isPaused ? '已暂停，随时恢复' : '先暂停后台教研'}
          </Button>
        )}
        {pauseFailed && <span role="alert">后台教研设置未保存，请重试。</span>}
      </div>
    </SurfaceCard>
  );
}

const KNOWN = 'mangekyo:overnight-known:';
const readKnown = () => {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(KNOWN) ?? '{}');
    return new Set(Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : []);
  } catch { return new Set<string>(); }
};
const writeKnown = (ids: ReadonlySet<string>) => {
  try { localStorage.setItem(KNOWN, JSON.stringify([...ids])); } catch { /* storage optional */ }
};

/** 跨表面 1 级绿灯原位墨迹：单视口硬顶 ≤2 枚，点「知道了」后持久褪去；超限折叠为一行。 */
export function GreenLightInkBadge({ items = [], onNavigate, onUndone }: {
  readonly items?: readonly OvernightDigestItem[] | undefined;
  readonly onNavigate?: Navigate;
  readonly onUndone?: () => void;
}) {
  const [known, setKnown] = useState(readKnown);
  const fresh = usableOutcomes(items).filter(item => !known.has(item.id));
  if (!fresh.length) return null;
  const dismiss = (id: string) => {
    const next = new Set(known).add(id);
    writeKnown(next);
    setKnown(next);
  };
  return (
    <span className="green-light-ink-badges" aria-label="近期后台教研墨迹">
      {fresh.slice(0, OVERNIGHT_DISPLAY_LIMIT).map(item => (
        <details key={item.id} className="green-light-ink-badge">
          <summary>{item.did}「{item.title}」</summary>
          <p>{item.basis}</p>
          <a href={item.href} onClick={openLink(item.href, onNavigate)}>打开</a>
          <UndoButton token={item.undoToken} onDone={() => {
            dismiss(item.id);
            onUndone?.();
          }} />
          <Button variant="text" size="sm" onClick={() => dismiss(item.id)}>知道了</Button>
        </details>
      ))}
      {fresh.length > OVERNIGHT_DISPLAY_LIMIT && (
        <span className="green-light-ink-overflow">另有 {fresh.length - OVERNIGHT_DISPLAY_LIMIT} 处后台微调</span>
      )}
    </span>
  );
}
