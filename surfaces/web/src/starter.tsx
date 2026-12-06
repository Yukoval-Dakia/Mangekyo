import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { averageSpeed, ridingLesson } from '../../../modules/activity/starter.ts';
import type { PracticeAnswers, PracticeView } from '../../../modules/activity/practice-values.ts';
import { ResumeScratch, ScratchReentry, useCurrentDraft } from './activity-reentry';
import { api, ApiError, deletedSubmission, remember, remembered, submissionId } from './api';
import { builtinCompanionPath, builtinPackPath, defaultLessonPack, defaultPracticePack, type BuiltinPack } from './builtin-packs';
import { useDraftWatermark } from './draft-watermark';
import MathText from './math-text';
import { enqueue } from './offline-queue';
import { isRecord, safeParseJson } from './shared/safe-values';
import { citeToCompanionDrawer } from './shell/AppShell';
import { Chip } from './ui';
import { useVisibleDocument } from './workbook-presentation';
import './starter.css';

const practicePath = '/practice/riding';
const rateUnit = '公里/小时';
const displayRate = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });

export function StarterLesson({ pack }: { pack?: BuiltinPack | undefined }) {
  const { distanceKm, movingMinutes, stoppedMinutes, comparisonMinutes } = ridingLesson;
  const title = pack?.title ?? ridingLesson.title;
  const companionPath = pack ? builtinCompanionPath(pack) : (defaultLessonPack ? builtinCompanionPath(defaultLessonPack) : '/companion');
  const [stopped, setStopped] = useState<number>(stoppedMinutes);
  const elapsed = movingMinutes + stopped;
  const movingRate = averageSpeed(distanceKm, movingMinutes);
  const elapsedRate = averageSpeed(distanceKm, elapsed);
  const maxStopped = comparisonMinutes * 2;
  const axisMinutes = movingMinutes + maxStopped;
  const movingWidth = (movingMinutes / axisMinutes) * 100;
  const stoppedWidth = (stopped / axisMinutes) * 100;

  return (
    <article className="starter">
      <header className="starter-heading">
        <h1>{title}</h1>
        <p>走了 {distanceKm} 公里，移动 {movingMinutes} 分钟，中途停了 {stoppedMinutes} 分钟。为什么两块码表分别显示 {movingRate} 和 {averageSpeed(distanceKm, movingMinutes + stoppedMinutes)} {rateUnit}？</p>
      </header>

      <div className="starter-lesson-grid">
        <section className="starter-lab" aria-labelledby="starter-lab-title">
          <div className="starter-lab-heading">
            <h2 id="starter-lab-title">拉长停车时间</h2>
            <p>路程和移动时间固定。先想一想，哪块码表的读数会变？</p>
          </div>
          <figure className="starter-graph">
            <figcaption>速度（{rateUnit}）</figcaption>
            <div className="starter-plot" role="img" aria-label={`等效速度—时间图。前 ${movingMinutes} 分钟速度为 ${movingRate} ${rateUnit}，随后 ${stopped} 分钟速度为零。`}>
              <div className="starter-plot-labels" aria-hidden="true"><span>{movingRate}</span><span>0</span></div>
              <div className="starter-trace" aria-hidden="true">
                <div className="starter-motion" style={{ width: `${movingWidth}%` }} />
                {stopped > 0 && <div className="starter-stop" style={{ width: `${stoppedWidth}%` }} />}
                <span className="starter-first-tick">0</span>
                <span className="starter-divider-tick" style={{ left: `${movingWidth}%` }}>{movingMinutes}</span>
                <span className="starter-last-tick">{axisMinutes}</span>
              </div>
            </div>
            <p className="starter-time-axis">时间（分钟）</p>
            <p className="starter-graph-note">把移动画成一段等效匀速，把停车画在末尾。图下绿色矩形的面积一直代表 {distanceKm} 公里。</p>
          </figure>
          <div className="starter-range">
            <label htmlFor="starter-stop-time">停车时间 <strong>{stopped} 分钟</strong></label>
            <input id="starter-stop-time" type="range" min="0" max={maxStopped} step="1" value={stopped}
              aria-valuetext={`${stopped} 分钟`} onChange={e => setStopped(e.currentTarget.valueAsNumber)} />
            <p className="starter-mobile-readings" aria-live="polite">
              <span>移动 <strong>{displayRate.format(movingRate)}</strong></span>
              <span>全程 <strong>{displayRate.format(elapsedRate)}</strong></span>
              <span>{rateUnit}</span>
            </p>
            <div className="starter-range-actions">
              <button type="button" className="text-button" onClick={() => setStopped(comparisonMinutes)}>试停 {comparisonMinutes} 分钟</button>
              <button type="button" className="text-button" onClick={() => setStopped(stoppedMinutes)}>恢复原始记录</button>
            </div>
          </div>
        </section>

        <section className="starter-readings" aria-labelledby="starter-readings-title">
          <h2 id="starter-readings-title">两块码表的分母</h2>
          <p>平均速度＝路程 ÷ 时间。路程以公里计，时间要换成小时。</p>
          <dl aria-live="polite">
            <div>
              <dt>只计移动</dt>
              <dd><strong>{displayRate.format(movingRate)}</strong> {rateUnit}</dd>
              <dd className="starter-equation">{distanceKm} ÷ ({movingMinutes} ÷ 60)　·　只计 {movingMinutes} 分钟</dd>
            </div>
            <div>
              <dt>从出发到到达</dt>
              <dd><strong>{displayRate.format(elapsedRate)}</strong> {rateUnit}</dd>
              <dd className="starter-equation">{distanceKm} ÷ ({elapsed} ÷ 60)　·　共 {elapsed} 分钟</dd>
            </div>
          </dl>
          <p>停车时路程不增加。停车越久，全程均速越低，移动均速保持不变。</p>
        </section>
      </div>

      <footer className="starter-links">
        <a className="tonal-button" href={practicePath}>做这份均速小卷</a>
        <a className="text-button" href={companionPath}>打开同伴</a>
      </footer>
    </article>
  );
}

const resultLabels = { correct: '答对', incorrect: '算错', unanswered: '未作答' } as const;
const resultTones = { correct: 'sage', incorrect: 'danger', unanswered: 'neutral' } as const;
const draftKey = 'practice:riding:draft';

type PracticeDraft = {
  version: string;
  answers: Record<string, string>;
  requestId: string;
  pending: PracticeAnswers | null;
  scratch?: Record<string, string>;
  currentItem?: string;
};

const isStringMap = (v: unknown): v is Record<string, string> =>
  isRecord(v) && Object.values(v).every(item => typeof item === 'string');

function restoreDraft(): PracticeDraft | null {
  const draft = safeParseJson(remembered(draftKey));
  if (!isRecord(draft) || typeof draft.version !== 'string' || typeof draft.requestId !== 'string' ||
      !/^[A-Za-z0-9_-]{8,100}$/.test(draft.requestId) || !isStringMap(draft.answers)) return null;
  if (draft.scratch !== undefined && !isStringMap(draft.scratch)) return null;
  if (draft.pending !== null && (!isRecord(draft.pending) ||
      Object.values(draft.pending).some(v => v !== null && (typeof v !== 'number' || !Number.isFinite(v) || v < 0)))) return null;
  return draft as PracticeDraft;
}

const newDraft = (version: string): PracticeDraft => ({ version, answers: {}, requestId: submissionId(), pending: null });

export function StarterPractice({ pack }: { pack?: BuiltinPack | undefined }) {
  const foreground = useVisibleDocument();
  const watermark = useDraftWatermark(foreground);
  const materialPath = pack ? builtinPackPath(pack) : (defaultPracticePack ? builtinPackPath(defaultPracticePack) : '/materials');
  const companionPath = pack ? builtinCompanionPath(pack) : (defaultPracticePack ? builtinCompanionPath(defaultPracticePack) : '/companion');
  const [view, setView] = useState<PracticeView | null>(null);
  const [draft, setDraft] = useState(restoreDraft);
  const currentGeneration = useCurrentDraft(draft?.requestId);
  const [coveredItem, coverItem] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [reload, setReload] = useState(0);
  const [problem, setProblem] = useState<{ message: string; refresh: boolean } | null>(null);
  const reviewHeading = useRef<HTMLHeadingElement>(null);
  const justSubmitted = useRef(false);

  useLayoutEffect(() => {
    if (!foreground) {
      setLoading(true);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    setProblem(null);
    void api<PracticeView>(practicePath, { signal: controller.signal })
      .then(value => {
        if (controller.signal.aborted) return;
        setView(value);
        remember('starter-built-in-paper', JSON.stringify(value.paper));
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setView(null);
        const paper = !navigator.onLine ? safeParseJson(remembered('starter-built-in-paper')) : null;
        if (isRecord(paper) && typeof paper.version === 'string' && Array.isArray(paper.questions) &&
            paper.questions.every(q => isRecord(q) && ['id', 'unit', 'prompt'].every(k => typeof q[k] === 'string'))) {
          setView({ paper: paper as PracticeView['paper'], submission: null, history: [] });
          setProblem({ message: '离线使用上次打开的内置题面。历史作答需联网查看。', refresh: false });
          return;
        }
        setProblem({ message: '小卷载入失败。', refresh: true });
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [foreground, reload]);

  const selectedId = selected === undefined && !draft ? view?.submission?.id : selected;
  const submission = view?.history.find(({ id }) => id === selectedId);
  const paper = submission?.paper ?? view?.paper;
  const answered = view?.paper.questions.filter(({ id }) => Boolean(draft?.answers[id])).length ?? 0;
  const versionChanged = Boolean(draft && view && (draft.version !== view.paper.version || !currentGeneration));

  useEffect(() => {
    if (submission && justSubmitted.current) {
      reviewHeading.current?.focus();
      justSubmitted.current = false;
    }
  }, [submission]);

  function saveDraft(next: PracticeDraft | null) {
    if (next || restoreDraft()?.requestId === draft?.requestId) remember(draftKey, next ? JSON.stringify(next) : null);
    setDraft(next);
  }

  function openDraft() {
    if (!view) return;
    if (!draft) saveDraft(newDraft(view.paper.version));
    setSelected(null);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!view || !draft || saving || loading || submission || coveredItem || !watermark.ready || !currentGeneration || (!draft.pending && (versionChanged || !answered))) return;
    const questionIds = draft.pending ? Object.keys(draft.pending) : view.paper.questions.map(({ id }) => id);
    const answers = Object.fromEntries(questionIds.map(id => [id, draft.answers[id] ? Number(draft.answers[id]) : null]));
    const sent = draft.pending ?? answers;
    const editedAfterSend = questionIds.some(id => sent[id] !== answers[id]);
    saveDraft({ ...draft, pending: sent });
    setSaving(true);
    setProblem(null);
    try {
      if (!navigator.onLine) {
        await enqueue({ kind: 'practice', id: draft.requestId, version: draft.version, answers: sent });
        saveDraft(null);
        setProblem({ message: '已保存，待联机判分。', refresh: false });
        return;
      }
      const saved = await api<PracticeView>(practicePath, {
        method: 'POST',
        body: { requestId: draft.requestId, version: draft.version, answers: sent },
      });
      justSubmitted.current = true;
      setView(saved);
      setSelected(saved.submission?.id);
      saveDraft(editedAfterSend ? { ...newDraft(draft.version), answers: draft.answers } : null);
    } catch (error) {
      if (deletedSubmission(error)) {
        saveDraft(null);
        setProblem({ message: '删除状态已变化，旧作答已清除。请重新开始本次练习。', refresh: false });
      } else if (error instanceof ApiError && error.status === 409) {
        saveDraft({ ...newDraft(draft.version), answers: draft.answers });
        setProblem({ message: '这个提交标识已有作答。当前答案已另存为草稿，可以确认后再交卷。', refresh: false });
      } else if (error instanceof ApiError && error.status === 400 && versionChanged) {
        saveDraft({ ...draft, pending: null });
      } else {
        setProblem({ message: '交卷结果暂时无法确认。可以核对上次提交，之后的修改会另存为草稿。', refresh: false });
      }
    } finally {
      setSaving(false);
    }
  }

  function askCompanion() {
    if (!submission || !paper) return;
    const missed = submission.feedback
      .map((row, idx) => ({ row, question: paper.questions[idx]! }))
      .filter(({ row }) => row.result !== 'correct');
    if (missed.length) {
      const details = missed
        .map(({ row, question }, idx) =>
          `${idx + 1}. ${question.prompt}\n   我的作答：${row.answer === null ? '未作答' : `${row.answer} ${question.unit}`}　参考答案：${row.expected} ${question.unit}\n   解析：${row.explanation}`)
        .join('\n');
      citeToCompanionDrawer({ title: `讲透《${paper.title}》错题`, topic: '骑行均速小卷', text: `以下是我刚交的《${paper.title}》里没答对的题：\n${details}\n请帮我逐题找出卡点。` });
    } else {
      citeToCompanionDrawer({ title: `讲讲《${paper.title}》`, topic: '骑行均速小卷', text: `我刚做完了《${paper.title}》，想听听这份小卷背后的思路和容易忽略的地方。` });
    }
  }

  const hasMissed = Boolean(submission?.feedback.some(row => row.result !== 'correct'));

  return (
    <article className="starter">
      <header className="starter-heading">
        <h1>{paper?.title ?? '骑行练习'}</h1>
        <p>{submission ? '回看这次的题面、作答和逐题解析。' : '先独立作答，交卷后一起核对。'}</p>
      </header>

      <div className="starter-practice-grid">
        <div className="starter-paper">
          {watermark.notice}
          {view && draft?.currentItem && watermark.ready && !loading && !versionChanged && !submission && !draft.pending && !coveredItem &&
            view.paper.questions.some(q => q.id === draft.currentItem) && (
              <ScratchReentry slot="practice:riding" binding={JSON.stringify([view.paper.version, draft.requestId])} itemId={draft.currentItem}
                label={`上次停在第 ${view.paper.questions.findIndex(q => q.id === draft.currentItem) + 1} 题`}
                cover={coverItem} scratch={draft.scratch?.[draft.currentItem]} />
            )}
          {loading && <p role="status" className="starter-status">正在打开小卷…</p>}
          {problem && (
            <div role="alert" className="starter-status">
              <p>{problem.message}</p>
              {problem.refresh && <button type="button" className="text-button" onClick={() => setReload(v => v + 1)}>重新载入</button>}
            </div>
          )}
          {view && !loading && view.history.length > 0 && (
            <div className="starter-history">
              <label htmlFor="riding-history">作答记录</label>
              <select id="riding-history" value={submission?.id ?? ''} disabled={saving} onChange={e => setSelected(e.currentTarget.value || null)}>
                {view.history.map(({ id }, idx) => <option value={id} key={id}>第 {idx + 1} 次作答</option>)}
                {draft && <option value="">本轮作答中</option>}
              </select>
            </div>
          )}
          {view && paper && !loading && (watermark.ready || submission) && (submission ? (
            <>
              <div className="starter-review-header">
                <h2 ref={reviewHeading} tabIndex={-1} className="starter-review-title">已交卷</h2>
                <button type="button" className="text-button" disabled={!draft && !watermark.ready} onClick={openDraft}>{draft ? '继续本轮' : '再做一轮'}</button>
              </div>
              <div className="starter-scorebar" role="status" aria-label="本次得分">
                <span className="starter-scorebar-count">
                  答对 <strong>{submission.feedback.filter(row => row.result === 'correct').length}</strong> / {submission.feedback.length}
                </span>
                <span className="starter-scorebar-strip" aria-hidden="true">
                  {submission.feedback.map((row, idx) => <i key={idx} className={`starter-scorebar-seg starter-scorebar-seg--${row.result}`} />)}
                </span>
                <button type="button" className={`${hasMissed ? 'tonal-button' : 'text-button'} starter-ask-companion`} onClick={askCompanion}>
                  {hasMissed ? '带错题问同伴' : '带这份小卷问同伴'}
                </button>
              </div>
              <ol className="starter-exercises starter-exercises--review">
                {paper.questions.map((question, idx) => {
                  const row = submission.feedback[idx]!;
                  return (
                    <li key={question.id} className={`starter-exercise starter-exercise--review starter-exercise--${row.result}`}>
                      <div className="starter-exercise-head">
                        <span className="starter-qnum">{String(idx + 1).padStart(2, '0')}</span>
                        <p className="starter-prompt"><MathText text={question.prompt} /></p>
                      </div>
                      <div className="starter-review-answer">
                        <Chip tone={resultTones[row.result]}>{resultLabels[row.result]}</Chip>
                        {row.answer !== null && <span>你的答案 <strong>{row.answer}</strong> {question.unit}</span>}
                        <span>参考答案 <strong>{row.expected}</strong> {question.unit}</span>
                      </div>
                      <div className="starter-feedback-explanation"><MathText text={row.explanation} /></div>
                    </li>
                  );
                })}
              </ol>
            </>
          ) : (
            <form onSubmit={e => void submit(e)}>
              {versionChanged && (
                <div className="starter-status">
                  <p>草稿对应的小卷版本或删除水位已变化。</p>
                  {(!draft?.pending || !currentGeneration) && (
                    <button type="button" className="text-button" disabled={!watermark.ready} onClick={() => saveDraft(newDraft(view.paper.version))}>
                      清除旧草稿并打开新版
                    </button>
                  )}
                </div>
              )}
              {!versionChanged && (
                <ol className="starter-exercises">
                  {view.paper.questions.map(({ id, prompt, unit }, idx) => (
                    <li key={id} className="starter-exercise" onFocusCapture={() => {
                      if (!watermark.ready || saving || coveredItem || draft?.pending || draft?.currentItem === id) return;
                      const stored = restoreDraft();
                      if (stored?.requestId !== draft?.requestId) return;
                      saveDraft({ ...(stored ?? newDraft(view.paper.version)), currentItem: id });
                    }}>
                      <div className="starter-exercise-head">
                        <span className="starter-qnum" aria-hidden="true">{String(idx + 1).padStart(2, '0')}</span>
                        <label className="starter-prompt" htmlFor={`riding-${id}`}><MathText text={prompt} /></label>
                      </div>
                      <ResumeScratch itemId={id} value={draft?.scratch?.[id] ?? ''} disabled={saving || (!!coveredItem && coveredItem !== id)}
                        covered={coveredItem === id} finish={() => coverItem(null)} change={value => {
                          const current = draft ?? newDraft(view.paper.version);
                          saveDraft({ ...current, currentItem: id, scratch: { ...current.scratch, [id]: value } });
                        }}>
                        <div className="starter-answer">
                          <input id={`riding-${id}`} name={id} type="number" min="0" step="any"
                            aria-describedby={`riding-${id}-unit`} autoComplete="off"
                            disabled={saving || (!!coveredItem && coveredItem !== id) || (!draft && !watermark.ready)}
                            value={draft?.answers[id] ?? ''} onChange={e => {
                              const current = draft ?? newDraft(view.paper.version);
                              saveDraft({ ...current, currentItem: id, answers: { ...current.answers, [id]: e.currentTarget.value } });
                            }} />
                          <span id={`riding-${id}-unit`} className="starter-answer-unit">{unit}</span>
                        </div>
                      </ResumeScratch>
                    </li>
                  ))}
                </ol>
              )}
              <div className="starter-submit">
                {!versionChanged && <span className="starter-progress" aria-live="polite">已答 <strong>{answered}</strong> / {view.paper.questions.length} 题</span>}
                <button className="primary-button" type="submit" disabled={saving || !!coveredItem || (!draft?.pending && (versionChanged || !answered))}>
                  {saving ? '正在交卷…' : draft?.pending ? '核对上次交卷' : '交卷并查看反馈'}
                </button>
              </div>
            </form>
          ))}
        </div>
        <aside className="starter-practice-links" aria-label="相关内容">
          <a href={materialPath}><strong>{pack?.title ?? ridingLesson.title}</strong><span>回看停车比较和计算过程</span></a>
          <a href={companionPath}><strong>同伴</strong><span>围绕这份讲义提问</span></a>
        </aside>
      </div>
    </article>
  );
}
