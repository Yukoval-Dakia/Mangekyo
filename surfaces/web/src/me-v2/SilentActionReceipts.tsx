import { useEffect, useState } from 'react';
import { api } from '../api';
import { subscribeDeletionWatermark } from '../deletion-watermark';
import { CARE_PAUSE_CHANGED_EVENT, RESEARCH_SETTINGS_CHANGED_EVENT } from '../research';
import { Disclosure, SurfaceCard } from '../ui';

import '../today-v2/overnight-digest.css';

type SilentReceiptsData = {
  readonly receipts: readonly { readonly id: string; readonly what: string; readonly basis: string; readonly impact: string }[];
  readonly totalCount: number;
  readonly paused: boolean;
  readonly carePaused: boolean;
  readonly researchDisabled: boolean;
  readonly lastSilentDaysAgo: number | null;
};

const title = '教研团这周帮你做了什么';

function flag(event: Event) {
  const value: unknown = event instanceof CustomEvent ? event.detail : undefined;
  return typeof value === 'boolean' ? value : undefined;
}

export function SilentActionReceipts() {
  const [data, setData] = useState<SilentReceiptsData>();
  const [carePaused, setCarePaused] = useState<boolean>();
  const [researchDisabled, setResearchDisabled] = useState<boolean>();

  useEffect(() => {
    let controller = new AbortController();
    const load = () => {
      controller.abort();
      controller = new AbortController();
      const current = controller;
      void api<SilentReceiptsData>('/research/silent-receipts', { cache: 'no-store', signal: current.signal })
        .then(result => { if (!current.signal.aborted) setData(result); })
        .catch(() => undefined);
    };
    const careChanged = (event: Event) => {
      const active = flag(event);
      if (active !== undefined) setCarePaused(active);
    };
    const researchChanged = (event: Event) => {
      const enabled = flag(event);
      if (enabled !== undefined) setResearchDisabled(!enabled);
    };
    const unsubscribeWatermark = subscribeDeletionWatermark(() => {
      setData(undefined);
      load();
    });
    window.addEventListener(CARE_PAUSE_CHANGED_EVENT, careChanged);
    window.addEventListener(RESEARCH_SETTINGS_CHANGED_EVENT, researchChanged);
    load();
    return () => {
      controller.abort();
      unsubscribeWatermark();
      window.removeEventListener(CARE_PAUSE_CHANGED_EVENT, careChanged);
      window.removeEventListener(RESEARCH_SETTINGS_CHANGED_EVENT, researchChanged);
    };
  }, []);

  if (!data) return null;
  const paused = carePaused === undefined && researchDisabled === undefined
    ? data.paused
    : (carePaused ?? data.carePaused) || (researchDisabled ?? data.researchDisabled);
  const last = data.lastSilentDaysAgo;
  const pausedTitle = last === null ? '已暂停 · 暂无自动整理记录' : `已暂停 · 上次自动整理：${last} 天前`;
  return (
    <SurfaceCard as="section" tone="lowest" pad="compact" className="overnight-digest-note" aria-label={title}>
      <Disclosure
        variant="inline"
        summary={paused ? pausedTitle : <><strong>{title}</strong>{' · '}<span>{data.totalCount} 项</span></>}
      >
        {data.receipts.length > 0 ? (
          <ol className="overnight-digest-list">
            {data.receipts.slice(0, 5).map(receipt => (
              <li key={receipt.id} className="overnight-digest-item">
                <div className="overnight-digest-copy">
                  <strong>{receipt.what}</strong>
                  <span>{receipt.basis}</span>
                  <span>{receipt.impact}</span>
                </div>
              </li>
            ))}
          </ol>
        ) : <p className="me-v2-empty-inline">这周暂无自动整理记录。</p>}
      </Disclosure>
    </SurfaceCard>
  );
}
