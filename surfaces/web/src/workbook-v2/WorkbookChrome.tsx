import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Banner, Button, Chip, FloatingToolbar } from '../ui';
import { isImeComposing } from '../ui/ime';
import { normalizeCodeSandboxResult } from './CodeSandboxCard.tsx';
import { ExamTimeValueBar } from './ExamTimeValueBar.tsx';
import { PdfExportButton } from './PdfExportReturnControls.tsx';
import type { PaperUploadLock, UploadSummary } from './QuestionAttachmentUploader.tsx';
import { filterFocused, type SittingDraft } from './sitting-draft.ts';
import type { FocusedQuestion, PreSubmitPitfall, ScorePair, WorkbookV2Attempt, WorkbookV2Detail } from './types.ts';

const NAV_VERDICT_LABELS: Readonly<Record<string, string>> = {
  correct: '正确', incorrect: '有偏差', partial: '部分正确', pending: '待批改', unanswered: '未作答',
};

function attemptSummary(attempt: WorkbookV2Attempt, questions: readonly FocusedQuestion[]) {
  const formalCriteria = attempt.formalAssessment?.criteria;
  const sandboxList = [...(attempt.assessments ?? []), ...(attempt.feedback ?? [])]
    .map(item => normalizeCodeSandboxResult(item.sandboxResult ?? item.codeSandboxResult)).filter(Boolean);
  const hasUnknownSandbox = sandboxList.some(item => item!.verdict === 'unknown');
  const qs = filterFocused(attempt.questions ?? questions, attempt.focusIds);
  const allCodeSandbox = sandboxList.length > 0 && (qs.length === 0 || qs.every(q => q.kind === 'bank' && Boolean(q.codeSandbox)));
  const score = hasUnknownSandbox || allCodeSandbox || attempt.focusIds ? undefined : attempt.formalAssessment?.score;
  const auditScore = score && formalCriteria?.some(c => c.grader_audit)
    ? formalCriteria.reduce((sum, c) => sum + (c.grader_audit?.earned ?? c.earned ?? 0), 0) : undefined;
  const summary = hasUnknownSandbox ? '暂时无法评分'
    : allCodeSandbox ? '测试已完成（不折算总分）'
    : score ? `${auditScore === undefined ? '' : '概念 '}${score.earned} / ${score.maximum} 分`
    : attempt.total && typeof attempt.correctCount === 'number'
      ? `答对 ${attempt.correctCount} / ${attempt.total}` : '已交卷';
  const scoreLabel = attempt.focusIds ? `错题重做 · ${summary}` : summary;
  return { scoreLabel, hasUnknownSandbox, auditScore, score };
}

function AttemptHistory({ attempts, questions, current, disabled, onSelect }: {
  attempts: readonly WorkbookV2Attempt[]; questions: readonly FocusedQuestion[]; current: WorkbookV2Attempt;
  disabled: boolean; onSelect: (attempt: WorkbookV2Attempt) => void;
}) {
  const [open, setOpen] = useState(false);
  const disclosure = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const dismiss = (event: Event) => {
      if (!disclosure.current?.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || isImeComposing(event)) return;
      event.preventDefault();
      setOpen(false);
      trigger.current?.focus();
    };
    document.addEventListener('click', dismiss);
    document.addEventListener('focusin', dismiss);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('click', dismiss);
      document.removeEventListener('focusin', dismiss);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);

  const limit = attempts.length > 4 ? 3 : attempts.length;
  const earlier = attempts.slice(limit);
  const selected = earlier.findIndex(attempt => attempt.id === current.id);
  function label(attempt: WorkbookV2Attempt, number: number) {
    return `第 ${number} 次 · ${attemptSummary(attempt, questions).scoreLabel}`;
  }
  function pill(attempt: WorkbookV2Attempt, number: number) {
    return (
      <button key={attempt.id} type="button" className="m3-chip m3-chip--interactive" disabled={disabled}
        aria-pressed={attempt.id === current.id} title={new Date(attempt.submittedAt).toLocaleString('zh-CN')}
        onClick={() => {
          if (open) trigger.current?.focus();
          setOpen(false);
          onSelect(attempt);
        }}>
        {label(attempt, number)}
      </button>
    );
  }
  return (
    <div className="wbv2-history tnum" role="group" aria-label="作答历史">
      {attempts.slice(0, limit).map((attempt, i) => pill(attempt, attempts.length - i))}
      {earlier.length > 0 && (
        <div className="wbv2-earlier" ref={disclosure}>
          <button type="button" ref={trigger} className="m3-chip m3-chip--interactive" disabled={disabled}
            aria-expanded={open} aria-pressed={selected >= 0} onClick={() => setOpen(!open)}>
            更早记录（+{earlier.length}）{selected >= 0 && label(current, earlier.length - selected)}
          </button>
          {open && (
            <div className="wbv2-earlier-list" role="group" aria-label="更早记录">
              {earlier.map((attempt, i) => pill(attempt, earlier.length - i))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function WorkbookHeader({
  paperId, paper, sitting, submittedAttempt, currentId, answeredCount, total,
  singleQuestionOnly, busy, preSubmitOpen, busyAction, watermarkReady,
  retryIds, printHref, reviewHeadingRef, gradingProgress,
  onSelectAttempt, onContinueDraft, onRequestDiscard, onStartRedo, onRefreshPaper, onJumpToQuestion,
}: {
  paperId: string; paper: WorkbookV2Detail; sitting: SittingDraft | null; submittedAttempt: WorkbookV2Attempt | null;
  currentId?: string | undefined; answeredCount: number; total: number; singleQuestionOnly: boolean;
  busy: boolean; preSubmitOpen: boolean; busyAction: boolean; watermarkReady: boolean;
  gradingProgress?: string;
  retryIds: readonly string[]; printHref?: string | undefined; reviewHeadingRef: RefObject<HTMLHeadingElement | null>;
  onSelectAttempt: (attempt: WorkbookV2Attempt) => void; onContinueDraft: () => void;
  onRequestDiscard: () => void; onStartRedo: (focusIds: string[]) => void;
  onRefreshPaper: () => void; onJumpToQuestion: (itemId: string) => void;
}) {
  if (!submittedAttempt) {
    if (singleQuestionOnly) return null;
    return (
      <header className="wbv2-paper-head">
        <div className="wbv2-head-copy">
          <h1 className="wbv2-paper-title" ref={reviewHeadingRef} tabIndex={-1}>{paper.title || '试卷'}</h1>
          <p className="wbv2-progress tnum">{sitting?.focusIds.length ? '错题重做 · ' : ''}已答 {answeredCount} / {total} 题</p>
        </div>
        <div className="wbv2-head-actions">
          {paper.attempts?.[0] && <Button variant="text" size="sm" disabled={busy || preSubmitOpen} onClick={() => onSelectAttempt(paper.attempts![0]!)}>上次作答</Button>}
          {printHref && <Button variant="text" size="sm" href={printHref}>打印</Button>}
          {printHref && <PdfExportButton key={paperId} paperId={paperId} />}
        </div>
      </header>
    );
  }
  const { scoreLabel, hasUnknownSandbox, auditScore, score } = attemptSummary(submittedAttempt, paper.questions);
  const attempts = paper.attempts ?? [];
  const gradingQueued = submittedAttempt.formalAssessment?.state === 'queued' || submittedAttempt.legacyAssessmentQueued === true;
  return (
    <section className="wbv2-review-digest" aria-label="本次作答">
      <div className="wbv2-digest-row">
        <div className="wbv2-digest-title">
          <h1 className="wbv2-paper-title" ref={reviewHeadingRef} tabIndex={-1}>{paper.title || '试卷'}</h1>
          <Chip tone={hasUnknownSandbox ? 'info' : 'sage'} className="tnum">{scoreLabel}</Chip>
          {gradingProgress && <span className="wbv2-progress tnum" role="status">{gradingProgress}</span>}
          {auditScore !== undefined && score && <Chip className="tnum">阅卷 {auditScore} / {score.maximum} 分</Chip>}
        </div>
        <div className="wbv2-digest-actions">
          {sitting ? (
            <>
              <Button variant="filled" size="sm" onClick={onContinueDraft}>继续草稿</Button>
              {!sitting.frozen && <Button variant="text" size="sm" onClick={onRequestDiscard}>放弃草稿</Button>}
            </>
          ) : (
            <>
              {retryIds.length > 0 && <Button variant="filled" size="sm" disabled={!watermarkReady || busyAction} onClick={() => onStartRedo([...retryIds])}>重做错题（{retryIds.length}）</Button>}
              <Button variant="tonal" size="sm" disabled={!watermarkReady || busyAction} onClick={() => onStartRedo([])}>整卷重做</Button>
            </>
          )}
          {printHref && <Button variant="text" size="sm" href={printHref}>打印</Button>}
        </div>
      </div>
      {(attempts.length > 0 || gradingQueued || submittedAttempt.formalAssessment?.reason) && (
        <div className="wbv2-digest-meta">
          {attempts.length > 0 && (
            <AttemptHistory attempts={attempts} questions={paper.questions} current={submittedAttempt}
              disabled={busyAction} onSelect={onSelectAttempt} />
          )}
          {gradingQueued && (
            <Button variant="text" size="sm" disabled={busyAction} onClick={onRefreshPaper}>刷新批改进度</Button>
          )}
          {submittedAttempt.formalAssessment?.reason && <span className="wbv2-confirm-text" role="status">{submittedAttempt.formalAssessment.reason}</span>}
        </div>
      )}
      <ExamTimeValueBar value={submittedAttempt.examTimeValue} focusedItemId={currentId} onJump={onJumpToQuestion} />
    </section>
  );
}

export function WorkbookQuestionNav({
  paperIndex,
  questions, index, submitted, answered, flaggedItems, correctedItemIds, summariesByQuestion, scoreOf, verdictOf, onGo,
}: {
  questions: readonly FocusedQuestion[]; index: number; submitted: boolean;
  paperIndex: (position: number) => number;
  answered: ReadonlySet<string>; flaggedItems: ReadonlySet<string>; correctedItemIds: ReadonlySet<string>;
  summariesByQuestion: Readonly<Record<string, UploadSummary>>; verdictOf: (itemId: string) => string | undefined;
  scoreOf?: (id: string) => ScorePair | undefined;
  onGo: (next: number) => void;
}) {
  const navRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    navRef.current?.querySelector<HTMLElement>('[aria-current="step"]')?.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
  }, [index]);

  return (
    <div className="wbv2-topbar">
      <button type="button" className="wbv2-arrow" aria-label="上一题" disabled={index === 0} onClick={() => onGo(index - 1)}>‹</button>
      <div className="wbv2-nav" role="group" aria-label="题目切换" ref={navRef}>
        {questions.map((question, order) => {
          const number = paperIndex(order) + 1;
          const summary = summariesByQuestion[question.id];
          const navVerdict = submitted ? verdictOf(question.id) : undefined;
          const isCorrected = submitted && correctedItemIds.has(question.id);
          const flagged = !submitted && flaggedItems.has(question.id);
          const isAnswered = !submitted && answered.has(question.id);
          const classes = [
            'wbv2-num', isAnswered && 'is-answered', flagged && 'is-flagged',
            summary?.failed ? 'is-upload-error' : summary?.uploading && 'is-uploading',
            isCorrected || navVerdict === 'correct' ? 'is-correct' : navVerdict === 'incorrect' ? 'is-incorrect' : navVerdict === 'partial' && 'is-partial',
          ].filter(Boolean).join(' ');
          const score = submitted && scoreOf?.(question.id);
          const label = [
            `第 ${number} 题`, flagged && '存疑',
            (navVerdict && NAV_VERDICT_LABELS[navVerdict]) || (isAnswered && '已作答'),
            isCorrected && '已订正',
            score && `得分 ${score.earned} / ${score.maximum}`,
          ].filter(Boolean).join('，');
          return (
            <button key={question.id} type="button" aria-current={order === index ? 'step' : undefined} className={classes}
              onClick={() => onGo(order)} aria-label={label}>
              {number}{score && <small> · {score.earned}/{score.maximum}</small>}
            </button>
          );
        })}
      </div>
      <button type="button" className="wbv2-arrow" aria-label="下一题" disabled={index >= questions.length - 1} onClick={() => onGo(index + 1)}>›</button>
    </div>
  );
}

function WorkbookTeachingChoice({ checked, disabled, onChange }: {
  checked: boolean; disabled: boolean; onChange: (enabled: boolean) => void;
}) {
  return (
    <div className="wbv2-confirm-text">
      <label>
        <input type="checkbox" checked={checked} disabled={disabled} onChange={event => onChange(event.currentTarget.checked)} />
        允许同伴教学和我主动发起的整理
      </label>
      <p>开启后可读取试卷和本次作答，帮你复盘错题。送评另选。无人值守的自动巡检还需后台教研授权，可在交卷后单独决定。</p>
    </div>
  );
}

export function WorkbookSubmitConfirm({
  answeredCount, total, loading, unavailable, pitfalls, modelGradingIdsCount, modelGradingTotal,
  modelName, automaticGrading, canApproveGrading, submissionBlocked, offerTeaching, onJumpToItem, onSubmit, onBackToBlank,
}: {
  answeredCount: number; total: number; loading: boolean; unavailable: boolean;
  pitfalls: readonly PreSubmitPitfall[]; modelGradingIdsCount: number; modelGradingTotal: number;
  modelName?: string | undefined; submissionBlocked: boolean; automaticGrading?: boolean; canApproveGrading?: boolean;
  offerTeaching?: boolean;
  onJumpToItem: (itemId: string) => void; onSubmit: (gradeWithModel: boolean, teaching: boolean) => void; onBackToBlank: () => void;
}) {
  const [teaching, setTeaching] = useState(false);
  const needsApproval = !automaticGrading && canApproveGrading && modelGradingIdsCount > 0;
  const gradesOnSubmit = Boolean(automaticGrading && modelGradingIdsCount);
  const skipGrading = teaching ? '交卷，暂不批改' : '只保存作答';
  const containerRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    containerRef.current?.focus();
    containerRef.current?.scrollIntoView({ block: 'center' });
  }, []);

  return (
    <div className="wbv2-confirm" role="group" aria-label="确认交卷" tabIndex={-1} ref={containerRef}>
      {answeredCount < total && <p>还有 {total - answeredCount} 题留空。</p>}
      {(loading || unavailable) && <p role="status">{loading ? '正在自检，可以现在交卷。' : '这次自检暂时不可用，仍可交卷。'}</p>}
      {pitfalls.length > 0 && (
        <div className="wbv2-pitfalls" role="region" aria-label="卷前防踩坑自检">
          <p className="wbv2-pitfall-head">卷前防踩坑自检（无剧透，可直接交卷）</p>
          <ul className="wbv2-pitfall-list">
            {pitfalls.map(pitfall => (
              <li key={pitfall.text}>
                <span>{pitfall.text}</span>
                {pitfall.anchors.map(anchor => (
                  <Button key={anchor.itemId} variant="text" size="sm" onClick={() => onJumpToItem(anchor.itemId)}>
                    第 {anchor.number} 题
                  </Button>
                ))}
              </li>
            ))}
          </ul>
        </div>
      )}
      {needsApproval && (
        <p>
          整卷批改会把已选的 {modelGradingIdsCount} 道题、共用材料、评分要求和作答发给 {modelName || '所选模型'}，可能产生费用。
        </p>
      )}
      {gradesOnSubmit && <p>交卷后会自动批改已选的 {modelGradingIdsCount} 道题。</p>}
      {!needsApproval && !gradesOnSubmit && modelGradingTotal > 0 && <p>需要模型批改的作答会先保存。</p>}
      {offerTeaching && <WorkbookTeachingChoice checked={teaching} disabled={submissionBlocked} onChange={setTeaching} />}
      <div className="wbv2-confirm-actions">
        {needsApproval && (
          <Button variant="filled" size="sm" disabled={submissionBlocked} onClick={() => onSubmit(true, teaching)}>交卷并批改</Button>
        )}
        <Button variant={needsApproval ? 'tonal' : 'filled'} size="sm" disabled={submissionBlocked}
          onClick={() => onSubmit(gradesOnSubmit, teaching)}>
          {needsApproval ? skipGrading : loading ? '直接交卷' : answeredCount < total ? '交已做部分' : '确认交卷'}
        </Button>
        {gradesOnSubmit && (
          <Button variant="text" size="sm" disabled={submissionBlocked} onClick={() => onSubmit(false, teaching)}>{skipGrading}</Button>
        )}
        <Button variant="text" size="sm" onClick={onBackToBlank}>回去看</Button>
      </div>
    </div>
  );
}

export function WorkbookBottomDock({
  questions, currentId, index, total, paperIndex, paperTotal, lock, queuedOffline, error, frozen, busy,
  watermarkNotice, flagged, submissionBlocked, preSubmitOpen, cueMount, onGo, onToggleFlag, onBeginSubmit,
}: {
  questions: readonly FocusedQuestion[]; currentId?: string | undefined; index: number; total: number;
  paperIndex: (position: number) => number; paperTotal: number;
  lock: PaperUploadLock; queuedOffline: boolean; error: string; frozen: boolean; busy: boolean;
  cueMount?: (element: HTMLDivElement | null) => void;
  watermarkNotice: ReactNode; flagged: boolean; submissionBlocked: boolean; preSubmitOpen: boolean;
  onGo: (next: number, focus?: boolean) => void; onToggleFlag: (itemId: string) => void; onBeginSubmit: () => void;
}) {
  const otherBlockedIndex = currentId && lock.locked
    ? questions.findIndex(q => q.id !== currentId && lock.blockedItemIds.includes(q.id))
    : -1;
  const number = paperIndex(index) + 1;
  const blockedAction = otherBlockedIndex >= 0
    ? <Button variant="text" size="sm" onClick={() => onGo(otherBlockedIndex)}>
        前往第 {paperIndex(otherBlockedIndex) + 1} 题
      </Button>
    : undefined;

  return (
    <div className="wbv2-bottom-dock">
      {lock.uploading > 0 && <Banner tone="info" action={blockedAction}>尚有 {lock.uploading} 张手写图正在上传，完成后即可交卷。</Banner>}
      {lock.failed > 0 && <Banner tone="danger" action={blockedAction}>有 {lock.failed} 张图片上传失败，请重试或移除后再交卷。</Banner>}
      {queuedOffline && (
        <Banner tone="sage">作答已保存在本机，联网后会自动交卷并判分。</Banner>
      )}
      {error && <p className="wbv2-error" role="alert">{error}</p>}
      {frozen && !busy && !queuedOffline && <p className="wbv2-confirm-text" role="status">还不能确认交卷是否成功，重试会发送同一次作答。</p>}
      {watermarkNotice}
      <div ref={cueMount} className="wbv2-cue-mount" />
      <FloatingToolbar ariaLabel="做题操作" className="wbv2-floating-submit">
        {total > 1 && (
          <Button variant="text" size="sm" disabled={index <= 0} onClick={() => onGo(index - 1, true)} aria-label="上一题">‹ 上一题</Button>
        )}
        {total > 1 && (
          <span className="wbv2-dock-pos tnum" aria-label={`第 ${number} 题，共 ${paperTotal} 题`}>
            {number} / {paperTotal}
          </span>
        )}
        {index < total - 1 && <Button variant="tonal" size="sm" onClick={() => onGo(index + 1, true)}>下一题 ›</Button>}
        {currentId && !frozen && (
          <Button variant={flagged ? 'danger' : 'text'} size="sm" aria-pressed={flagged} onClick={() => onToggleFlag(currentId)}>
            {flagged ? '取消存疑' : '存疑'}
          </Button>
        )}
        {!preSubmitOpen && (
          <Button variant="filled" loading={busy} disabled={submissionBlocked} onClick={onBeginSubmit}>
            {busy ? '交卷中…' : frozen ? '重试交卷' : '交卷'}
          </Button>
        )}
      </FloatingToolbar>
    </div>
  );
}
