import { useMemo } from 'react';
import type { OnboardingStreamStageId } from '../api';
import {
  ONBOARDING_FINDING_KIND_LABELS,
  countFindings,
  mapErrorNext,
  type OnboardingFindingItem,
  type OnboardingWorkbenchState,
} from './stream-types';

export type GeneratingWorkbenchError = {
  message: string;
  code?: string | undefined;
  next?: string | undefined;
  stage?: OnboardingStreamStageId | undefined;
};

export interface GeneratingWorkbenchProps {
  state: OnboardingWorkbenchState;
  error: GeneratingWorkbenchError | null;
  running: boolean;
  runStartedAt: number | null;
  currentDate?: string | undefined;
  timeZone?: string | undefined;
  onCancel: () => void;
  onRetry: () => void;
  onOffline: () => void;
  onOpenSettings?: (() => void) | undefined;
}

const LEARNER_STAGE_LABELS: Record<OnboardingStreamStageId, string> = {
  connect: '了解你的学习背景',
  profile_exams: '整理目标和考试时间',
  disciplines_plan: '安排每天的学习节奏',
  knowledge_graph: '梳理知识脉络',
  starter_questions: '准备第一组练习',
  verify: '核对学习方案',
};

function FindingCard({ finding }: { finding: OnboardingFindingItem }) {
  const kindLabel = ONBOARDING_FINDING_KIND_LABELS[finding.kind] ?? finding.kind;
  return (
    <li className={`ob-finding ob-finding--${finding.kind}`}>
      <span className="ob-finding-kind">{kindLabel}</span>
      <span className="ob-finding-body">
        <span className="ob-finding-label">{finding.label}</span>
        {finding.detail && <span className="ob-finding-detail">{finding.detail}</span>}
      </span>
    </li>
  );
}

export function GeneratingWorkbench({
  state,
  error,
  running,
  onCancel,
  onRetry,
  onOffline,
  onOpenSettings,
}: GeneratingWorkbenchProps) {
  const activeStage = useMemo(() =>
    state.stages.find(stage => stage.status === 'active') ??
    [...state.stages].reverse().find(stage => stage.status === 'done') ??
    state.stages[0],
  [state.stages]);

  const completedStages = state.stages.filter(stage => stage.status === 'done').length;
  const progress = state.stages.length ? Math.round((completedStages / state.stages.length) * 100) : 0;
  const totals = useMemo(() => countFindings(state.stages), [state.stages]);
  const totalsLabel = useMemo(() => {
    const parts: string[] = [];
    if (totals.subject > 0) parts.push(`${totals.subject} 个学科方向`);
    if (totals.exam > 0) parts.push(`${totals.exam} 个考试节点`);
    if (totals.concept > 0) parts.push(`${totals.concept} 个知识点`);
    if (totals.edge > 0) parts.push(`${totals.edge} 条知识关联`);
    if (totals.question > 0) parts.push(`${totals.question} 道起步练习`);
    if (totals.goal > 0) parts.push(`${totals.goal} 个学习目标`);
    if (totals.repair > 0) parts.push(`${totals.repair} 处核对修正`);
    return parts.join(' · ');
  }, [totals]);
  const findings = useMemo(() => state.stages.flatMap(stage => stage.findings).slice(-10).reverse(), [state.stages]);
  const activeLabel = activeStage ? LEARNER_STAGE_LABELS[activeStage.id] : LEARNER_STAGE_LABELS.connect;
  const errorNextText = error ? mapErrorNext(error.next ?? undefined) : null;

  return (
    <section className="ob-preparing" aria-busy={running} aria-label="正在准备学习空间">
      <header className="ob-preparing-head">
        <p className="ob-kicker">正在为你准备专属学习空间</p>
        <h1>{error ? '还差一点就准备好了' : activeLabel}</h1>
        <p>
          不用守在这里。整理完成后会先给你一版可以修改的方案，确认前不会改动你的学习记录。
        </p>
      </header>

      <div
        className="ob-preparing-progress"
        role="progressbar"
        aria-label="学习空间准备进度"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={progress}
      >
        <span style={{ width: `${progress}%` }} />
      </div>

      <ol className="ob-preparing-steps" aria-label="准备进度">
        {state.stages.map(stage => (
          <li key={stage.id} data-status={stage.status}>
            <span className="ob-preparing-dot" aria-hidden="true" />
            <span>{LEARNER_STAGE_LABELS[stage.id]}</span>
          </li>
        ))}
      </ol>

      {findings.length > 0 ? (
        <section className="ob-preparing-findings" aria-label="已经整理的内容">
          <div className="ob-preparing-findings-head">
            <h2>已经整理出</h2>
            {totalsLabel && <span>{totalsLabel}</span>}
          </div>
          <ul className="ob-findings-list">
            {findings.map(finding => <FindingCard key={finding.id} finding={finding} />)}
          </ul>
        </section>
      ) : (
        <p className="ob-preparing-note">正在阅读你提供的背景。准备好后会先给你看一版可修改的方案。</p>
      )}

      {error && (
        <div className="ob-fail" role="alert">
          <p className="ob-fail-title">还没能准备完成</p>
          <p className="ob-fail-message">{error.message || '这次没有完成，可以重试。'}</p>
          {errorNextText && <p className="ob-fail-next">{errorNextText}</p>}
          <div className="ob-actions">
            <button type="button" className="ob-btn ob-btn--primary" onClick={onRetry}>
              再试一次
            </button>
            {onOpenSettings && (
              <button type="button" className="ob-btn ob-btn--tonal" onClick={onOpenSettings}>
                检查模型设置
              </button>
            )}
            <button type="button" className="ob-btn ob-btn--tonal" onClick={onOffline}>
              先用离线方案
            </button>
            <button type="button" className="ob-btn ob-btn--ghost" onClick={onCancel}>
              返回修改
            </button>
          </div>
        </div>
      )}

      <footer className="ob-preparing-foot">
        <span>完成后会进入方案确认，不会自动应用。</span>
        <div>
          <button type="button" className="ob-btn ob-btn--tonal ob-btn--sm" onClick={onOffline}>
            先手动配置
          </button>
          <button type="button" className="ob-btn ob-btn--ghost ob-btn--sm" onClick={onCancel}>
            返回修改
          </button>
        </div>
      </footer>
    </section>
  );
}
