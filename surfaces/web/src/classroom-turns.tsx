import { useEffect, useMemo, useState } from 'react';
import { api, isCarePauseTurn, sessionPath, type Session } from './api';
import type { Classroom, ClassroomStep } from './classroom-contract';
import { ClassroomGenerationProgress } from './classroom-progress';
import { ReadAloud } from './classroom-voice';
import { Message } from './message';
import { readSession, type MountedSession } from './presentation/session-artifacts';
import { TurnArtifacts } from './presentation/TurnArtifact';
import { CarePauseNotice } from './shell/CarePauseNotice';
import { Banner, Button, Chip } from './ui';

const statusLabels: Record<ClassroomStep['status'], string> = {
  pending: '待学习',
  active: '当前步骤',
  presented: '已学完',
  skipped: '已跳过',
};

/**
 * Legacy v1 classroom read-only fallback (for historical archived pre-2.0 classrooms).
 * Handout 2.0 classrooms render exclusively via ClassroomHandoutPane + ClassroomCopilotPane.
 */
export function ClassroomLesson({
  room,
  visible,
  onOpenAiActivity,
  onAdvance,
  actionDisabled,
}: {
  room: Classroom;
  visible: boolean;
  onOpenAiActivity?: (() => void) | undefined;
  onAdvance?: (() => void) | undefined;
  actionDisabled?: boolean | undefined;
}) {
  const [session, setSession] = useState<MountedSession>();
  const [error, setError] = useState('');

  useEffect(() => {
    if (!visible) return;
    const controller = new AbortController();
    void api<Session>(sessionPath(room.sessionId), { signal: controller.signal, cache: 'no-store' })
      .then(data => {
        if (!controller.signal.aborted) {
          setSession(readSession(data));
          setError('');
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setError('暂时无法读取历史课堂内容。');
      });
    return () => controller.abort();
  }, [room.sessionId, room.rev, visible]);

  const turnsById = useMemo(
    () => new Map((session?.turns ?? []).map(t => [t.turnId, t])),
    [session],
  );

  if (room.generation === 'pending' && !room.steps.length) {
    return <ClassroomGenerationProgress active resetKey={room.id} onOpenAiActivity={onOpenAiActivity} />;
  }

  return (
    <section className="classroom-stage" aria-label="课堂记录">
      {error && <Banner tone="danger">{error}</Banner>}
      {room.carePause && <CarePauseNotice />}
      {!room.steps.length ? (
        <Banner tone="amber">本课堂暂无步骤记录。</Banner>
      ) : (
        <ol className="classroom-legacy-list">
          {room.steps.map((step, idx) => {
            const turn = step.turnId ? turnsById.get(step.turnId) : undefined;
            const mounts = step.turnId ? (session?.mounts ?? []).filter(m => m.turnId === step.turnId) : [];
            const isCare = Boolean(turn && isCarePauseTurn(turn));
            return (
              <li key={step.id} className="classroom-legacy-card" data-status={step.status}>
                <header className="classroom-legacy-head">
                  <strong>{idx + 1}. {step.title}</strong>
                  <Chip tone={step.status === 'active' ? 'sage' : 'neutral'}>{statusLabels[step.status]}</Chip>
                </header>
                {isCare && <CarePauseNotice />}
                {turn?.message && (
                  <div className="classroom-legacy-body">
                    <Message text={turn.message} />
                    {!isCare && <ReadAloud text={turn.message} />}
                  </div>
                )}
                {mounts.length > 0 && <TurnArtifacts mounts={mounts} live={false} />}
                {step.status === 'active' && onAdvance && room.status === 'active' && (
                  <div className="classroom-legacy-foot">
                    <Button variant="filled" size="sm" disabled={actionDisabled} onClick={onAdvance}>
                      继续下一步
                    </Button>
                  </div>
                )}
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
