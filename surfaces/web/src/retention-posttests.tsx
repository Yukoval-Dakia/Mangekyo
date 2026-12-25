import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { WorkbookQuestionView } from '../../../modules/activity/views/workbook-values';
import type { reconcileRetention } from '../../../modules/learner/views/retention';
import { api, ApiError, formatLearnerError, requestId } from './api';
import type { ReadingContextEntry } from './paper-reading-capsule';
import { QuestionContext } from './reading-drawer';
import { ReconciliationResearch } from './research';
import { QuestionPresentation, useVisibleDocument } from './workbook-presentation';
import { Button, useLiveResource } from './ui';
import { QuestionDiagram, readableDiagram } from './workbook-v2/QuestionDiagram';
import { ListLink, ReadState, useResource } from './workspace';
import './workbook.css';

type Entry = { forecastKey: string; title: string; through: string; sourceReconciliationKey?: string } & (
  { state: 'preparing' | 'scheduled'; scheduledAt: string } | { state: 'ready' } | { state: 'submitted'; reconciliationKey: string }
);
type Issue = { id: string; rev: number; item: WorkbookQuestionView };
type Verdict = ReturnType<typeof reconcileRetention>;
type RecordView = { state: 'current'; value: Verdict } | { state: 'pending' | 'blocked' | 'stale' };
type FollowupContext = { entries: Entry[]; reload: () => void };

const verdictLabels: Record<Verdict['status'], string> = {
  matched: '与预测一致', missed: '与预测不一致', observed: '已记录观察，预测未知',
  contaminated: '受帮助影响', 'awaiting-independent': '等待独立作答证据',
};
const deadline = (through: string) => new Date(through).toLocaleString('zh-CN');
const posttestHref = (key: string) => '/today?posttest=' + encodeURIComponent(key);
const plannedTime = (entry: Entry) => entry.state === 'submitted' ? '已交卷' :
  (entry.state === 'ready' ? '现在可以作答' :
    `${entry.state === 'preparing' ? '正在准备' : '已安排'} · ${deadline(entry.scheduledAt)} 开始`) +
  ` · 截止 ${deadline(entry.through)}`;

function ScheduleFollowup({ recordKey, entries, reload }: { recordKey: string } & FollowupContext) {
  const existing = entries.filter(entry => entry.sourceReconciliationKey === recordKey);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  const [scheduledTime, setScheduledTime] = useState('');
  const intent = useRef<{ requestId: string; scheduledAt: string } | null>(null);
  const sending = useRef(false);

  async function schedule(days: 3 | 7) {
    if (sending.current) return;
    const time = new Date();
    time.setDate(time.getDate() + days);
    time.setHours(19, 0, 0, 0);
    const scheduledAt = time.toISOString();
    if (intent.current?.scheduledAt !== scheduledAt) intent.current = { requestId: requestId(), scheduledAt };
    sending.current = true;
    setBusy(true);
    setFailure('');
    try {
      const path = '/retention/' + encodeURIComponent(recordKey) + '/followup';
      const result = await api<{ state: string }>(path, { method: 'POST', body: intent.current });
      if (result.state === 'stale' || result.state === 'blocked') setFailure('此次后测当前不可用，请返回今天查看。');
      else {
        setScheduledTime(scheduledAt);
        reload();
      }
    } catch (error) {
      setFailure(formatLearnerError(error, '暂时无法确认安排，请重试。'));
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  if (existing.length) return <>{existing.map(child => (
    <p key={child.forecastKey} role="status">后续复测 · {plannedTime(child)} <a href={posttestHref(child.forecastKey)}>查看后测</a></p>
  ))}</>;
  if (scheduledTime) return <p role="status">正在核对复测时间 · {deadline(scheduledTime)} <a href="/today">返回今天查看</a></p>;
  return (
    <div className="study-actions" role="group" aria-label="下一次后测" aria-busy={busy}>
      <Button size="sm" disabled={busy} onClick={() => void schedule(3)}>3 天后顺手复测（推荐）</Button>
      <Button size="sm" variant="tonal" disabled={busy} onClick={() => void schedule(7)}>一周后再看</Button>
      <Button size="sm" variant="text" disabled={busy} href="/today">先不安排</Button>
      {failure && <p role="alert">{failure}</p>}
    </div>
  );
}

function Reconciliation({ recordKey, entries, reload: reloadList }: { recordKey: string } & FollowupContext) {
  const record = useResource<RecordView>('/retention/' + encodeURIComponent(recordKey));
  const { data, error, reload } = record;
  useEffect(() => {
    if (error || data?.state !== 'pending') return;
    const timer = setTimeout(reload, 1500);
    return () => clearTimeout(timer);
  }, [data, error, reload]);

  if (error || !data) return <ReadState resource={record} />;
  if (data.state === 'pending') return <p role="status">已交卷，正在等待对账结果…</p>;
  if (data.state !== 'current') return <p role="status">已交卷，当前没有可读的对账结果。 <a href={location.href}>重新读取</a></p>;
  const { status, observation } = data.value;
  return (
    <>
      <dl id="posttest-result" tabIndex={-1}>
        <dt>作答结果</dt><dd>{{ correct: '答对', incorrect: '答错', unknown: '未知' }[observation.result] ?? '未知'}</dd>
        <dt>帮助情况</dt><dd>{{ independent: '独立作答', exposed: '接触过帮助', unknown: '未知' }[observation.exposure.kind] ?? '未知'}</dd>
        <dt>预测对账</dt><dd>{verdictLabels[status] ?? '未知'}</dd>
      </dl>
      {observation.exposure.kind === 'independent' && observation.result !== 'unknown' && (
        <ScheduleFollowup recordKey={recordKey} entries={entries} reload={reloadList} />
      )}
      {status === 'missed' && observation.result === 'incorrect' && observation.exposure.kind === 'independent' && (
        <ReconciliationResearch key={recordKey} recordKey={recordKey} />
      )}
    </>
  );
}

function IssuedQuestionContext({ issue }: { issue: Issue }) {
  const { data, error } = useResource<{
    id: string; revision: number; questions: (WorkbookQuestionView & { readingContext?: ReadingContextEntry[] })[];
  }>(
    '/papers/' + encodeURIComponent(issue.id),
  );
  if (error || data?.id !== issue.id || !Number.isSafeInteger(data.revision) || data.revision < 1) return null;
  const item = data.questions.find(q => q.id === issue.item.id);
  if (!item) return null;
  return (
    <QuestionPresentation value={{ paper: { id: issue.id, rev: data.revision }, permit: issue.id, items: [item.id] }}>
      <QuestionContext itemId={item.id} readingContext={item.readingContext} />
    </QuestionPresentation>
  );
}

function AnswerForm({ issue, path, submitted, withdrawn }: {
  issue: Issue; path: string; submitted: (key: string) => void; withdrawn: (message: string) => void;
}) {
  const draftKey = `mangekyo:posttest:${issue.id}:${issue.rev}`;
  const [answer, setAnswer] = useState(() => {
    try { return sessionStorage.getItem(draftKey) ?? ''; }
    catch { return ''; }
  });
  const sending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  const [needsCheck, setNeedsCheck] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (sending.current || needsCheck || !answer.trim()) return;
    sending.current = true;
    setBusy(true);
    setFailure('');
    try {
      const receipt = await api<{ reconciliation: { key: string } }>(
        `${path}/${issue.id}/submission`, { method: 'POST', body: { answer } },
      );
      try { sessionStorage.removeItem(draftKey); } catch { /* Storage is optional. */ }
      submitted(receipt.reconciliation.key);
    } catch (error) {
      if (error instanceof ApiError && [403, 404, 409].includes(error.status)) {
        withdrawn(error.message);
        return;
      }
      setFailure(formatLearnerError(error, '暂时无法确认交卷结果。'));
      setNeedsCheck(!(error instanceof ApiError && error.status === 400));
      sending.current = false;
      setBusy(false);
    }
  }

  const diagram = issue.item.kind === 'bank' ? undefined : issue.item.diagramOverlay;
  if (!readableDiagram(diagram)) return <QuestionDiagram diagram={diagram} />;
  return (
    <form onSubmit={submit}>
      <span className="workbook-answer-prompt" id="posttest-prompt">{issue.item.prompt}</span>
      <QuestionDiagram key={issue.id} diagram={diagram} />
      <label className="field" aria-labelledby="posttest-prompt">
        {issue.item.kind === 'numeric' && issue.item.unit && <small>单位：{issue.item.unit}</small>}
        <textarea aria-labelledby="posttest-prompt" value={answer} maxLength={4000} required readOnly={busy || needsCheck} onChange={e => {
          const value = e.target.value;
          setAnswer(value);
          try { sessionStorage.setItem(draftKey, value); } catch { /* Retain in-memory answer. */ }
        }} />
      </label>
      <IssuedQuestionContext key={`context:${issue.id}`} issue={issue} />
      {failure && <p role="alert">{failure}</p>}
      <div className="study-actions workbook-attempt-actions">
        {needsCheck ? <a className="tonal-button" href={location.href}>重新确认后测状态</a>
          : <button className="primary-button" disabled={busy || !answer.trim()}>{busy ? '正在交卷…' : '交卷'}</button>}
      </div>
    </form>
  );
}

function OpenPosttest({ entry, entries, reload }: { entry: Entry } & FollowupContext) {
  const path = '/retention/' + encodeURIComponent(entry.forecastKey) + '/posttest';
  const [issue, setIssue] = useState<Issue>();
  const [started, setStarted] = useState(false);
  const visible = useVisibleDocument();
  const [receipt, setReceipt] = useState('');
  const [failure, setFailure] = useState('');
  useEffect(() => {
    if (!started || entry.state !== 'ready' || !visible || issue || receipt || failure || Date.parse(entry.through) <= Date.now()) return;
    const controller = new AbortController();
    api<Issue>(path, { method: 'POST', body: {}, signal: controller.signal })
      .then(next => { if (!controller.signal.aborted) setIssue(next); })
      .catch(error => { if (!controller.signal.aborted) setFailure(formatLearnerError(error, '暂时无法打开后测。')); });
    return () => controller.abort();
  }, [started, entry.state, entry.through, path, visible, issue, receipt, failure]);

  const key = entry.state === 'submitted' ? entry.reconciliationKey : receipt;
  return (
    <section className="workbook-attempt-panel">
      <div className="subhead"><h2>{entry.title}</h2><a href="/today">返回今天</a></div>
      {entry.state === 'scheduled' || entry.state === 'preparing' ? (
        <p role="status">复测 · {plannedTime(entry)}</p>
      ) : key ? (
        <><h3>后测对账</h3><Reconciliation key={key} recordKey={key} entries={entries} reload={reload} /></>
      ) : (
        <>
          <p className="muted">独立完成 · 截止 {deadline(entry.through)}</p>
          {!started ? <Button onClick={() => setStarted(true)}>开始独立复测</Button>
            : failure ? <p role="alert">{failure} <a href={location.href}>重新读取</a></p>
            : visible && issue ? <AnswerForm issue={issue} path={path} submitted={setReceipt} withdrawn={msg => {
                setIssue(undefined);
                setFailure(msg);
              }} />
              : <p role="status">正在打开题目…</p>}
        </>
      )}
    </section>
  );
}

export function RetentionPosttests({ selected }: { selected?: string }) {
  const path = selected === undefined ? '/retention/posttests' : '/retention/posttests?forecastKey=' + encodeURIComponent(selected);
  const list = useLiveResource<{ items: Entry[] }>({ path, requireFreshAccess: true });
  useEffect(() => {
    if (list.error || !list.data) return;
    const now = Date.now();
    const times = list.data.items.flatMap(e =>
      e.state === 'scheduled' ? [Date.parse(e.scheduledAt)] : e.state === 'preparing' ? [now + 1500] :
        e.state === 'ready' ? [Date.parse(e.through)] : [],
    );
    if (!times.length) return;
    const delay = Math.min(...times) - now;
    const timer = setTimeout(list.reload, Math.min(delay > 0 ? delay : 5000, 2147483647));
    return () => clearTimeout(timer);
  }, [list.data, list.error, list.reload]);

  if (list.error || !list.data) return selected === undefined ? null :
    <ReadState resource={{ ...list, error: !!list.error }} />;
  if (selected !== undefined) {
    const entry = list.data.items.find(item => item.forecastKey === selected);
    return entry
      ? <OpenPosttest key={entry.forecastKey} entry={entry} entries={list.data.items} reload={list.reload} />
      : <p role="status">此次后测当前不可用。 <a href="/today">返回今天</a></p>;
  }
  const appointments = list.data.items.filter(e => e.sourceReconciliationKey && e.state !== 'submitted');
  if (!appointments.length) return null;
  return (
    <section className="tv2-section" aria-label="已约复测">
      {appointments.map(entry => (
        <ListLink key={entry.forecastKey} href={posttestHref(entry.forecastKey)} title={entry.title} icon="practice"
          detail={'复测 · ' + plannedTime(entry)} />
      ))}
    </section>
  );
}
