import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { isCarePauseTurn, type Session } from './api';
import { roomApi, roomPath, type Classroom } from './classroom-contract';
import { Message } from './message';
import { readSession, type MountedSession } from './presentation/session-artifacts';
import { TurnArtifacts } from './presentation/TurnArtifact';
import { Banner, Button, LoadingIndicator } from './ui';

type Sheet = { room: Classroom; history: MountedSession };
type PrintSnapshot = { classroom: Classroom; session: Session };
const stepStatus = { pending: '待学', active: '当前步骤', presented: '已学习', skipped: '已跳过' };

function sheet(id: string, { classroom: room, session }: PrintSnapshot): Sheet {
  if (room.id !== id || !room.sessionId || room.sessionId !== session.id) throw new Error();
  return { room, history: readSession(session) };
}

function sheetFingerprint({ room, history }: Sheet): string {
  return [room.id, room.rev, room.status, room.carePause ? '1' : '0', room.handout?.rev ?? 0, history.currentTurnId ?? '',
    history.turns.length, history.mounts.length, room.steps.map(s => `${s.id}:${s.status}:${s.turnId ?? ''}`).join(',')].join('|');
}

// Browser-initiated printing cannot await a Promise in beforeprint. Make the
// authorized snapshot read synchronously before Chrome captures the page.
function printableNow(path: string): PrintSnapshot {
  const req = new XMLHttpRequest();
  req.open('GET', path, false);
  req.setRequestHeader('Cache-Control', 'no-cache');
  req.send();
  if (req.status !== 200) throw new Error();
  return JSON.parse(req.responseText) as PrintSnapshot;
}

const isCarePauseSheet = (value: Sheet | undefined) => Boolean(value && (value.room.carePause || value.history.turns.some(isCarePauseTurn)));

function Paper({ value, presentedOnly = false }: { value: Sheet; presentedOnly?: boolean }) {
  if (isCarePauseSheet(value)) {
    return <article className="print-paper classroom-paper" role="status"><h1>安全支持</h1><p>当前课堂包含安全支持对话，已暂停生成学习打印版。</p></article>;
  }
  const { room, history } = value;
  if (room.handout && room.handout.blocks.length > 0) {
    const blocks = presentedOnly
      ? room.handout.blocks.filter(b => b.status === 'presented' || b.status === 'answered')
      : room.handout.blocks;
    return (
      <article className="print-paper classroom-paper">
        <h1>{room.topic}</h1>
        <p className="classroom-paper-meta">预计 {room.minutes} 分钟 · 活讲义第 {room.handout.rev} 版 · 共 {blocks.length} 块</p>
        <ol>{blocks.map(block => (
          <li key={block.id}>
            <h2>{block.title}</h2>
            {block.kind === 'explanation' && <Message text={block.markdown} />}
            {block.kind === 'question' && (
              <>
                <Message text={block.snapshot.prompt} />
                {block.answerState && <p>我的作答：{block.answerState.answer}</p>}
                {block.answerState?.expected && <p>参考答案：{block.answerState.expected}</p>}
                {block.answerState?.explanation && <Message text={block.answerState.explanation} />}
              </>
            )}
            {block.kind === 'artifact' && (
              <p>{typeof block.view.fallback === 'string' ? block.view.fallback : '交互图解（打印回退）'}</p>
            )}
          </li>
        ))}</ol>
      </article>
    );
  }
  const steps = presentedOnly ? room.steps.filter(step => step.status !== 'pending') : room.steps;
  return (
    <article className="print-paper classroom-paper">
      <h1>{room.topic}</h1>
      <p className="classroom-paper-meta">预计 {room.minutes} 分钟 · 共 {steps.length} 步</p>
      <ol>{steps.map(step => {
        const turn = step.status !== 'pending' && step.turnId ? history.turns.find(t => t.turnId === step.turnId) : undefined;
        const mounts = step.status !== 'pending' && step.turnId ? history.mounts.filter(m => m.turnId === step.turnId) : [];
        return (
          <li key={step.id}>
            <h2>{step.title}</h2>
            {step.status !== 'presented' && <p className="classroom-paper-status">{stepStatus[step.status]}</p>}
            {turn?.message && <Message text={turn.message} />}
            <TurnArtifacts mounts={mounts} live={false} />
          </li>
        );
      })}</ol>
    </article>
  );
}

export function ClassroomPrint({ id, preview }: { id: string; preview: boolean }) {
  const [screen, setScreen] = useState<Sheet>();
  const [paper, setPaper] = useState<Sheet>();
  const [error, setError] = useState(false);
  const [version, setVersion] = useState(0);
  const [presentedOnly, setPresentedOnly] = useState(false);
  const path = '/api' + roomApi(id) + '/print';
  const screenCarePause = isCarePauseSheet(screen);
  const generation = useRef(0);
  const lastFp = useRef('');

  useEffect(() => {
    if (!preview) return;
    let timer: ReturnType<typeof setTimeout>;
    const controller = new AbortController();
    async function refresh() {
      clearTimeout(timer);
      const seq = ++generation.current;
      if (document.hidden) return;
      try {
        const res = await fetch(path, { signal: controller.signal, cache: 'no-store' });
        if (!res.ok) throw new Error();
        const next = sheet(id, await res.json());
        if (controller.signal.aborted || seq !== generation.current) return;
        const fp = sheetFingerprint(next);
        if (fp !== lastFp.current) { lastFp.current = fp; setScreen(next); }
        setError(false);
        if (!controller.signal.aborted && next.room.status === 'active') {
          timer = setTimeout(refresh, next.room.generation === 'pending' ? 3000 : 12_000);
        }
      } catch {
        if (controller.signal.aborted || seq !== generation.current) return;
        lastFp.current = ''; setScreen(undefined); setError(true);
      }
    }
    const reopen = () => { if (!document.hidden) void refresh(); };
    void refresh();
    window.addEventListener('pageshow', reopen);
    document.addEventListener('visibilitychange', reopen);
    return () => { controller.abort(); clearTimeout(timer); window.removeEventListener('pageshow', reopen); document.removeEventListener('visibilitychange', reopen); };
  }, [id, path, preview, version]);

  useLayoutEffect(() => {
    function prepare() {
      ++generation.current;
      let next: Sheet | undefined;
      try { next = sheet(id, printableNow(path)); } catch { /* The printable layer never falls back to preview data. */ }
      flushSync(() => { setPaper(next); setScreen(next); setError(!next); });
    }
    const finish = () => { setPaper(undefined); setVersion(n => n + 1); };
    window.addEventListener('beforeprint', prepare);
    window.addEventListener('afterprint', finish);
    return () => { window.removeEventListener('beforeprint', prepare); window.removeEventListener('afterprint', finish); };
  }, [id, path]);

  const hasPending = Boolean(screen?.room.steps.some(step => step.status === 'pending'));
  return (
    <>
      {preview && (
        <section className="classroom-screen">
          <div className="classroom-print-bar">
            <Button variant="tonal" href={roomPath(id)}>返回原课堂</Button>
            <div className="classroom-print-actions">
              {!screenCarePause && hasPending && (
                <label className="classroom-print-filter">
                  <input type="checkbox" checked={presentedOnly} onChange={e => setPresentedOnly(e.target.checked)} />
                  <span>仅打印已学步骤</span>
                </label>
              )}
              {!screenCarePause && <Button variant="filled" disabled={!screen} onClick={() => window.print()}>打印或存为 PDF</Button>}
            </div>
          </div>
          {screen ? <Paper value={screen} presentedOnly={presentedOnly} /> : error ? (
            <Banner tone="danger">当前无法读取可打印的课堂。</Banner>
          ) : <LoadingIndicator label="正在准备打印讲义…" />}
        </section>
      )}
      <div className="classroom-print-output">{paper ? <Paper value={paper} presentedOnly={presentedOnly} /> : <p>当前无法读取可打印的课堂。</p>}</div>
    </>
  );
}
