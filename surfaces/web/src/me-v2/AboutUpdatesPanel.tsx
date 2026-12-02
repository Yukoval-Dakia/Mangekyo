import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../api';
import { Disclosure } from '../research';
import { activateUpdate, applyUpdate, busy, notifyUpdates, releaseDate, rollbackUpdate, stepLabel, useUpdates, type UpdatesResponse } from '../shell/update-signal';

/** `/api/system/updates` also says whether the previous release may start on the database's current schema. */
type RollbackInfo = { targetReleaseId: string | null; version: string | null; maxSchemaVersion: number | null; currentSchemaVersion: number | null;
  compatible: boolean; code: string | null; message: string | null };
type Feed = UpdatesResponse & { rollback?: RollbackInfo | undefined };
const ROLLBACK_REASON = 'about-updates-rollback-reason';

function List({ items }: { items?: string[] | undefined }) {
  return items?.length ? <ul className="about-updates-list">{items.map(item => <li key={item}>{item}</li>)}</ul> : null;
}

function VersionCard({ feed, onCheck }: { feed: UpdatesResponse; onCheck: () => void }) {
  const current = feed.current;
  return <section className="me-v2-card about-updates-card" aria-label="当前版本">
    <div className="me-v2-card-head">
      <div>
        <h2>Mangekyō v{current.version}</h2>
        <p className="me-v2-card-sub">
          <span className="about-updates-pill">{current.channel || 'stable'}</span>
          {current.codename && <span className="about-updates-codename">{current.codename}</span>}
          {releaseDate(current.builtAt) && <span>发布于 {releaseDate(current.builtAt)}</span>}
        </p>
        {current.title && <p className="me-v2-copy">{current.title}</p>}
      </div>
      <button type="button" className="me-v2-tonal" onClick={onCheck}>检查更新</button>
    </div>
    <List items={current.highlights?.slice(0, 4)} />
    <code className="about-updates-id">{current.releaseId} · {current.commitSha.slice(0, 12)}</code>
  </section>;
}

function UpdateCard({ feed, stale, onApply }: { feed: UpdatesResponse; stale: boolean; onApply: () => void }) {
  const state = feed.state, status = state?.status, inProgress = busy(status), settled = status === 'ready_to_reload' || status === 'rolled_back';
  const [dismissed, setDismissed] = useState(false);
  const target = feed.available ?? (state?.targetReleaseId ? { releaseId: state.targetReleaseId, version: state.targetReleaseId.split('+')[0] ?? '' } : null);
  if (!inProgress && !target && !settled && status !== 'failed') return null;
  if (settled && (!stale || dismissed)) return null;
  const title = inProgress ? `正在更新到 v${target?.version ?? '…'}` : status === 'failed' ? '更新未完成'
    : status === 'rolled_back' ? '已安全回退' : status === 'ready_to_reload' ? '新版已就绪' : `发现新版本 v${target?.version}`;
  const actionable = target && !inProgress && status !== 'failed' && !settled;
  return <section className="me-v2-card about-updates-card" aria-live="polite" aria-label="更新进度">
    <div className="me-v2-card-head"><div><h2>{title}</h2><p className="me-v2-card-sub">{stepLabel(status) || (target ? '新版本已通过完整性核验。' : '')}</p></div></div>
    {inProgress && <progress className="about-updates-progress" aria-label="更新进度" />}
    {actionable && <List items={feed.available?.highlights?.slice(0, 3)} />}
    {status === 'failed' && <p className="me-v2-alert" role="alert">{state?.lastError?.message || '更新未完成。'} 已保留原版本，数据未受影响。</p>}
    <div className="about-updates-actions">
      {inProgress && <span className="me-v2-foot">更新期间可以继续使用，不会刷新或丢弃正在编辑的内容。</span>}
      {actionable && feed.managementMode === 'managed' && feed.daemon === 'available' && <button type="button" className="me-v2-pill-button" onClick={onApply}>立即更新</button>}
      {actionable && (feed.managementMode !== 'managed' || feed.daemon !== 'available') && <span className="me-v2-foot">此安装由发布流程管理，新版将在下次发布时启用。</span>}
      {status === 'failed' && target && <button type="button" className="me-v2-tonal" onClick={onApply}>重试</button>}
      {settled && stale && <>
        <button type="button" className="me-v2-pill-button" onClick={() => void activateUpdate()}>立即刷新启用新版</button>
        <button type="button" className="me-v2-tonal" onClick={() => setDismissed(true)}>稍后我自己刷新</button>
      </>}
    </div>
  </section>;
}

function History({ feed, onRollback }: { feed: Feed; onRollback: (releaseId: string) => void }) {
  const previous = feed.history.find(item => item.releaseId === feed.previousReleaseId);
  const rollback = feed.rollback, blocked = !!previous && rollback?.compatible === false;
  return <Disclosure title="版本历史与安全回退" description={`最近 ${Math.min(5, feed.history.length)} 个版本；回退只切换程序，不改动学习记录。`}>
    <ol className="about-updates-history">
      {feed.history.slice(0, 5).map(item => <li key={item.releaseId} data-active={item.releaseId === feed.activeReleaseId}>
        <span><strong>v{item.version}</strong><small>{releaseDate(item.builtAt)}</small></span>
        <code>{item.commitSha.slice(0, 12)}{item.temporalBuildId ? ` · ${item.temporalBuildId}` : ''}</code>
        {item.releaseId === feed.activeReleaseId && <em>当前</em>}
      </li>)}
    </ol>
    {previous && previous.releaseId !== feed.activeReleaseId && feed.managementMode === 'managed' && <>
      <button type="button" className="me-v2-tonal" disabled={blocked} aria-describedby={blocked ? ROLLBACK_REASON : undefined}
        onClick={() => onRollback(previous.releaseId)}>回退到上一版本 v{previous.version}</button>
      {blocked && <p id={ROLLBACK_REASON} className="me-v2-foot" role="note">{rollback?.message}</p>}
    </>}
  </Disclosure>;
}

export function AboutUpdatesPanel() {
  const { data: raw, error, refresh, served, boot } = useUpdates(60_000);
  const data = raw as Feed | undefined;
  const inProgress = busy(data?.state?.status), stale = !!boot && !!served && boot !== served;
  useEffect(() => {
    if (!inProgress) return;
    const timer = window.setInterval(() => refresh(), 1500);
    return () => window.clearInterval(timer);
  }, [inProgress, refresh]);
  const [notice, setNotice] = useState(''), [confirm, setConfirm] = useState<string | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { if (confirm) dialog.current?.showModal(); }, [confirm]);
  const targetId = data?.available?.releaseId ?? data?.state?.targetReleaseId ?? data?.state?.lastRequest?.releaseId ?? null;
  async function run(action: () => Promise<unknown>, done: string) {
    setNotice('');
    try { await action(); setNotice(done); notifyUpdates(); refresh(); }
    catch (problem) { setNotice(problem instanceof ApiError ? problem.message : '暂时无法完成这次更新操作，请稍后重试。'); }
  }
  const check = () => void run(() => api('/system/updates?refresh=1').catch((problem: unknown) => {
    if (!(problem instanceof ApiError && problem.status === 409)) throw problem;
  }), '已重新检查。');
  if (!data) return <section className="me-v2-card about-updates-card"><p className="me-v2-empty-inline" role="status">{error || '正在读取版本信息…'}</p></section>;
  return <>
    <div className="about-updates">
      <VersionCard feed={data} onCheck={check} />
      {notice && <p className="me-v2-foot" role="status">{notice}</p>}
      <UpdateCard feed={data} stale={stale} onApply={() => { if (targetId) void run(() => applyUpdate(targetId), '已开始更新，可以继续使用其他页面。'); }} />
      <History feed={data} onRollback={setConfirm} />
      <dialog ref={dialog} className="about-updates-confirm" onClose={() => { if (dialog.current?.returnValue === 'ok' && confirm) void run(() => rollbackUpdate(confirm), '正在回退，完成后刷新即可。'); setConfirm(null); }}>
        <form method="dialog" aria-label="确认回退">
          <h2>回退到上一版本？</h2>
          <p>只会切换程序版本，学习记录与材料保持不变；当前页面里未提交的草稿请先保存。</p>
          <menu><button value="cancel" className="text-button">取消</button><button value="ok" className="primary-button">确认回退</button></menu>
        </form>
      </dialog>
    </div>
  </>;
}
