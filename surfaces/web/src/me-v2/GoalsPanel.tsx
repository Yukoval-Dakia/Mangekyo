import { useEffect, useRef, useState } from 'react';
import { ApiError, remember, updateTodayGoalStatus, type GoalLifecycleStatus, type TodayGoalSnapshot } from '../api';
import { Icon } from '../icons';
import { ReadState, useResource } from '../workspace';
import type { GoalsPanelProps } from './types';

type ExamScoreForecast = { kind: 'unknown'; detail: string } |
  { kind: 'interval'; examTitle: string; low: number; high: number; maximum: number;
    basisSummary: string; calibrationMae: number; disclaimer: string };

const STATUS_LABEL: Record<GoalLifecycleStatus, string> = {
  active: '进行中', paused: '已暂停', completed: '已完成', exited: '已退出',
};
const GOAL_ACTIONS: Record<GoalLifecycleStatus, readonly { status: GoalLifecycleStatus; label: string }[]> = {
  active: [{ status: 'paused', label: '暂停目标' }, { status: 'completed', label: '标为完成' }, { status: 'exited', label: '退出目标' }],
  paused: [{ status: 'active', label: '恢复进行' }, { status: 'completed', label: '标为完成' }, { status: 'exited', label: '退出目标' }],
  completed: [{ status: 'exited', label: '退出目标' }],
  exited: [],
};

export function GoalsPanel({ library, onOpenGoalEditor }: GoalsPanelProps) {
  const tz = encodeURIComponent(Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
  const forecast = useResource<ExamScoreForecast>('/plan/exam-forecast');
  const todayGoal = useResource<{ goal: TodayGoalSnapshot | null }>(`/today?timeZone=${tz}`);
  const [busyStatus, setBusyStatus] = useState<GoalLifecycleStatus | null>(null);
  const [statusNotice, setStatusNotice] = useState('');
  const [statusError, setStatusError] = useState('');
  const prevGoalRef = useRef<string | null | undefined>(library.data?.goal);
  useEffect(() => {
    if (prevGoalRef.current !== library.data?.goal) { prevGoalRef.current = library.data?.goal; todayGoal.reload(); }
  }, [library.data?.goal, todayGoal.reload]);
  const goalRecord = todayGoal.data?.goal ?? null;
  const goal = library.data?.goal ?? goalRecord?.text ?? null;
  const actions = goalRecord && goal ? GOAL_ACTIONS[goalRecord.status] : [];
  async function changeStatus(next: GoalLifecycleStatus) {
    if (!goalRecord || busyStatus) return;
    setBusyStatus(next); setStatusError(''); setStatusNotice('');
    try {
      await updateTodayGoalStatus({ id: goalRecord.id, expectedRev: goalRecord.rev, status: next });
      remember('today-plan-cache', null);
      setStatusNotice(`目标已更新为「${STATUS_LABEL[next]}」，今日安排将同步刷新。`);
      todayGoal.reload(); library.reload();
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 409) todayGoal.reload();
      setStatusError(failure instanceof ApiError ? failure.message : '更新目标状态失败，请稍后重试。');
    } finally { setBusyStatus(null); }
  }

  return (
    <>
      <section className="me-v2-card me-v2-goal" aria-labelledby="me-v2-goal-title">
        <div className="me-v2-card-head">
          <div>
            <div className="me-v2-goal-title-row">
              <h2 id="me-v2-goal-title">当前学习目标</h2>
              {goal && goalRecord && (
                <span className={`me-v2-goal-badge me-v2-goal-badge--${goalRecord.status}`}>
                  {STATUS_LABEL[goalRecord.status]}
                </span>
              )}
            </div>
            <p className="me-v2-card-sub">目标会引导同伴与后台教研围绕「你最近想弄懂的事」展开。</p>
          </div>
          {onOpenGoalEditor && (
            <button type="button" className="me-v2-pill-button" onClick={onOpenGoalEditor}>
              <Icon name="plus" />
              {goal ? '修改目标' : '写下目标'}
            </button>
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
                    <button key={action.status} type="button" className="me-v2-tonal me-v2-campaign-reset"
                      disabled={busyStatus !== null} onClick={() => void changeStatus(action.status)}>
                      {busyStatus === action.status ? '处理中…' : action.label}
                    </button>
                  ))}
                </div>
              )}
              {goalRecord?.status === 'exited' && (
                <p className="me-v2-foot">此目标已退出，不再驱动自动备课；如需新方向可点击「修改目标」。</p>
              )}
              {statusNotice && <p role="status" className="me-v2-campaign-notice is-ok">{statusNotice}</p>}
              {statusError && <p role="alert" className="me-v2-alert">{statusError}</p>}
            </>
          ) : (
            <div className="me-v2-empty">
              <h3>还没有设定学习目标</h3>
              <p>写下你最近希望弄懂的一件事。它会出现在「今天」页顶，陪伴每一次练习与对话。</p>
              {onOpenGoalEditor && (
                <button type="button" className="me-v2-tonal" onClick={onOpenGoalEditor}>
                  设定一个近期目标
                </button>
              )}
            </div>
          )
        )}
        {goal && (
          <p className="me-v2-foot">
            节奏的分配来自「今天」页的安排；想调整强度时，直接修改目标即可。
          </p>
        )}
      </section>
      <section className="me-v2-card" aria-labelledby="me-v2-exam-forecast-title">
        <h2 id="me-v2-exam-forecast-title">考试总分预测</h2>
        <ReadState resource={forecast} />
        {forecast.data?.kind === 'unknown' && <p>暂不预测总分：{forecast.data.detail}</p>}
        {forecast.data?.kind === 'interval' && <>
          <h3>{forecast.data.examTitle}</h3>
          <p><strong>{forecast.data.low}–{forecast.data.high}</strong> / {forecast.data.maximum} 分</p>
          <p>{forecast.data.basisSummary} 对账平均绝对误差 {(100 * forecast.data.calibrationMae).toFixed(1)} 个百分点。</p>
          <p className="me-v2-foot">{forecast.data.disclaimer}</p>
        </>}
      </section>
    </>
  );
}
