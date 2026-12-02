import { memo, useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { SpeechDictationButton } from './shared/SpeechControls';
import { Message, ReadReply } from './message';
import './companion.css';
import { recordFromQuery, recordFromSession, recordLabel, type CurrentObject } from './current-record';
import { builtinPackPath, findBuiltinPack } from './builtin-packs';
import { chatRoute, type Route } from './model-route';
import { api, ApiError, isCarePauseTurn, remembered, remember, sessionPath, type Session, type Settings, type StudyAttachment, type Turn } from './api';
import { teachCompanionMarker, useConversation } from './conversation';
import { Icon, Mark } from './icons';
import { RecoveryGuide } from './recovery';
import { RelationReceipt } from './relation-receipt';
import { PageWriteReceipt } from './textbook/PageWriteReceipt';
import { StudyCards } from './study-tools';
import { AgentThinkingSteps, TurnFootnote } from './shell/AgentThinkingSteps';
import { CarePauseNotice } from './shell/CarePauseNotice';
import { TurnArtifacts, type ApplySnapshot } from './presentation/TurnArtifact';
import type { ArtifactSnapshotV1 } from './presentation/session-artifacts';
import { Banner, Button, Chip, Disclosure, SurfaceCard } from './ui';
import { chatPath, materialPath, PageTitle, ReadState, useResource, type ChatLink, type Material, type Resource } from './workspace';

const MATERIAL_EXCERPT_LIMIT = 3000;
const EMPTY_MOUNTS: readonly ArtifactSnapshotV1[] = [];
type MaterialSection = { text: string; label: string };
type TextRange = { start: number; end: number };

function trimRange(text: string, start: number, end: number): TextRange {
  while (start < end && /\s/.test(text[start]!)) start += 1;
  while (end > start && /\s/.test(text[end - 1]!)) end -= 1;
  return { start, end };
}

function paragraphRanges(text: string): TextRange[] {
  const ranges: TextRange[] = [];
  let cursor = 0;
  let start = -1;
  while (cursor <= text.length) {
    const newline = text.indexOf('\n', cursor);
    const end = newline === -1 ? text.length : newline;
    const line = text.slice(cursor, end);
    if (!line.trim()) {
      if (start >= 0) {
        ranges.push(trimRange(text, start, cursor));
        start = -1;
      }
    } else if (start < 0) {
      start = cursor;
    } else if (/^\s*#{1,6}\s+/.test(line)) {
      ranges.push(trimRange(text, start, cursor));
      start = cursor;
    }
    if (newline === -1) break;
    cursor = newline + 1;
  }
  if (start >= 0) ranges.push(trimRange(text, start, text.length));
  return ranges.filter(range => range.end > range.start);
}

function splitLongRange(text: string, range: TextRange): TextRange[] {
  const pieces: TextRange[] = [];
  let cursor = range.start;
  while (range.end - cursor > MATERIAL_EXCERPT_LIMIT) {
    const win = text.slice(cursor, cursor + MATERIAL_EXCERPT_LIMIT);
    let cut = 0;
    for (const sep of ['\n\n', '\n', '。', '！', '？', '. ', '! ', '? ', '；', '; ', ' ']) {
      const idx = win.lastIndexOf(sep);
      if (idx >= MATERIAL_EXCERPT_LIMIT * 0.55) cut = Math.max(cut, idx + sep.length);
    }
    if (cut === 0) {
      cut = MATERIAL_EXCERPT_LIMIT;
      if ((text.codePointAt(cursor + cut - 1) ?? 0) > 0xffff) cut -= 1;
    }
    const piece = trimRange(text, cursor, cursor + cut);
    if (piece.end > piece.start) pieces.push(piece);
    cursor += cut;
  }
  const last = trimRange(text, cursor, range.end);
  if (last.end > last.start) pieces.push(last);
  return pieces;
}

function sectionLabel(text: string, index: number): string {
  const firstLine = text.split('\n').find(line => line.trim())?.trim() ?? '';
  const clean = firstLine.replace(/^#{1,6}\s+/, '').replace(/[*_`>#]/g, '').replace(/\s+/g, ' ').trim();
  const prefix = index === 0 ? '开头' : `第 ${index + 1} 段`;
  return clean ? `${prefix} · ${clean.slice(0, 28)}${clean.length > 28 ? '…' : ''}` : prefix;
}

export function providerDisplayName(settings: Settings | undefined, route: Route | undefined): string | null {
  const profile = settings?.providers.find(provider => provider.id === route?.providerId);
  if (profile?.label.trim()) return profile.label.trim();
  if (!route) return null;
  try {
    const hostname = new URL(route.baseUrl).hostname.toLowerCase();
    if (['localhost', '127.0.0.1', '[::1]', '::1'].includes(hostname)) return '本机模型';
    return hostname.replace(/^www\./, '').split('.')[0] || null;
  } catch {
    return null;
  }
}

export function materialSections(raw: string): MaterialSection[] {
  const text = raw.trim();
  if (!text) return [];
  if (text.length <= MATERIAL_EXCERPT_LIMIT) return [{ text, label: '整份材料' }];
  const paragraphs = paragraphRanges(text).flatMap(r => (r.end - r.start <= MATERIAL_EXCERPT_LIMIT ? [r] : splitLongRange(text, r)));
  const merged: TextRange[] = [];
  for (const r of paragraphs) {
    const cur = merged.at(-1);
    if (cur && r.end - cur.start <= 1800) cur.end = r.end;
    else merged.push({ ...r });
  }
  return merged
    .map(r => ({ text: text.slice(r.start, r.end).trim(), label: '' }))
    .filter(s => s.text.length > 0)
    .map((s, i) => ({ ...s, label: sectionLabel(s.text, i) }));
}

const sameRoute = (a: Route | undefined, b: Route | undefined) =>
  a === b || Boolean(a && b && a.providerId === b.providerId && a.model === b.model && a.baseUrl === b.baseUrl && a.accountRevision === b.accountRevision);

function CompanionWriteReceipt({ item }: { item: NonNullable<Turn['writes']>[number] }) {
  const [action, setAction] = useState<'idle' | 'pending' | 'withdrawn' | 'changed' | 'missing'>('idle');
  const [problem, setProblem] = useState('');
  const saved = item.memory ?? item.observation;
  const label = item.memory ? '记忆' : '观察';
  if (!saved) return <li><a href={'/materials/records/' + item.id}>{item.title}</a></li>;
  if (saved.status === 'withdrawn' || action === 'withdrawn') return <li role="status">{label}已撤回</li>;
  if (saved.status === 'changed' || action === 'changed' || action === 'missing') {
    return <li role="status">{action === 'missing' ? '撤回凭据已失效。' : `${label}已更新，无法撤回先前记录。`}</li>;
  }
  const token = saved.undo_token;
  async function withdraw() {
    setAction('pending');
    setProblem('');
    try {
      const r = await api<{ status: string; ref: { id: string; rev: number } }>(
        (item.memory ? '/memory/claims/' : '/workspace/observations/') + item.id + '/undo',
        { method: 'POST', body: { undo_token: token } },
      );
      if (r.status !== 'withdrawn' || r.ref.id !== item.id || r.ref.rev !== item.rev + 1) throw new Error();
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
  return (
    <li className="saved-observation">
      {item.memory ? <strong>{item.title}</strong> : (
        <>
          <small>学情观察 · 同伴推断</small>
          <strong><a href={'/materials/records/' + item.id}>{item.title}</a></strong>
          {'text' in saved && <p>{saved.text}</p>}
        </>
      )}
      <Button variant="tonal" size="sm" disabled={action === 'pending'} onClick={withdraw}>
        {action === 'pending' ? '正在撤回…' : `撤回${label}`}
      </Button>
      {problem && <span role="alert">{problem}</span>}
    </li>
  );
}

function TurnConsentControl({ turnId, grant, reload }: { turnId: string; grant: NonNullable<Turn['backgroundUnderstanding']>; reload: () => void }) {
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState('');
  const [withdrawnRev, setWithdrawnRev] = useState<number>();
  async function revoke() {
    if (pending) return;
    setPending(true);
    setNotice('');
    try {
      await api('/memory/claims/sources/' + encodeURIComponent(turnId) + '/revoke', {
        method: 'POST',
        body: { expectedRev: grant.rev, purpose: 'background-research' },
      });
      setWithdrawnRev(grant.rev);
    } catch (error) {
      setNotice(error instanceof ApiError && error.status === 409 ? '这条消息的授权已更新，正在刷新。' : '暂时无法确认撤回结果，请重试。');
    } finally {
      reload();
      setPending(false);
    }
  }
  return (
    <span>
      {grant.allowed && withdrawnRev !== grant.rev
        ? <Button variant="text" size="sm" disabled={pending} onClick={revoke}>{pending ? '正在撤回…' : '停止本条后台整理'}</Button>
        : '本条不参与后台整理'}
      {notice && grant.allowed && <span role="status"> {notice}</span>}
    </span>
  );
}

const CompanionTurnItem = memo(function CompanionTurnItem({
  turn, sessionId, materialId, mounts, applySnapshot, reload, discuss,
}: {
  turn: Turn;
  sessionId?: string | undefined;
  materialId?: string | undefined;
  mounts: readonly ArtifactSnapshotV1[];
  applySnapshot: ApplySnapshot;
  reload: () => void;
  discuss?: ((question: string, answer: string) => void) | undefined;
}) {
  const carePause = isCarePauseTurn(turn);
  return (
    <ReadReply.Provider value={true}>
      <li className="turn">
        {turn.answer && <div className="learner-message"><span>你</span><p>{turn.answer}</p></div>}
        <article className="companion-turn">
          {carePause && <header className="turn-heading"><Mark /><span>安全支持</span></header>}
          {turn.message && <Message text={turn.message} />}
          {carePause && <CarePauseNotice />}
          {mounts.length > 0 && <TurnArtifacts mounts={[...mounts]} apply={applySnapshot} live={false} />}
          {!!turn.writes?.length && (
            <ul className="read-list" aria-label="学习记录回执">
              {turn.writes.map(item =>
                item.relation ? (
                  <RelationReceipt key={'relation:' + (item.relation.status === 'proposed' ? item.relation.proposalId : `${item.id}:${item.rev}`)} id={item.id} rev={item.rev} relation={item.relation} />
                ) : item.page ? (
                  <PageWriteReceipt key={item.page.status === 'proposed' ? item.page.proposalId : `${item.id}:${item.rev}`} id={item.id} rev={item.rev} title={item.title} page={item.page} />
                ) : (
                  <CompanionWriteReceipt key={`${item.id}:${item.rev}`} item={item} />
                ),
              )}
            </ul>
          )}
          {turn.recall && sessionId && <StudyCards kit={turn.recall} sessionId={sessionId} materialId={materialId} discuss={discuss} />}
          {!carePause && (
            <TurnFootnote
              turn={turn}
              extra={turn.turnId && turn.backgroundUnderstanding ? <TurnConsentControl turnId={turn.turnId} grant={turn.backgroundUnderstanding} reload={reload} /> : undefined}
            />
          )}
        </article>
      </li>
      {turn.answer?.startsWith(teachCompanionMarker) && !turn.carePause?.active && (
        <li className="turn"><a href="/today?duration=3min">去「今天」选独立练习</a>，找一道需要用到刚才方法的新题，独立作答。</li>
      )}
    </ReadReply.Provider>
  );
});

function LinkedChat({ id, chats, settings, onOpenSettings }: { settings: Settings | undefined; id: string; chats: Resource<ChatLink[]>; onOpenSettings?: (() => void) | undefined }) {
  const record = useResource<Session>(sessionPath(id));
  if (!record.data) return <><PageTitle title="同伴" /><ReadState resource={record} /><Button variant="text" href="/companion">开始新对话</Button></>;
  if (record.data.id !== id) return <p role="alert">无法读取这次对话。</p>;
  if (!['companion', 'riding'].includes(record.data.caseId)) {
    return <><PageTitle title="学习课堂" /><a href={'/classroom?session=' + encodeURIComponent(id)}>打开这次课堂记录</a></>;
  }
  return <ChatRoom mode={record.data.caseId} initial={record.data} chats={chats} settings={settings} onOpenSettings={onOpenSettings} />;
}

function MaterialChat({ id, prepare, chats, settings, onOpenSettings }: { settings: Settings | undefined; id: string; prepare: boolean; chats: Resource<ChatLink[]>; onOpenSettings?: (() => void) | undefined }) {
  const source = useResource<Material>('/materials/' + encodeURIComponent(id) + '/reading');
  if (!source.data) return <><PageTitle title="读取材料" /><ReadState resource={source} /><a href="/materials">返回材料</a></>;
  return <ChatRoom mode="companion" chats={chats} settings={settings} source={source.data} prepare={prepare} onOpenSettings={onOpenSettings} />;
}

export function Companion({ chats, settings, onOpenSettings }: { settings: Settings | undefined; chats: Resource<ChatLink[]>; onOpenSettings?: (() => void) | undefined }) {
  const [query] = useState(() => new URLSearchParams(location.search));
  const id = query.get('session');
  if (id) return <LinkedChat id={id} chats={chats} settings={settings} onOpenSettings={onOpenSettings} />;
  const materialId = query.get('material');
  if (materialId) return <MaterialChat id={materialId} prepare={query.get('mode') === 'prepare'} chats={chats} settings={settings} onOpenSettings={onOpenSettings} />;
  const context = query.get('context');
  if (context && findBuiltinPack(context)) return <ChatRoom mode="riding" chats={chats} settings={settings} onOpenSettings={onOpenSettings} />;
  const entry = recordFromQuery(query);
  if (query.has('record') && !entry) return <><PageTitle title="同伴" /><p role="alert">记录链接已失效，请从原记录重新进入。</p><a href="/companion">开始普通对话</a></>;
  return <ChatRoom mode="companion" entry={entry} chats={chats} settings={settings} onOpenSettings={onOpenSettings} />;
}

function ChatRoom({
  mode, initial, chats, source, entry, settings: allSettings, prepare = false, onOpenSettings,
}: {
  mode: string;
  initial?: Session;
  chats: Resource<ChatLink[]>;
  source?: Material;
  entry?: CurrentObject | undefined;
  settings: Settings | undefined;
  prepare?: boolean;
  onOpenSettings?: (() => void) | undefined;
}) {
  const chat = useConversation(mode, true, initial, false);
  const { session, sessionId, busy, streamingReply, progressLabel, reconnecting } = chat;
  const preparing = initial ? initial.attachment?.mode === 'prepare' : prepare;
  const task = preparing ? 'preparation' : 'companion';
  const [route, setRoute] = useState<Route>();
  const [reviewingRoute, setReviewingRoute] = useState(false);
  const [loadingRoute, setLoadingRoute] = useState(false);
  const [routeError, setRouteError] = useState('');

  useEffect(() => {
    if (allSettings) setRoute(first => first ?? chatRoute(allSettings, task));
  }, [allSettings, task]);

  async function reviewNewRoute() {
    setLoadingRoute(true);
    setRouteError('');
    try {
      const next = chatRoute(await api<Settings>('/settings'), task);
      if (!next || ((source || chat.accountConflict) && !next.accountRevision)) throw new Error();
      setRoute(next);
      setReviewingRoute(true);
    } catch {
      setRouteError('暂时读不到当前模型配置，请打开学习设置确认后再试。');
    } finally {
      setLoadingRoute(false);
    }
  }

  const allowBackgroundUnderstanding = mode === 'companion';
  const [selectedToolIds, setSelectedToolIds] = useState<string[]>([]);
  const grants = useMemo(
    () => (allSettings?.mcpServers ?? []).filter(s => s.enabled && s.allowedTools.length).map(({ id, url, allowedTools }) => ({ id, url, allowedTools })),
    [allSettings?.mcpServers],
  );
  const permitted = useMemo(() => grants.filter(s => selectedToolIds.includes(s.id)), [grants, selectedToolIds]);
  const [openingRecord, setOpeningRecord] = useState(entry);
  const [keepForTurn, setKeepForTurn] = useState<string>();
  const lastRecord = recordFromSession(session?.currentObject);
  const choiceKey = lastRecord && `${session?.currentTurnId ?? ''}:${lastRecord.kind}:${lastRecord.id}:${lastRecord.rev}`;
  const displayedRecord = sessionId ? lastRecord : openingRecord;
  const selectedRecord = !sessionId || (choiceKey && choiceKey === keepForTurn) ? displayedRecord : undefined;
  const openingKey = 'free-chat:' + (source ? source.id + ':' + prepare : openingRecord ? `${openingRecord.kind}:${openingRecord.id}` : mode);
  const draftKey = sessionId ? 'free-chat:' + sessionId : openingKey;
  const [opening, setOpening] = useState(() => remembered(draftKey) ?? (prepare
    ? '请结合这段材料准备一份短讲义和可以自测的练习题。'
    : new URLSearchParams(location.search).has('review')
      ? '根据我这些实际错答，我在哪一步可能有困难？请引用其中一题，给我一道能验证你判断的追问。'
      : ''));
  const sections = useMemo(() => materialSections(source?.text ?? ''), [source?.text]);
  const [excerptIndex, setExcerptIndex] = useState(0);
  const activeExcerptIndex = Math.min(excerptIndex, Math.max(0, sections.length - 1));
  const excerpt = sections[activeExcerptIndex];
  const excerptValid = !source || Boolean(excerpt?.text);
  const shared = session?.attachment ?? initial?.attachment;
  const textarea = useRef<HTMLTextAreaElement>(null);
  const lastId = useRef<string | undefined>(initial?.id);
  const feedEnd = useRef<HTMLDivElement>(null);
  const pinnedToBottom = useRef(true);

  useEffect(() => {
    if (sessionId && sessionId !== lastId.current) {
      lastId.current = sessionId;
      history.replaceState(null, '', chatPath(sessionId));
      remember(openingKey, null);
      chats.reload();
    }
  }, [sessionId, mode]);

  useEffect(() => { setExcerptIndex(0); }, [source?.id]);

  useEffect(() => {
    const onScroll = () => {
      pinnedToBottom.current = document.documentElement.scrollHeight - window.scrollY - window.innerHeight <= 64;
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  useEffect(() => {
    if (pinnedToBottom.current) feedEnd.current?.scrollIntoView({ block: 'end' });
  }, [streamingReply, session?.turns.length]);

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
  const messageTooLong = rawDraft.length > 4000;
  const routeUnavailable = !route || (!!(source || shared) && !route.accountRevision);
  const routeChanged = useMemo(() => Boolean(allSettings && !sameRoute(route, chatRoute(allSettings, task))), [allSettings, route, task]);
  const sendBlocked = routeUnavailable || loadingRoute || (chat.accountConflict && !reviewingRoute);

  const mountsByTurnId = useMemo(() => {
    const map = new Map<string, ArtifactSnapshotV1[]>();
    for (const mount of session?.mounts ?? []) {
      const list = map.get(mount.turnId);
      if (list) list.push(mount);
      else map.set(mount.turnId, [mount]);
    }
    return map;
  }, [session?.mounts]);

  const handleDiscuss = useCallback((question: string, answer: string) => {
    chat.editDraft(`题目：${question}\n我的回答：${answer}\n请根据我的回答指出下一步。`);
    textarea.current?.focus();
  }, [chat.editDraft]);

  function submit(e: FormEvent) {
    e.preventDefault();
    if (pending || sendBlocked || unavailable || !value.trim() || messageTooLong || chat.retryOperation || chat.outdatedDraft || chat.refreshingConflict) return;
    pinnedToBottom.current = true;
    const bg = (allowBackgroundUnderstanding && !teaching) || undefined;
    if (sessionId) chat.send(permitted, route, selectedRecord, bg);
    else if (excerptValid) {
      const att: StudyAttachment | undefined = source ? { id: source.id, title: source.title, text: excerpt!.text, mode: prepare ? 'prepare' : 'ask' } : undefined;
      chat.start(rawDraft, att, permitted, route, selectedRecord, bg);
    }
    setReviewingRoute(false);
    setSelectedToolIds([]);
  }

  const historyList = chats.data ?? [];
  const pendingMounts = session?.status === 'pending' && session.currentTurnId ? mountsByTurnId.get(session.currentTurnId) ?? EMPTY_MOUNTS : EMPTY_MOUNTS;
  const inputLocked = pending || unavailable || !!chat.retryOperation;

  return (
    <>
      <PageTitle title="同伴">
        <div className="companion-title-actions"><Button variant="tonal" href="/companion" icon={<Icon name="plus" />}>新对话</Button></div>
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
                  <select value={activeExcerptIndex} disabled={busy || !!chat.retryOperation} onChange={e => setExcerptIndex(Number(e.currentTarget.value))}>
                    {sections.map((s, i) => <option key={s.label + i} value={i}>{s.label}</option>)}
                  </select>
                  <small>默认带上开头一段，可以换成更贴近你问题的部分。</small>
                </label>
              ) : (
                <p className="field-help">{excerpt ? '这份材料会一起带给同伴。' : '这份材料暂时没有可读正文，可以先打开原文查看。'}</p>
              )}
              {excerpt && <Disclosure className="material-focus-preview" variant="inline" summary="看看将一起发送的摘录"><p>{excerpt.text}</p></Disclosure>}
              <p className="field-help">摘录会发送给{providerDisplayName(allSettings, route) ?? '所选模型'}并保存在这次对话中。</p>
            </SurfaceCard>
          )}
          {mode === 'riding' && findBuiltinPack('riding', 'lesson') && (
            <a className="context-tag" href={builtinPackPath(findBuiltinPack('riding', 'lesson')!)}><Icon name="book" /> 正在讨论《同一趟骑行，两块码表》</a>
          )}
          {!source && !session?.turns.length && !pending && !unavailable && (
            <div className="chat-welcome">
              <Mark />
              <h2>{mode === 'riding' ? '讲义里哪一步想再聊聊？' : '你卡在哪一步？'}</h2>
              <p>{mode === 'riding' ? '同伴会结合这趟骑行的路程和计时条件回答。' : '写下你的问题，也可以贴出自己的解法。'}</p>
            </div>
          )}
          {Boolean(session?.turns.length || pending) && (
            <ol className="turns chat-thread">
              {(session?.turns ?? []).map((turn, i) => (
                <CompanionTurnItem
                  key={turn.turnId ?? i}
                  turn={turn}
                  sessionId={session?.id}
                  materialId={shared?.id}
                  mounts={turn.turnId ? mountsByTurnId.get(turn.turnId) ?? EMPTY_MOUNTS : EMPTY_MOUNTS}
                  applySnapshot={chat.applySnapshot}
                  reload={chat.reload}
                  discuss={!pending && !unavailable ? handleDiscuss : undefined}
                />
              ))}
              {pending && (
                <li key={session?.status === 'pending' ? session.currentTurnId : 'sending'} className="turn">
                  {(chat.sendingAnswer || session?.pendingAnswer) && (
                    <div className="learner-message"><span>你</span><p>{chat.sendingAnswer || session?.pendingAnswer}</p></div>
                  )}
                  <article className="companion-turn">
                    <AgentThinkingSteps chat={chat} progress={reconnecting ? '正在重连…' : progressLabel || '正在连接同伴…'} />
                    {streamingReply && <Message text={streamingReply} streaming />}
                    {pendingMounts.length > 0 && <TurnArtifacts mounts={[...pendingMounts]} apply={chat.applySnapshot} live />}
                  </article>
                </li>
              )}
            </ol>
          )}
          {!pending && session?.pendingAnswer && <div className="learner-message"><span>你</span><p>{session.pendingAnswer}</p></div>}
          <div ref={feedEnd} />
          <div className="chat-notices">
            {unavailable && <RecoveryGuide status={session?.status === 'unknown' ? 'unknown' : 'failed'} detail={session?.error} onResend={chat.retry} resendLabel="重新发送" />}
            {chat.problem && (
              <Banner tone="danger" action={(chat.retryOperation || chat.problem.source === 'read') ? <Button variant="text" size="sm" onClick={chat.retry}>{chat.retryOperation ? '重试原请求' : '重试'}</Button> : undefined}>
                {chat.problem.message}
              </Banner>
            )}
            {(chat.outdatedDraft || chat.conflict) && (
              <Banner tone="amber" action={<Button variant="text" size="sm" onClick={() => chat.editDraft(chat.draft)}>用于当前问题</Button>}>问题已经更新。</Banner>
            )}
          </div>
          <form className="chat-composer" onSubmit={submit}>
            {displayedRecord && (
              <div className="companion-record-bar">
                <span>{sessionId ? '关联记录：' : '本次关联：'}{recordLabel(displayedRecord)}</span>
                {sessionId ? (
                  <label>
                    <input type="checkbox" disabled={inputLocked} checked={!!selectedRecord} onChange={e => setKeepForTurn(e.target.checked ? choiceKey : undefined)} />
                    下轮继续带上
                  </label>
                ) : (
                  <Button variant="text" size="sm" onClick={() => {
                    remember(openingKey, null);
                    remember('free-chat:' + mode, opening);
                    setOpeningRecord(undefined);
                    history.replaceState(null, '', '/companion');
                  }}>解除关联</Button>
                )}
              </div>
            )}
            {chat.accountConflict && (
              <Banner tone="amber">
                模型配置刚刚改过，草稿已保留，确认后用新模型继续。
                {sessionId && <> <a href={shared ? '/companion?material=' + encodeURIComponent(shared.id) + (preparing ? '&mode=prepare' : '') : '/companion'} target="_blank" rel="noreferrer">在新对话中确认</a></>}
              </Banner>
            )}
            {routeUnavailable && (
              <Banner tone="info" action={!route ? (onOpenSettings ? <Button variant="text" size="sm" onClick={onOpenSettings}>打开学习设置</Button> : <Button variant="text" size="sm" href="/me?section=models">打开学习设置</Button>) : undefined}>
                {!route ? '还没有连接模型，先在学习设置里选一个即可开始对话。' : '模型配置刚刚改过，确认后用新模型继续。'}
              </Banner>
            )}
            {!sessionId && !pending && !chat.retryOperation && !reviewingRoute && (routeUnavailable || chat.accountConflict || chat.problem?.source === 'write' || routeChanged) && !(!route && routeUnavailable) && (
              <Button variant="text" size="sm" disabled={loadingRoute} onClick={() => void reviewNewRoute()}>确认后用新模型继续</Button>
            )}
            {routeError && <Banner tone="danger">{routeError}</Banner>}
            {grants.length > 0 && (
              <Disclosure className="companion-tools" variant="inline" summary={selectedToolIds.length ? `外部工具（已选 ${selectedToolIds.length}）` : '外部工具（可选）'}>
                <fieldset disabled={inputLocked}>
                  <p className="field-help">仅在本次对话生效，开启后所选服务会收到当前对话内容。</p>
                  {grants.map(server => (
                    <label key={server.id} className="workbook-check">
                      <input type="checkbox" checked={selectedToolIds.includes(server.id)} onChange={e => setSelectedToolIds(curr => e.target.checked ? [...curr, server.id] : curr.filter(id => id !== server.id))} />
                      <span>{allSettings?.mcpServers.find(c => c.id === server.id)?.label || '外部学习工具'}<br /><small>仅在本次对话中使用</small></span>
                    </label>
                  ))}
                </fieldset>
              </Disclosure>
            )}
            {messageTooLong && <Banner tone="danger">问题超出长度上限，请缩短后发送。</Banner>}
            <textarea
              ref={textarea}
              aria-label="给同伴的话"
              placeholder={teaching ? '用自己的话解释原理或方法…' : '写给学习同伴…'}
              rows={3}
              maxLength={maxLength}
              value={value}
              disabled={inputLocked}
              onChange={e => editText(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) e.currentTarget.form?.requestSubmit(); }}
            />
            <SpeechDictationButton
              key={draftKey}
              append={spoken => editText(value + spoken)}
              disabled={inputLocked}
              send={
                <Button
                  type="submit"
                  variant="filled"
                  title="发送（⌘ / Ctrl + Enter）"
                  trailingIcon={<Icon name="send" />}
                  disabled={sendBlocked || (!sessionId && !excerptValid) || !value.trim() || messageTooLong || inputLocked || chat.refreshingConflict || chat.outdatedDraft}
                >
                  {reviewingRoute ? '确认发送' : '发送'}
                </Button>
              }
            />
          </form>
        </section>
        {(historyList.length > 0 || !chats.data) && (
          <aside className="chat-history">
            <div className="subhead"><h2>最近对话</h2></div>
            <ReadState resource={chats} />
            {historyList.map(c => (
              <a href={chatPath(c.id)} key={c.id} aria-current={sessionId === c.id ? 'page' : undefined}><Icon name="chat" /><span>{c.title}</span></a>
            ))}
          </aside>
        )}
      </div>
    </>
  );
}
