import { useState } from 'react';
import { api, requestId } from '../api';
import { Icon } from '../icons';
import { handleInternalLinkClick, navigateHref } from '../shared/safe-navigation';
import { parseQuickPaperResponse } from '../shared/safe-values';
import { Banner, Button, SideSheet, SurfaceCard } from '../ui';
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
      const result = await api<unknown>(
        `/knowledge/graph/${encodeURIComponent(conceptId)}/quick-paper`,
        { method: 'POST', body: { requestId: requestId() } },
      );
      const parsed = parseQuickPaperResponse(result);
      if (parsed.kind === 'paper') navigateHref(parsed.href ?? `/papers/${encodeURIComponent(parsed.paperId)}`, onNavigate);
    } catch {
      // 无题可练时保持诚实，不伪造入口结果。
    } finally {
      setBusyId(null);
    }
  }

  return (
    <SurfaceCard as="section" className="mn-unknowns" aria-labelledby="mn-unknowns-title">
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
                  <Button
                    variant="tonal"
                    size="sm"
                    loading={busyId === item.conceptId}
                    onClick={() => void probe(item.conceptId)}
                  >
                    去做 1 题摸底
                  </Button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="mn-empty">没有待摸底的概念。</p>
          )}
        </div>
      </div>
    </SurfaceCard>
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
  onNavigate,
}: {
  open: boolean;
  onClose: () => void;
  activity: MemoryNetworkView['recentActivity'];
  omissions: MemoryNetworkView['keypointOmissions'];
  graph: MemoryNetworkView['graph'];
  calibration: CalibrationSummary;
  erasures: readonly { id: string; blocked: boolean }[];
  gardening: GardeningHealth | undefined;
  undoNotice: { ok: boolean; title: string } | null;
  onUndoGardening: (item: GardeningHealth['recent'][number]) => Promise<boolean>;
  onNavigate?: ((href: string) => void) | undefined;
}) {
  const total = omissions.reduce((sum, item) => sum + item.count, 0);
  return (
    <SideSheet open={open} onClose={onClose} title="记忆与整理记录" mobileMode="bottom-sheet">
      <dl className="mn-status-dl">
        <div><dt>近期更正</dt><dd>{activity.corrections} 条已生效</dd></div>
        <div><dt>近期遗忘</dt><dd>{activity.forgotten} 条已生效</dd></div>
        <div><dt>覆盖范围</dt><dd>涉及 {graph.nodeCount} 个知识点、{graph.edgeCount} 条关联</dd></div>
        <div><dt>未带入</dt><dd>{total} 项按权限、时效或长度自动省略</dd></div>
        <div>
          <dt>原件删除</dt>
          <dd>
            {erasures.length ? erasures.map(({ id, blocked }) => {
              const href = `/materials/saved/${id}`;
              return (
                <div key={id}>
                  <a
                    href={href}
                    onClick={e => {
                      if (onNavigate) {
                        handleInternalLinkClick(e, href, onNavigate, false);
                        onClose();
                      }
                    }}
                  >
                    {blocked ? '在线访问已阻断，清理待确认' : '等待删除确认'}
                  </a>
                </div>
              );
            }) : '当前设备没有待确认的删除请求。'}
          </dd>
        </div>
        <div>
          <dt>判断核对</dt>
          <dd>
            {calibration.status === 'available'
              ? `共 ${calibration.totalReconciliations} 次核对，命中 ${calibration.confirmed} 次，落空 ${calibration.missed} 次。`
              : '还没有可核对的记录。'}
          </dd>
        </div>
        {gardening && gardening.recent.length > 0 && (
          <div className="mn-gardening-log">
            <dt>最近自动整理</dt>
            <dd>
              {undoNotice && (
                <Banner tone={undoNotice.ok ? 'sage' : 'danger'}>
                  {undoNotice.ok ? `已撤销「${undoNotice.title}」。` : `「${undoNotice.title}」未能撤销，请刷新后查看。`}
                </Banner>
              )}
              <ul>
                {gardening.recent.map(item => (
                  <li key={item.actionId}>
                    <span>{item.title}{item.undone ? '（已撤销）' : ''}</span>
                    {item.canUndo && (
                      <Button variant="text" size="sm" onClick={() => void onUndoGardening(item)}>撤销</Button>
                    )}
                  </li>
                ))}
              </ul>
              <p className="mn-muted">每条自动整理 7 天内可撤销；因来源撤权移除的记录无法恢复。</p>
            </dd>
          </div>
        )}
      </dl>
    </SideSheet>
  );
}
