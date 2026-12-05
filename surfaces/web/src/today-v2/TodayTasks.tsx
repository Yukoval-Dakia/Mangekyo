import { AuthoringFeedback } from '../AuthoringFeedback';
import { Icon } from '../icons';
import { Button, CalmEmptyCard, Chip, SegmentedItem, SurfaceCard } from '../ui';
import { cleanHumanText } from './shared';
import {
  actionVerb, conceptRecordHref, isConceptCandidate, kindLabel, openLink, todayParams,
  type ActiveRoom, type ActivityRef, type Duration, type ResumeBreadcrumbSnapshot, type ScheduledEntry, type TodayCandidate, type TodayMode,
} from './today-types';
import type { AuthoringUiError } from '../api';

const vocabSessionHref = (ref: ActivityRef, mode: string, duration: Duration | undefined) =>
  ref.kind === 'vocab' && ref.id === 'session' ? '/memorize/session?plan=today&from=/today' : openLink(ref, mode, duration);

function primaryLabel(candidate: TodayCandidate, roamActive?: boolean): string {
  if (candidate.state === 'in-progress') return '继续';
  if (candidate.open?.kind === 'material') return '打开原件';
  if (roamActive) return '轻松看看';
  if (candidate.kind === 'probe') return '开始摸底';
  if (candidate.kind === 'review') return '开始练习';
  return actionVerb(candidate);
}

export function plainWhySentence(entry: ScheduledEntry): string {
  const fromWhy = entry.why.map(cleanHumanText).find(Boolean);
  if (fromWhy) return fromWhy;
  const fromReason = cleanHumanText(entry.candidate.reason);
  if (fromReason) return fromReason;
  const kind = kindLabel[entry.candidate.kind] ?? '练习';
  return entry.candidate.minutes > 0 ? `${kind}，约 ${entry.candidate.minutes} 分钟。` : `顺手完成这项${kind}。`;
}

function TaskActionButton({ candidate, mode, duration, roamActive, issuingConceptId, featured, onStartConceptPractice, onNavigate }: {
  candidate: TodayCandidate; mode: TodayMode; duration: Duration | undefined; roamActive?: boolean | undefined;
  issuingConceptId: string; featured?: boolean;
  onStartConceptPractice: (candidate: TodayCandidate) => void;
  onNavigate?: ((href: string) => void) | undefined;
}) {
  const variant = featured ? 'filled' : 'tonal';
  const size = featured ? 'md' : 'sm';
  const trailingIcon = featured ? <Icon name="arrow" /> : undefined;
  const openHref = candidate.open ? vocabSessionHref(candidate.open, mode, duration) : null;
  const conceptPractice = isConceptCandidate(candidate);
  const conceptIssuable = !roamActive && conceptPractice && (candidate.linkedQuestionCount ?? 0) > 0;
  const conceptHref = conceptPractice ? conceptRecordHref(candidate) : null;
  const conceptIssuing = conceptPractice && issuingConceptId === candidate.open!.id;

  if (conceptIssuable) {
    return (
      <Button variant={variant} size={size} loading={conceptIssuing} disabled={issuingConceptId !== ''} trailingIcon={trailingIcon} onClick={() => onStartConceptPractice(candidate)}>
        {conceptIssuing ? '正在组题…' : primaryLabel(candidate, roamActive)}
      </Button>
    );
  }
  if (conceptPractice && conceptHref) {
    return <Button variant={variant} size={size} trailingIcon={trailingIcon} href={conceptHref} onNavigate={onNavigate}>了解概念</Button>;
  }
  if (!openHref) return null;
  return <Button variant={variant} size={size} trailingIcon={trailingIcon} href={openHref} onNavigate={onNavigate}>{primaryLabel(candidate, roamActive)}</Button>;
}

export function ResumeCard({ snapshot, onFocusDraft, onNavigate }: {
  snapshot: ResumeBreadcrumbSnapshot;
  onFocusDraft?: ((snapshot: ResumeBreadcrumbSnapshot) => void) | undefined;
  onNavigate?: ((href: string) => void) | undefined;
}) {
  const title = snapshot.activityTitle?.trim() || '继续上次的学习';
  const detail = [snapshot.itemLabel?.trim(), snapshot.draftExcerpt?.trim()].filter(Boolean).join(' · ');
  return (
    <SurfaceCard as="section" tone="primary" className="tv2-focus" aria-label="继续上次">
      <div className="tv2-focus-chips"><Chip tone="amber">上次停在这里</Chip></div>
      <h2>{title}</h2>
      {detail && <p className="tv2-focus-why">{detail}</p>}
      <div className="tv2-focus-actions">
        {onFocusDraft ? <Button variant="filled" trailingIcon={<Icon name="arrow" />} onClick={() => onFocusDraft(snapshot)}>接着继续</Button>
          : snapshot.href ? <Button variant="filled" trailingIcon={<Icon name="arrow" />} href={snapshot.href} onNavigate={onNavigate}>接着继续</Button> : null}
      </div>
    </SurfaceCard>
  );
}

export function FocusRoomCard({ room, onNavigate }: { room: ActiveRoom; onNavigate?: ((href: string) => void) | undefined }) {
  const readyHandout = Boolean(room.handoutReady || room.preparedByJobId);
  return (
    <SurfaceCard as="section" tone="primary" className="tv2-focus" aria-label="今日主焦点">
      <div className="tv2-focus-chips">
        <Chip tone="sage">{readyHandout ? '已备好活讲义 · 立即开讲' : '进行中的课堂'}</Chip>
        {room.blockCount ? <Chip>{room.blockCount} 块讲义</Chip> : null}
      </div>
      <h2>{room.topic.trim() || '未命名课堂'}</h2>
      <p className="tv2-focus-why">
        {readyHandout ? '后台已编排好完整活讲义（讲解 + 真题 + 交互图解），点开即讲。'
          : room.activeStepTitle ? `上次停在：${room.activeStepTitle}` : '顺着上次的讲义与思路继续。'}
      </p>
      <div className="tv2-focus-actions">
        <Button variant="filled" trailingIcon={<Icon name="arrow" />} href={`/classroom/${room.id}`} onNavigate={onNavigate}>
          {readyHandout ? '立即开讲' : '继续课堂'}
        </Button>
      </div>
    </SurfaceCard>
  );
}

type TaskCardProps = {
  entry: ScheduledEntry; mode: TodayMode; duration: Duration | undefined; roamActive?: boolean | undefined;
  issuingConceptId: string; conceptIssueError?: { conceptId: string; message: string } | null;
  onStartConceptPractice: (candidate: TodayCandidate) => void;
  onSignalFriction?: ((candidate: TodayCandidate) => void) | undefined;
  onNavigate?: ((href: string) => void) | undefined;
};

export function FocusTaskCard({ entry, mode, duration, roamActive, issuingConceptId, conceptIssueError, onStartConceptPractice, onSignalFriction, onNavigate }: TaskCardProps) {
  const { candidate } = entry;
  const showError = Boolean(conceptIssueError && conceptIssueError.conceptId === candidate.open?.id);
  return (
    <SurfaceCard as="section" tone="primary" className="tv2-focus" aria-label="今日主焦点">
      <div className="tv2-focus-chips">
        <Chip tone="sage">{roamActive ? '只听不考 · 轻看' : kindLabel[candidate.kind] ?? '今日重点'}</Chip>
        {candidate.minutes > 0 && <Chip>约 {candidate.minutes} 分钟</Chip>}
      </div>
      <h2>{candidate.title}</h2>
      <p className="tv2-focus-why">{plainWhySentence(entry)}</p>
      <div className="tv2-focus-actions">
        <TaskActionButton candidate={candidate} mode={mode} duration={duration} roamActive={roamActive} issuingConceptId={issuingConceptId} featured onStartConceptPractice={onStartConceptPractice} onNavigate={onNavigate} />
        {onSignalFriction && !roamActive && (
          <Button variant="text" size="sm" onClick={() => onSignalFriction(candidate)}>今天状态卡住了？</Button>
        )}
      </div>
      {showError && (
        <p className="tv2-error" role="alert">
          {conceptIssueError!.message}{' '}
          <button type="button" className="tv2-inline-link" disabled={issuingConceptId !== ''} onClick={() => onStartConceptPractice(candidate)}>重试组题</button>
        </p>
      )}
    </SurfaceCard>
  );
}

export function ReadyTaskItem({ entry, mode, duration, roamActive, issuingConceptId, conceptIssueError, onStartConceptPractice, onNavigate }: TaskCardProps) {
  const { candidate } = entry;
  const completed = candidate.state === 'completed';
  const showError = Boolean(conceptIssueError && conceptIssueError.conceptId === candidate.open?.id);
  return (
    <SegmentedItem className="tv2-ready-item" data-done={completed || undefined}>
      <div className="tv2-ready-row">
        <div className="tv2-ready-copy">
          <strong>{candidate.title}</strong>
          <p className="tv2-ready-why">{plainWhySentence(entry)}</p>
        </div>
        <div className="tv2-ready-action">
          {completed ? <Chip tone="sage">已完成</Chip> : (
            <TaskActionButton candidate={candidate} mode={mode} duration={duration} roamActive={roamActive} issuingConceptId={issuingConceptId} onStartConceptPractice={onStartConceptPractice} onNavigate={onNavigate} />
          )}
        </div>
      </div>
      {showError && (
        <p className="tv2-error" role="alert">
          {conceptIssueError!.message}{' '}
          <button type="button" className="tv2-inline-link" disabled={issuingConceptId !== ''} onClick={() => onStartConceptPractice(candidate)}>重试</button>
        </p>
      )}
    </SegmentedItem>
  );
}

export function ReadyMemorizeItem({ count, minutes, featured = false, onNavigate }: {
  count: number; minutes: number; featured?: boolean; onNavigate?: ((href: string) => void) | undefined;
}) {
  const href = '/memorize/session?deck=personal&from=/today';
  if (featured) {
    return (
      <SurfaceCard as="section" tone="primary" className="tv2-focus" aria-label="今日主焦点">
        <div className="tv2-focus-chips"><Chip tone="sage">词句复习</Chip><Chip>约 {minutes} 分钟</Chip></div>
        <h2>复习 {count} 条个人词句</h2>
        <p className="tv2-focus-why">这批生词和句子快到遗忘点，顺手过一遍最省力。</p>
        <div className="tv2-focus-actions">
          <Button variant="filled" trailingIcon={<Icon name="arrow" />} href={href} onNavigate={onNavigate}>开始复习</Button>
        </div>
      </SurfaceCard>
    );
  }
  return (
    <SegmentedItem className="tv2-ready-item">
      <div className="tv2-ready-row">
        <div className="tv2-ready-copy">
          <strong>个人词句复习</strong>
          <p className="tv2-ready-why">{count} 条待回看，约 {minutes} 分钟，趁遗忘前过一遍。</p>
        </div>
        <div className="tv2-ready-action"><Button variant="tonal" size="sm" href={href} onNavigate={onNavigate}>开始</Button></div>
      </div>
    </SegmentedItem>
  );
}

export function TodayEmptyStart({ emptyLibrary, hasGoal, roamActive, expiredWindowLabel, authoringToday, authoringTodayError, onAuthorTodayPaper, onOpenOnboarding, onNavigate, navigateTo }: {
  emptyLibrary?: boolean | undefined; hasGoal?: boolean | undefined; roamActive?: boolean | undefined; expiredWindowLabel?: string | undefined;
  authoringToday: boolean; authoringTodayError: AuthoringUiError | null;
  onAuthorTodayPaper: () => void; onOpenOnboarding?: (() => void) | undefined;
  onNavigate?: ((href: string) => void) | undefined; navigateTo: (href: string) => void;
}) {
  if (roamActive) {
    return (
      <CalmEmptyCard
        title="今天只听不考，不用急着做题"
        description="下方已备好 5 分钟零公式通勤串讲和 1 页 A4 口袋折叠卡，放空听一遍就算照顾好今天。"
        offlineAction={<Button variant="tonal" href="/intake" onNavigate={onNavigate}>随手留一条课后语音</Button>}
      />
    );
  }
  if (expiredWindowLabel) {
    return (
      <CalmEmptyCard
        title={`今天的固定学习时段（${expiredWindowLabel}）已过`}
        description="你的学习目标、学科和摸底题都已就绪。想早点休息可以明天继续；如果现在有空，随时可以临时加练。"
        action={<Button variant="filled" trailingIcon={<Icon name="arrow" />} href={'/today?' + todayParams('any', '15min')} onNavigate={onNavigate}>现在临时练 15 分钟</Button>}
        offlineAction={<Button variant="tonal" href="/intake" onNavigate={onNavigate}>交入一份材料</Button>}
      />
    );
  }
  if (hasGoal || !emptyLibrary) {
    return (
      <>
        <CalmEmptyCard
          title="今天暂时没有待办任务"
          description="你的学习空间已就绪，可以直接生成一份针对性练习，或展开下方离屏资料轻松听一遍。"
          action={<Button variant="filled" trailingIcon={<Icon name="arrow" />} loading={authoringToday} onClick={onAuthorTodayPaper}>{authoringToday ? '正在组卷…' : '生成一份练习'}</Button>}
          offlineAction={<Button variant="tonal" href="/intake" onNavigate={onNavigate}>交入一份材料</Button>}
        />
        {authoringTodayError && <AuthoringFeedback error={authoringTodayError} className="tv2-error" linkClassName="tv2-inline-link" onNavigate={navigateTo} />}
      </>
    );
  }
  return (
    <>
      <CalmEmptyCard
        title="先设置你的学习目标，或交入一份材料"
        description="告诉我你在学什么，或拍一张卷子、传一份讲义，今天就能直接开始。"
        action={onOpenOnboarding
          ? <Button variant="filled" trailingIcon={<Icon name="arrow" />} onClick={onOpenOnboarding}>开始快速设置</Button>
          : <Button variant="filled" trailingIcon={<Icon name="arrow" />} href="/intake" onNavigate={onNavigate}>交入一份材料</Button>}
        offlineAction={onOpenOnboarding ? <Button variant="tonal" href="/intake" onNavigate={onNavigate}>交入一份材料</Button> : undefined}
      />
      {authoringTodayError && <AuthoringFeedback error={authoringTodayError} className="tv2-error" linkClassName="tv2-inline-link" onNavigate={navigateTo} />}
    </>
  );
}
