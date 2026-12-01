import { AuthoringFeedback } from '../AuthoringFeedback';
import { builtinPackPath, defaultPracticePack } from '../builtin-packs';
import { Icon } from '../icons';
import { openLink, type ActivityRef, type Duration } from '../today-pack';
import { formatFeedTime, handleSpaNavigation, isTechnicalIdentifier } from './shared';

/* Wave E：词书会话候选（open.kind=vocab 且 id=session）直达专注舞台；其余维持 openLink。 */
function vocabSessionHref(ref: ActivityRef, mode: string, duration: Duration | undefined): string {
  if (ref.kind === 'vocab' && ref.id === 'session') return '/memorize/session?plan=today&from=/today';
  return openLink(ref, mode, duration);
}

import {
  actionVerb,
  conceptRecordHref,
  isConceptCandidate,
  kindLabel,
  type ActiveRoom,
  type ScheduledEntry,
  type TodayCandidate,
  type TodayMode,
} from './today-types';
import type { AuthoringUiError } from '../api';

const builtinPracticeHref = defaultPracticePack ? builtinPackPath(defaultPracticePack) : '/materials?pack=riding&kind=practice';

function ConceptIssueBanner({
  candidate,
  error,
  disabled,
  onRetry,
}: {
  candidate: TodayCandidate;
  error: { conceptId: string; message: string } | null;
  disabled: boolean;
  onRetry: (candidate: TodayCandidate) => void;
}) {
  if (!error || error.conceptId !== candidate.open?.id) return null;
  return (
    <p className="tv2-error tv2-concept-issue" role="alert">
      <span>{error.message}</span>
      <button type="button" className="tv2-inline-link" disabled={disabled} onClick={() => onRetry(candidate)}>
        重试组题
      </button>
    </p>
  );
}

function primaryLabel(candidate: TodayCandidate): string {
  if (candidate.state === 'in-progress') return '继续';
  if (candidate.open?.kind === 'material') return '打开原件';
  if (candidate.kind === 'probe') return '开始摸底';
  if (candidate.kind === 'review') return '开始练习';
  return actionVerb(candidate);
}

/** 单行任务：类型 + 标题 + 时长/题量 + 唯一主动作；已完成行只有勾选态，不再打扰。 */
export function TodayTaskRow({
  entry,
  mode,
  duration,
  issuingConceptId,
  conceptIssueError,
  onStartConceptPractice,
  onNavigate,
}: {
  entry: ScheduledEntry;
  mode: TodayMode;
  duration: Duration | undefined;
  issuingConceptId: string;
  conceptIssueError?: { conceptId: string; message: string } | null;
  onStartConceptPractice: (candidate: TodayCandidate) => void;
  onNavigate?: ((href: string) => void) | undefined;
}) {
  const { candidate } = entry;
  const completed = candidate.state === 'completed';
  const openHref = candidate.open ? vocabSessionHref(candidate.open, mode, duration) : null;
  const conceptPractice = isConceptCandidate(candidate);
  const conceptIssuable = conceptPractice && (candidate.linkedQuestionCount ?? 0) > 0;
  const conceptHref = conceptPractice ? conceptRecordHref(candidate) : null;
  const conceptIssuing = conceptPractice && issuingConceptId === candidate.open!.id;
  const showTopic = candidate.topic && candidate.topic.trim() !== candidate.title.trim();
  const metaParts = [
    kindLabel[candidate.kind] ?? '活动',
    `约 ${candidate.minutes} 分钟`,
    conceptIssuable ? `${Math.min(5, candidate.linkedQuestionCount ?? 0)} 题` : undefined,
    completed ? '已完成' : undefined,
    showTopic ? candidate.topic : undefined,
  ].filter(Boolean);

  return (
    <li className="tv2-task" data-done={completed || undefined}>
      <div className="tv2-task-main">
        <span className="tv2-task-check" aria-hidden="true">{completed ? '\u2713' : ''}</span>
        <div className="tv2-task-copy">
          <strong>{candidate.title}</strong>
          <small className="tv2-task-meta tnum">{metaParts.join(' \u00b7 ')}</small>
        </div>
        <div className="tv2-task-action">
          {!completed && (conceptIssuable ? (
            <button
              type="button"
              className="tv2-btn tv2-btn--primary tv2-btn--sm"
              disabled={issuingConceptId !== ''}
              onClick={() => onStartConceptPractice(candidate)}
            >
              {conceptIssuing ? '\u6b63\u5728\u7ec4\u9898\u2026' : primaryLabel(candidate)}
            </button>
          ) : conceptPractice && conceptHref ? (
            <a
              className="tv2-btn tv2-btn--tonal tv2-btn--sm"
              href={conceptHref}
              onClick={(event) => handleSpaNavigation(event, conceptHref, onNavigate)}
            >
              了解概念
            </a>
          ) : (
            openHref && (
              <a
                className="tv2-btn tv2-btn--primary tv2-btn--sm"
                href={openHref}
                onClick={(event) => handleSpaNavigation(event, openHref, onNavigate)}
              >
                {primaryLabel(candidate)}
              </a>
            )
          ))}
        </div>
      </div>
      <ConceptIssueBanner
        candidate={candidate}
        error={conceptIssueError ?? null}
        disabled={issuingConceptId !== ''}
        onRetry={onStartConceptPractice}
      />
    </li>
  );
}

export function TodayRoomRow({ room, onNavigate }: { room: ActiveRoom; onNavigate?: ((href: string) => void) | undefined }) {
  const href = `/classroom/${room.id}`;
  return (
    <li className="tv2-task">
      <a className="tv2-task-main tv2-task-link" href={href} onClick={(event) => handleSpaNavigation(event, href, onNavigate)}>
        <span className="tv2-task-check" aria-hidden="true" />
        <div className="tv2-task-copy">
          <strong>{room.topic.trim() || '未命名课堂'}</strong>
          <small className="tv2-task-meta tnum">
            课堂{room.activeStepTitle ? ` · ${room.activeStepTitle}` : ''}
          </small>
        </div>
        <span className="tv2-btn tv2-btn--primary tv2-btn--sm">继续</span>
      </a>
    </li>
  );
}

export function TodayMemorizeRow({ count, minutes, onNavigate }: { count: number; minutes: number; onNavigate?: ((href: string) => void) | undefined }) {
  const href = '/memorize/session?deck=personal&from=/today';
  return (
    <li className="tv2-task">
      <a className="tv2-task-main tv2-task-link" href={href} onClick={(event) => handleSpaNavigation(event, href, onNavigate)}>
        <span className="tv2-task-check" aria-hidden="true" />
        <div className="tv2-task-copy">
          <strong>个人词句复习</strong>
          <small className="tv2-task-meta tnum">背诵 · {count} 项待看 · 约 {minutes} 分钟</small>
        </div>
        <span className="tv2-btn tv2-btn--primary tv2-btn--sm">开始</span>
      </a>
    </li>
  );
}

export function TodayEmptyStart({
  emptyLibrary,
  authoringToday,
  authoringTodayError,
  onAuthorTodayPaper,
  onOpenOnboarding,
  onNavigate,
  navigateTo,
}: {
  emptyLibrary?: boolean | undefined;
  authoringToday: boolean;
  authoringTodayError: AuthoringUiError | null;
  onAuthorTodayPaper: () => void;
  onOpenOnboarding?: (() => void) | undefined;
  onNavigate?: ((href: string) => void) | undefined;
  navigateTo: (href: string) => void;
}) {
  return (
    <div className="tv2-empty-start">
      <strong>{emptyLibrary ? '交入一份材料，今天就能开始' : '今天还没有待办任务'}</strong>
      <p className="tv2-muted">
        一份讲义、错题卷或笔记就够。也可以先做一次 3 分钟小练习。
      </p>
      <div className="tv2-hero-actions">
        <a className="tv2-btn tv2-btn--primary" href="/intake" onClick={(event) => handleSpaNavigation(event, '/intake', onNavigate)}>
          <span>交入一份材料</span>
          <Icon name="arrow" />
        </a>
        <a className="tv2-btn tv2-btn--tonal" href={builtinPracticeHref} onClick={(event) => handleSpaNavigation(event, builtinPracticeHref, onNavigate)}>
          体验骑行小卷
        </a>
        {!emptyLibrary && (
          <button type="button" className="tv2-btn tv2-btn--tonal" disabled={authoringToday} onClick={onAuthorTodayPaper}>
            {authoringToday ? '正在组卷…' : '生成一份练习'}
          </button>
        )}
        {onOpenOnboarding && (
          <button type="button" className="tv2-btn tv2-btn--ghost" onClick={onOpenOnboarding}>
            填写近期目标
          </button>
        )}
      </div>
      {authoringTodayError && (
        <AuthoringFeedback error={authoringTodayError} className="tv2-error tv2-authoring-error" linkClassName="tv2-inline-link" onNavigate={navigateTo} />
      )}
    </div>
  );
}

/** 最近动态一行：自然语言标题 + 一句说明 + 可选链接，绝不出现工程语法或机器标识。 */
export function ActivityFeedRow({
  title,
  summary,
  href,
  at,
  onNavigate,
}: {
  title: string;
  summary: string;
  href?: string | null | undefined;
  at?: string | null;
  onNavigate?: ((href: string) => void) | undefined;
}) {
  const body = (
    <>
      <div className="tv2-feed-copy">
        <strong>{title}</strong>
        {summary && summary !== title && <small>{summary}</small>}
      </div>
      {at && <time className="tv2-feed-time" dateTime={at}>{formatFeedTime(at)}</time>}
      {href ? <span className="tv2-queue-rowcue" aria-hidden="true">›</span> : null}
    </>
  );
  if (href) {
    return (
      <li className="tv2-feed-item">
        <a className="tv2-feed-link" href={href} onClick={(event) => handleSpaNavigation(event, href, onNavigate)}>
          {body}
        </a>
      </li>
    );
  }
  return <li className="tv2-feed-item"><div className="tv2-feed-link tv2-feed-link--static">{body}</div></li>;
}

export function humanHandoffText(title: string | undefined, summary: string | undefined): { title: string; summary: string } | null {
  const cleanTitle = (title ?? '').trim();
  const cleanSummary = (summary ?? '').trim();
  const text = `${cleanTitle} ${cleanSummary}`;
  // 工程语法与机器标识（如带箭头的关系记法、concept:xxx@rev）绝不进入最近动态。
  if (!text.trim() || /\-\-\(|\-\->|\batten\b/.test(text)) return null;
  if (isTechnicalIdentifier(cleanTitle) && isTechnicalIdentifier(cleanSummary)) return null;
  const head = isTechnicalIdentifier(cleanTitle) ? '' : cleanTitle;
  const sub = isTechnicalIdentifier(cleanSummary) ? '' : cleanSummary;
  if (!head && !sub) return null;
  if (!head) return { title: sub, summary: '' };
  return { title: head, summary: sub };
}
