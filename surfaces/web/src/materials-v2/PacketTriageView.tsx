import { useCallback, useEffect, useState } from 'react';
import { api, ApiError } from '../api';
import { Banner, Button, Chip, Disclosure, EmptyState, SurfaceCard } from '../ui';
import './packet-triage.css';

export type PacketTriageErrataView = { readonly kind: string; readonly label: string; readonly message: string };
export type PacketTriageItemView = {
  readonly id: string;
  readonly numberLabel?: string | undefined;
  readonly pageNumber?: number | undefined;
  readonly stemPreview: string;
  readonly bucket: 'must_do' | 'selective' | 'skip_redundant' | 'out_of_spec_mine';
  readonly keepReason: string | null;
  readonly strikeReason: string | null;
  readonly errataFlags: readonly PacketTriageErrataView[];
};
export type PacketTriagePayload = {
  readonly id: string;
  readonly triage: {
    readonly packetId: string;
    readonly title: string;
    readonly totalCount: number;
    readonly keptCount: number;
    readonly struckCount: number;
    readonly cutRatio: number;
    readonly mustDo: readonly PacketTriageItemView[];
    readonly selective: readonly PacketTriageItemView[];
    readonly struckOut: readonly PacketTriageItemView[];
    readonly errataMines: readonly PacketTriageItemView[];
  };
  readonly freshness?: { readonly status: string; readonly warning: string | null } | null | undefined;
  readonly reconciliation?: {
    readonly chapterTitle: string;
    readonly notationDiffs: readonly { readonly term: string; readonly recommendedSymbol: string | null; readonly recommendedDefinition: string }[];
  } | null | undefined;
  readonly preflight?: {
    readonly title: string;
    readonly skimRoute: readonly { readonly sectionId: string; readonly heading: string; readonly action: string; readonly reason: string }[];
    readonly prereqMicroPatches: readonly { readonly prereqId: string; readonly label: string; readonly patch: string }[];
  } | null | undefined;
};

export function PacketTriageView({ triageId, initialData }: {
  readonly triageId?: string | undefined;
  readonly initialData?: PacketTriagePayload | null | undefined;
}) {
  const [data, setData] = useState<PacketTriagePayload | null>(initialData ?? null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    if (initialData) { setData(initialData); return; }
    if (!triageId) return;
    const ctrl = new AbortController();
    api<PacketTriagePayload>(`/materials/packet-triage/${encodeURIComponent(triageId)}`, { signal: ctrl.signal, cache: 'no-store' })
      .then(next => { if (!ctrl.signal.aborted) setData(next); })
      .catch(err => { if (!ctrl.signal.aborted) setError(err instanceof ApiError ? err.message : '无法加载大包划题结果。'); });
    return () => ctrl.abort();
  }, [initialData, triageId]);

  const toggleItem = useCallback(async (itemId: string, decision: 'keep' | 'skip') => {
    if (!data || busyId) return;
    setBusyId(itemId);
    setError('');
    try {
      setData(await api<PacketTriagePayload>(`/materials/packet-triage/${encodeURIComponent(data.id)}/restore`, {
        method: 'POST', body: { itemId, decision },
      }));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '操作失败，请重试。');
    } finally {
      setBusyId(null);
    }
  }, [busyId, data]);

  if (!data) {
    return <EmptyState compact title="还没有划题单" description={error || '导入练习册或复习资料后，会帮你挑出值得练习的题，标出可能有误的题。'} />;
  }
  const { triage } = data;
  const kept = [...triage.mustDo, ...triage.selective];
  return (
    <section className="pt-root" aria-label="练习选题建议">
      <Banner tone="sage">已为你划掉 {Math.round(triage.cutRatio * 100)}% 重复或已掌握的题（共 {triage.totalCount} 题），精选 {kept.length} 道练习。</Banner>
      {data.freshness?.warning && <Banner tone="amber">{data.freshness.warning}</Banner>}
      {error && <Banner tone="danger">{error}</Banner>}
      <div className="pt-stack">
        {kept.map(item => (
          <SurfaceCard key={item.id} className="pt-card" pad="comfortable">
            <div className="pt-card-head">
              <div className="pt-chips">
                <Chip tone={item.bucket === 'must_do' ? 'sage' : 'info'}>{item.bucket === 'must_do' ? '优先练习' : '可选加练'}</Chip>
                {item.numberLabel && <Chip>{item.numberLabel}</Chip>}
                {item.pageNumber && <Chip>第 {item.pageNumber} 页</Chip>}
              </div>
              <Button size="sm" variant="text" disabled={busyId === item.id} onClick={() => void toggleItem(item.id, 'skip')}>先跳过</Button>
            </div>
            <p className="pt-stem">{item.stemPreview}</p>
            {item.keepReason && <p className="pt-reason">保留理由：{item.keepReason}</p>}
          </SurfaceCard>
        ))}
      </div>
      {triage.errataMines.length > 0 && (
        <div className="pt-stack">
          <h3 className="pt-section-title">需要核对的题目（共 {triage.errataMines.length} 题）</h3>
          {triage.errataMines.map(item => (
            <SurfaceCard key={item.id} className="pt-card pt-card--mine" pad="compact">
              <div className="pt-card-head">
                <div className="pt-chips">
                  {item.errataFlags.map((flag, i) => <Chip key={`${item.id}-${i}`} tone="danger">{flag.label}</Chip>)}
                  {item.numberLabel && <Chip>{item.numberLabel}</Chip>}
                </div>
                <Button size="sm" variant="text" disabled={busyId === item.id} onClick={() => void toggleItem(item.id, 'keep')}>仍要保留</Button>
              </div>
              <p className="pt-stem">{item.stemPreview}</p>
              {item.strikeReason && <p className="pt-strike">{item.strikeReason
                .replace(/独立验算判定题干[^。]*。/g, '题目缺少条件，暂时无法确定唯一答案。')
                .replace(/独立验算与教辅[^。]*。/g, '重新计算的结果与参考答案不一致，建议先核对。')
                .replace(/独立验算结果为/g, '重新计算的结果是')}</p>}
            </SurfaceCard>
          ))}
        </div>
      )}
      <Disclosure variant="card" summary={`已划掉 ${triage.struckOut.length} 道重复或已掌握的题（可恢复）`}>
        <div className="pt-stack">
          {triage.struckOut.map((item, idx) => (
            <div key={item.id} className="pt-row">
              <div className="pt-struck-copy"><strong>{item.numberLabel || `第 ${idx + 1} 题`}</strong><span>{item.strikeReason ?? item.stemPreview}</span></div>
              <Button size="sm" variant="tonal" disabled={busyId === item.id} onClick={() => void toggleItem(item.id, 'keep')}>
                恢复这道题
              </Button>
            </div>
          ))}
        </div>
      </Disclosure>
      {data.reconciliation?.notationDiffs.length ? (
        <Disclosure variant="card" summary={`不同资料的说法对照：${data.reconciliation.chapterTitle}（${data.reconciliation.notationDiffs.length} 处冲突）`}>
          <div className="pt-stack">
            {data.reconciliation.notationDiffs.map(d => (
              <div key={d.term} className="pt-row"><strong>{d.term}</strong><span>{d.recommendedSymbol ?? '—'} · {d.recommendedDefinition}</span></div>
            ))}
          </div>
        </Disclosure>
      ) : null}
      {data.preflight && (
        <Disclosure variant="card" summary={`《阅读铺路单》${data.preflight.title}（零读前测验）`}>
          <div className="pt-stack">
            {data.preflight.skimRoute.map(s => <div key={s.sectionId} className="pt-row"><strong>{s.heading}</strong><span>{s.reason}</span></div>)}
            {data.preflight.prereqMicroPatches.map(p => <div key={p.prereqId} className="pt-row"><strong>先修补读 · {p.label}</strong><span>{p.patch}</span></div>)}
          </div>
        </Disclosure>
      )}
    </section>
  );
}

export default PacketTriageView;
