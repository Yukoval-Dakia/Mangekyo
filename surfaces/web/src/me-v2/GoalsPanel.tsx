import { useEffect, useRef, useState } from 'react';
import { ApiError, updateTodayGoalStatus, type GoalLifecycleStatus, type TodayGoalSnapshot } from '../api';
import { clearTodayPlanCache } from '../offline/client-store';
import { Icon } from '../icons';
import { Banner, Button, Chip, EmptyState, SurfaceCard, type ChipTone } from '../ui';
import { ReadState, useResource } from '../workspace';
import type { GoalsPanelProps } from './types';

const STATUS_LABEL: Record<GoalLifecycleStatus, string> = {
  active: '进行中',
  paused: '已暂停',
  completed: '已完成',
  exited: '已退出',
};

const STATUS_TONE: Record<GoalLifecycleStatus, ChipTone> = {
  active: 'sage',
  paused: 'amber',
  completed: 'info',
  exited: 'danger',
};

const GOAL_ACTIONS: Record<GoalLifecycleStatus, readonly { status: GoalLifecycleStatus; label: string }[]> = {
  active: [
    { status: 'paused', label: '暂停目标' },
    { status: 'completed', label: '标为完成' },
    { status: 'exited', label: '退出目标' },
  ],
  paused: [
    { status: 'active', label: '恢复进行' },
    { status: 'completed', label: '标为完成' },
    { status: 'exited', label: '退出目标' },
  ],
  completed: [{ status: 'exited', label: '退出目标' }],
  exited: [],
};

export function GoalsPanel({ library, onOpenGoalEditor }: GoalsPanelProps) {
  const tz = encodeURIComponent(Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
  const todayGoal = useResource<{ goal: TodayGoalSnapshot | null }>(`/today?timeZone=${tz}`);
  const [busyStatus, setBusyStatus] = useState<GoalLifecycleStatus | null>(null);
  const [statusNotice, setStatusNotice] = useState('');
  const [statusError, setStatusError] = useState('');
  const prevGoalRef = useRef<string | null | undefined>(library.data?.goal);

  useEffect(() => {
    if (prevGoalRef.current !== library.data?.goal) {
      prevGoalRef.current = library.data?.goal;
      todayGoal.reload();
    }
  }, [library.data?.goal, todayGoal.reload]);

  const goalRecord = todayGoal.data?.goal ?? null;
  const goal = library.data?.goal ?? goalRecord?.text ?? null;
  const actions = goalRecord && goal ? GOAL_ACTIONS[goalRecord.status] : [];

  async function changeStatus(next: GoalLifecycleStatus) {
    if (!goalRecord || busyStatus) return;
    setBusyStatus(next);
    setStatusError('');
    setStatusNotice('');
    try {
      await updateTodayGoalStatus({ id: goalRecord.id, expectedRev: goalRecord.rev, status: next });
      void clearTodayPlanCache();
      setStatusNotice(`目标已更新为「${STATUS_LABEL[next]}」，今日安排将同步刷新。`);
      todayGoal.reload();
      library.reload();
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 409) todayGoal.reload();
      setStatusError(failure instanceof ApiError ? failure.message : '更新目标状态失败，请稍后重试。');
    } finally {
      setBusyStatus(null);
    }
  }

  return (
    <SurfaceCard as="section" className="me-v2-card" aria-labelledby="me-v2-goal-title">
      <div className="me-v2-card-head">
        <div>
          <div className="me-v2-goal-title-row">
            <h2 id="me-v2-goal-title">当前学习目标</h2>
            {goal && goalRecord && (
              <Chip tone={STATUS_TONE[goalRecord.status]}>{STATUS_LABEL[goalRecord.status]}</Chip>
            )}
          </div>
          <p className="me-v2-card-sub">目标会引导同伴与后台备课围绕「你最近想弄懂的事」展开。</p>
        </div>
        {onOpenGoalEditor && (
          <Button variant="filled" icon={<Icon name="plus" />} onClick={onOpenGoalEditor}>
            {goal ? '修改目标' : '写下目标'}
          </Button>
        )}
      </div>

      <ReadState resource={library} />

      {library.data && (
        goal ? (
          <>
            <blockquote className="me-v2-goal-text">
              <p>{goal}</p>
            </blockquote>
            {actions.length > 0 && (
              <div className="me-v2-goal-actions" role="group" aria-label="目标状态管理">
                {actions.map(action => (
                  <Button
                    key={action.status}
                    variant={action.status === 'exited' ? 'text' : 'tonal'}
                    size="sm"
                    disabled={busyStatus !== null}
                    loading={busyStatus === action.status}
                    onClick={() => void changeStatus(action.status)}
                  >
                    {action.label}
                  </Button>
                ))}
              </div>
            )}
            {goalRecord?.status === 'exited' && (
              <p className="me-v2-foot">此目标已退出，不再驱动自动备课；需要新方向时点击「修改目标」。</p>
            )}
            {statusNotice && <Banner tone="sage">{statusNotice}</Banner>}
            {statusError && <Banner tone="danger">{statusError}</Banner>}
          </>
        ) : (
          <EmptyState
            compact
            title="还没有设定学习目标"
            description="写下你最近想弄懂的一件事，它会出现在「今天」页顶，陪伴每一次练习与对话。"
            action={onOpenGoalEditor ? (
              <Button variant="tonal" onClick={onOpenGoalEditor}>设定一个近期目标</Button>
            ) : undefined}
          />
        )
      )}

      {goal && (
        <p className="me-v2-foot">
          不预测单一考试总分；具体掌握度与错因对账可在「学情与对账」逐项查看原题证据。
        </p>
      )}
    </SurfaceCard>
  );
}
