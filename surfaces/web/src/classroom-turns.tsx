import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ApiError, api, isCarePauseTurn, sessionPath, type Session, type Turn } from './api';
import type { Classroom, ClassroomStep } from './classroom-contract';
import { teachCompanionMarker, useConversation } from './conversation';
import { ActivityReentry } from './activity-reentry';
import { Disclosure } from './components/Disclosure';
import { ClassroomGenerationProgress } from './classroom-progress';
import { ReadAloud } from './classroom-voice';
import { Icon, Mark } from './icons';
import { Message, ReadReply } from './message';
import { TurnArtifacts, type ApplySnapshot } from './presentation/TurnArtifact';
import type { ArtifactSnapshotV1 } from './presentation/session-artifacts';
import { RecoveryGuide } from './recovery';
import { RelationReceipt } from './relation-receipt';
import { AgentThinkingSteps } from './shell/AgentThinkingSteps';
import { citeToCompanionDrawer } from './shell/AppShell';
import { CarePauseNotice } from './shell/CarePauseNotice';
import { resolveTurnCitations, stripCitationsText } from './shell/inline-citations';
import { TurnBasisChips } from './shell/TurnBasisChips';
import { StudyCards } from './study-tools';
import { PageWriteReceipt } from './textbook/PageWriteReceipt';
import { Banner, Button, Chip, LoadingIndicator } from './ui';

const actionNames: Record<Turn['action'], string> = {
  companion_reply: '学习同伴',
  diagnostic_question: '诊断追问',
  transfer_question: '迁移练习',
  targeted_explanation: '针对性讲解',
  clarifying_question: '澄清问题',
};

function WorkspaceWrite({ item }: { item: NonNullable<Turn['writes']>[number] }) {
  const [action, setAction] = useState<'idle' | 'pending' | 'withdrawn' | 'changed' | 'missing'>('idle');
  const [problem, setProblem] = useState('');
  const saved = item.memory ?? item.observation;
  const label = item.memory ? '记忆' : '观察';
  if (!saved) return <li><a href={'/materials/records/' + item.id}>{item.title}</a> · 第 {item.rev} 版</li>;
  if (saved.status === 'withdrawn' || action === 'withdrawn')
    return <li role="status">{label}已撤回</li>;
  if (saved.status === 'changed' || action === 'changed' || action === 'missing')
    return <li role="status">{action === 'missing' ? '撤回凭据已失效。' : label + '已变更，无法撤回原版本。'}</li>;
  const token = saved.undo_token;
  async function withdraw() {
    setAction('pending');
    setProblem('');
    try {
      const receipt = await api<{ status: string; ref: { id: string; rev: number } }>(
        (item.memory ? '/memory/claims/' : '/workspace/observations/') + item.id + '/undo',
        { method: 'POST', body: { undo_token: token } },
      );
      if (receipt.status !== 'withdrawn' || receipt.ref.id !== item.id || receipt.ref.rev !== item.rev + 1)
        throw new Error('unexpected receipt');
      setAction('withdrawn');
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) setAction('changed');
      else if (error instanceof ApiError && error.status === 404) setAction('missing');
      else {
        setAction('idle');
        setProblem('暂时无法确认撤回结果，可以再试一次。');
      }
    }
  }
  return <li className="saved-observation">
    {item.memory ? <strong>{item.title}</strong> : <>
      <small>学情观察 · 同伴推断</small>
      <strong><a href={'/materials/records/' + item.id}>{item.title}</a></strong>
      {'text' in saved && <p>{saved.text}</p>}
    </>}
    <button className="tonal-button" disabled={action === 'pending'} onClick={withdraw}>
      {action === 'pending' ? '正在撤回…' : '撤回' + label}
    </button>
    {problem && <span role="alert">{problem}</span>}
  </li>;
}

function TurnResearchConsent({ turnId, grant, reload }: {
  turnId: string; grant: NonNullable<Turn['backgroundUnderstanding']>; reload: () => void;
}) {
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState('');
  const [withdrawnRev, setWithdrawnRev] = useState<number>();
  async function revoke() {
    if (pending) return;
    setPending(true);
    setNotice('');
    try {
      await api('/memory/claims/sources/' + encodeURIComponent(turnId) + '/revoke', {
        method: 'POST', body: { expectedRev: grant.rev, purpose: 'background-research' },
      });
      setWithdrawnRev(grant.rev);
    } catch (error) {
      setNotice(error instanceof ApiError && error.status === 409
        ? '这条消息的授权已变化，正在重新读取。' : '暂时无法确认撤回结果，请重试。');
    } finally {
      reload();
      setPending(false);
    }
  }
  return <div>
    {grant.allowed && withdrawnRev !== grant.rev
      ? <button type="button" className="text-button" disabled={pending} onClick={revoke}>
        {pending ? '正在撤回…' : '撤回本条消息的后台整理授权'}
      </button> : <small>本条消息未开放后台整理</small>}
    {notice && grant.allowed && <p role="status">{notice}</p>}
  </div>;
}

export function TeachingTurn({ turn, answer = turn?.answer, message = turn?.message, progress, mounts, applySnapshot, sessionId, materialId, discuss, reload, chat, onNavigate }: {
  reload?: () => void;
  turn?: Turn | undefined;
  answer?: string | undefined;
  message?: string | undefined;
  progress?: string | undefined;
  mounts?: ArtifactSnapshotV1[] | undefined;
  applySnapshot?: ApplySnapshot;
  sessionId?: string | undefined;
  materialId?: string | undefined;
  discuss?: ((question: string, answer: string) => void) | undefined;
  chat?: unknown;
  onNavigate?: ((href: string) => void) | undefined;
}) {
  const item = useRef<HTMLLIElement>(null);
  const complete = Boolean(turn);
  const carePause = isCarePauseTurn(turn);
  const streaming = !turn && message !== undefined;
  const citations = useMemo(() => (turn ? resolveTurnCitations(turn) : undefined), [turn]);
  useLayoutEffect(() => {
    const focus = document.activeElement;
    if (complete && focus instanceof HTMLElement && item.current?.contains(focus)) {
      focus.scrollIntoView({ block: 'nearest' });
    }
  }, [complete]);
  const rationale = turn?.reads.reduce((text, read) => text.replaceAll(read.id, read.title), turn.rationale);
  return (
    <li className="turn" ref={item}>
      {answer && <div className="learner-message"><span>{!turn || turn.action === 'companion_reply' ? '你' : '你的作答'}</span><p>{answer}</p></div>}
      <article className="companion-turn">
        {turn ? <header className="turn-heading"><Mark /><span>{carePause ? '安全支持' : actionNames[turn.action]}</span></header>
          : !progress && !chat ? <span className="live-status" role="status"><i />{progress}</span> : null}
        {!carePause && <AgentThinkingSteps chat={chat} turn={turn} progress={!turn ? progress : undefined} />}
        {message && <Message text={message} streaming={streaming} citations={citations?.byId} onNavigate={onNavigate} />}
        {carePause && <CarePauseNotice />}
        {applySnapshot && mounts && <TurnArtifacts mounts={mounts} apply={applySnapshot} live={!turn} />}
        {turn && <>
          {!!turn.writes?.length && <ul className="read-list" aria-label="学习工作区回执">{turn.writes.map(item =>
            item.relation ? <RelationReceipt key={'relation:' + (item.relation.status === 'proposed' ? item.relation.proposalId : item.id + ':' + item.rev)}
              id={item.id} rev={item.rev} relation={item.relation} /> : item.page ? <PageWriteReceipt key={item.page.status === 'proposed' ? item.page.proposalId : item.id + ':' + item.rev}
              id={item.id} rev={item.rev} title={item.title} page={item.page} /> :
              <WorkspaceWrite key={item.id + ':' + item.rev} item={item} />
          )}</ul>}
          {!carePause && reload && turn.turnId && turn.backgroundUnderstanding &&
            <TurnResearchConsent turnId={turn.turnId} grant={turn.backgroundUnderstanding} reload={reload} />}
          {turn.recall && sessionId && <StudyCards kit={turn.recall} sessionId={sessionId} materialId={materialId} discuss={discuss} />}
          {!carePause && <TurnBasisChips turn={turn} resolved={citations} onNavigate={onNavigate} />}
          {!carePause && <Disclosure className="evidence" variant="inline" summary={<><Icon name="history" /><span>{turn.action === 'companion_reply' ? '本轮信息' : '教研依据'}</span></>}>
            <div className="evidence-content">
              {rationale && <p>{rationale}</p>}
              {turn.reads.length > 0 && <ul className="read-list">{turn.reads.map((read) => (
                <li key={read.id}>
                  <div className="read-heading"><strong>{read.title}</strong>{turn.evidenceIds.includes(read.id) && <span>本轮引用</span>}</div>
                  <p>{read.text}</p>
                </li>
              ))}</ul>}
              {(turn.model || turn.reportedModel) && <div className="model-info">
                <small>使用模型 · {turn.reportedModel ?? turn.model}</small>
              </div>}
            </div>
          </Disclosure>}
        </>}
      </article>
    </li>
  );
}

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
  const [teachReply, setTeachReply] = useState('');
  const [sendingTeach, setSendingTeach] = useState(false);
  const isTeachStep = resolvePlanStepKind(step, room.studyMethodPlan?.steps) === 'teach_companion';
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
        {live && chat && (
          <div className="classroom-live-actions">
            <Button type="button" variant="danger" size="sm" disabled={chat.cancelling} onClick={() => void chat.cancel()}>
              {chat.cancelling ? '正在停止…' : '停止生成'}
            </Button>
          </div>
        )}
        {current && isTeachStep && !carePause && !live && turn && (
          <form
            className="classroom-teach-reply"
            aria-label="我来教同伴作答"
            onSubmit={(event) => {
              event.preventDefault();
              const text = teachReply.trim();
              if (!text || sendingTeach || actionDisabled) return;
              setSendingTeach(true);
              void chat.send([], undefined, undefined, undefined, teachCompanionMarker + text).finally(() => {
                setSendingTeach(false);
                setTeachReply('');
              });
            }}
          >
            <label className="field">
              <span>用自己的话教同伴这一步</span>
              <textarea
                rows={3}
                maxLength={3500}
                value={teachReply}
                disabled={sendingTeach || actionDisabled}
                placeholder="试着用自己的话讲清楚原理、条件或容易踩坑的地方…"
                onChange={(event) => setTeachReply(event.currentTarget.value)}
              />
            </label>
            <Button type="submit" variant="tonal" size="sm" loading={sendingTeach} disabled={sendingTeach || actionDisabled || !teachReply.trim()}>
              {sendingTeach ? '正在发送给同伴…' : '讲给同伴听'}
            </Button>
          </form>
        )}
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
        <>
          <ClassroomGenerationProgress active resetKey={session.id + ':' + (session.currentTurnId ?? 'open')} hasTurns={session.turns.length > 0} onOpenAiActivity={onOpenAiActivity} />
          <div className="classroom-live-actions">
            <Button type="button" variant="danger" size="sm" disabled={chat.cancelling} onClick={() => void chat.cancel()}>
              {chat.cancelling ? '正在停止…' : '停止生成'}
            </Button>
          </div>
        </>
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
