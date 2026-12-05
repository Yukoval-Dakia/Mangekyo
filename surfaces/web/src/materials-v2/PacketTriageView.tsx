import { useCallback, useEffect, useState } from 'react';
import { api, ApiError } from '../api';
import { Banner, Button, Chip, Disclosure, EmptyState, SurfaceCard } from '../ui';
import './packet-triage.css';

export type PacketTriageErrataView = { readonly kind: string; readonly label: string; readonly message: string };
export type PacketTriageItemView = {
  readonly id: string; readonly numberLabel?: string | undefined; readonly pageNumber?: number | undefined;
  readonly stemPreview: string; readonly bucket: 'must_do' | 'selective' | 'skip_redundant' | 'out_of_spec_mine';
  readonly keepReason: string | null; readonly strikeReason: string | null;
  readonly errataFlags: readonly PacketTriageErrataView[];
};
export type PacketTriagePayload = {
  readonly id: string;
  readonly triage: {
    readonly packetId: string; readonly title: string; readonly totalCount: number;
    readonly keptCount: number; readonly struckCount: number; readonly cutRatio: number;
    readonly mustDo: readonly PacketTriageItemView[]; readonly selective: readonly PacketTriageItemView[];
    readonly struckOut: readonly PacketTriageItemView[]; readonly errataMines: readonly PacketTriageItemView[];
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

export function PacketTriageView({ triageId, initialData }: { readonly triageId?: string | undefined; readonly initialData?: PacketTriagePayload | null | undefined }) {
  const [data, setData] = useState<PacketTriagePayload | null>(initialData ?? null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    if (initialData) return setData(initialData);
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
      const url = `/materials/packet-triage/${encodeURIComponent(data.id)}/restore`;
      setData(await api<PacketTriagePayload>(url, { method: 'POST', body: { itemId, decision } }));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '操作失败，请重试。');
    } finally {
      setBusyId(null);
    }
  }, [busyId, data]);

  if (!data) return <EmptyState compact title="暂无大包划题单" description={error || '导入整套练习册或复习资料包后，会自动生成瘦身划题与排雷单。'} />;
  const { triage } = data;
  const kept = [...triage.mustDo, ...triage.selective];
  return (
    <section className="pt-root" aria-label="大包资料瘦身划题">
      <Banner tone="sage">已为你划掉 {Math.round(triage.cutRatio * 100)}% 冗余/已稳题（共 {triage.totalCount} 题），精选 {kept.length} 道真骨头。</Banner>
      {data.freshness?.warning ? <Banner tone="amber">{data.freshness.warning}</Banner> : null}
      {error ? <Banner tone="danger">{error}</Banner> : null}
      <div className="pt-list">
        {kept.map(item => (
          <SurfaceCard key={item.id} className="pt-card" pad="comfortable">
            <div className="pt-card-head">
              <div className="pt-chips">
                <Chip tone={item.bucket === 'must_do' ? 'sage' : 'info'}>{item.bucket === 'must_do' ? '必做真骨头' : '可选加练'}</Chip>
                {item.numberLabel ? <Chip>{item.numberLabel}</Chip> : null}
                {item.pageNumber ? <Chip>P{item.pageNumber}</Chip> : null}
              </div>
              <Button size="sm" variant="text" disabled={busyId === item.id} onClick={() => void toggleItem(item.id, 'skip')}>先跳过</Button>
            </div>
            <p className="pt-stem">{item.stemPreview}</p>
            {item.keepReason ? <p className="pt-reason">保留理由：{item.keepReason}</p> : null}
          </SurfaceCard>
        ))}
      </div>
      {triage.errataMines.length > 0 ? (
        <div className="pt-mines">
          <h3 className="pt-section-title">排雷警报（已自动划出 {triage.errataMines.length} 题）</h3>
          {triage.errataMines.map(item => (
            <SurfaceCard key={item.id} className="pt-card pt-card--mine" pad="compact">
              <div className="pt-card-head">
                <div className="pt-chips">{item.errataFlags.map((flag, i) => <Chip key={`${item.id}-${i}`} tone="danger">{flag.label}</Chip>)}{item.numberLabel ? <Chip>{item.numberLabel}</Chip> : null}</div>
                <Button size="sm" variant="text" disabled={busyId === item.id} onClick={() => void toggleItem(item.id, 'keep')}>仍要保留</Button>
              </div>
              <p className="pt-stem">{item.stemPreview}</p>
              {item.strikeReason ? <p className="pt-strike">{item.strikeReason}</p> : null}
            </SurfaceCard>
          ))}
        </div>
      ) : null}
      <Disclosure variant="card" summary={`已划掉 ${triage.struckOut.length} 道重复/已稳题（展开可一键捞回）`}>
        <div className="pt-struck-list">
          {triage.struckOut.map((item, idx) => (
            <div key={item.id} className="pt-struck-row">
              <div className="pt-struck-copy"><strong>{item.numberLabel || `第 ${idx + 1} 题`}</strong><span>{item.strikeReason ?? item.stemPreview}</span></div>
              <Button size="sm" variant="tonal" disabled={busyId === item.id} onClick={() => void toggleItem(item.id, 'keep')}>一键捞回</Button>
            </div>
          ))}
        </div>
      </Disclosure>
      {data.reconciliation?.notationDiffs.length ? (
        <Disclosure variant="card" summary={`多源口径对照：${data.reconciliation.chapterTitle}（${data.reconciliation.notationDiffs.length} 处冲突）`}>
          <div className="pt-table">{data.reconciliation.notationDiffs.map(d => <div key={d.term} className="pt-table-row"><strong>{d.term}</strong><span>{d.recommendedSymbol ?? '—'} · {d.recommendedDefinition}</span></div>)}</div>
        </Disclosure>
      ) : null}
      {data.preflight ? (
        <Disclosure variant="card" summary={`《阅读铺路单》${data.preflight.title}（零读前测验）`}>
          <div className="pt-table">{data.preflight.skimRoute.map(s => <div key={s.sectionId} className="pt-table-row"><strong>{s.heading}</strong><span>{s.reason}</span></div>)}{data.preflight.prereqMicroPatches.map(p => <div key={p.prereqId} className="pt-table-row"><strong>前置微补丁 · {p.label}</strong><span>{p.patch}</span></div>)}</div>
        </Disclosure>
      ) : null}
    </section>
  );
}
export default PacketTriageView;
