import { useState, type ReactNode } from 'react';
import type { AuthoringUiError } from '../api';
import { AuthoringFeedback } from '../AuthoringFeedback';
import { Icon } from '../icons';
import { nextIsoDay } from '../shared/format-time';
import { Button, CalmEmptyCard, Chip, Disclosure, SegmentedItem, SurfaceCard } from '../ui';
import { cleanHumanText } from './shared';
import {
  actionVerb, conceptRecordHref, isConceptCandidate, kindLabel, openLink, todayParams,
  type ActiveRoom, type ActivityRef, type Duration, type PlanRulePayload, type ResumeBreadcrumbSnapshot,
  type RuleAction, type ScheduledEntry, type StoredRule, type TodayCandidate,
  type TodayMode, type TodayPlanItem, type TodayReentryPlan,
} from './today-types';

export type ExtendedRulePayload = PlanRulePayload & {
  title?: string; scope?: string[]; weights?: { topic: string; weight: number }[];
  warmup?: { timeZone: string; open: { kind: 'activity' | 'pack'; id: string; rev: number } };
};
export type TomorrowWarmupView = {
  readonly day: string; readonly timeZone: string; readonly state: 'suggested' | 'locked' | 'empty' | 'unavailable';
  readonly activityId?: string; readonly title?: string; readonly minutes?: number;
  readonly open?: { readonly kind: 'activity' | 'pack'; readonly id: string; readonly rev: number };
};
export type TriagePolicyEntryView = {
  readonly scopeId: string; readonly label?: string; readonly tier: 'core' | 'focus' | 'capped' | 'parked';
  readonly capBoundary?: string; readonly revisitCondition?: string;
};
export type PostExamAttributionItemView = {
  readonly scopeId: string; readonly scopeLabel: string; readonly attribution: 'planned_concession' | 'unexpected_gap';
  readonly guiltFree: boolean; readonly label: string; readonly note?: string;
};
export type OpenedOfflinePack = {
  readonly id: string; readonly rev: number; readonly source: string;
  readonly title: string; readonly prompt: string; readonly choices: readonly string[];
};

export function classifyExamLossScopes(
  scopes: readonly { readonly scopeId: string; readonly label?: string }[],
  entries: readonly TriagePolicyEntryView[],
): {
  readonly plannedConcessions: readonly PostExamAttributionItemView[];
  readonly unexpectedGaps: readonly PostExamAttributionItemView[];
} {
  const byId = new Map(entries.map(e => [e.scopeId, e]));
  const plannedConcessions: PostExamAttributionItemView[] = [];
  const unexpectedGaps: PostExamAttributionItemView[] = [];
  const seen = new Set<string>();
  const rawScopes = scopes.length ? scopes : entries.map(e => ({ scopeId: e.scopeId, ...(e.label ? { label: e.label } : {}) }));
  for (const s of rawScopes) {
    const scopeId = s.scopeId.trim();
    if (!scopeId || seen.has(scopeId)) continue;
    seen.add(scopeId);
    const entry = byId.get(scopeId);
    const tier = entry?.tier ?? 'core';
    const scopeLabel = s.label?.trim() || entry?.label?.trim() || scopeId;
    if (tier === 'capped' || tier === 'parked') {
      const note = tier === 'capped'
        ? entry?.capBoundary ? `按封顶边界执行（${entry.capBoundary}）` : '已设封顶边界，策略性放行'
        : entry?.revisitCondition ? `战略挂起，复议条件：${entry.revisitCondition}` : '已战略挂起，不计入追账';
      plannedConcessions.push({ scopeId, scopeLabel, attribution: 'planned_concession', guiltFree: true, label: '计划内放行', note });
    } else {
      unexpectedGaps.push({ scopeId, scopeLabel, attribution: 'unexpected_gap', guiltFree: false, label: '核心盘失分' });
    }
  }
  return { plannedConcessions, unexpectedGaps };
}

const vocabSessionHref = (ref: ActivityRef, mode: string, duration: Duration | undefined) =>
  ref.kind === 'vocab' && ref.id === 'session' ? '/memorize/session?plan=today&from=/today' : openLink(ref, mode, duration);

function primaryLabel(candidate: TodayCandidate, roamActive?: boolean): string {
  if (candidate.state === 'in-progress') return '继续';
  if (candidate.open?.kind === 'material') return '打开原件';
  if (roamActive) return '轻松看看';
  if (candidate.kind === 'probe') return '开始摸底';
  return candidate.kind === 'review' ? '开始练习' : actionVerb(candidate);
}

export function plainWhySentence(entry: ScheduledEntry): string {
  const text = entry.why.map(cleanHumanText).find(Boolean) ?? cleanHumanText(entry.candidate.reason);
  if (text) return text;
  const kind = kindLabel[entry.candidate.kind] ?? '练习';
  return entry.candidate.minutes > 0 ? `${kind}，约 ${entry.candidate.minutes} 分钟。` : `顺手完成这项${kind}。`;
}

type TaskCardProps = {
  entry: ScheduledEntry; mode: TodayMode; duration: Duration | undefined; roamActive?: boolean | undefined;
  issuingConceptId: string; conceptIssueError?: { conceptId: string; message: string } | null;
  onStartConceptPractice: (candidate: TodayCandidate) => void;
  onOpenPack?: ((ref: ActivityRef) => void) | undefined;
  onSignalFriction?: ((candidate: TodayCandidate) => void) | undefined;
  onNavigate?: ((href: string) => void) | undefined;
};

function TaskActionButton({
  candidate, mode, duration, roamActive, issuingConceptId, featured, onStartConceptPractice, onOpenPack, onNavigate,
}: {
  candidate: TodayCandidate; mode: TodayMode; duration: Duration | undefined; roamActive?: boolean | undefined;
  issuingConceptId: string; featured?: boolean; onStartConceptPractice: (c: TodayCandidate) => void;
  onOpenPack?: ((ref: ActivityRef) => void) | undefined; onNavigate?: ((href: string) => void) | undefined;
}) {
  const variant = featured ? 'filled' : 'tonal';
  const size = featured ? 'md' : 'sm';
  const trailingIcon = featured ? <Icon name="arrow" /> : undefined;
  const conceptPractice = isConceptCandidate(candidate);
  if (!roamActive && conceptPractice && (candidate.linkedQuestionCount ?? 0) > 0) {
    const issuing = issuingConceptId === candidate.open!.id;
    return (
      <Button
        variant={variant} size={size} loading={issuing} disabled={issuingConceptId !== ''}
        trailingIcon={trailingIcon} onClick={() => onStartConceptPractice(candidate)}
      >{issuing ? '正在组题…' : primaryLabel(candidate, roamActive)}</Button>
    );
  }
  if (conceptPractice) {
    return (
      <Button variant={variant} size={size} trailingIcon={trailingIcon} href={conceptRecordHref(candidate)} onNavigate={onNavigate}>
        了解概念
      </Button>
    );
  }
  if (candidate.open?.kind === 'pack' && onOpenPack) {
    const packRef = candidate.open;
    return (
      <Button variant={variant} size={size} trailingIcon={trailingIcon} onClick={() => onOpenPack(packRef)}>
        {primaryLabel(candidate, roamActive)}
      </Button>
    );
  }
  const openHref = candidate.open ? vocabSessionHref(candidate.open, mode, duration) : null;
  if (!openHref) return null;
  return (
    <Button variant={variant} size={size} trailingIcon={trailingIcon} href={openHref} onNavigate={onNavigate}>
      {primaryLabel(candidate, roamActive)}
    </Button>
  );
}

function ConceptIssueAlert({
  error, candidate, issuingConceptId, label, onRetry,
}: {
  error: { conceptId: string; message: string } | null | undefined;
  candidate: TodayCandidate; issuingConceptId: string; label: string; onRetry: (c: TodayCandidate) => void;
}) {
  if (!error || error.conceptId !== candidate.open?.id) return null;
  return (
    <p className="tv2-error" role="alert">
      {error.message}{' '}
      <button type="button" className="tv2-inline-link" disabled={issuingConceptId !== ''} onClick={() => onRetry(candidate)}>
        {label}
      </button>
    </p>
  );
}

function FocusCard({
  ariaLabel = '今日主焦点', chips, title, why, actions, extra,
}: {
  ariaLabel?: string; chips: ReactNode; title: string; why?: string; actions: ReactNode; extra?: ReactNode;
}) {
  return (
    <SurfaceCard as="section" tone="primary" className="tv2-focus" aria-label={ariaLabel}>
      <div className="tv2-focus-chips">{chips}</div>
      <h2>{title}</h2>
      {why && <p className="tv2-focus-why">{why}</p>}
      <div className="tv2-focus-actions">{actions}</div>
      {extra}
    </SurfaceCard>
  );
}

function ReadyRow({
  title, why, action, done, extra,
}: { title: string; why: string; action: ReactNode; done?: boolean; extra?: ReactNode }) {
  return (
    <SegmentedItem className="tv2-ready-item" data-done={done || undefined}>
      <div className="tv2-ready-row">
        <div className="tv2-ready-copy"><strong>{title}</strong><p className="tv2-ready-why">{why}</p></div>
        <div className="tv2-ready-action">{action}</div>
      </div>
      {extra}
    </SegmentedItem>
  );
}

export function ResumeCard({
  snapshot, onFocusDraft, onNavigate,
}: {
  snapshot: ResumeBreadcrumbSnapshot;
  onFocusDraft?: ((s: ResumeBreadcrumbSnapshot) => void) | undefined;
  onNavigate?: ((href: string) => void) | undefined;
}) {
  const detail = [snapshot.itemLabel?.trim(), snapshot.draftExcerpt?.trim()].filter(Boolean).join(' · ');
  const arrow = <Icon name="arrow" />;
  return (
    <FocusCard
      ariaLabel="继续上次" chips={<Chip tone="amber">上次停在这里</Chip>}
      title={snapshot.activityTitle?.trim() || '继续上次的学习'} why={detail}
      actions={
        onFocusDraft ? (
          <Button variant="filled" trailingIcon={arrow} onClick={() => onFocusDraft(snapshot)}>接着继续</Button>
        ) : snapshot.href ? (
          <Button variant="filled" trailingIcon={arrow} href={snapshot.href} onNavigate={onNavigate}>接着继续</Button>
        ) : null
      }
    />
  );
}

export function FocusRoomCard({ room, onNavigate }: { room: ActiveRoom; onNavigate?: ((href: string) => void) | undefined }) {
  const readyHandout = Boolean(room.handoutReady || room.preparedByJobId);
  return (
    <FocusCard
      chips={
        <>
          <Chip tone="sage">{readyHandout ? '已备好活讲义 · 立即开讲' : '进行中的课堂'}</Chip>
          {room.blockCount ? <Chip>{room.blockCount} 块讲义</Chip> : null}
        </>
      }
      title={room.topic.trim() || '未命名课堂'}
      why={
        readyHandout
          ? '后台已编排好完整活讲义（讲解 + 真题 + 交互图解），点开即讲。'
          : room.activeStepTitle ? `上次停在：${room.activeStepTitle}` : '顺着上次的讲义与思路继续。'
      }
      actions={
        <Button variant="filled" trailingIcon={<Icon name="arrow" />} href={`/classroom/${room.id}`} onNavigate={onNavigate}>
          {readyHandout ? '立即开讲' : '继续课堂'}
        </Button>
      }
    />
  );
}

export function FocusTaskCard({
  entry, mode, duration, roamActive, issuingConceptId, conceptIssueError,
  onStartConceptPractice, onOpenPack, onSignalFriction, onNavigate,
}: TaskCardProps) {
  const { candidate } = entry;
  return (
    <FocusCard
      chips={
        <>
          <Chip tone="sage">{roamActive ? '只听不考 · 轻看' : (kindLabel[candidate.kind] ?? '今日重点')}</Chip>
          {candidate.minutes > 0 && <Chip>约 {candidate.minutes} 分钟</Chip>}
        </>
      }
      title={candidate.title} why={plainWhySentence(entry)}
      actions={
        <>
          <TaskActionButton
            candidate={candidate} mode={mode} duration={duration} roamActive={roamActive}
            issuingConceptId={issuingConceptId} featured
            onStartConceptPractice={onStartConceptPractice} onOpenPack={onOpenPack} onNavigate={onNavigate}
          />
          {onSignalFriction && !roamActive && (
            <Button variant="text" size="sm" onClick={() => onSignalFriction(candidate)}>今天状态卡住了？</Button>
          )}
        </>
      }
      extra={
        <ConceptIssueAlert
          error={conceptIssueError} candidate={candidate} issuingConceptId={issuingConceptId}
          label="重试组题" onRetry={onStartConceptPractice}
        />
      }
    />
  );
}

export function ReadyTaskItem({
  entry, mode, duration, roamActive, issuingConceptId, conceptIssueError, onStartConceptPractice, onOpenPack, onNavigate,
}: TaskCardProps) {
  const { candidate } = entry;
  const completed = candidate.state === 'completed';
  return (
    <ReadyRow
      title={candidate.title} why={plainWhySentence(entry)} done={completed}
      action={
        completed ? <Chip tone="sage">已完成</Chip> : (
          <TaskActionButton
            candidate={candidate} mode={mode} duration={duration} roamActive={roamActive}
            issuingConceptId={issuingConceptId} onStartConceptPractice={onStartConceptPractice}
            onOpenPack={onOpenPack} onNavigate={onNavigate}
          />
        )
      }
      extra={
        <ConceptIssueAlert
          error={conceptIssueError} candidate={candidate} issuingConceptId={issuingConceptId}
          label="重试" onRetry={onStartConceptPractice}
        />
      }
    />
  );
}

export function ReadyMemorizeItem({
  count, minutes, featured = false, onNavigate,
}: { count: number; minutes: number; featured?: boolean; onNavigate?: ((href: string) => void) | undefined }) {
  const href = '/memorize/session?deck=personal&from=/today';
  if (featured) {
    return (
      <FocusCard
        chips={<><Chip tone="sage">词句复习</Chip><Chip>约 {minutes} 分钟</Chip></>}
        title={`复习 ${count} 条个人词句`} why="这批生词和句子快到遗忘点，顺手过一遍最省力。"
        actions={<Button variant="filled" trailingIcon={<Icon name="arrow" />} href={href} onNavigate={onNavigate}>开始复习</Button>}
      />
    );
  }
  return (
    <ReadyRow
      title="个人词句复习" why={`${count} 条待回看，约 ${minutes} 分钟，趁遗忘前过一遍。`}
      action={<Button variant="tonal" size="sm" href={href} onNavigate={onNavigate}>开始</Button>}
    />
  );
}

export function TodayEmptyStart({
  emptyLibrary, hasGoal, roamActive, expiredWindowLabel, authoringToday, authoringTodayError,
  onAuthorTodayPaper, onOpenOnboarding, onNavigate, navigateTo,
}: {
  emptyLibrary?: boolean | undefined; hasGoal?: boolean | undefined; roamActive?: boolean | undefined;
  expiredWindowLabel?: string | undefined; authoringToday: boolean; authoringTodayError: AuthoringUiError | null;
  onAuthorTodayPaper: () => void; onOpenOnboarding?: (() => void) | undefined;
  onNavigate?: ((href: string) => void) | undefined; navigateTo: (href: string) => void;
}) {
  const intakeBtn = <Button variant="tonal" href="/intake" onNavigate={onNavigate}>交入一份材料</Button>;
  const arrow = <Icon name="arrow" />;
  const card = roamActive
    ? {
        title: '今天只听不考，不用急着做题',
        description: '下方已备好 5 分钟零公式通勤串讲和 1 页 A4 口袋折叠卡，放空听一遍就算照顾好今天。',
        offlineAction: <Button variant="tonal" href="/intake" onNavigate={onNavigate}>随手留一条课后语音</Button>,
      }
    : expiredWindowLabel
      ? {
          title: `今天的固定学习时段（${expiredWindowLabel}）已过`,
          description: '你的学习目标、学科和摸底题都已就绪。想早点休息可以明天继续；如果现在有空，随时可以临时加练。',
          action: (
            <Button variant="filled" trailingIcon={arrow} href={'/today?' + todayParams('any', '15min')} onNavigate={onNavigate}>
              现在临时练 15 分钟
            </Button>
          ),
          offlineAction: intakeBtn,
        }
      : hasGoal || !emptyLibrary
        ? {
            title: '今天暂时没有待办任务',
            description: '你的学习空间已就绪，可以直接生成一份针对性练习，或展开下方离屏资料轻松听一遍。',
            action: (
              <Button variant="filled" trailingIcon={arrow} loading={authoringToday} onClick={onAuthorTodayPaper}>
                {authoringToday ? '正在组卷…' : '生成一份练习'}
              </Button>
            ),
            offlineAction: intakeBtn,
          }
        : {
            title: '先设置你的学习目标，或交入一份材料',
            description: '告诉我你在学什么，或拍一张卷子、传一份讲义，今天就能直接开始。',
            action: onOpenOnboarding ? (
              <Button variant="filled" trailingIcon={arrow} onClick={onOpenOnboarding}>开始快速设置</Button>
            ) : (
              <Button variant="filled" trailingIcon={arrow} href="/intake" onNavigate={onNavigate}>交入一份材料</Button>
            ),
            offlineAction: onOpenOnboarding ? intakeBtn : undefined,
          };
  return (
    <>
      <CalmEmptyCard {...card} />
      {authoringTodayError && !roamActive && !expiredWindowLabel && (
        <AuthoringFeedback error={authoringTodayError} className="tv2-error" linkClassName="tv2-inline-link" onNavigate={navigateTo} />
      )}
    </>
  );
}

export function TodayReentryCard({
  reentryPlan, maxMinutes, offline, locked, probeOptIn, issuingConceptId, canRest, onEnableProbe, onIssueConcept, onRest,
}: {
  reentryPlan: TodayReentryPlan; maxMinutes?: number | undefined; offline: boolean; locked: boolean;
  probeOptIn: boolean; issuingConceptId: string; canRest: boolean;
  onEnableProbe: () => void; onIssueConcept: (conceptId: string) => void; onRest: () => void;
}) {
  return (
    <SurfaceCard as="section" tone="low" className="tv2-reentry-quiet" aria-label="回归概览">
      <div className="tv2-focus-chips">
        <Chip tone="sage">已稳 {reentryPlan.buckets.likelyStillSolid.length} · 待回温 {reentryPlan.buckets.likelyFaded.length}</Chip>
        {reentryPlan.suppressedOverdueCount > 0 && <Chip>已自动收起 {reentryPlan.suppressedOverdueCount} 项旧日程</Chip>}
      </div>
      <p className="tv2-muted">
        <strong>{reentryPlan.headline || '欢迎回来，按今天的状态接着走就行'}</strong> —{' '}
        {maxMinutes !== undefined
          ? `今天只安排至多 1 件 ${maxMinutes} 分钟内的小事，其余按真实状态慢慢来；不想做时点「今天就到这里」即可，没有任何欠账。`
          : reentryPlan.reassuranceMessage}
      </p>
      {reentryPlan.probeItems.length > 0 && (
        <Disclosure variant="inline" summary="想顺手轻摸底？">
          <div className="tv2-focus-actions">
            {!probeOptIn && <Button variant="text" size="sm" disabled={offline} onClick={onEnableProbe}>切到轻摸底视图</Button>}
            {reentryPlan.probeItems.slice(0, 3).map(probe => (
              <Button
                key={probe.conceptId} variant="tonal" size="sm"
                loading={issuingConceptId === probe.conceptId} disabled={offline || Boolean(issuingConceptId)}
                onClick={() => onIssueConcept(probe.conceptId)}
              >轻摸底：{probe.title}</Button>
            ))}
          </div>
        </Disclosure>
      )}
      {canRest && (
        <div className="tv2-focus-actions">
          <Button variant="tonal" size="sm" disabled={locked} onClick={onRest}>今天到这里</Button>
        </div>
      )}
    </SurfaceCard>
  );
}

export function TomorrowWarmupCard({
  warmup, locked, canUnlock, onLock, onUnlock, onDismiss,
}: {
  warmup: TomorrowWarmupView; locked: boolean; canUnlock: boolean;
  onLock: () => void; onUnlock?: (() => void) | undefined; onDismiss: () => void;
}) {
  if ((warmup.state !== 'suggested' && warmup.state !== 'locked') || !warmup.title) return null;
  const isLocked = warmup.state === 'locked';
  return (
    <SurfaceCard as="section" tone="low" className="tv2-signoff" aria-label="明早三分钟开场">
      <div className="tv2-focus-chips">
        <Chip tone={isLocked ? 'sage' : 'neutral'}>{isLocked ? '明早 3 分钟开场已锁' : '明早 3 分钟开场'}</Chip>
        {warmup.minutes ? <Chip>约 {warmup.minutes} 分钟</Chip> : null}
      </div>
      <div className="tv2-signoff-copy">
        <strong>{warmup.title}</strong>
        <p className="tv2-muted">
          {isLocked ? '明天打开就能直接进入这一步，不用重新挑题。' : '锁在明早首位，明天打开 3 分钟就能温和进入状态。'}
        </p>
      </div>
      <div className="tv2-focus-actions">
        {isLocked ? (
          canUnlock && onUnlock ? <Button variant="text" size="sm" disabled={locked} onClick={onUnlock}>取消锁定</Button> : null
        ) : (
          <>
            <Button variant="tonal" size="sm" disabled={locked} onClick={onLock}>锁为明早开场</Button>
            <Button variant="text" size="sm" onClick={onDismiss}>明天再说</Button>
          </>
        )}
      </div>
    </SurfaceCard>
  );
}

export function PostExamRecoveryCard({
  originalHref, correction, offline, plannedConcessions, unexpectedGaps, onOpenCorrection,
}: {
  originalHref?: string | null | undefined; correction?: { title: string; href: string } | null | undefined;
  offline: boolean; plannedConcessions: readonly PostExamAttributionItemView[];
  unexpectedGaps: readonly PostExamAttributionItemView[]; onOpenCorrection: (href: string) => void;
}) {
  return (
    <SurfaceCard as="section" tone="low" className="tv2-focus" aria-label="考后恢复">
      <div className="tv2-focus-chips">
        <Chip tone="sage">考后温和归因 · 零愧疚</Chip>
        {plannedConcessions.length > 0 && <Chip tone="sage">计划内放行 {plannedConcessions.length} 项</Chip>}
        {unexpectedGaps.length > 0 && <Chip tone="amber">核心盘失分 {unexpectedGaps.length} 项</Chip>}
      </div>
      <h2>考后安静恢复</h2>
      {plannedConcessions.length > 0 && (
        <p className="tv2-focus-why">
          <strong>计划内放行：</strong>
          {plannedConcessions.map(i => `${i.scopeLabel}${i.note ? `（${i.note}）` : ''}`).join('、')} — 考前已战略留白，不计入追账。
        </p>
      )}
      {unexpectedGaps.length > 0 && (
        <p className="tv2-focus-why">
          <strong>核心盘失分：</strong>
          {unexpectedGaps.map(i => i.scopeLabel).join('、')} — 缓一缓后挑最稳的一步补回即可。
        </p>
      )}
      {(originalHref || correction) && (
        <div className="tv2-focus-actions">
          {originalHref && <a className="tonal-button" href={originalHref}>打开这次的卷子</a>}
          {correction && (
            <Button variant="tonal" size="sm" disabled={offline} onClick={() => onOpenCorrection(correction.href)}>订正一题</Button>
          )}
        </div>
      )}
    </SurfaceCard>
  );
}

export function OfflinePackCard({
  pack, submitting, result, onSubmit, onClose,
}: {
  pack: OpenedOfflinePack; submitting: boolean;
  result: { result: 'correct' | 'incorrect'; explanation: string } | null;
  onSubmit: (choice: number) => void; onClose: () => void;
}) {
  const [choice, setChoice] = useState<number | null>(null);
  return (
    <SurfaceCard as="section" tone="primary" className="tv2-focus" aria-label="内置三分钟练习">
      <div className="tv2-focus-chips"><Chip tone="sage">离线可练 · 3 分钟</Chip><Chip>{pack.source}</Chip></div>
      <h2>{pack.title}</h2>
      <p className="tv2-focus-why">{pack.prompt}</p>
      <div className="tv2-arrangement" role="radiogroup" aria-label={pack.title}>
        {pack.choices.map((label, idx) => (
          <Button
            key={label} variant={choice === idx ? 'filled' : 'tonal'} size="sm" role="radio"
            aria-checked={choice === idx} disabled={submitting || result !== null} onClick={() => setChoice(idx)}
          >{label}</Button>
        ))}
      </div>
      {result && (
        <p className="tv2-focus-why" role="status">
          <strong>{result.result === 'correct' ? '判断准确：' : '已定位偏差：'}</strong>{result.explanation}
        </p>
      )}
      <div className="tv2-focus-actions">
        {result === null ? (
          <Button
            variant="filled" size="sm" loading={submitting} disabled={choice === null}
            onClick={() => choice !== null && onSubmit(choice)}
          >提交检查</Button>
        ) : (
          <Button variant="filled" size="sm" onClick={onClose}>完成并返回</Button>
        )}
        <Button variant="text" size="sm" onClick={onClose}>收起</Button>
      </div>
    </SurfaceCard>
  );
}

export function TodayArrangementPanel({
  day, summary, locks, exams, tasksById, adjustableEntries, alternateChoices, planActions, locked, defaultOpen, onApplyRule,
}: {
  day: string; summary: string; locks: readonly StoredRule[]; exams: readonly StoredRule[];
  tasksById: ReadonlyMap<string, string>; adjustableEntries: readonly TodayPlanItem[];
  alternateChoices: readonly TodayCandidate[]; planActions: readonly RuleAction[];
  locked: boolean; defaultOpen: boolean; onApplyRule: (data: ExtendedRulePayload | null, existing?: StoredRule) => void;
}) {
  const [examDate, setExamDate] = useState('');
  const [examTitle, setExamTitle] = useState('');

  function submitExam() {
    if (!examDate || locked) return;
    const title = examTitle.trim();
    onApplyRule({ kind: 'exam', date: examDate, ...(title ? { title } : {}), scope: [], weights: [] });
    setExamDate('');
    setExamTitle('');
  }

  return (
    <Disclosure summary={summary} variant="list-row" defaultOpen={defaultOpen}>
      <div className="tv2-arrangement">
        {exams.map(rule => {
          const title = (rule.data as ExtendedRulePayload).title;
          return (
            <div className="tv2-arrangement-row" key={rule.id}>
              <span>考试日程：{title ? `${title} · ` : ''}{rule.data.date}</span>
              <Button variant="text" size="sm" disabled={locked} onClick={() => onApplyRule(null, rule)}>移除</Button>
            </div>
          );
        })}
        <div className="tv2-arrangement-row">
          <input
            type="date" className="tv2-input tv2-input--short" aria-label="考试日期"
            value={examDate} onChange={e => setExamDate(e.target.value)}
          />
          <input
            type="text" className="tv2-input" aria-label="考试名称" placeholder="考试名称（可选，如期中数学）"
            value={examTitle} onChange={e => setExamTitle(e.target.value)}
          />
          <Button variant="tonal" size="sm" disabled={locked || !examDate} onClick={submitExam}>登记考试</Button>
        </div>
        {locks.map(rule => (
          <div className="tv2-arrangement-row" key={rule.id}>
            <span>{tasksById.get(rule.data.activityId ?? '') ?? '当前不可打开的任务'}</span>
            <Button variant="text" size="sm" disabled={locked} onClick={() => onApplyRule(null, rule)}>解除锁定</Button>
          </div>
        ))}
        {adjustableEntries.map(({ candidate, actions }) => (
          <div className="tv2-arrangement-row" key={candidate.id}>
            <span>{candidate.title}</span>
            {actions.includes('lock') && (
              <Button
                variant="text" size="sm" disabled={locked}
                onClick={() => onApplyRule({ kind: 'lock', activityId: candidate.id, date: day })}
              >锁定</Button>
            )}
            {actions.includes('defer') && (
              <Button
                variant="text" size="sm" disabled={locked}
                onClick={() => onApplyRule({ kind: 'defer', activityId: candidate.id, until: nextIsoDay(day) })}
              >推迟到明天</Button>
            )}
            {actions.includes('replace') && alternateChoices.length > 0 && (
              <select
                className="tv2-replace-select" aria-label={`替换 ${candidate.title}`} disabled={locked} value=""
                onChange={e =>
                  e.target.value && onApplyRule({ kind: 'replace', activityId: candidate.id, replacementId: e.target.value, date: day })
                }
              >
                <option value="">换一项</option>
                {alternateChoices.map(opt => <option key={opt.id} value={opt.id}>{opt.title}</option>)}
              </select>
            )}
          </div>
        ))}
        {planActions.includes('rest') && (
          <Button variant="text" size="sm" disabled={locked} onClick={() => onApplyRule({ kind: 'rest', date: day })}>今天先休息</Button>
        )}
      </div>
    </Disclosure>
  );
}
