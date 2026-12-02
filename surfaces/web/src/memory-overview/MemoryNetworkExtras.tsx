import { useEffect, useRef, useState } from 'react';
import { api, requestId } from '../api';
import { navigateHref } from '../shared/safe-navigation';
import { parseQuickPaperResponse } from '../shared/safe-values';
import { Icon } from '../icons';
import type { CalibrationSummary, GardeningHealth, MemoryNetworkView } from './types';

export function UnknownsSection({
  unknowns,
  onNavigate,
}: {
  unknowns: MemoryNetworkView['unknowns'];
  onNavigate?: ((href: string) => void) | undefined;
}) {
  const [open, setOpen] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  async function probe(conceptId: string) {
    if (busyId) return;
    setBusyId(conceptId);
    try {
      const result = await api<unknown>(`/knowledge/graph/${encodeURIComponent(conceptId)}/quick-paper`,
        { method: 'POST', body: { requestId: requestId() } });
      const parsed = parseQuickPaperResponse(result);
      if (parsed.kind === 'paper') navigateHref(parsed.href ?? `/papers/${encodeURIComponent(parsed.paperId)}`, onNavigate);
    } catch {
      // 无题可练时保持诚实，不伪造入口结果。
    } finally {
      setBusyId(null);
    }
  }

  return (
    <section className="mn-unknowns" aria-labelledby="mn-unknowns-title">
      <button type="button" className="mn-collapse-toggle" aria-expanded={open} onClick={() => setOpen(value => !value)}>
        <span id="mn-unknowns-title">还缺少证据、暂不武断判断的内容（{unknowns.count}）</span>
        <span className={`mn-chevron ${open ? 'is-open' : ''}`}><Icon name="chevron" /></span>
      </button>
      <div className="m3e-collapse" data-open={open} inert={!open}>
        <div className="m3e-collapse-inner">
          {unknowns.items.length ? (
            <ul className="mn-unknown-list">
              {unknowns.items.map(item => (
                <li key={item.conceptId}>
                  <strong>{item.title}</strong>
                  <span className="mn-muted">{item.reason}</span>
                  <button type="button" className="tonal-button" disabled={busyId === item.conceptId}
                    onClick={() => void probe(item.conceptId)}>
                    去做 1 题摸底
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="mn-empty">没有待摸底的概念。</p>
          )}
        </div>
      </div>
    </section>
  );
}

export function StatusDrawer({
  open,
  onClose,
  activity,
  omissions,
  graph,
  calibration,
  erasures,
  gardening,
  undoNotice,
  onUndoGardening,
}: {
  open: boolean;
  onClose: () => void;
  activity: MemoryNetworkView['recentActivity'];
  omissions: MemoryNetworkView['keypointOmissions'];
  graph: MemoryNetworkView['graph'];
  calibration: CalibrationSummary;
  erasures: readonly { id: string; blocked: boolean }[];
  gardening: GardeningHealth | undefined;
  /** Owned by the panel so it survives the reload that follows an undo. */
  undoNotice: { ok: boolean; title: string } | null;
  /** Resolves true when the undo landed; the drawer reports both outcomes inside the top-layer dialog. */
  onUndoGardening: (item: GardeningHealth['recent'][number]) => Promise<boolean>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (open && !dialog.current?.open) dialog.current?.showModal();
    if (!open && dialog.current?.open) dialog.current.close();
  }, [open]);
  const total = omissions.reduce((sum, item) => sum + item.count, 0);
  return (
      <dialog className="mn-drawer" ref={dialog} aria-label="记忆状态" onClose={onClose}>
        <header>
          <h2>记忆状态</h2>
          <button type="button" className="text-button" onClick={onClose}>关闭</button>
        </header>
        <dl>
          <div><dt>近期更正</dt><dd>{activity.corrections} 条已生效</dd></div>
          <div><dt>近期遗忘</dt><dd>{activity.forgotten} 条已生效</dd></div>
          <div><dt>预览范围</dt><dd>涉及 {graph.nodeCount} 个学习对象、{graph.edgeCount} 条关系</dd></div>
          <div><dt>未带入</dt><dd>{total} 项按权限、过期或预算省略</dd></div>
          <div><dt>原件删除</dt><dd>{erasures.length ? erasures.map(({ id, blocked }) => (
            <div key={id}><a href={`/materials/saved/${id}`}>{blocked ? '在线访问已阻断，清除待核对' : '等待删除回执'}</a></div>
          )) : '本设备没有待核对的删除请求。'}</dd></div>
          <div><dt>判断核对</dt><dd>
            {calibration.status === 'available'
              ? `共 ${calibration.totalReconciliations} 次核对，命中 ${calibration.confirmed} 次，落空 ${calibration.missed} 次。`
              : '还没有可以核对的预测记录。'}
          </dd></div>
          {gardening && gardening.recent.length > 0 && (
            <div className="mn-gardening-log">
              <dt>最近自动整理</dt>
              <dd>
                {undoNotice && (
                  <p className={undoNotice.ok ? 'mn-undo-notice' : 'mn-undo-notice is-error'} role="status">
                    {undoNotice.ok ? `已撤销「${undoNotice.title}」。` : `「${undoNotice.title}」这次没能撤销，请刷新后查看当前状态。`}
                  </p>
                )}
                <ul>
                  {gardening.recent.map(item => (
                    <li key={item.actionId}>
                      <span>{item.title}{item.undone ? '（已撤销）' : ''}</span>
                      {item.canUndo && (
                        <button type="button" className="text-button" onClick={() => void onUndoGardening(item)}>撤销</button>
                      )}
                    </li>
                  ))}
                </ul>
                <p className="mn-muted">每条整理 7 天内可撤销；因来源撤权而退库的记录无法恢复。</p>
              </dd>
            </div>
          )}
        </dl>
      </dialog>
  );
}
