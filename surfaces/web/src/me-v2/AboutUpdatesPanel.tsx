import { useEffect, useState } from 'react';
import { api, ApiError } from '../api';
import { activateUpdate, applyUpdate, busy, notifyUpdates, releaseDate, rollbackUpdate, stepLabel, useUpdates, type UpdatesResponse } from '../shell/update-signal';
import { Banner, Button, Chip, Disclosure, LoadingIndicator, ModalDialog, SurfaceCard } from '../ui';

type RollbackInfo = {
  targetReleaseId: string | null;
  version: string | null;
  maxSchemaVersion: number | null;
  currentSchemaVersion: number | null;
  compatible: boolean;
  code: string | null;
  message: string | null;
};
type Feed = UpdatesResponse & { rollback?: RollbackInfo | undefined };
const ROLLBACK_REASON = 'about-updates-rollback-reason';

function List({ items }: { items?: string[] | undefined }) {
  return items?.length ? <ul className="about-updates-list">{items.map(item => <li key={item}>{item}</li>)}</ul> : null;
}

function VersionCard({ feed, onCheck }: { feed: UpdatesResponse; onCheck: () => void }) {
  const current = feed.current;
  return (
    <SurfaceCard as="section" tone="lowest" className="me-v2-subcard" aria-label="当前版本">
      <div className="me-v2-card-head">
        <div>
          <h2>Mangekyō v{current.version}</h2>
          <div className="about-updates-meta">
            <Chip tone="sage">{current.channel || '稳定版'}</Chip>
            {current.codename && <Chip>{current.codename}</Chip>}
            {releaseDate(current.builtAt) && <span className="me-v2-card-sub">发布于 {releaseDate(current.builtAt)}</span>}
          </div>
          {current.title && <p className="me-v2-copy">{current.title}</p>}
        </div>
        <Button variant="tonal" size="sm" onClick={onCheck}>检查更新</Button>
      </div>
      <List items={current.highlights?.slice(0, 4)} />
    </SurfaceCard>
  );
}

function updateProblemText(feed: UpdatesResponse): string {
  const rejected = feed.rejected ?? feed.state?.rejected;
  const failure = feed.state?.lastError;
  const code = failure?.code ?? rejected?.reason ?? '';
  if (code === 'base_image_upgrade_required')
    return '这个版本需要更新容器基础镜像，不能在当前容器内直接切换。学习记录不受影响；请等待下一次镜像发布。';
  if (code === 'release_unverified')
    return '新版本没有通过签名或完整性核验，已自动拒绝，当前版本未受影响。';
  if (failure?.code === 'slot_unhealthy' || failure?.code === 'slot_start_failed')
    return '新版本启动检查未通过，系统已自动回到上一个稳定版本。';
  return failure?.message ?? rejected?.detail ?? '';
}

function UpdateCard({ feed, stale, onApply }: { feed: UpdatesResponse; stale: boolean; onApply: () => void }) {
  const state = feed.state;
  const status = state?.status;
  const inProgress = busy(status);
  const settled = status === 'ready_to_reload' || status === 'rolled_back';
  const [dismissed, setDismissed] = useState(false);
  const target = feed.available ?? (state?.targetReleaseId ? { releaseId: state.targetReleaseId, version: state.targetReleaseId.split('+')[0] ?? '' } : null);
  const problemText = updateProblemText(feed);
  if (!inProgress && !target && !settled && status !== 'failed' && !problemText) return null;
  if (settled && (!stale || dismissed)) return null;

  const title = inProgress ? `正在更新到 v${target?.version ?? '…'}`
    : status === 'failed' ? '更新未完成'
    : status === 'rolled_back' ? '已安全回退'
    : status === 'ready_to_reload' ? '新版已就绪'
    : problemText ? '暂不能安装这个版本'
    : `发现新版本 v${target?.version}`;
  const actionable = target && !inProgress && status !== 'failed' && !settled && !problemText;

  return (
    <SurfaceCard as="section" tone="lowest" className="me-v2-subcard" aria-live="polite" aria-label="更新进度">
      <div className="me-v2-card-head">
        <div>
          <h2>{title}</h2>
          <p className="me-v2-card-sub">{stepLabel(status) || (target ? '新版本已通过完整性核验。' : '')}</p>
        </div>
      </div>
      {inProgress && <progress className="about-updates-progress" aria-label="更新进度" />}
      {actionable && <List items={feed.available?.highlights?.slice(0, 3)} />}
      {status === 'failed' && (
        <Banner tone="danger">{problemText || '更新未完成。'} 已保留原版本，学习记录未受影响。</Banner>
      )}
      {status !== 'failed' && problemText && <Banner tone="info">{problemText}</Banner>}
      <div className="about-updates-actions">
        {status === 'rolled_back' && <span className="me-v2-foot">新版本未通过启动检查，已自动回到上一个稳定版本；学习记录未受影响。</span>}
        {inProgress && <span className="me-v2-foot">更新期间可继续学习，不会丢失正在编辑的内容。</span>}
        {actionable && feed.managementMode === 'managed' && feed.daemon === 'available' && (
          <Button variant="filled" onClick={onApply}>立即更新</Button>
        )}
        {actionable && (feed.managementMode !== 'managed' || feed.daemon !== 'available') && (
          <span className="me-v2-foot">当前安装由发布流程统一管理，新版将在下次发布时生效。</span>
        )}
        {status === 'failed' && target && <Button variant="tonal" onClick={onApply}>重试</Button>}
        {settled && stale && (
          <>
            <Button variant="filled" onClick={() => void activateUpdate()}>立即刷新启用新版</Button>
            <Button variant="tonal" onClick={() => setDismissed(true)}>稍后我自己刷新</Button>
          </>
        )}
      </div>
    </SurfaceCard>
  );
}

function History({ feed, onRollback }: { feed: Feed; onRollback: (releaseId: string) => void }) {
  const previous = feed.history.find(item => item.releaseId === feed.previousReleaseId);
  const rollback = feed.rollback;
  const blocked = !!previous && rollback?.compatible === false;
  return (
    <Disclosure
      variant="card"
      summary={<><strong>版本历史与安全回退</strong><span>最近 {Math.min(5, feed.history.length)} 个版本；回退只切换程序，不改动学习记录。</span></>}
    >
      <ol className="about-updates-history">
        {feed.history.slice(0, 5).map(item => (
          <li key={item.releaseId} data-active={item.releaseId === feed.activeReleaseId}>
            <span><strong>v{item.version}</strong><small>{releaseDate(item.builtAt)}</small></span>
            {item.releaseId === feed.activeReleaseId && <Chip tone="sage">当前</Chip>}
          </li>
        ))}
      </ol>
      {previous && previous.releaseId !== feed.activeReleaseId && feed.managementMode === 'managed' && (
        <div className="about-updates-actions">
          <Button variant="tonal" size="sm" disabled={blocked} aria-describedby={blocked ? ROLLBACK_REASON : undefined}
            onClick={() => onRollback(previous.releaseId)}>
            回退到上一版本 v{previous.version}
          </Button>
          {blocked && <p id={ROLLBACK_REASON} className="me-v2-foot" role="note">{rollback?.message}</p>}
        </div>
      )}
    </Disclosure>
  );
}

export function AboutUpdatesPanel() {
  const { data: raw, error, refresh, served, boot } = useUpdates(60_000);
  const data = raw as Feed | undefined;
  const inProgress = busy(data?.state?.status);
  const stale = !!boot && !!served && boot !== served;

  useEffect(() => {
    if (!inProgress) return;
    const timer = window.setInterval(() => refresh(), 1500);
    return () => window.clearInterval(timer);
  }, [inProgress, refresh]);

  const [notice, setNotice] = useState('');
  const [confirm, setConfirm] = useState<string | null>(null);
  const targetId = data?.available?.releaseId ?? data?.state?.targetReleaseId ?? data?.state?.lastRequest?.releaseId ?? null;

  async function run(action: () => Promise<unknown>, done: string) {
    setNotice('');
    try {
      await action();
      setNotice(done);
      notifyUpdates();
      refresh();
    } catch (problem) {
      setNotice(problem instanceof ApiError ? problem.message : '暂时无法完成这次更新操作，请稍后重试。');
    }
  }

  const check = () => void run(() => api('/system/updates?refresh=1').catch((problem: unknown) => {
    if (!(problem instanceof ApiError && problem.status === 409)) throw problem;
  }), '已重新检查。');

  if (!data) {
    return error
      ? <Banner tone="danger">{error}</Banner>
      : <LoadingIndicator inline label="正在读取版本信息…" />;
  }

  return (
    <div className="me-v2-stack about-updates">
      <VersionCard feed={data} onCheck={check} />
      {notice && <Banner tone="info">{notice}</Banner>}
      <UpdateCard feed={data} stale={stale} onApply={() => { if (targetId) void run(() => applyUpdate(targetId), '已开始更新，可以继续使用其他页面。'); }} />
      <History feed={data} onRollback={setConfirm} />
      <ModalDialog
        open={confirm !== null}
        onClose={() => setConfirm(null)}
        title="回退到上一版本？"
        footer={
          <>
            <Button variant="text" onClick={() => setConfirm(null)}>取消</Button>
            <Button variant="filled" onClick={() => {
              const target = confirm;
              setConfirm(null);
              if (target) void run(() => rollbackUpdate(target), '正在回退，完成后刷新即可。');
            }}>确认回退</Button>
          </>
        }
      >
        <p className="me-v2-copy">只会切换程序版本，学习记录与材料保持不变；当前页面里未提交的草稿请先保存。</p>
      </ModalDialog>
    </div>
  );
}
