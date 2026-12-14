import { examScopeLabel, examScopeTitle } from '@mangekyo/contracts';
import { useState, type ReactNode } from 'react';
import type { AuthoringUiError } from '../api';
import { AuthoringFeedback } from '../AuthoringFeedback';
import { DRAFT_LABEL, handoutReady } from '../classroom-contract';
import { recordCorrection } from '../memory-overview/InlineCorrection';
import { MathLabel } from '../math-text';
import { Icon } from '../icons';
import type { TodayMemorizeSummary } from '../memorize/session-model';
import { nextIsoDay } from '../shared/format-time';
import { EmptyIcebreaker } from '../onboarding/EmptyIcebreaker';
import { Button, CalmEmptyCard, Chip, Disclosure, SegmentedItem, SurfaceCard } from '../ui';
import { link } from '../textbook/contract.ts';
import { cleanHumanText } from './shared';
import {
  actionVerb, conceptRecordHref, isConceptCandidate, kindLabel, openLink, todayParams,
  type ActiveRoom, type ActivityRef, type Duration, type PlanRulePayload, type ResumeBreadcrumbSnapshot,
  type RuleAction, type ScheduledEntry, type StoredRule, type TodayCandidate,
  type TodayMode, type TodayPlanItem, type TodayReentryPlan,
} from './today-types';

type Nav = ((href: string) => void) | undefined;
const ARROW = <Icon name="arrow" />;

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
  const byId = new Map(entries.map(e => [examScopeTitle(e.scopeId), e]));
  const plannedConcessions: PostExamAttributionItemView[] = [];
  const unexpectedGaps: PostExamAttributionItemView[] = [];
  const seen = new Set<string>();
  const rawScopes = scopes.length ? scopes : entries.map(e => ({ scopeId: e.scopeId, ...(e.label ? { label: e.label } : {}) }));
  for (const s of rawScopes) {
    const scopeId = s.scopeId.trim();
    if (!scopeId || scopeId.startsWith('question:')) continue;
    const key = examScopeTitle(scopeId);
    const entry = byId.get(key);
    const tier = entry?.tier ?? 'core';
    const scopeLabel = examScopeLabel(s, entry?.label);
    if (seen.has(key) || seen.has(scopeLabel)) continue;
    seen.add(key);
    seen.add(scopeLabel);
    if (tier === 'capped' || tier === 'parked') {
      const note = tier === 'capped'
        ? entry?.capBoundary ? `按计划做到这里：${entry.capBoundary}` : '按原计划只做一部分'
        : entry?.revisitCondition ? `暂时放下，之后再看：${entry.revisitCondition}` : '先放一放，不用补做';
      plannedConcessions.push({ scopeId, scopeLabel, attribution: 'planned_concession', guiltFree: true, label: '计划内取舍', note });
    } else {
      unexpectedGaps.push({ scopeId, scopeLabel, attribution: 'unexpected_gap', guiltFree: false, label: '值得回看的失分点' });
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

type TaskActionProps = {
  mode: TodayMode; duration: Duration | undefined; roamActive?: boolean | undefined; issuingConceptId: string;
  offlineUnavailable?: boolean | undefined;
  onOpenStrategy?: (candidate: TodayCandidate) => void;
  onStartConceptPractice: (candidate: TodayCandidate) => void;
  onOpenPack?: ((ref: ActivityRef) => void) | undefined; onNavigate?: Nav;
};
type Swap = (id: string, skipped: boolean) => void;

function RecommendationReason({ entry, onSwap }: { entry: ScheduledEntry; onSwap: Swap | undefined }) {
  const [busy, setBusy] = useState(false);
  const { candidate } = entry;
  const conceptId = candidate.conceptId ?? (isConceptCandidate(candidate) ? candidate.open?.id : undefined);
  async function swap() {
    if (!onSwap || !conceptId || busy) return;
    setBusy(true);
    const result = await recordCorrection({ conceptId, kind: 'feel_solid_verify' },
      '这次先换掉，等下次独立作答再判断。', () => onSwap(candidate.id, false));
    setBusy(false);
    if (result.ok) onSwap(candidate.id, true);
  }
  const reason = plainWhySentence(entry);
  if (!conceptId || !onSwap || entry.isProtected || candidate.state) return reason;
  return (
    <span className="tv2-why-row">
      <span>{reason}</span>{' '}
      <Button variant="text" size="sm" loading={busy} onClick={() => void swap()}>这块我稳了，先换掉</Button>
    </span>
  );
}

type TaskCardProps = TaskActionProps & {
  onSwap?: Swap | undefined;
  entry: ScheduledEntry; conceptIssueError?: { conceptId: string; message: string } | null;
  onSignalFriction?: ((candidate: TodayCandidate) => void) | undefined;
};

function TaskActionButton({
  candidate, mode, duration, roamActive, issuingConceptId, offlineUnavailable, featured,
  onStartConceptPractice, onOpenPack, onOpenStrategy, onNavigate,
}: TaskActionProps & { candidate: TodayCandidate; featured?: boolean }) {
  const base = {
    variant: featured ? 'filled' : 'tonal', size: featured ? 'md' : 'sm', trailingIcon: featured ? ARROW : undefined,
  } as const;
  if (offlineUnavailable) {
    return <Button variant="tonal" size={featured ? 'md' : 'sm'} disabled aria-disabled="true">联网后可用</Button>;
  }
  if (candidate.focus === 'strategy_selection' && candidate.open && onOpenStrategy) {
    return <Button {...base} onClick={() => onOpenStrategy(candidate)}>盲选第一步</Button>;
  }
  const conceptPractice = isConceptCandidate(candidate);
  if (!roamActive && conceptPractice && (candidate.linkedQuestionCount ?? 0) > 0) {
    const issuing = issuingConceptId === candidate.open!.id;
    return (
      <Button {...base} loading={issuing} disabled={issuingConceptId !== ''} onClick={() => onStartConceptPractice(candidate)}>
        {issuing ? '正在组题…' : primaryLabel(candidate, roamActive)}
      </Button>
    );
  }
  if (conceptPractice) return <Button {...base} href={conceptRecordHref(candidate)} onNavigate={onNavigate}>了解概念</Button>;
  if (candidate.open?.kind === 'pack' && onOpenPack) {
    const packRef = candidate.open;
    return <Button {...base} onClick={() => onOpenPack(packRef)}>{primaryLabel(candidate, roamActive)}</Button>;
  }
  if (candidate.open?.kind === 'material' && candidate.freshMaterial && !candidate.firstCut &&
      !candidate.freshMaterial.redPenErrorCount && !roamActive) {
    const href = `/companion?mode=prepare&probe=1&material=${encodeURIComponent(candidate.open.id)}`;
    return <Button {...base} href={href} onNavigate={onNavigate}>用这份材料出摸底题</Button>;
  }
  const openHref = candidate.firstCut?.href ?? (candidate.open ? vocabSessionHref(candidate.open, mode, duration) : null);
  return openHref ? <Button {...base} href={openHref} onNavigate={onNavigate}>{primaryLabel(candidate, roamActive)}</Button> : null;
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
  ariaLabel = '今日主焦点', tone = 'primary', className = 'tv2-focus', chips, title, why, children, actions, extra,
}: {
  ariaLabel?: string; tone?: 'primary' | 'low'; className?: string; chips?: ReactNode;
  title?: ReactNode; why?: ReactNode; children?: ReactNode; actions?: ReactNode; extra?: ReactNode;
}) {
  return (
    <SurfaceCard as="section" tone={tone} className={className} aria-label={ariaLabel}>
      {chips && <div className="tv2-focus-chips">{chips}</div>}
      {title && <h2>{title}</h2>}
      {why && <p className="tv2-focus-why">{why}</p>}
      {children}
      {actions && <div className="tv2-focus-actions">{actions}</div>}
      {extra}
    </SurfaceCard>
  );
}

function ReadyRow({
  title, why, action, done, offlineUnavailable, extra,
}: { title: string; why: ReactNode; action: ReactNode; done?: boolean; offlineUnavailable?: boolean; extra?: ReactNode }) {
  return (
    <SegmentedItem
      className="tv2-ready-item"
      data-done={done || undefined}
      data-offline-unavailable={offlineUnavailable ? 'true' : undefined}
    >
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
}: { snapshot: ResumeBreadcrumbSnapshot; onFocusDraft?: ((s: ResumeBreadcrumbSnapshot) => void) | undefined; onNavigate?: Nav }) {
  const detail = [snapshot.itemLabel?.trim(), snapshot.draftExcerpt?.trim()].filter(Boolean).join(' · ');
  const btnProps = onFocusDraft
    ? { onClick: () => onFocusDraft(snapshot) }
    : snapshot.href ? { href: snapshot.href, onNavigate } : null;
  return (
    <FocusCard
      ariaLabel="继续上次" chips={<Chip tone="amber">上次停在这里</Chip>}
      title={snapshot.activityTitle?.trim() || '继续上次的学习'} why={detail}
      actions={btnProps && <Button variant="filled" trailingIcon={ARROW} {...btnProps}>接着继续</Button>}
    />
  );
}

export function FocusRoomCard({ room, onNavigate }: { room: ActiveRoom; onNavigate?: Nav }) {
  const ready = handoutReady(room);
  const why = room.handoutDegraded ? '可以先做自查，也可以进课堂重新准备讲义。' : ready
    ? '后台已备好本课讲义，点开即讲。'
    : room.activeStepTitle ? `上次停在：${room.activeStepTitle}` : '顺着上次的讲义与思路继续。';
  const chips = (
    <>
      <Chip tone={ready ? 'sage' : 'info'}>{room.handoutDegraded ? DRAFT_LABEL : ready ? '已备好活讲义 · 立即开讲' : '进行中的课堂'}</Chip>
      {ready && room.blockCount ? <Chip>{room.blockCount} 块讲义</Chip> : null}
    </>
  );
  return (
    <FocusCard
      chips={chips} title={<MathLabel text={room.topic.trim() || '未命名课堂'} />} why={<MathLabel text={why} />}
      actions={
        <Button variant="filled" trailingIcon={ARROW} href={`/classroom/${room.id}`} onNavigate={onNavigate}>
          {ready ? '立即开讲' : '继续课堂'}
        </Button>
      }
    />
  );
}

export function FocusTaskCard({ entry, onSwap, conceptIssueError, onSignalFriction, ...rest }: TaskCardProps) {
  const { candidate } = entry;
  const mutedOffline = Boolean(rest.offlineUnavailable);
  const chips = (
    <>
      <Chip tone={mutedOffline ? 'neutral' : 'sage'}>
        {mutedOffline ? '联网后可用' : rest.roamActive ? '只听不考 · 轻看' : (kindLabel[candidate.kind] ?? '今日重点')}
      </Chip>
      {candidate.minutes > 0 && <Chip>约 {candidate.minutes} 分钟</Chip>}
      {candidate.firstCut && <Chip tone="sage">咬合切口 · 直跳原文</Chip>}
    </>
  );
  const alert = (
    <ConceptIssueAlert
      error={conceptIssueError} candidate={candidate} issuingConceptId={rest.issuingConceptId}
      label="重试组题" onRetry={rest.onStartConceptPractice}
    />
  );
  return (
    <FocusCard
      tone={mutedOffline ? 'low' : 'primary'}
      className={mutedOffline ? 'tv2-focus tv2-focus--offline-muted' : 'tv2-focus'}
      chips={chips} title={candidate.title} why={<RecommendationReason entry={entry} onSwap={onSwap} />}
      extra={<>{alert}<RecoveryFootnote entry={entry} /></>}
      actions={
        <>
          <TaskActionButton candidate={candidate} featured {...rest} />
          {onSignalFriction && !rest.roamActive && !mutedOffline && (
            <Button variant="text" size="sm" onClick={() => onSignalFriction(candidate)}>今天状态卡住了？</Button>
          )}
        </>
      }
    />
  );
}

export function ReadyTaskItem({ entry, onSwap, conceptIssueError, onSignalFriction: _, ...rest }: TaskCardProps) {
  const { candidate } = entry;
  const completed = candidate.state === 'completed';
  const mutedOffline = Boolean(rest.offlineUnavailable) && !completed;
  const alert = (
    <ConceptIssueAlert
      error={conceptIssueError} candidate={candidate} issuingConceptId={rest.issuingConceptId}
      label="重试" onRetry={rest.onStartConceptPractice}
    />
  );
  return (
    <ReadyRow
      title={candidate.title}
      why={mutedOffline ? '连上网就能继续了。' : <RecommendationReason entry={entry} onSwap={onSwap} />}
      done={completed}
      offlineUnavailable={mutedOffline}
      extra={<>{alert}<RecoveryFootnote entry={entry} /></>}
      action={completed ? <Chip tone="sage">已完成</Chip> : <TaskActionButton candidate={candidate} {...rest} />}
    />
  );
}

function RecoveryFootnote({ entry }: { entry: ScheduledEntry }) {
  if (entry.candidate.kind !== 'review' || entry.candidate.state === 'completed' || !entry.recoveryRhythm) return null;
  return <p className="tv2-focus-why">{entry.recoveryRhythm}</p>;
}

export function ReadyMemorizeItem({
  summary, count, minutes, featured = false, onNavigate,
}: { summary?: TodayMemorizeSummary; count?: number; minutes?: number; featured?: boolean; onNavigate?: Nav }) {
  const n = summary?.count ?? count ?? 0;
  const mins = summary?.minutes ?? minutes ?? 2;
  const href = summary?.href ?? '/memorize/session?deck=personal&from=/today';
  return featured ? (
    <FocusCard
      chips={<><Chip tone="sage">{summary?.chipLabel ?? '词句复习'}</Chip><Chip>约 {mins} 分钟</Chip></>}
      title={summary?.focusTitle ?? `复习 ${n} 条个人词句`}
      why={summary?.focusWhy ?? '这批生词和句子快到遗忘点，顺手过一遍最省力。'}
      actions={<Button variant="filled" trailingIcon={ARROW} href={href} onNavigate={onNavigate}>开始复习</Button>}
    />
  ) : (
    <ReadyRow
      title={summary?.rowTitle ?? '个人词句复习'}
      why={summary?.rowWhy ?? `${n} 条待回看，约 ${mins} 分钟，趁遗忘前过一遍。`}
      action={<Button variant="tonal" size="sm" href={href} onNavigate={onNavigate}>开始</Button>}
    />
  );
}

export function TodayEmptyStart({
  emptyLibrary, hasGoal, goalText, roamActive, examTaperStage, postExamRecovery, expiredWindowLabel,
  authoringToday, authoringTodayError,
  onAuthorTodayPaper, hasModel, onOpenSettings, onLibrarySaved, onNavigate, navigateTo,
}: {
  emptyLibrary?: boolean | undefined; hasGoal?: boolean | undefined; goalText?: string | null; roamActive?: boolean | undefined;
  examTaperStage?: 'steady' | 'quiet' | 'exam_day' | null | undefined;
  postExamRecovery?: boolean;
  expiredWindowLabel?: string | undefined; authoringToday: boolean; authoringTodayError: AuthoringUiError | null;
  onAuthorTodayPaper: () => void; hasModel?: boolean | undefined; onOpenSettings?: (() => void) | undefined;
  onLibrarySaved?: (() => void) | undefined; onNavigate?: Nav; navigateTo: (href: string) => void;
}) {
  const [showReceipt, setShowReceipt] = useState(false);
  const recovering = Boolean(emptyLibrary && hasGoal);
  if ((examTaperStage || postExamRecovery) && !recovering) return null;
  if (emptyLibrary || showReceipt) {
    return (
      <EmptyIcebreaker
        hasModel={hasModel} onNavigate={onNavigate} onOpenSettings={onOpenSettings} onApplied={onLibrarySaved}
        recovering={recovering} initialGoal={goalText ?? ''}
        onReceiptChange={visible => {
          setShowReceipt(visible);
          onLibrarySaved?.();
        }}
      />
    );
  }
  const intakeBtn = <Button variant="tonal" href="/intake" onNavigate={onNavigate}>交入一份材料</Button>;
  const filled = (label: string, props: { href?: string; onClick?: () => void; loading?: boolean }) => (
    <Button variant="filled" trailingIcon={ARROW} onNavigate={onNavigate} {...props}>{label}</Button>
  );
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
          action: filled('现在临时练 15 分钟', { href: '/today?' + todayParams('any', '15min') }),
          offlineAction: intakeBtn,
        }
      : hasModel === false
        ? {
            title: '今天暂时没有待办任务',
            description: '可以先写下刚学到的内容，或交入一份材料。',
            action: filled('写一条笔记', { href: '/notes' }),
            offlineAction: intakeBtn,
          }
        : {
            title: '今天暂时没有待办任务',
            description: '你的学习空间已就绪，可以直接生成一份针对性练习，或展开下方离屏资料轻松听一遍。',
            action: filled(authoringToday ? '正在组卷…' : '生成一份练习', { loading: authoringToday, onClick: onAuthorTodayPaper }),
            offlineAction: intakeBtn,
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
  reentryPlan, offline, onNavigate,
}: { reentryPlan: TodayReentryPlan; offline: boolean; onNavigate?: Nav }) {
  const { inactiveDays, buckets, warmStartAnchor: anchor } = reentryPlan;
  const solid = buckets.likelyStillSolid.flatMap(item => item.title?.trim() ? [item.title.trim()] : []).slice(0, 2);
  const greeting = inactiveDays ? `离开这 ${inactiveDays} 天` : '欢迎回来';
  const assets = solid.length ? `${solid.map(title => `【${title}】`).join('')}的底子${solid.length > 1 ? '都' : ''}还稳着`
    : '今天可以慢慢找回手感';
  const href = anchor && anchor.kind !== 'shelf'
    ? '/textbooks/page' + link({ id: anchor.pageId, block: anchor.blockId, warmStart: anchor.conceptId })
    : '/textbooks';
  return (
    <FocusCard tone="low" className="tv2-reentry-quiet" ariaLabel="回归概览">
      <p className="tv2-muted">{greeting}，{assets}，旧日程已安静收起，不欠账。</p>
      <Button variant="tonal" disabled={offline} href={href} onNavigate={onNavigate}>
        {anchor?.kind === 'thoughtPin' ? '花 2 分钟，重读自己的图钉' : '花 2 分钟，翻翻活教材'}
      </Button>
    </FocusCard>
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
    <FocusCard
      tone="low" className="tv2-signoff" ariaLabel="明早三分钟开场"
      chips={
        <>
          <Chip tone={isLocked ? 'sage' : 'neutral'}>{isLocked ? '明早 3 分钟开场已锁' : '明早 3 分钟开场'}</Chip>
          {warmup.minutes ? <Chip>约 {warmup.minutes} 分钟</Chip> : null}
        </>
      }
      actions={
        isLocked
          ? (canUnlock && onUnlock ? <Button variant="text" size="sm" disabled={locked} onClick={onUnlock}>取消锁定</Button> : null)
          : (<><Button variant="tonal" size="sm" disabled={locked} onClick={onLock}>锁为明早开场</Button><Button variant="text" size="sm" onClick={onDismiss}>明天再说</Button></>)
      }
    >
      <div className="tv2-signoff-copy">
        <strong>{warmup.title}</strong>
        <p className="tv2-muted">
          {isLocked ? '明天打开就能直接进入这一步，不用重新挑题。' : '锁在明早首位，明天打开 3 分钟就能温和进入状态。'}
        </p>
      </div>
    </FocusCard>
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
    <FocusCard
      tone="low" ariaLabel="考后恢复" title="考后安静恢复"
      chips={<>
        <Chip tone="sage">不用急着补齐</Chip>
        {plannedConcessions.length > 0 && <Chip tone="sage">计划内取舍 {plannedConcessions.length} 项</Chip>}
        {unexpectedGaps.length > 0 && <Chip tone="amber">值得回看的失分点 {unexpectedGaps.length} 项</Chip>}
      </>}
      actions={(originalHref || correction) ? (<>
        {originalHref && <a className="tonal-button" href={originalHref}>打开这次的卷子</a>}
        {correction && <Button variant="tonal" size="sm" disabled={offline} onClick={() => onOpenCorrection(correction.href)}>订正一题</Button>}
      </>) : undefined}
    >
      {plannedConcessions.length > 0 && (
        <p className="tv2-focus-why">
          <strong>计划内取舍：</strong>
          {plannedConcessions.map(i => `${i.scopeLabel}${i.note ? `（${i.note}）` : ''}`).join('、')} — 这些是考前做好的取舍，不用补做。
        </p>
      )}
      {unexpectedGaps.length > 0 && (
        <p className="tv2-focus-why">
          <strong>值得回看的失分点：</strong>
          {unexpectedGaps.map(i => i.scopeLabel).join('、')} — 缓一缓后挑最稳的一步补回即可。
        </p>
      )}
    </FocusCard>
  );
}

export function OfflinePackCard({
  pack, submitting, queuedOffline, result, onSubmit, onClose,
}: {
  pack: OpenedOfflinePack; submitting: boolean; queuedOffline?: boolean;
  result: { result: 'correct' | 'incorrect'; explanation: string } | null;
  onSubmit: (choice: number) => void; onClose: () => void;
}) {
  const [choice, setChoice] = useState<number | null>(null);
  const lockedChoice = submitting || result !== null || Boolean(queuedOffline);
  return (
    <FocusCard
      ariaLabel="内置三分钟练习" title={pack.title} why={pack.prompt}
      chips={
        <>
          <Chip tone="sage">离线可练 · 3 分钟</Chip>
          <Chip>{pack.source}</Chip>
          {queuedOffline && result === null && <Chip tone="amber">已保存，待判</Chip>}
        </>
      }
      actions={
        <>
          {result === null && !queuedOffline ? (
            <Button
              variant="filled" size="sm" loading={submitting} disabled={choice === null}
              onClick={() => choice !== null && onSubmit(choice)}
            >提交检查</Button>
          ) : <Button variant="filled" size="sm" onClick={onClose}>{result ? '完成并返回' : '先收起（联网后自动判分）'}</Button>}
          <Button variant="text" size="sm" onClick={onClose}>收起</Button>
        </>
      }
    >
      <div className="tv2-arrangement" role="radiogroup" aria-label={pack.title}>
        {pack.choices.map((label, idx) => (
          <Button
            key={label} variant={choice === idx ? 'filled' : 'tonal'} size="sm" role="radio"
            aria-checked={choice === idx} disabled={lockedChoice} onClick={() => setChoice(idx)}
          >{label}</Button>
        ))}
      </div>
      {queuedOffline && result === null && (
        <p className="tv2-focus-why" role="status">
          <strong>作答已保存在本机。</strong>联网后会自动提交并判分。
        </p>
      )}
      {result && (
        <p className="tv2-focus-why" role="status">
          <strong>{result.result === 'correct' ? '判断准确：' : '已定位偏差：'}</strong>{result.explanation}
        </p>
      )}
    </FocusCard>
  );
}

export function pickLighterAlternative(
  current: TodayCandidate,
  alternateChoices: readonly TodayCandidate[],
): TodayCandidate | null {
  const eligible = alternateChoices.filter(opt => opt.id !== current.id);
  if (!eligible.length) return null;
  const minutesOf = (item: TodayCandidate) =>
    typeof item.minutes === 'number' && Number.isFinite(item.minutes) && item.minutes > 0
      ? item.minutes
      : Number.MAX_SAFE_INTEGER;
  const sorted = [...eligible].sort((a, b) => minutesOf(a) - minutesOf(b));
  return sorted.find(opt => minutesOf(opt) < minutesOf(current)) ?? sorted[0] ?? null;
}

export function TodayArrangementPanel({
  day, summary, locks, exams, tasksById, adjustableEntries, alternateChoices, planActions, locked, defaultOpen,
  onApplyRule, onPromptExamSchedule,
}: {
  day: string; summary: string; locks: readonly StoredRule[]; exams: readonly StoredRule[];
  tasksById: ReadonlyMap<string, string>; adjustableEntries: readonly TodayPlanItem[];
  alternateChoices: readonly TodayCandidate[]; planActions: readonly RuleAction[];
  locked: boolean; defaultOpen: boolean;
  onApplyRule: (
    data: ExtendedRulePayload | null,
    existing?: StoredRule,
    meta?: { readonly replacementTitle?: string },
  ) => void;
  onPromptExamSchedule?: (() => void) | undefined;
}) {
  const textBtn = (label: string, onClick: () => void) => (
    <Button variant="text" size="sm" disabled={locked} onClick={onClick}>{label}</Button>
  );
  const row = (key: string, label: string, controls: ReactNode) => (
    <div className="tv2-arrangement-row" key={key}><span>{label}</span>{controls}</div>
  );

  return (
    <Disclosure summary={summary} variant="list-row" defaultOpen={defaultOpen}>
      <div className="tv2-arrangement">
        {exams.map(rule => {
          const title = (rule.data as ExtendedRulePayload).title;
          return row(rule.id, `考试日程：${title ? `${title} · ` : ''}${rule.data.date}`, textBtn('移除', () => onApplyRule(null, rule)));
        })}
        {row(
          'exam-natural-entry',
          '登记考试或改期：直接用一句话告诉同伴即可自动重排节奏',
          onPromptExamSchedule ? textBtn('对同伴说一句', onPromptExamSchedule) : null,
        )}
        {locks.map(rule =>
          row(rule.id, tasksById.get(rule.data.activityId ?? '') ?? '当前不可打开的任务', textBtn('解除锁定', () => onApplyRule(null, rule))),
        )}
        {adjustableEntries.map(({ candidate, actions }) => {
          const lighter = actions.includes('replace') ? pickLighterAlternative(candidate, alternateChoices) : null;
          return row(
            candidate.id,
            candidate.title,
            <>
              {actions.includes('lock') && textBtn('锁定', () => onApplyRule({ kind: 'lock', activityId: candidate.id, date: day }))}
              {actions.includes('defer') && textBtn(
                '推迟到明天',
                () => onApplyRule({ kind: 'defer', activityId: candidate.id, until: nextIsoDay(day) }),
              )}
              {lighter && textBtn('换个轻点的', () => onApplyRule(
                { kind: 'replace', activityId: candidate.id, replacementId: lighter.id, date: day },
                undefined,
                { replacementTitle: lighter.title },
              ))}
            </>,
          );
        })}
        {planActions.includes('rest') && textBtn('今天先休息', () => onApplyRule({ kind: 'rest', date: day }))}
      </div>
    </Disclosure>
  );
}
