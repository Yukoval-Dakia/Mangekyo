import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { api, isCarePauseTurn, sessionPath, type Session, type Turn } from './api';
import type { Classroom, ClassroomStep } from './classroom-contract';
import { useConversation } from './conversation';
import { ActivityReentry } from './activity-reentry';
import { TeachingTurn } from './demo';
import { ClassroomGenerationProgress } from './classroom-progress';
import { ReadAloud } from './classroom-voice';
import { Icon } from './icons';
import { ReadReply } from './message';
import type { ArtifactSnapshotV1 } from './presentation/session-artifacts';
import { RecoveryGuide } from './recovery';
import { citeToCompanionDrawer } from './shell/AppShell';
import { stripCitationsText } from './shell/inline-citations';
import { Banner, Button, Chip, LoadingIndicator } from './ui';

export function ClassroomLesson({ room, visible, onOpenAiActivity, onAdvance, actionDisabled }: {
  room: Classroom; visible: boolean; onOpenAiActivity?: (() => void) | undefined;
  onAdvance?: (() => void) | undefined; actionDisabled?: boolean | undefined;
}) {
  const [initial, setInitial] = useState<Session>();
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setError(false);
    void api<Session>(sessionPath(room.sessionId), { signal: controller.signal }).then(session => {
      if (session.id !== room.sessionId) throw new Error();
      if (!controller.signal.aborted) setInitial(session);
    }).catch(() => { if (!controller.signal.aborted) setError(true); });
    return () => controller.abort();
  }, [room.sessionId, attempt]);

  if (error) return <Banner tone="danger" action={<Button variant="tonal" size="sm" onClick={() => setAttempt(n => n + 1)}>重试</Button>}>暂时无法读取这次课堂的内容。</Banner>;
  return initial ? <BoundTurns room={room} initial={initial} visible={visible} onOpenAiActivity={onOpenAiActivity} onAdvance={onAdvance} actionDisabled={actionDisabled} />
    : <LoadingIndicator label="正在打开讲义…" />;
}

const practiceStepKinds = new Set(['independent_check', 'independent_transfer', 'try_first', 'predict', 'practice', 'assessment']);
const explainStepKinds = new Set(['worked_example', 'faded_example', 'counterexample', 'teach_companion', 'self_explanation', 'reflection_summary', 'explanation', 'demo']);
const explanationTitlePattern = /例题|示范|讲解|解题|解析|概念|原理|直觉|演示|锚点|误区|对比|对照|总结|复盘|回顾/;
const practiceTitlePattern = /练习|小练|自测|独立.*题|巩固题|变式题|作答题|小测|检验|迁移|巩固|作答|验证/;

function resolvePlanStepKind(step: Pick<ClassroomStep, 'id' | 'title' | 'kind'>, planSteps?: readonly { stepId?: string; title?: string; kind?: string }[]) {
  if (step.kind) return step.kind;
  if (!planSteps?.length) return undefined;
  const title = step.title.trim();
  return planSteps.find(item => item.stepId === step.id || item.title?.trim() === title)?.kind;
}

export function isPracticeStep(step: Pick<ClassroomStep, 'id' | 'title' | 'kind'>, options?: {
  planSteps?: readonly { stepId?: string; title?: string; kind?: string }[] | undefined;
  turn?: Turn | false | undefined;
  mounts?: readonly { view: { sections: readonly { nodes: readonly { kind: string; intent?: string }[] }[] } }[] | undefined;
}): boolean {
  const kind = resolvePlanStepKind(step, options?.planSteps);
  if (kind && practiceStepKinds.has(kind)) return true;
  if (kind && explainStepKinds.has(kind)) return false;
  if (options?.mounts?.some(m => m.view.sections.some(s => s.nodes.some(n => n.kind === 'action' && n.intent === 'submit')))) return true;
  const turn = options?.turn;
  if (turn && (turn.action === 'diagnostic_question' || turn.action === 'transfer_question')) return true;
  if (turn && turn.action === 'targeted_explanation') return false;
  const title = step.title.trim();
  return explanationTitlePattern.test(title) ? false : practiceTitlePattern.test(title);
}

type StepCardProps = {
  room: Classroom; step: ClassroomStep; index: number; current: boolean; practice: boolean;
  turn: Turn | undefined; mounts: ArtifactSnapshotV1[]; live: boolean;
  streamingReply: string | undefined; progressLabel: string | undefined; mountsConfirmed: boolean;
  applySnapshot: ReturnType<typeof useConversation>['applySnapshot']; chat: ReturnType<typeof useConversation>;
  nextStep: ClassroomStep | undefined; nextIsPractice: boolean;
  onAdvance: (() => void) | undefined; actionDisabled: boolean | undefined;
};

const ClassroomStepCard = memo(function ClassroomStepCard({
  room, step, index, current, practice, turn, mounts, live, streamingReply, progressLabel,
  mountsConfirmed, applySnapshot, chat, nextStep, nextIsPractice, onAdvance, actionDisabled,
}: StepCardProps) {
  const [collapsed, setCollapsed] = useState(false);
  const carePause = turn && isCarePauseTurn(turn) ? turn : undefined;
  const anchor = 'classroom-step-' + step.id;
  const binding = JSON.stringify([room.id, room.rev, room.sessionId, step.id, step.turnId, mounts.map(m => [m.mountId, m.view.revision, m.viewSeq, m.stateRev])]);
  const plainText = turn?.message ? stripCitationsText(turn.message) : '';
  const showHeaderTools = Boolean(turn && !carePause && !live && plainText);
  const canCollapse = step.status === 'presented' && Boolean(turn) && !carePause;

  return (
    <li id={anchor} tabIndex={-1} className="classroom-step" data-status={step.status} data-current={current ? 'true' : undefined}
      data-kind={practice ? 'practice' : 'explain'} aria-current={current ? 'step' : undefined}>
      <header className="classroom-step-head">
        <span className="classroom-step-index tnum" aria-hidden="true">{index + 1}</span>
        <div className="classroom-step-title-wrap">
          <div className="classroom-step-meta">
            <Chip tone={practice ? 'amber' : 'neutral'}>{practice ? '独立练习' : '概念讲解'}</Chip>
            {current && <Chip tone="sage">进行中</Chip>}
            {step.status === 'skipped' && <Chip>已跳过</Chip>}
          </div>
          <h2>{step.title}</h2>
        </div>
        {(showHeaderTools || canCollapse) && (
          <div className="classroom-step-tools">
            {showHeaderTools && <ReadAloud text={plainText} compact stepTitle={step.title} />}
            {showHeaderTools && (
              <Button variant="text" size="sm" icon={<Icon name="chat" />} aria-label={`就「${step.title}」问同伴`}
                onClick={() => citeToCompanionDrawer({ title: `${room.topic} · 第 ${index + 1} 步：${step.title}`, text: plainText.slice(0, 600), topic: room.topic, focusLabel: `第 ${index + 1} 步：${step.title}` })}>
                问本步
              </Button>
            )}
            {canCollapse && <Button variant="text" size="sm" onClick={() => setCollapsed(v => !v)}>{collapsed ? '展开' : '收起'}</Button>}
          </div>
        )}
      </header>

      {!collapsed && <>
        {current && turn && room.generation === 'ready' && mountsConfirmed && (
          <ActivityReentry key={binding} slot={'classroom:' + room.id} binding={binding} itemId={step.id} label={'上次停在「' + step.title + '」'}
            onContinue={() => { const t = document.getElementById(anchor); (t?.querySelector<HTMLElement>('textarea:enabled, input:enabled') ?? t)?.focus(); }} />
        )}
        <ReadReply.Provider value={!showHeaderTools && !live}>
          {carePause ? (
            <ol className="turns"><TeachingTurn answer="" turn={carePause} message={carePause.message} progress={live ? progressLabel : undefined} mounts={mounts} applySnapshot={applySnapshot} chat={chat} /></ol>
          ) : (turn || live || mounts.length > 0) && (
            <fieldset className="classroom-work" disabled={!current}>
              <ol className="turns"><TeachingTurn answer="" turn={turn} message={turn ? turn.message : live ? streamingReply : undefined} progress={live ? progressLabel : undefined} mounts={mounts} applySnapshot={applySnapshot} chat={chat} /></ol>
            </fieldset>
          )}
        </ReadReply.Provider>
        {current && !carePause && !live && turn && (
          <div className="classroom-handoff-bar">
            {nextStep ? <>
              <p className="classroom-handoff-copy">
                {nextIsPractice ? <>听懂这一步后，接下来进入独立练习：<strong>{nextStep.title}</strong></> : <>这一步掌握后，接下来继续：<strong>{nextStep.title}</strong></>}
              </p>
              {onAdvance && <Button variant="filled" trailingIcon={<Icon name="arrow" />} disabled={actionDisabled} onClick={onAdvance}>进入下一步</Button>}
            </> : <p className="classroom-handoff-copy">这是本节课的最后一步；理解透彻后可在下方结束这节课。</p>}
          </div>
        )}
      </>}
    </li>
  );
});

const EMPTY_MOUNTS: ArtifactSnapshotV1[] = [];

function BoundTurns({ room, initial, visible, onOpenAiActivity, onAdvance, actionDisabled }: {
  room: Classroom; initial: Session; visible: boolean; onOpenAiActivity?: (() => void) | undefined;
  onAdvance?: (() => void) | undefined; actionDisabled?: boolean | undefined;
}) {
  const chat = useConversation(initial.caseId, true, initial, false);
  const { session } = chat;
  const prevRev = useRef(room.rev);
  const prevActiveStep = useRef(room.activeStepId);

  useEffect(() => {
    if (prevRev.current === room.rev) return;
    prevRev.current = room.rev;
    chat.retry();
  }, [room.rev, chat.retry]);

  useEffect(() => {
    if (!room.activeStepId || prevActiveStep.current === room.activeStepId) return;
    prevActiveStep.current = room.activeStepId;
    document.getElementById('classroom-step-' + room.activeStepId)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [room.activeStepId]);

  const turnById = useMemo(() => {
    const map = new Map<string, Turn>();
    for (const t of session?.turns ?? []) if (t.turnId) map.set(t.turnId, t);
    return map;
  }, [session?.turns]);

  const mountsByTurnId = useMemo(() => {
    const map = new Map<string, ArtifactSnapshotV1[]>();
    for (const m of session?.mounts ?? []) {
      const list = map.get(m.turnId);
      if (list) list.push(m); else map.set(m.turnId, [m]);
    }
    return map;
  }, [session?.mounts]);

  if (!visible) return null;
  if (!session || chat.invalidated || chat.problem?.source === 'read') {
    return <Banner tone="danger" action={<Button variant="tonal" size="sm" onClick={chat.retry}>重新读取</Button>}>当前无法读取课堂内容。</Banner>;
  }

  const visibleBoundTurnIds = new Set(room.steps.filter(s => s.status !== 'pending' && Boolean(s.turnId)).map(s => s.turnId as string));
  const unboundCarePauseTurns = session.turns.filter(t => isCarePauseTurn(t) && (!t.turnId || !visibleBoundTurnIds.has(t.turnId)));
  const activeIndex = room.steps.findIndex(s => room.status === 'active' && s.status === 'active' && room.activeStepId === s.id);
  const completedCount = room.steps.filter(s => s.status === 'presented' || s.status === 'skipped').length;
  const railLabel = activeIndex >= 0 ? `第 ${activeIndex + 1} / ${room.steps.length} 步` : `已完成 ${completedCount} / ${room.steps.length} 步`;

  return (
    <ReadReply.Provider value={true}>
      {session.status === 'failed' || session.status === 'unknown' ? (
        <RecoveryGuide status={session.status === 'unknown' ? 'unknown' : 'failed'} detail={session.error || '教学内容未能生成。'} onResend={chat.retry} resendLabel="重新读取" />
      ) : !room.steps.length && session.status === 'pending' && (
        <ClassroomGenerationProgress active resetKey={session.id + ':' + (session.currentTurnId ?? 'open')} hasTurns={session.turns.length > 0} onOpenAiActivity={onOpenAiActivity} />
      )}
      {unboundCarePauseTurns.length > 0 && (
        <ol className="turns" aria-label="安全支持">
          {unboundCarePauseTurns.map((turn, i) => <TeachingTurn key={turn.turnId ?? `care-pause-${i}`} answer="" turn={turn} />)}
        </ol>
      )}
      {room.steps.length > 0 && (
        <div className="classroom-stage">
          {room.steps.length > 1 && (
            <nav className="classroom-step-rail" aria-label="课堂步骤脉络">
              <span className="classroom-step-rail-progress tnum">{railLabel}</span>
              <ol className="classroom-step-rail-list">
                {room.steps.map((step, i) => {
                  const vis = step.status !== 'pending' && !!step.turnId;
                  const practice = isPracticeStep(step, { planSteps: room.studyMethodPlan?.steps, turn: vis ? turnById.get(step.turnId!) : undefined, mounts: vis ? mountsByTurnId.get(step.turnId!) : undefined });
                  const inner = <><span className={`classroom-rail-num tnum${practice ? ' is-practice' : ''}`}>{i + 1}</span><span className="classroom-rail-title">{step.title}</span></>;
                  return (
                    <li key={step.id}>
                      {step.status === 'active' || step.status === 'presented' ? (
                        <a href={`#classroom-step-${step.id}`} className="classroom-rail-item" data-status={step.status} aria-current={i === activeIndex ? 'step' : undefined}>{inner}</a>
                      ) : <span className="classroom-rail-item" data-status={step.status}>{inner}</span>}
                    </li>
                  );
                })}
              </ol>
            </nav>
          )}
          <ol className="classroom-steps">
            {room.steps.map((step, i) => {
              const current = room.status === 'active' && step.status === 'active' && room.activeStepId === step.id;
              const vis = step.status !== 'pending' && !!step.turnId;
              const turn = vis ? turnById.get(step.turnId!) : undefined;
              const live = current && vis && session.status === 'pending' && session.currentTurnId === step.turnId;
              const mounts = vis ? (mountsByTurnId.get(step.turnId!) ?? EMPTY_MOUNTS) : EMPTY_MOUNTS;
              const practice = isPracticeStep(step, { planSteps: room.studyMethodPlan?.steps, turn, mounts });
              const nextStep = current ? room.steps.slice(i + 1).find(item => item.status === 'pending') : undefined;
              return (
                <ClassroomStepCard key={step.id} room={room} step={step} index={i} current={current} practice={practice}
                  turn={turn} mounts={mounts} live={live} streamingReply={live ? chat.streamingReply : undefined}
                  progressLabel={live ? chat.progressLabel : undefined} mountsConfirmed={chat.mountsConfirmed}
                  applySnapshot={chat.applySnapshot} chat={chat} nextStep={nextStep}
                  nextIsPractice={nextStep ? isPracticeStep(nextStep, { planSteps: room.studyMethodPlan?.steps }) : false}
                  onAdvance={onAdvance} actionDisabled={actionDisabled} />
              );
            })}
          </ol>
        </div>
      )}
    </ReadReply.Provider>
  );
}
