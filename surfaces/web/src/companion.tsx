import { memo, useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  api, formatLearnerError, isCarePauseTurn, remember, remembered, requestId, sessionPath,
  type Session, type Settings, type StudyAttachment, type Turn,
} from './api';
import { builtinPackPath, findBuiltinPack } from './builtin-packs';
import { ReadAloudPurposeContext } from './classroom-voice';
import './companion.css';
import { teachCompanionMarker, useConversation } from './conversation';
import { recordFromQuery, recordFromSession, recordLabel, type CurrentObject } from './current-record';
import { Icon, Mark } from './icons';
import { Message, ReadReply } from './message';
import { chatRoute, type Route } from './model-route';
import type { ArtifactSnapshotV1 } from './presentation/session-artifacts';
import {
  formatCanvasStateSummary, TurnArtifactInteractionContext, type ApplySnapshot, type TurnArtifactCallbacks,
} from './presentation/TurnArtifact';
import { RecoveryGuide } from './recovery';
import { SpeechDictationButton } from './shared/SpeechControls';
import { EMPTY_MOUNTS, mountsByTurn, PendingThreadTurn, ThreadTurn } from './shell/CompanionThreadParts';
import {
  Banner, Button, Chip, Disclosure, extractSingleCurrentObject, formatStudyObjectCompanionContext, isImeComposing,
  JumpToLatestButton, showUndoToast, StudyObjectChips, studyObjectKey, StudyObjectPickerTrigger, SurfaceCard,
  useAutoScrollFeed, type StudyObjectItem,
} from './ui';
import { chatPath, materialPath, PageTitle, ReadState, useResource, type ChatLink, type Material, type Resource } from './workspace';

const EXCERPT_LIMIT = 3000;
const SPLIT_SEPS = ['\n\n', '\n', '。', '！', '？', '. ', '! ', '? ', '；', '; ', ' '];

function splitChunk(text: string): string[] {
  const out: string[] = [];
  let cursor = 0;
  while (text.length - cursor > EXCERPT_LIMIT) {
    const win = text.slice(cursor, cursor + EXCERPT_LIMIT);
    let cut = 0;
    for (const sep of SPLIT_SEPS) {
      const idx = win.lastIndexOf(sep);
      if (idx >= EXCERPT_LIMIT * 0.55) cut = Math.max(cut, idx + sep.length);
    }
    if (cut === 0) {
      cut = EXCERPT_LIMIT;
      if ((text.codePointAt(cursor + cut - 1) ?? 0) > 0xffff) cut -= 1;
    }
    const piece = text.slice(cursor, cursor + cut).trim();
    if (piece) out.push(piece);
    cursor += cut;
  }
  const rest = text.slice(cursor).trim();
  if (rest) out.push(rest);
  return out;
}

export function materialSections(raw: string): { text: string; label: string }[] {
  const text = raw.trim();
  if (!text) return [];
  if (text.length <= EXCERPT_LIMIT) return [{ text, label: '整份材料' }];
  const pieces = text
    .split(/\n\s*\n|(?=\n\s*#{1,6}\s+)/)
    .map(p => p.trim()).filter(Boolean)
    .flatMap(p => (p.length <= EXCERPT_LIMIT ? [p] : splitChunk(p)));
  const merged: string[] = [];
  for (const piece of pieces) {
    const last = merged.at(-1);
    if (last && last.length + 2 + piece.length <= 1800) merged[merged.length - 1] = `${last}\n\n${piece}`;
    else merged.push(piece);
  }
  return merged.map((body, i) => {
    const first = body.split('\n').find(l => l.trim())?.trim() ?? '';
    const clean = first.replace(/^#{1,6}\s+/, '').replace(/[*_`>#]/g, '').replace(/\s+/g, ' ').trim();
    const prefix = i === 0 ? '开头' : `第 ${i + 1} 段`;
    return { text: body, label: clean ? `${prefix} · ${clean.slice(0, 28)}${clean.length > 28 ? '…' : ''}` : prefix };
  });
}

export function providerDisplayName(settings: Settings | undefined, route: Route | undefined): string | null {
  const profile = settings?.providers.find(p => p.id === route?.providerId);
  if (profile?.label.trim()) return profile.label.trim();
  if (!route) return null;
  try {
    const host = new URL(route.baseUrl).hostname.toLowerCase();
    return ['localhost', '127.0.0.1', '[::1]', '::1'].includes(host) ? '本机模型' : host.replace(/^www\./, '').split('.')[0] || null;
  } catch { return null; }
}

export function isTurnOnlySession(input: { source?: unknown; attachment?: unknown; session?: unknown; turn?: unknown }): boolean {
  const src = input.source as { turnOnly?: boolean } | undefined;
  const att = input.attachment as { turnOnly?: boolean; selection?: { once?: boolean } } | undefined;
  const sess = input.session as { turnOnly?: boolean; privacyProfile?: string } | undefined;
  const turn = input.turn as { turnOnly?: boolean; privacyProfile?: string } | undefined;
  return Boolean(
    src?.turnOnly || att?.turnOnly || att?.selection?.once || sess?.turnOnly || sess?.privacyProfile === 'turn_only' ||
    turn?.turnOnly || turn?.privacyProfile === 'turn_only',
  );
}

export function canSteerCompanionTurn(input: {
  mode: string; pending: boolean; sessionId?: string | null | undefined; sessionStatus?: string | undefined;
  currentTurnId?: string | null | undefined; unavailable: boolean; cancelling: boolean; hasRetry: boolean;
}): boolean {
  return input.mode === 'companion' && input.pending && input.sessionStatus === 'pending' &&
    Boolean(input.sessionId && input.currentTurnId) && !input.unavailable && !input.cancelling && !input.hasRetry;
}

const sameRoute = (a: Route | undefined, b: Route | undefined) =>
  a === b || Boolean(
    a && b && a.providerId === b.providerId && a.model === b.model &&
    a.baseUrl === b.baseUrl && a.accountRevision === b.accountRevision,
  );

async function copySource(text: string, message: string) {
  let ok = await navigator.clipboard?.writeText(text).then(() => true, () => false);
  if (!ok && typeof document !== 'undefined') {
    const el = Object.assign(document.createElement('textarea'), { value: text, readOnly: true });
    el.style.cssText = 'position:fixed;opacity:0';
    document.body.append(el);
    el.select();
    try { ok = document.execCommand('copy'); } catch { ok = false; } finally { el.remove(); }
  }
  showUndoToast(ok
    ? { phase: 'success', message, durationMs: 3000 }
    : { phase: 'error', message: '无法写入剪贴板，请手动选中复制。', durationMs: 3500 });
}

const CompanionTurnItem = memo(function CompanionTurnItem({
  turn, sessionId, materialId, turnOnly, mounts, applySnapshot, reload, discuss,
}: {
  turn: Turn; sessionId?: string | undefined; materialId?: string | undefined; turnOnly?: boolean | undefined;
  mounts: readonly ArtifactSnapshotV1[]; applySnapshot: ApplySnapshot; reload: () => void;
  discuss?: ((question: string, answer: string) => void) | undefined;
}) {
  const audioPurpose = turnOnly || isTurnOnlySession({ turn }) ? 'turn_only' : undefined;
  return (
    <ReadAloudPurposeContext.Provider value={audioPurpose}>
      <ReadReply.Provider value={true}>
        <ThreadTurn
          variant="page" turn={turn} sessionId={sessionId} materialId={materialId}
          mounts={mounts} applySnapshot={applySnapshot} reload={reload} discuss={discuss}
          footer={!isCarePauseTurn(turn) && turn.message?.trim() ? (
            <div className="companion-footnote-line">
              <Button type="button" variant="text" size="sm" onClick={() => void copySource(turn.message!, '已复制 Markdown 原文')}>
                复制 Markdown
              </Button>
            </div>
          ) : undefined}
        />
        {turn.answer?.startsWith(teachCompanionMarker) && !turn.carePause?.active && (
          <li className="turn">
            <a href="/today?duration=3min">去「今天」选独立练习</a>，找一道需要用到刚才方法的新题，独立作答。
          </li>
        )}
      </ReadReply.Provider>
    </ReadAloudPurposeContext.Provider>
  );
});

type CompanionRouteProps = { settings: Settings | undefined; chats: Resource<ChatLink[]>; onOpenSettings?: (() => void) | undefined };

function LinkedChat({ id, ...rest }: CompanionRouteProps & { id: string }) {
  const record = useResource<Session>(sessionPath(id));
  if (!record.data) {
    return (
      <>
        <PageTitle title="同伴" />
        <ReadState resource={record} />
        <Button variant="text" href="/companion">开始新对话</Button>
      </>
    );
  }
  if (record.data.id !== id) return <p role="alert">无法读取这次对话。</p>;
  if (!['companion', 'riding'].includes(record.data.caseId)) {
    return (
      <>
        <PageTitle title="学习课堂" />
        <a href={`/classroom?session=${encodeURIComponent(id)}`}>打开这次课堂记录</a>
      </>
    );
  }
  return <ChatRoom mode={record.data.caseId} initial={record.data} {...rest} />;
}

function MaterialChat({ id, prepare, ...rest }: CompanionRouteProps & { id: string; prepare: boolean }) {
  const source = useResource<Material>(`/materials/${encodeURIComponent(id)}/reading`);
  if (!source.data) {
    return (
      <>
        <PageTitle title="读取材料" />
        <ReadState resource={source} />
        <a href="/materials">返回材料</a>
      </>
    );
  }
  return <ChatRoom mode="companion" source={source.data} prepare={prepare} {...rest} />;
}

export function Companion(props: CompanionRouteProps) {
  const [query] = useState(() => new URLSearchParams(location.search));
  const id = query.get('session');
  if (id) return <LinkedChat id={id} {...props} />;
  const materialId = query.get('material');
  if (materialId) return <MaterialChat id={materialId} prepare={query.get('mode') === 'prepare'} {...props} />;
  const context = query.get('context');
  if (context && findBuiltinPack(context)) return <ChatRoom mode="riding" {...props} />;
  const entry = recordFromQuery(query);
  if (query.has('record') && !entry) {
    return (
      <>
        <PageTitle title="同伴" />
        <p role="alert">记录链接已失效，请从原记录重新进入。</p>
        <a href="/companion">开始普通对话</a>
      </>
    );
  }
  return <ChatRoom mode="companion" entry={entry} {...props} />;
}

function ChatRoom({
  mode, initial, chats, source, entry, settings: allSettings, prepare = false, onOpenSettings,
}: CompanionRouteProps & {
  mode: string; initial?: Session; source?: Material; entry?: CurrentObject | undefined; prepare?: boolean;
}) {
  const chat = useConversation(mode, true, initial, false);
  const { session, sessionId, busy, streamingReply, interruptedReply, progressLabel, reconnecting } = chat;
  const preparing = initial ? initial.attachment?.mode === 'prepare' : prepare;
  const task = preparing ? 'preparation' : 'companion';
  const [routeState, setRouteState] = useState<{ route?: Route | undefined; reviewing: boolean; loading: boolean; error: string }>({
    reviewing: false, loading: false, error: '',
  });
  useEffect(() => {
    if (allSettings) setRouteState(prev => (prev.route ? prev : { ...prev, route: chatRoute(allSettings, task) }));
  }, [allSettings, task]);

  async function reviewNewRoute() {
    setRouteState(prev => ({ ...prev, loading: true, error: '' }));
    try {
      const next = chatRoute(await api<Settings>('/settings'), task);
      if (!next || ((source || chat.accountConflict) && !next.accountRevision)) throw new Error();
      setRouteState({ route: next, reviewing: true, loading: false, error: '' });
    } catch {
      setRouteState(prev => ({ ...prev, loading: false, error: '暂时读不到当前模型配置，请打开学习设置确认后再试。' }));
    }
  }

  const shared = session?.attachment ?? initial?.attachment;
  const isTurnOnly = isTurnOnlySession({ source, attachment: shared, session: session ?? initial });
  const permitted = useMemo(() => (
    isTurnOnly ? [] : (allSettings?.mcpServers ?? [])
      .filter(s => s.enabled && s.allowedTools.length)
      .map(({ id, url, allowedTools }) => ({ id, url, allowedTools }))
  ), [allSettings?.mcpServers, isTurnOnly]);
  const [steerDraft, setSteerDraft] = useState('');
  const [steerSending, setSteerSending] = useState(false);
  const [steerError, setSteerError] = useState('');
  const [steers, setSteers] = useState<{ id: string; text: string }[]>([]);
  const [openingRecord, setOpeningRecord] = useState(entry);
  const [pickedItems, setPickedItems] = useState<StudyObjectItem[]>([]);
  const [keepForTurn, setKeepForTurn] = useState<string>();
  const lastRecord = recordFromSession(session?.currentObject);
  const choiceKey = lastRecord && `${session?.currentTurnId ?? ''}:${lastRecord.kind}:${lastRecord.id}:${lastRecord.rev}`;
  const displayedRecord = sessionId ? lastRecord : openingRecord;
  const selectedRecord = !sessionId || (choiceKey && choiceKey === keepForTurn) ? displayedRecord : undefined;
  const openingKey = `free-chat:${source ? `${source.id}:${prepare}` : openingRecord ? `${openingRecord.kind}:${openingRecord.id}` : mode}`;
  const draftKey = sessionId ? `free-chat:${sessionId}` : openingKey;
  const [opening, setOpening] = useState(() =>
    remembered(draftKey) ?? (prepare
      ? '请结合这段材料准备一份短讲义和可以自测的练习题。'
      : new URLSearchParams(location.search).has('review')
        ? '根据我这些实际错答，我在哪一步可能有困难？请引用其中一题，给我一道能验证你判断的追问。' : ''),
  );
  const sections = useMemo(() => materialSections(source?.text ?? ''), [source?.text]);
  const [excerptIndex, setExcerptIndex] = useState(0);
  const activeExcerptIndex = Math.min(excerptIndex, Math.max(0, sections.length - 1));
  const excerpt = sections[activeExcerptIndex];
  const excerptValid = !source || Boolean(excerpt?.text);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const lastId = useRef<string | undefined>(initial?.id);
  const { showJumpToLatest, scrollToBottom, pinToBottom } = useAutoScrollFeed({
    threshold: 48, deps: [streamingReply, session?.turns.length],
  });

  useEffect(() => {
    if (sessionId && sessionId !== lastId.current) {
      lastId.current = sessionId;
      history.replaceState(null, '', chatPath(sessionId));
      remember(openingKey, null);
      chats.reload();
    }
  }, [sessionId, mode]);
  useEffect(() => {
    if (!sessionId || session?.status !== 'ready' || (session.turns.length ?? 0) !== 1) return;
    const timer = window.setTimeout(() => chats.reload(), 2600);
    return () => window.clearTimeout(timer);
  }, [sessionId, session?.status, session?.turns.length]);
  useEffect(() => setExcerptIndex(0), [source?.id]);

  const pending = busy || session?.status === 'pending';
  const unavailable = session?.status === 'failed' || session?.status === 'unknown' || chat.invalidated;
  const rawDraft = sessionId ? chat.draft : opening;
  const teaching = mode === 'companion' && !prepare && rawDraft.startsWith(teachCompanionMarker);
  const value = teaching ? rawDraft.slice(teachCompanionMarker.length) : rawDraft;
  const maxLength = 4000 - (teaching ? teachCompanionMarker.length : 0);

  const edit = useCallback((text: string) => {
    if (sessionId) chat.editDraft(text);
    else {
      setOpening(text);
      remember(draftKey, text);
    }
  }, [sessionId, chat.editDraft, draftKey]);
  const editText = (text: string) => edit((teaching ? teachCompanionMarker : '') + text.slice(0, maxLength));

  const composedPayload =
    pickedItems.length > 0 ? (teaching ? teachCompanionMarker : '') + formatStudyObjectCompanionContext(pickedItems, value) : rawDraft;
  const messageTooLong = composedPayload.length > 4000;
  const canSendContent = Boolean(value.trim() || pickedItems.length > 0);
  const { route, reviewing: reviewingRoute, loading: loadingRoute, error: routeError } = routeState;
  const routeUnavailable = !route || (Boolean(source || shared) && !route.accountRevision);
  const routeChanged = useMemo(() => Boolean(allSettings && !sameRoute(route, chatRoute(allSettings, task))), [allSettings, route, task]);
  const sendBlocked = routeUnavailable || loadingRoute || (chat.accountConflict && !reviewingRoute);
  const mountsByTurnId = useMemo(() => mountsByTurn(session?.mounts), [session?.mounts]);
  const bridgeStatesRef = useRef<Record<string, Readonly<Record<string, unknown>>>>({});
  const handleDiscuss = useCallback((question: string, answer: string) => {
    chat.editDraft(`题目：${question}\n我的回答：${answer}\n请根据我的回答指出下一步。`);
    textarea.current?.focus();
  }, [chat.editDraft]);
  const handlePivotAction = useCallback((prompt: string) => {
    const text = prompt.trim();
    if (!text || pending || unavailable || Boolean(chat.retryOperation)) return;
    const summary = formatCanvasStateSummary(bridgeStatesRef.current);
    const withSummary = summary && !text.includes('当前交互画布状态：') ? `${text}\n${summary}` : text;
    edit((teaching ? teachCompanionMarker : '') + withSummary.slice(0, maxLength));
    textarea.current?.focus();
  }, [pending, unavailable, chat.retryOperation, edit, teaching, maxLength]);
  const handleBridgeStateChange = useCallback((mountId: string, patch: Readonly<Record<string, unknown>>) => {
    bridgeStatesRef.current[mountId] = { ...(bridgeStatesRef.current[mountId] ?? {}), ...patch };
  }, []);
  const turnArtifactCallbacks = useMemo<TurnArtifactCallbacks>(
    () => ({ onPivotAction: handlePivotAction, onBridgeStateChange: handleBridgeStateChange }),
    [handlePivotAction, handleBridgeStateChange],
  );

  useEffect(() => {
    if (session?.status !== 'pending') {
      setSteers([]);
      setSteerError('');
    }
  }, [session?.status, session?.currentTurnId]);

  const canSteer = canSteerCompanionTurn({
    mode, pending, sessionId, sessionStatus: session?.status, currentTurnId: session?.currentTurnId,
    unavailable, cancelling: chat.cancelling, hasRetry: Boolean(chat.retryOperation),
  });

  async function submitSteer() {
    const text = steerDraft.trim();
    if (!canSteer || steerSending || !text || text.length > 4000 || !sessionId || !session?.currentTurnId) return;
    setSteerSending(true);
    setSteerError('');
    const reqId = requestId();
    try {
      await api<Session>(`${sessionPath(sessionId)}/answers`, {
        method: 'POST',
        body: {
          parentId: session.currentTurnId, answer: text, requestId: reqId, route, mcpGrants: permitted,
          allowBackgroundUnderstanding: (mode === 'companion' && !isTurnOnly && !teaching) || undefined,
        },
      });
      setSteers(prev => [...prev, { id: reqId, text }]);
      setSteerDraft('');
      pinToBottom();
    } catch (error) {
      setSteerError(formatLearnerError(error, '中途插话暂时未送达，内容已保留，可重试。'));
    } finally {
      setSteerSending(false);
    }
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    if (canSteer) {
      void submitSteer();
      return;
    }
    if (pending || sendBlocked || unavailable || !canSendContent || messageTooLong ||
      chat.retryOperation || chat.outdatedDraft || chat.refreshingConflict) return;
    pinToBottom();
    const bg = (mode === 'companion' && !isTurnOnly && !teaching) || undefined;
    const effectiveRecord = isTurnOnly ? undefined : (selectedRecord ?? extractSingleCurrentObject(pickedItems));
    if (sessionId) {
      const baseAnswer = pickedItems.length > 0 ? composedPayload : rawDraft;
      const summary = formatCanvasStateSummary(bridgeStatesRef.current);
      const withSummary = summary && !baseAnswer.includes('当前交互画布状态：') && baseAnswer.length + 1 + summary.length <= 4000
        ? `${baseAnswer}\n${summary}` : undefined;
      const override = withSummary ?? (pickedItems.length > 0 ? composedPayload : undefined);
      void chat.send(permitted, route, effectiveRecord, bg, override).then(ok => {
        if (ok) bridgeStatesRef.current = {};
      });
    } else if (excerptValid) {
      const att: StudyAttachment | undefined = source
        ? { id: source.id, title: source.title, text: excerpt!.text, mode: prepare ? 'prepare' : 'ask' } : undefined;
      void chat.start(composedPayload, att, permitted, route, effectiveRecord, bg);
    }
    if (pickedItems.length > 0) setPickedItems([]);
    setRouteState(prev => ({ ...prev, reviewing: false }));
  }

  const historyList = chats.data ?? [];
  const pendingMounts =
    session?.status === 'pending' && session.currentTurnId ? (mountsByTurnId.get(session.currentTurnId) ?? EMPTY_MOUNTS) : EMPTY_MOUNTS;
  const toolbarLocked = pending || unavailable || Boolean(chat.retryOperation);
  const inputLocked = (pending && !canSteer) || unavailable || Boolean(chat.retryOperation);
  const activeValue = canSteer ? steerDraft : value;
  const activeEdit = (text: string) => (canSteer ? setSteerDraft(text.slice(0, 4000)) : editText(text));
  const ridingPack = mode === 'riding' ? findBuiltinPack('riding', 'lesson') : undefined;

  return (
    <>
      <PageTitle title="同伴">
        <div className="companion-title-actions">
          <Button variant="tonal" href="/companion" icon={<Icon name="plus" />}>新对话</Button>
        </div>
      </PageTitle>
      <div className={historyList.length === 0 ? 'chat-layout chat-layout--empty' : 'chat-layout'}>
        <section className="personal-chat" aria-label="学习同伴">
          {shared && <a className="context-tag" href={materialPath(shared.id)}><Icon name="book" />{shared.title}</a>}
          {source && !sessionId && (
            <SurfaceCard tone="low" pad="compact" className="source-focus">
              <div className="material-focus-heading">
                <div><h2>{prepare ? '从材料备课' : '带着材料提问'}</h2><a href={materialPath(source.id)}>{source.title}</a></div>
                {excerpt && <Chip tone="sage">{sections.length > 1 ? `第 ${activeExcerptIndex + 1} 段` : '整份材料'}</Chip>}
              </div>
              {sections.length > 1 ? (
                <label className="field material-focus-picker">
                  <span>想重点讨论哪一段？</span>
                  <select value={activeExcerptIndex} disabled={busy || Boolean(chat.retryOperation)}
                    onChange={e => setExcerptIndex(Number(e.currentTarget.value))}>
                    {sections.map((s, i) => <option key={s.label + i} value={i}>{s.label}</option>)}
                  </select>
                  <small>默认带上开头一段，可以换成更贴近你问题的部分。</small>
                </label>
              ) : (
                <p className="field-help">{excerpt ? '这份材料会一起带给同伴。' : '这份材料暂时没有可读正文，可以先打开原文查看。'}</p>
              )}
              {excerpt && (
                <Disclosure className="material-focus-preview" variant="inline" summary="看看将一起发送的摘录"><p>{excerpt.text}</p></Disclosure>
              )}
              <p className="field-help">摘录会发送给{providerDisplayName(allSettings, route) ?? '所选模型'}并保存在这次对话中。</p>
            </SurfaceCard>
          )}
          {ridingPack && <a className="context-tag" href={builtinPackPath(ridingPack)}><Icon name="book" /> 正在讨论《同一趟骑行，两块码表》</a>}
          {!source && !session?.turns.length && !pending && !unavailable && !interruptedReply && (
            <div className="chat-welcome">
              <Mark />
              <h2>{mode === 'riding' ? '讲义里哪一步想再聊聊？' : '你卡在哪一步？'}</h2>
              <p>{mode === 'riding' ? '同伴会结合这趟骑行的路程和计时条件回答。' : '写下你的问题，也可以贴出自己的解法。'}</p>
            </div>
          )}
          {Boolean(session?.turns.length || pending || interruptedReply) && (
            <TurnArtifactInteractionContext.Provider value={turnArtifactCallbacks}>
              <ol className="turns chat-thread">
                {(session?.turns ?? []).map((turn, i) => (
                  <CompanionTurnItem
                    key={turn.turnId ?? i} turn={turn} sessionId={session?.id} materialId={shared?.id} turnOnly={isTurnOnly}
                    mounts={turn.turnId ? (mountsByTurnId.get(turn.turnId) ?? EMPTY_MOUNTS) : EMPTY_MOUNTS}
                    applySnapshot={chat.applySnapshot} reload={chat.reload} discuss={!pending && !unavailable ? handleDiscuss : undefined}
                  />
                ))}
                {pending && (
                  <PendingThreadTurn
                    variant="page" chat={chat} progress={reconnecting ? '正在重连…' : progressLabel || '正在连接同伴…'}
                    pendingMounts={pendingMounts} steers={steers}
                  />
                )}
                {!pending && interruptedReply && (
                  <li key="interrupted" className="turn">
                    <article className="companion-turn">
                      <Banner tone="amber" onDismiss={chat.clearInterruptedReply} action={<>
                        <Button type="button" variant="text" size="sm" onClick={() => void copySource(interruptedReply, '已复制已生成内容')}>
                          复制已生成
                        </Button>
                        <Button type="button" variant="text" size="sm" onClick={chat.retry}>重试</Button>
                      </>}>连接中断，已保留已生成内容</Banner>
                      <Message text={interruptedReply} />
                    </article>
                  </li>
                )}
              </ol>
            </TurnArtifactInteractionContext.Provider>
          )}
          {!pending && session?.pendingAnswer && <div className="learner-message"><span>你</span><p>{session.pendingAnswer}</p></div>}
          <JumpToLatestButton visible={showJumpToLatest} onClick={() => scrollToBottom(true)} />
          <div className="chat-notices">
            {unavailable && (
              <RecoveryGuide status={session?.status === 'unknown' ? 'unknown' : 'failed'}
                detail={session?.error} onResend={chat.retry} resendLabel="重新发送" />
            )}
            {chat.problem && (
              <Banner tone="danger" action={chat.retryOperation || chat.problem.source === 'read' ? (
                <Button variant="text" size="sm" onClick={chat.retry}>{chat.retryOperation ? '重试原请求' : '重试'}</Button>
              ) : undefined}>{chat.problem.message}</Banner>
            )}
            {(chat.outdatedDraft || chat.conflict) && (
              <Banner tone="amber" action={<Button variant="text" size="sm" onClick={() => chat.editDraft(chat.draft)}>用于当前问题</Button>}>
                问题已经更新。
              </Banner>
            )}
          </div>
          <form className="chat-composer" onSubmit={submit}>
            {displayedRecord && (
              <div className="companion-record-bar">
                <span>{sessionId ? '关联记录：' : '本次关联：'}{recordLabel(displayedRecord)}</span>
                {sessionId ? (
                  <label>
                    <input type="checkbox" disabled={toolbarLocked} checked={Boolean(selectedRecord)}
                      onChange={e => setKeepForTurn(e.target.checked ? choiceKey : undefined)} />
                    下轮继续带上
                  </label>
                ) : (
                  <Button variant="text" size="sm" onClick={() => {
                    remember(openingKey, null);
                    remember(`free-chat:${mode}`, opening);
                    setOpeningRecord(undefined);
                    history.replaceState(null, '', '/companion');
                  }}>解除关联</Button>
                )}
              </div>
            )}
            {chat.accountConflict && (
              <Banner tone="amber">
                模型配置刚刚改过，草稿已保留，确认后用新模型继续。
                {sessionId && (
                  <>
                    {' '}
                    <a
                      href={
                        shared
                          ? `/companion?material=${encodeURIComponent(shared.id)}${preparing ? '&mode=prepare' : ''}`
                          : '/companion'
                      }
                      target="_blank" rel="noreferrer"
                    >在新对话中确认</a>
                  </>
                )}
              </Banner>
            )}
            {routeUnavailable && (
              <Banner tone="info" action={!route ? (onOpenSettings
                ? <Button variant="text" size="sm" onClick={onOpenSettings}>打开学习设置</Button>
                : <Button variant="text" size="sm" href="/me?section=models">打开学习设置</Button>) : undefined}>
                {!route ? '还没有连接模型，先在学习设置里选一个即可开始对话。' : '模型配置刚刚改过，确认后用新模型继续。'}
              </Banner>
            )}
            {!sessionId && !pending && !chat.retryOperation && !reviewingRoute &&
              (routeUnavailable || chat.accountConflict || chat.problem?.source === 'write' || routeChanged) &&
              !(!route && routeUnavailable) && (
                <Button variant="text" size="sm" disabled={loadingRoute} onClick={() => void reviewNewRoute()}>确认后用新模型继续</Button>
              )}
            {routeError && <Banner tone="danger">{routeError}</Banner>}
            {steerError && <Banner tone="danger">{steerError}</Banner>}
            {!canSteer && messageTooLong && <Banner tone="danger">问题超出长度上限，请缩短后发送。</Banner>}
            {isTurnOnly && (
              <div className="companion-privacy-bar" role="status">
                <Chip tone="amber">🔒 仅本轮隐私模式</Chip>
                <span>本轮不会带入外部工具或写入后台整理。</span>
              </div>
            )}
            <div className="companion-mode-bar" role="toolbar" aria-label="对话模式">
              {!isTurnOnly && (
                <StudyObjectPickerTrigger selected={pickedItems} onChange={setPickedItems} disabled={toolbarLocked}
                  title="选要带给同伴的学习项" label={pickedItems.length > 0 ? `已选 ${pickedItems.length} 项` : '选学习项'} />
              )}
              {mode === 'companion' && !prepare && !isTurnOnly && (
                <Button type="button" variant={teaching ? 'filled' : 'tonal'} size="sm" disabled={toolbarLocked} aria-pressed={teaching}
                  onClick={() => {
                    edit(teaching ? value : teachCompanionMarker + value.slice(0, 4000 - teachCompanionMarker.length));
                    textarea.current?.focus();
                  }}>{teaching ? '退出「我来教同伴」' : '我来教同伴'}</Button>
              )}
            </div>
            {pickedItems.length > 0 && (
              <StudyObjectChips items={pickedItems} disabled={toolbarLocked}
                onRemove={item => setPickedItems(prev => prev.filter(x => studyObjectKey(x) !== studyObjectKey(item)))} />
            )}
            <textarea
              ref={textarea} aria-label={canSteer ? '中途插话给同伴' : '给同伴的话'} rows={3}
              maxLength={canSteer ? 4000 : maxLength} value={activeValue} disabled={inputLocked}
              placeholder={canSteer ? '同伴正在生成中，输入补充或新方向按发送可实时转向…'
                : pickedItems.length > 0 ? '补充你想追问的问题（可留空直接发送已选学习项）…'
                : teaching ? '用自己的话解释原理或方法…' : '写给学习同伴…'}
              onChange={e => activeEdit(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !isImeComposing(e)) e.currentTarget.form?.requestSubmit();
              }}
            />
            <SpeechDictationButton
              key={draftKey} append={spoken => activeEdit(activeValue + spoken)} disabled={inputLocked}
              send={canSteer ? (
                <div className="companion-steer-actions" style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                  <Button type="submit" variant="filled" size="sm" title="中途插话转向（⌘ / Ctrl + Enter）"
                    trailingIcon={<Icon name="send" />} disabled={steerSending || !steerDraft.trim() || steerDraft.length > 4000}>
                    {steerSending ? '发送中…' : '插话'}
                  </Button>
                  <Button type="button" variant="danger" size="sm" disabled={chat.cancelling} onClick={() => void chat.cancel()}>
                    {chat.cancelling ? '正在停止…' : '停止生成'}
                  </Button>
                </div>
              ) : pending && sessionId ? (
                <Button type="button" variant="danger" disabled={chat.cancelling} onClick={() => void chat.cancel()}>
                  {chat.cancelling ? '正在停止…' : '停止生成'}
                </Button>
              ) : (
                <Button type="submit" variant="filled" title="发送（⌘ / Ctrl + Enter）" trailingIcon={<Icon name="send" />}
                  disabled={sendBlocked || (!sessionId && !excerptValid) || !canSendContent || messageTooLong ||
                    inputLocked || chat.refreshingConflict || chat.outdatedDraft}>
                  {reviewingRoute ? '确认发送' : '发送'}
                </Button>
              )}
            />
          </form>
        </section>
        {(historyList.length > 0 || !chats.data) && (
          <aside className="chat-history">
            <div className="subhead"><h2>最近对话</h2></div>
            <ReadState resource={chats} />
            {historyList.map(c => (
              <a href={chatPath(c.id)} key={c.id} aria-current={sessionId === c.id ? 'page' : undefined}>
                <Icon name="chat" /><span>{c.title}</span>
              </a>
            ))}
          </aside>
        )}
      </div>
    </>
  );
}
