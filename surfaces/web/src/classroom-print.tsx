import { stripMkxToFallback } from '@mangekyo/presentation-runtime/mkx';
import { useCallback, useMemo, useState } from 'react';
import { api, isCarePauseTurn, type Session } from './api';
import { CLASSROOM_STEP_STATUS, roomApi, roomPath, type Classroom } from './classroom-contract';
import MathText, { MathLabel } from './math-text';
import { Message } from './message';
import { readSession, type MountedSession } from './presentation/session-artifacts';
import { InterleavedTurnBody } from './shell/CompanionThreadParts';
import { Banner, Button, LoadingIndicator, useLiveResource } from './ui';
import { PdfExportButton } from './workbook-v2/PdfExportReturnControls';

type Sheet = { room: Classroom; history: MountedSession };
type PrintSnapshot = { classroom: Classroom; session: Session };
const isCarePauseSheet = (value?: Sheet) => Boolean(value && (value.room.carePause || value.history.turns.some(isCarePauseTurn)));

function Paper({ value, presentedOnly = false }: { value: Sheet; presentedOnly?: boolean }) {
  if (isCarePauseSheet(value)) {
    return (
      <article className="print-paper classroom-paper" role="status">
        <h1>安全支持</h1>
        <p>当前课堂包含安全支持对话，已暂停生成学习打印版。</p>
      </article>
    );
  }
  const { room, history } = value;
  const handout = room.handout?.blocks.length ? room.handout : null;
  const blocks = handout
    ? (presentedOnly ? handout.blocks.filter(b => b.status === 'presented' || b.status === 'answered') : handout.blocks)
    : [];
  const steps = handout ? [] : presentedOnly ? room.steps.filter(s => s.status !== 'pending') : room.steps;

  return (
    <article className="print-paper classroom-paper">
      <h1><MathLabel text={room.topic} /></h1>
      <p className="classroom-paper-meta">
        {handout ? `预计 ${room.minutes} 分钟 · 活讲义第 ${handout.rev} 版 · 共 ${blocks.length} 块` : `预计 ${room.minutes} 分钟 · 共 ${steps.length} 步`}
      </p>
      <ol>
        {handout ? blocks.map(block => (
          <li key={block.id}>
            <h2><MathLabel text={block.title} /></h2>
            {block.kind === 'explanation' && <Message text={stripMkxToFallback(block.markdown)} />}
            {block.kind === 'question' && (
              <>
                <Message text={stripMkxToFallback(block.snapshot.prompt)} />
                {Boolean(block.snapshot.choices?.length) && (
                  <ul className="classroom-print-choices" aria-label="题目选项">
                    {block.snapshot.choices!.map((choice, idx) => (
                      <li key={`${block.id}-choice-${idx}`}><MathText text={stripMkxToFallback(choice)} /></li>
                    ))}
                  </ul>
                )}
                {block.answerState && <p>我的作答：{stripMkxToFallback(block.answerState.answer)}</p>}
                {block.answerState?.expected && (
                  <div className="classroom-print-expected">
                    <strong>参考答案：</strong><MathText text={stripMkxToFallback(block.answerState.expected)} />
                  </div>
                )}
                {block.answerState?.explanation && <Message text={stripMkxToFallback(block.answerState.explanation)} />}
              </>
            )}
            {block.kind === 'mkx' && <p>{block.fallback}</p>}
            {block.kind === 'artifact' && (
              <p>{typeof block.view.fallback === 'string' ? stripMkxToFallback(block.view.fallback) : '交互图解（打印回退）'}</p>
            )}
          </li>
        )) : steps.map(step => {
          const active = step.status !== 'pending' && Boolean(step.turnId);
          const turn = active ? history.turns.find(t => t.turnId === step.turnId) : undefined;
          const mounts = active ? history.mounts.filter(m => m.turnId === step.turnId) : [];
          return (
            <li key={step.id}>
              <h2><MathLabel text={step.title} /></h2>
              {step.status !== 'presented' && <p className="classroom-paper-status">{CLASSROOM_STEP_STATUS[step.status]}</p>}
              {(turn?.message || mounts.length > 0) && (
                <InterleavedTurnBody message={stripMkxToFallback(turn?.message ?? '')} mounts={mounts} live={false} />
              )}
            </li>
          );
        })}
      </ol>
    </article>
  );
}

export function ClassroomPrint({ id }: { id: string }) {
  const [presentedOnly, setPresentedOnly] = useState(false);
  const print = useLiveResource<PrintSnapshot>({
    path: `${roomApi(id)}/print`,
    fetcher: useCallback(async (signal: AbortSignal) => {
      const snapshot = await api<PrintSnapshot>(`${roomApi(id)}/print`, { signal, cache: 'no-store' });
      if (snapshot.classroom.id !== id || !snapshot.classroom.sessionId || snapshot.classroom.sessionId !== snapshot.session.id)
        throw new Error('Classroom print mismatch');
      return snapshot;
    }, [id]),
    pollIntervalMs: data => (data?.classroom.status === 'active' ? (data.classroom.generation === 'pending' ? 3_000 : 12_000) : 0),
  });
  const sheet = useMemo<Sheet | undefined>(
    () => (print.data ? { room: print.data.classroom, history: readSession(print.data.session) } : undefined),
    [print.data],
  );

  const carePause = isCarePauseSheet(sheet);
  const hasPending = Boolean(sheet?.room.steps.some(step => step.status === 'pending'));
  const exportable = Boolean(sheet && !carePause && sheet.room.steps.some(step => step.status === 'active' || step.status === 'presented'));

  return (
    <section className="classroom-screen classroom-print-screen">
      <div className="classroom-print-bar">
        <Button variant="tonal" size="sm" href={roomPath(id)}>返回原课堂</Button>
        <div className="classroom-print-actions">
          {!carePause && hasPending && (
            <label className="classroom-print-filter">
              <input type="checkbox" checked={presentedOnly} onChange={e => setPresentedOnly(e.target.checked)} />
              <span>仅打印已学步骤</span>
            </label>
          )}
          {exportable && <PdfExportButton classroomId={id} />}
          {!carePause && <Button variant="filled" size="sm" disabled={!sheet} onClick={() => window.print()}>打印或存为 PDF</Button>}
        </div>
      </div>
      {sheet ? <Paper value={sheet} presentedOnly={presentedOnly} /> : print.error ? (
        <Banner tone="danger">当前无法读取可打印的课堂。</Banner>
      ) : (
        <LoadingIndicator label="正在准备打印讲义…" />
      )}
    </section>
  );
}
