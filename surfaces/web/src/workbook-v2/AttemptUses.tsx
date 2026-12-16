import { useState } from 'react';
import { Button } from '../ui';
import { useLiveResource } from '../ui/useLiveResource.ts';
import { loadAttemptPermission, type AttemptPermission } from './api.ts';
import type { WorkbookV2Attempt } from './types.ts';

type Props = {
  paperId: string; paperRev: number | undefined; attempt: WorkbookV2Attempt; disabled: boolean;
  onRefresh: () => void;
  onChange: (kind: 'teaching' | 'research', enabled: boolean) => void;
};

export function AttemptUses({ paperId, paperRev, attempt, disabled, onRefresh, onChange }: Props) {
  const { data, loading, error, reload } = useLiveResource({
    fetcher: signal => loadAttemptPermission(paperId, attempt.id, signal),
    enabled: Boolean(paperRev && attempt.rev), requireFreshAccess: true,
  });
  if (loading) return <p className="wbv2-confirm-text" role="status">正在核对本次作答用途…</p>;
  if (error || !paperRev || !attempt.rev || data?.paperId !== paperId || data.attemptId !== attempt.id ||
      data.revision !== attempt.rev || data.paperRev !== paperRev || typeof data.allowed !== 'boolean' ||
      typeof data.teaching !== 'boolean' || typeof data.paperTeaching !== 'boolean') {
    return (
      <div className="wbv2-confirm-actions">
        <span role="status">本次作答用途尚未核实</span>
        <Button size="sm" variant="text" disabled={disabled} onClick={() => { reload(); onRefresh(); }}>重新核对</Button>
      </div>
    );
  }
  return <VerifiedUses permission={data} disabled={disabled} onChange={onChange} />;
}

function VerifiedUses({ permission, disabled, onChange }: Pick<Props, 'disabled' | 'onChange'> & { permission: AttemptPermission }) {
  const [confirming, setConfirming] = useState(false);
  const { teaching, paperTeaching, allowed } = permission;
  const missingPaper = teaching && !paperTeaching;
  const canToggle = permission.canEditTeaching && (teaching && paperTeaching || permission.canGrantTeaching);
  return (
    <section className="wbv2-uses wbv2-confirm-text" aria-label="本次作答用途">
      <div className="wbv2-confirm-actions">
        <strong>本次作答已保存 · {missingPaper ? '仅作答已授权教学' : teaching ? '教学已授权' : '教学未授权'}</strong>
        <label>
          <input type="checkbox" checked={teaching && paperTeaching} disabled={disabled || !canToggle || confirming}
            onChange={event => onChange('teaching', event.currentTarget.checked)} />
          {missingPaper ? '一并授权当前卷面用于教学' : '同伴教学与我主动发起的整理'}
        </label>
        {missingPaper && permission.canEditTeaching && (
          <Button size="sm" variant="text" disabled={disabled || confirming} onClick={() => onChange('teaching', false)}>
            撤回本次作答的教学授权
          </Button>
        )}
      </div>
      <p>
        {paperTeaching ? '当前卷面已授权教学。' : '当前卷面未授权教学。'}
        {missingPaper && '整卷教学未开启。同伴教学与我主动发起的整理仍可按权限使用本次作答。'}
        {!canToggle ? '当前无法切换整卷教学。' : !missingPaper && '开启时一并授权卷面。关闭时保留其他作答所需的卷面授权。'}
        送评和后台授权独立。
      </p>
      <div className="wbv2-confirm-actions">
        <strong>后台教研{allowed ? '已授权' : '未授权'}</strong>
        {!confirming && (
          <Button size="sm" variant="tonal" disabled={disabled}
            onClick={() => allowed ? onChange('research', false) : setConfirming(true)}>
            {allowed ? '撤回后台授权' : '设置后台用途'}
          </Button>
        )}
      </div>
      <p>
        {!allowed ? '本次作答不参与自动巡检。' : teaching
          ? '自动巡检可按设置和题源权限选用本次作答，是否采用尚不确定。'
          : '后台仍可整理复习资料。未授权教学，本次作答不参与自动巡检。'}
      </p>
      {confirming && (
        <div className="wbv2-confirm-actions" role="group" aria-label="确认后台用途">
          <p>允许后台在你不操作时用这次作答和错题整理复习资料。有教学授权时也可供自动巡检。不改变教学选择，可随时撤回。</p>
          <Button size="sm" variant="text" disabled={disabled} onClick={() => setConfirming(false)}>取消</Button>
          <Button size="sm" variant="filled" disabled={disabled} onClick={() => {
            setConfirming(false);
            onChange('research', true);
          }}>确认允许后台教研</Button>
        </div>
      )}
    </section>
  );
}
