import { SpeechDictationButton } from './shared/SpeechControls';
import { Message, ReadReply } from './message';
import './companion.css';
import { recordFromQuery, recordFromSession, recordLabel, type CurrentObject } from './current-record';
import { builtinPackPath, findBuiltinPack } from './builtin-packs';
import { chatRoute, taskLabels, type Route } from './model-route';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { api, remembered, remember, sessionPath, type Session, type Settings, type StudyAttachment } from './api';
import { teachCompanionMarker, useConversation, withPublicSearch } from './conversation';
import { Icon, Mark } from './icons';
import { RecoveryGuide } from './recovery';
import { TeachingTurn } from './demo';
import { AgentThinkingSteps } from './shell/AgentThinkingSteps';
import { TurnArtifacts } from './presentation/TurnArtifact';
import { chatPath, materialPath, PageTitle, ReadState, useResource, type ChatLink, type Material, type Resource } from './workspace';

const MATERIAL_EXCERPT_LIMIT = 3000;

type MaterialSection = {
  text: string;
  label: string;
};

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
    const heading = /^\s*#{1,6}\s+/.test(line);
    if (!line.trim()) {
      if (start >= 0) {
        ranges.push(trimRange(text, start, cursor));
        start = -1;
      }
    } else if (start < 0) {
      start = cursor;
    } else if (heading) {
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
    const window = text.slice(cursor, cursor + MATERIAL_EXCERPT_LIMIT);
    let cut = 0;
    for (const separator of ['\n\n', '\n', '。', '！', '？', '. ', '! ', '? ', '；', '; ', ' ']) {
      const index = window.lastIndexOf(separator);
      if (index >= MATERIAL_EXCERPT_LIMIT * 0.55) cut = Math.max(cut, index + separator.length);
    }
    if (cut === 0) {
      cut = MATERIAL_EXCERPT_LIMIT;
      if (text.codePointAt(cursor + cut - 1) !== undefined &&
          text.codePointAt(cursor + cut - 1)! > 0xffff) cut -= 1;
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
  const clean = firstLine
    .replace(/^#{1,6}\s+/, '')
    .replace(/[*_`>#]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const prefix = index === 0 ? '开头' : `第 ${index + 1} 段`;
  if (!clean) return prefix;
  return `${prefix} · ${clean.slice(0, 28)}${clean.length > 28 ? '…' : ''}`;
}

export function providerDisplayName(settings: Settings | undefined, route: Route | undefined): string | null {
  const profile = settings?.providers.find(provider => provider.id === route?.providerId);
  if (profile?.label.trim()) return profile.label.trim();
  if (!route) return null;
  try {
    const hostname = new URL(route.baseUrl).hostname.toLowerCase();
    if (['localhost', '127.0.0.1', '[::1]', '::1'].includes(hostname)) return '本机模型';
    return hostname.replace(/^www\./, '').split('.')[0] || null;
  } catch { return null; }
}

export function materialSections(raw: string): MaterialSection[] {
  const text = raw.trim();
  if (!text) return [];
  if (text.length <= MATERIAL_EXCERPT_LIMIT) return [{ text, label: '整份材料' }];

  const paragraphs = paragraphRanges(text).flatMap(range =>
    range.end - range.start <= MATERIAL_EXCERPT_LIMIT ? [range] : splitLongRange(text, range),
  );
  const merged: TextRange[] = [];
  for (const range of paragraphs) {
    const current = merged.at(-1);
    if (current && range.end - current.start <= 1800) current.end = range.end;
    else merged.push({ ...range });
  }
  return merged
    .map(range => ({ text: text.slice(range.start, range.end).trim(), label: '' }))
    .filter(section => section.text.length > 0)
    .map((section, index) => ({ ...section, label: sectionLabel(section.text, index) }));
}

function LinkedChat({ id, chats, settings, onOpenSettings }: { settings: Settings | undefined; id: string; chats: Resource<ChatLink[]>; onOpenSettings?: (() => void) | undefined }) {
  const record = useResource<Session>(sessionPath(id));
  if (!record.data)
    return (
      <>
        <PageTitle title="同伴" />
        <ReadState resource={record} />
        <a className="text-button" href="/companion">
          开始新对话
        </a>
      </>
    );
  if (record.data.id !== id) return <p role="alert">无法读取这次对话。</p>;
  if (!['companion', 'riding'].includes(record.data.caseId))
    return (
      <>
        <PageTitle title="学习课堂" />
        <a href={'/classroom?session=' + encodeURIComponent(id)}>打开这次课堂记录</a>
      </>
    );
  return <ChatRoom mode={record.data.caseId} initial={record.data} chats={chats} settings={settings} onOpenSettings={onOpenSettings} />;
}

function MaterialChat({id, prepare, chats, settings, onOpenSettings}: {settings: Settings | undefined; id: string; prepare: boolean; chats: Resource<ChatLink[]>; onOpenSettings?: (() => void) | undefined}) {
  const source = useResource<Material>('/materials/'+encodeURIComponent(id)+'/reading');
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
  if (query.has('record') && !entry) return <><PageTitle title="同伴" /><p role="alert">记录链接缺少有效版本，请从原记录重新进入。</p><a href="/companion">开始普通对话</a></>;
  return <ChatRoom mode="companion" entry={entry} chats={chats} settings={settings} onOpenSettings={onOpenSettings} />;
}

function ChatRoom({
  mode,
  initial,
  chats,
  source,
  entry,
  settings: allSettings,
  prepare = false,
  onOpenSettings,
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
  const [selectedTools, setSelectedTools] = useState<string[]>([]);
  const [publicSearch, setPublicSearch] = useState('');
  const grants = (allSettings?.mcpServers ?? []).filter(server => server.enabled && server.allowedTools.length)
    .map(({id, url, allowedTools}) => ({id, url, allowedTools}));
  const permitted = grants.filter(server => selectedTools.includes(JSON.stringify(server)));
  const [openingRecord, setOpeningRecord] = useState(entry);
  const [keepForTurn, setKeepForTurn] = useState<string>();
  const lastRecord = recordFromSession(session?.currentObject);
  const choiceKey = lastRecord && JSON.stringify([session?.currentTurnId, lastRecord]);
  const displayedRecord = sessionId ? lastRecord : openingRecord;
  const selectedRecord = !sessionId || (choiceKey && choiceKey === keepForTurn) ? displayedRecord : undefined;
  const openingKey = 'free-chat:' + (source ? source.id + ':' + prepare : openingRecord ? JSON.stringify(openingRecord) : mode);
  const draftKey = sessionId ? 'free-chat:' + sessionId : openingKey;
  const [opening, setOpening] = useState(() => remembered(draftKey) ?? (prepare ? '请结合这段材料准备一份短讲义和可以自测的练习题。' : new URLSearchParams(location.search).has('review') ? '根据我这些实际错答，我在哪一步可能有困难？请引用其中一题，给我一道能验证你判断的追问。' : ''));
  const sections = useMemo(() => materialSections(source?.text ?? ''), [source?.text]);
  const [excerptIndex, setExcerptIndex] = useState(0);
  const activeExcerptIndex = Math.min(excerptIndex, Math.max(0, sections.length - 1));
  const excerpt = sections[activeExcerptIndex];
  const excerptValid = !source || Boolean(excerpt?.text);
  const shared = session?.attachment ?? initial?.attachment;
  const textarea = useRef<HTMLTextAreaElement>(null);
  const lastId = useRef<string | undefined>(initial?.id);
  const feedEnd = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (sessionId && sessionId !== lastId.current) {
      lastId.current = sessionId;
      history.replaceState(null, '', chatPath(sessionId));
      remember(openingKey, null);
      chats.reload();
    }
  }, [sessionId, mode]);
  useEffect(() => {
    setExcerptIndex(0);
  }, [source?.id]);
  useEffect(() => {
    if (document.activeElement === textarea.current) feedEnd.current?.scrollIntoView({ block: 'nearest' });
  }, [streamingReply, session?.turns.length]);
  const pending = busy || session?.status === 'pending';
  const unavailable = session?.status === 'failed' || session?.status === 'unknown' || chat.invalidated;
  const rawDraft = sessionId ? chat.draft : opening;
  const canTeach = mode === 'companion' && !prepare;
  const teaching = canTeach && rawDraft.startsWith(teachCompanionMarker);
  const value = teaching ? rawDraft.slice(teachCompanionMarker.length) : rawDraft;
  const maxLength = 4000 - (teaching ? teachCompanionMarker.length : 0);
  const editText = (text: string) => edit((teaching ? teachCompanionMarker : '') + text.slice(0, maxLength));
  const searchQuery = allSettings?.allowSearch ? publicSearch.trim() : '';
  const messageToSend = withPublicSearch(rawDraft, searchQuery);
  const messageTooLong = messageToSend.length > 4000;
  const routeUnavailable = !route || (!!(source || shared) && !route.accountRevision);
  const sendBlocked = routeUnavailable || loadingRoute || (chat.accountConflict && !reviewingRoute);
  function edit(text: string) {
    if (sessionId) chat.editDraft(text);
    else {
      setOpening(text);
      remember(draftKey, text);
    }
  }
  function submit(e: FormEvent) {
    e.preventDefault();
    if (
      pending ||
      sendBlocked ||
      unavailable ||
      !value.trim() ||
      messageTooLong ||
      chat.retryOperation ||
      chat.outdatedDraft ||
      chat.refreshingConflict
    )
      return;
    if (sessionId) chat.send(permitted, route, selectedRecord, (allowBackgroundUnderstanding && !teaching) || undefined, searchQuery);
    else if (excerptValid) {
      const attachment: StudyAttachment | undefined = source
        ? { id: source.id, title: source.title, text: excerpt!.text, mode: prepare ? 'prepare' : 'ask' }
        : undefined;
      chat.start(messageToSend, attachment, permitted, route, selectedRecord, (allowBackgroundUnderstanding && !teaching) || undefined);
    }
    setReviewingRoute(false);
    setSelectedTools([]);
    setPublicSearch('');
  }
  const historyList = chats.data ?? [];
  return (
    <>
      <PageTitle title="同伴">
        <div className="companion-title-actions">
          <a className="tonal-button" href="/companion">
            <Icon name="plus" /> 新对话
          </a>
        </div>
      </PageTitle>
      <div className="chat-layout">
        <section className="personal-chat" aria-label="学习同伴">
          {shared && <a className="context-tag" href={materialPath(shared.id)}><Icon name="book" />{shared.title}</a>}
          {source && !sessionId && <div className="source-focus">
            <div className="material-focus-heading">
              <div>
                <h2>{prepare ? '从材料备课' : '带着材料提问'}</h2>
                <a href={materialPath(source.id)}>{source.title}</a>
              </div>
              {excerpt && <span className="material-focus-count">{sections.length > 1 ? `第 ${activeExcerptIndex + 1} 段` : '整份材料'}</span>}
            </div>
            {sections.length > 1 ? (
              <label className="field material-focus-picker">
                <span>想重点讨论哪一段？</span>
                <select
                  value={activeExcerptIndex}
                  disabled={busy || !!chat.retryOperation}
                  onChange={event => setExcerptIndex(Number(event.currentTarget.value))}
                >
                  {sections.map((section, index) => (
                    <option key={section.label + index} value={index}>{section.label}</option>
                  ))}
                </select>
                <small>默认带上开头一段，可以换成更贴近你问题的部分。</small>
              </label>
            ) : (
              <p className="field-help">{excerpt ? '这份材料会一起带给同伴。' : '这份材料暂时没有可读正文，可以先打开原文查看。'}</p>
            )}
            {excerpt && <details className="material-focus-preview">
              <summary>看看将一起发送的摘录</summary>
              <p>{excerpt.text}</p>
            </details>}
            <p className="field-help">摘录会保存在这次对话中，原始材料不会被改写。</p>
          </div>}
          {mode === 'riding' && findBuiltinPack('riding', 'lesson') && (
            <a className="context-tag" href={builtinPackPath(findBuiltinPack('riding', 'lesson')!)}>
              <Icon name="book" /> 正在讨论《同一趟骑行，两块码表》
            </a>
          )}
          {!source && !session?.turns.length && !pending && !unavailable && (
            <div className="chat-welcome">
              <Mark />
              <h2>{mode === 'riding' ? '讲义里哪一步想再聊聊？' : '你卡在哪一步？'}</h2>
              <p>
                {mode === 'riding'
                  ? '同伴会结合这趟骑行的路程和计时条件回答。'
                  : '写下你的问题，也可以贴出自己的解法。'}
              </p>
            </div>
          )}
          {Boolean(session?.turns.length || pending) && (
            <ol className="turns chat-thread">
              {[
                ...(session?.turns ?? []).map((turn, i) =>
                  <ReadReply.Provider key={turn.turnId ?? i} value={true}><TeachingTurn turn={turn} sessionId={session?.id} materialId={shared?.id}
                    mounts={session?.mounts.filter(m => m.turnId === turn.turnId)} applySnapshot={chat.applySnapshot} reload={chat.reload}
                    discuss={pending || unavailable ? undefined : (question, answer) => {
                      chat.editDraft('题目：' + question + '\n我的回答：' + answer + '\n请根据我的回答指出下一步。');
                      textarea.current?.focus();
                    }} />
                    {turn.answer?.startsWith(teachCompanionMarker) && !turn.carePause?.active &&
                      <li className="turn"><a href="/today?duration=3min">去「今天」选独立练习</a>，找一道需要用到刚才方法的新题，独立作答。</li>}
                  </ReadReply.Provider>),
                pending && <li key={session?.status === 'pending' ? session.currentTurnId : 'sending'} className="turn">
                  {(chat.sendingAnswer || session?.pendingAnswer) && (
                    <div className="learner-message">
                      <span>你</span><p>{chat.sendingAnswer || session?.pendingAnswer}</p>
                    </div>
                  )}
                  <article className="companion-turn">
                    <AgentThinkingSteps
                      chat={chat}
                      progress={reconnecting ? '正在重连…' : progressLabel || '正在连接同伴…'}
                    />
                    {streamingReply && <Message text={streamingReply} streaming />}
                    {session?.status === 'pending' && session.mounts.length > 0 && (
                      <TurnArtifacts mounts={session.mounts.filter(m => m.turnId === session.currentTurnId)} apply={chat.applySnapshot} live />
                    )}
                  </article>
                </li>,
              ]}
            </ol>
          )}
          {!pending && session?.pendingAnswer && <div className="learner-message">
            <span>你</span><p>{session.pendingAnswer}</p>
          </div>}
          <div ref={feedEnd} />
          {unavailable && (
            <RecoveryGuide
              status={session?.status === 'unknown' ? 'unknown' : 'failed'}
              detail={session?.error}
              onResend={chat.retry}
              resendLabel="重新发送"
            />
          )}
          {chat.problem && (
            <div className="notice problem" role="alert">
              {chat.problem.message}{' '}
              {(chat.retryOperation || chat.problem.source === "read") && <button className="text-button" onClick={chat.retry}>
                {chat.retryOperation ? "重试原请求" : "重试"}
              </button>}
            </div>
          )}
          {(chat.outdatedDraft || chat.conflict) && (
            <div className="notice problem">
              问题已经更新。
              <button className="text-button" onClick={() => chat.editDraft(chat.draft)}>
                将草稿用于当前问题
              </button>
            </div>
          )}
          <form className="chat-composer" onSubmit={submit}>
            {displayedRecord && <fieldset disabled={pending || unavailable || !!chat.retryOperation}>
              <legend>{sessionId ? '最近一轮关联的记录' : '本次提问关联的记录'}</legend>
              <p>{recordLabel(displayedRecord)}</p>
              {sessionId ? <label><input type="checkbox" checked={!!selectedRecord}
                onChange={e => setKeepForTurn(e.target.checked ? choiceKey : undefined)} /> 下轮继续使用这一版</label>
                : <button type="button" className="text-button" onClick={() => {
                  remember(openingKey, null);
                  remember('free-chat:' + mode, opening);
                  setOpeningRecord(undefined);
                  history.replaceState(null, '', '/companion');
                }}>解除关联</button>}
            </fieldset>}
            {chat.accountConflict && <p role="alert">模型配置刚刚改过，草稿已保留，确认后用新模型继续。
              {sessionId && <a href={shared ? '/companion?material=' + encodeURIComponent(shared.id) + (preparing ? '&mode=prepare' : '') : '/companion'} target="_blank" rel="noreferrer">在新对话中确认</a>}
            </p>}
            {routeUnavailable && (
              <p role="status">
                {!route ? (
                  <>
                    还没有连接模型，先在学习设置里选一个即可开始对话。{' '}
                    {onOpenSettings
                      ? <button type="button" className="text-button" onClick={onOpenSettings}>打开学习设置</button>
                      : <a href="/me?section=models">打开学习设置</a>}
                  </>
                ) : '模型配置刚刚改过，确认后用新模型继续。'}
              </p>
            )}
            {!sessionId && !pending && !chat.retryOperation && !reviewingRoute &&
              (routeUnavailable || chat.accountConflict || chat.problem?.source === 'write' ||
                (allSettings && JSON.stringify(route) !== JSON.stringify(chatRoute(allSettings, task)))) &&
              !(!route && routeUnavailable) &&
              <button type="button" className="text-button" disabled={loadingRoute} onClick={() => void reviewNewRoute()}>确认后用新模型继续</button>}
            {routeError && <p role="alert">{routeError}</p>}
            {grants.length > 0 && <details className="companion-tools">
              <summary>外部工具（可选）</summary>
              <fieldset disabled={pending || unavailable || !!chat.retryOperation}>
                <legend>允许同伴使用的外部服务</legend>
                <p className="field-help">只在这次对话中生效。开启后，相关服务可能收到当前材料和对话内容。</p>
                {grants.map(server => {
                  const key = JSON.stringify(server);
                  const label = allSettings?.mcpServers.find(connection => connection.id === server.id)?.label || '外部学习工具';
                  return <label key={key} className="workbook-check">
                    <input type="checkbox" checked={selectedTools.includes(key)} onChange={e =>
                      setSelectedTools(current => e.target.checked ? [...current, key] : current.filter(item => item !== key))} />
                    <span>{label}<br/><small>仅在本次对话中使用</small></span>
                  </label>;
                })}
              </fieldset>
            </details>}
            {allSettings?.allowSearch && <details className="companion-search-option">
              <summary>{searchQuery ? '已添加公开搜索主题' : '搜索公开资料'}</summary>
              <label className="field"><span>公开搜索主题（选填）</span>
                <input value={publicSearch} maxLength={400} disabled={pending || !!chat.retryOperation}
                  placeholder="例如：匀速运动的常见误解"
                  onChange={event => setPublicSearch(event.target.value)} />
              </label>
              <p className="field-help">使用 Exa 检索时会发送此主题。请只写公开的知识问题。</p>
            </details>}
            {messageTooLong && <p role="alert">问题与搜索主题合计超出长度上限，请缩短后发送。</p>}
            <textarea
              ref={textarea}
              aria-label="给同伴的话"
              placeholder={teaching ? '用自己的话解释原理或方法…' : '写给学习同伴…'}
              rows={3}
              maxLength={maxLength}
              value={value}
              disabled={pending || unavailable || !!chat.retryOperation}
              onChange={(e) => editText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing)
                  e.currentTarget.form?.requestSubmit();
              }}
            />
            <div className="companion-composer-bar">
              <div className="companion-composer-tools">
                {route && (
                  <span className="companion-route-pill" title="本次学习请求的发送状态">
                    {routeUnavailable ? '等待确认模型'
                      : source ? `${providerDisplayName(allSettings, route) ?? '已连接学习服务'} · 会收到这段摘录和你的问题`
                        : `已连接 · ${taskLabels[task]}`}
                  </span>
                )}
                {!pending && !unavailable && !chat.retryOperation && (
                  <SpeechDictationButton key={draftKey} append={spoken => editText(value + spoken)} />
                )}
                {canTeach && <button type="button" className="tonal-button" aria-pressed={teaching}
                  disabled={pending || unavailable || !!chat.retryOperation}
                  onClick={() => edit(teaching ? value : teachCompanionMarker + value.slice(0, 4000 - teachCompanionMarker.length))}>
                  我来教同伴
                </button>}
                <span className="companion-shortcut">⌘ / Ctrl + Enter</span>
              </div>
              <button
                className="primary-button"
                disabled={
                  sendBlocked ||
                  (!sessionId && !excerptValid) ||
                  !value.trim() ||
                  messageTooLong ||
                  pending ||
                  unavailable ||
                  !!chat.retryOperation ||
                  chat.refreshingConflict ||
                  chat.outdatedDraft
                }
              >
                {reviewingRoute ? '确认账户并作为新请求发送' : '发送'} <Icon name="send" />
              </button>
            </div>
          </form>
        </section>
        <aside className="chat-history">
          <div className="subhead">
            <h2>最近对话</h2>
          </div>
          <ReadState resource={chats} />
          {historyList.map((c) => (
            <a href={chatPath(c.id)} key={c.id} aria-current={sessionId === c.id ? 'page' : undefined}>
              <Icon name="chat" />
              <span>{c.title}</span>
            </a>
          ))}
          {chats.data && !historyList.length && <p className="muted">开始对话后，可以从这里继续。</p>}
        </aside>
      </div>
    </>
  );
}
