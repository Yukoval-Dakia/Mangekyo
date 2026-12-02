import { useEffect, useMemo, useState } from 'react';
import type { OnboardingStreamStageId } from '../api';
import { Button, Chip, SurfaceCard } from '../ui';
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
  onCancel: () => void;
  onRetry: () => void;
  onOffline: () => void;
  onOpenSettings?: (() => void) | undefined;
}

const LEARNER_STAGE_LABELS: Record<OnboardingStreamStageId, string> = {
  connect: '了解你的学习背景',
  profile_exams: '整理目标和考试日程',
  disciplines_plan: '安排每天的学习节奏',
  knowledge_graph: '梳理知识脉络',
  starter_questions: '准备第一组摸底练习',
  verify: '核对学习方案',
};

function FindingCard({ finding }: { finding: OnboardingFindingItem }) {
  const kindLabel = ONBOARDING_FINDING_KIND_LABELS[finding.kind] ?? finding.kind;
  const tone = finding.kind === 'subject' || finding.kind === 'discipline' || finding.kind === 'goal'
    ? 'sage'
    : finding.kind === 'repair'
      ? 'amber'
      : 'neutral';
  return (
    <li className="ob-finding">
      <Chip tone={tone}>{kindLabel}</Chip>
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
  runStartedAt,
  onCancel,
  onRetry,
  onOffline,
  onOpenSettings,
}: GeneratingWorkbenchProps) {
  const [elapsedSec, setElapsedSec] = useState(0);

  useEffect(() => {
    if (!running || !runStartedAt) return;
    setElapsedSec(Math.max(0, Math.floor((Date.now() - runStartedAt) / 1000)));
    const timer = window.setInterval(() => {
      setElapsedSec(Math.max(0, Math.floor((Date.now() - runStartedAt) / 1000)));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [running, runStartedAt]);

  const activeStage = useMemo(() =>
    state.stages.find(stage => stage.status === 'active') ??
    [...state.stages].reverse().find(stage => stage.status === 'done') ??
    state.stages[0],
  [state.stages]);

  const completedStages = state.stages.filter(stage => stage.status === 'done').length;
  const baseProgress = state.stages.length ? (completedStages / state.stages.length) * 100 : 0;
  const progress = running
    ? Math.min(95, Math.max(12, Math.round(baseProgress + (activeStage?.findings.length ? Math.min(12, activeStage.findings.length * 2) : 4))))
    : Math.round(baseProgress);

  const totals = useMemo(() => countFindings(state.stages), [state.stages]);
  const totalsLabel = useMemo(() => {
    const parts: string[] = [];
    if (totals.subject > 0) parts.push(`${totals.subject} 个学科`);
    if (totals.exam > 0) parts.push(`${totals.exam} 场考试`);
    if (totals.concept > 0) parts.push(`${totals.concept} 个知识点`);
    if (totals.edge > 0) parts.push(`${totals.edge} 条关联`);
    if (totals.question > 0) parts.push(`${totals.question} 道摸底题`);
    if (totals.goal > 0) parts.push(`${totals.goal} 项目标`);
    if (totals.repair > 0) parts.push(`${totals.repair} 处修正`);
    return parts.join(' · ');
  }, [totals]);

  const findings = useMemo(
    () => state.stages.flatMap(stage => stage.findings).slice(-10).reverse(),
    [state.stages],
  );
  const activeLabel = activeStage ? LEARNER_STAGE_LABELS[activeStage.id] : LEARNER_STAGE_LABELS.connect;
  const errorNextText = error ? mapErrorNext(error.next ?? undefined) : null;
  const preferSettings = Boolean(error && error.next === 'settings' && onOpenSettings);
  const preferOffline = Boolean(error && error.next === 'offline_manual');

  return (
    <SurfaceCard as="section" tone="lowest" className="ob-preparing" aria-busy={running} aria-label="正在准备学习空间">
      <header className="ob-preparing-head">
        <div className="ob-preparing-kicker-row">
          <p className="ob-kicker">正在为你准备专属学习空间</p>
          {running && runStartedAt && (
            <span className="ob-elapsed tnum">已用 {elapsedSec} 秒 · 通常约 20–40 秒</span>
          )}
        </div>
        <h1>{error ? '还差一点就准备好了' : activeLabel}</h1>
        <p>
          {activeStage?.detail || '整理完成后会先给你一版可自由修改的方案，确认前不会改动你的学习记录。'}
        </p>
      </header>

      <div
        className="ob-preparing-progress"
        data-running={running || undefined}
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
        <section className="ob-preparing-findings" aria-label="已经整理的内容" aria-live="polite">
          <div className="ob-preparing-findings-head">
            <h2>已经整理出</h2>
            {totalsLabel && <span>{totalsLabel}</span>}
          </div>
          <ul className="ob-findings-list">
            {findings.map(finding => <FindingCard key={finding.id} finding={finding} />)}
          </ul>
        </section>
      ) : !error ? (
        <p className="ob-preparing-note">正在阅读你提供的背景，马上为你生成可调整的初始方案。</p>
      ) : null}

      {error ? (
        <div className="ob-fail" role="alert">
          <p className="ob-fail-title">还没能准备完成</p>
          <p className="ob-fail-message">{error.message || '这次没有完成，可以直接重试。'}</p>
          {errorNextText && <p className="ob-fail-next">{errorNextText}</p>}
          <div className="ob-actions">
            {preferSettings && onOpenSettings && (
              <Button variant="filled" onClick={onOpenSettings}>检查模型设置</Button>
            )}
            {preferOffline && (
              <Button variant="filled" onClick={onOffline}>先用离线基础方案</Button>
            )}
            <Button variant={preferSettings || preferOffline ? 'tonal' : 'filled'} onClick={onRetry}>
              再试一次
            </Button>
            {!preferSettings && onOpenSettings && (
              <Button variant="tonal" onClick={onOpenSettings}>检查模型设置</Button>
            )}
            {!preferOffline && (
              <Button variant="tonal" onClick={onOffline}>先用离线方案</Button>
            )}
            <Button variant="text" onClick={onCancel}>返回修改</Button>
          </div>
        </div>
      ) : (
        <footer className="ob-preparing-foot">
          <span>完成后会进入方案确认，不会自动写入。</span>
          <div className="ob-foot-actions">
            <Button variant="tonal" size="sm" onClick={onOffline}>先手动配置</Button>
            <Button variant="text" size="sm" onClick={onCancel}>返回修改</Button>
          </div>
        </footer>
      )}
    </SurfaceCard>
  );
}
