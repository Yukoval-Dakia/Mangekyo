import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import '../companion.css';
import { api, sessionPath, type Session, type Settings, type StudyAttachment } from '../api';
import { useConversation } from '../conversation';
import { teachingPage, type CurrentObject } from '../current-record';
import { Icon } from '../icons';
import { chatRoute } from '../model-route';
import { formatCanvasStateSummary, TurnArtifactInteractionContext, type TurnArtifactCallbacks } from '../presentation/TurnArtifact';
import { RecoveryGuide } from '../recovery';
import { isRecord, isUlid } from '../shared/safe-values';
import {
  Banner,
  Button,
  CalmEmptyCard,
  DialogHost,
  extractSingleCurrentObject,
  formatStudyObjectCompanionContext,
  IconButton,
  isImeComposing,
  JumpToLatestButton,
  SegmentedItem,
  SegmentedList,
  StudyObjectChips,
  StudyObjectPickerTrigger,
  studyObjectKey,
  useAutoScrollFeed,
  useLiveResource,
  usePersistentDraft,
  type StudyObjectItem,
} from '../ui';
import type { ChatLink, Resource } from '../workspace';
import { EMPTY_MOUNTS, mountsByTurn, PendingThreadTurn, ThreadTurn } from './CompanionThreadParts';

const RECORD_ROUTE = /^\/materials\/records\/([0-9A-HJKMNP-TV-Z]{26})/;
const PAPER_ROUTE = /^\/papers\/([0-9A-HJKMNP-TV-Z]{26})/;
const SAVED_ROUTE = /^\/materials\/saved\/([0-9A-HJKMNP-TV-Z]{26})/;

export type DrawerFocus = { label: string; currentObject?: CurrentObject };
type FocusableRecord = { id: string; rev: number; title: string; kind?: string; category?: string; teaching?: boolean };

function isValidCurrentObject(value: unknown): value is CurrentObject {
  if (!isRecord(value) || Object.keys(value).length !== 3) return false;
  return (
    (value.kind === 'attempt' || value.kind === 'page') &&
    isUlid(value.id) &&
    typeof value.rev === 'number' &&
    Number.isSafeInteger(value.rev) &&
    value.rev > 0
  );
}

function focusFromRecord(r: FocusableRecord): DrawerFocus {
  if (Number.isSafeInteger(r.rev) && r.rev > 0) {
    if (r.category === 'attempt' || r.kind === 'attempt')
      return { label: r.title, currentObject: { kind: 'attempt', id: r.id, rev: r.rev } };
    if (teachingPage(r)) return { label: r.title, currentObject: { kind: 'page', id: r.id, rev: r.rev } };
  }
  return { label: r.title };
}

function DrawerThread({
  open,
  initial,
  settings,
  quote,
  attachment,
  onClearQuote,
  onOpenSettings,
  onReloadChats,
  onOpenFull,
  activeFocus,
}: {
  open: boolean;
  initial?: Session | undefined;
  settings: Settings | undefined;
  quote: string;
  attachment?: StudyAttachment | undefined;
  onClearQuote: () => void;
  onOpenSettings: () => void;
  onReloadChats: () => void;
  onOpenFull: (href: string) => void;
  activeFocus?: DrawerFocus | undefined;
}) {
  const chat = useConversation('companion', open, initial, false);
  const [input, setInput, clearInput] = usePersistentDraft(`draft:drawer:${initial?.id ?? chat.sessionId ?? 'new'}`);
  const [pickedItems, setPickedItems] = useState<StudyObjectItem[]>([]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const bridgeStatesRef = useRef<Record<string, Readonly<Record<string, unknown>>>>({});
  const activeRoute = settings ? chatRoute(settings, 'companion') : undefined;
  const permitted = useMemo(
    () =>
      (settings?.mcpServers ?? [])
        .filter(s => s.enabled && s.allowedTools.length)
        .map(({ id, url, allowedTools }) => ({ id, url, allowedTools })),
    [settings?.mcpServers],
  );
  const modelReady = Boolean(activeRoute);
  const turns = chat.session?.turns ?? [];
  const pending = chat.busy || chat.session?.status === 'pending';
  const sessionStatus = chat.session?.status;
  const sessionDown = sessionStatus === 'failed' || sessionStatus === 'unknown' || chat.invalidated;

  useEffect(() => {
    if (chat.sessionId && !initial) onReloadChats();
  }, [chat.sessionId, initial, onReloadChats]);
  const { showJumpToLatest, scrollToBottom, pinToBottom } = useAutoScrollFeed({
    containerRef: scrollRef,
    active: open,
    threshold: 48,
    deps: [turns.length, chat.streamingReply, pending],
  });

  const mountsByTurnId = useMemo(() => mountsByTurn(chat.session?.mounts), [chat.session?.mounts]);
  const pendingMounts =
    chat.session?.status === 'pending' && chat.session.currentTurnId
      ? (mountsByTurnId.get(chat.session.currentTurnId) ?? EMPTY_MOUNTS)
      : EMPTY_MOUNTS;

  const handlePivotAction = useCallback(
    (prompt: string) => {
      const text = prompt.trim();
      if (!text || pending) return;
      const summary = formatCanvasStateSummary(bridgeStatesRef.current);
      const nextText = summary && !text.includes('当前交互画布状态：') ? `${text}\n${summary}` : text;
      setInput(nextText);
      textareaRef.current?.focus();
    },
    [pending, setInput],
  );
  const handleBridgeStateChange = useCallback((mountId: string, patch: Readonly<Record<string, unknown>>) => {
    bridgeStatesRef.current[mountId] = { ...(bridgeStatesRef.current[mountId] ?? {}), ...patch };
  }, []);
  const turnArtifactCallbacks = useMemo<TurnArtifactCallbacks>(
    () => ({ onPivotAction: handlePivotAction, onBridgeStateChange: handleBridgeStateChange }),
    [handlePivotAction, handleBridgeStateChange],
  );

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (!modelReady || pending) return;
    const baseComposed = [quote, formatStudyObjectCompanionContext(pickedItems, input)].filter(Boolean).join('\n\n');
    if (!(attachment ? input.trim() : baseComposed)) return;
    const summary = !attachment && chat.sessionId ? formatCanvasStateSummary(bridgeStatesRef.current) : '';
    const composed =
      summary && !baseComposed.includes('当前交互画布状态：') && baseComposed.length + 1 + summary.length <= 4000
        ? `${baseComposed}\n${summary}`
        : baseComposed;
    pinToBottom();
    const obj = activeFocus?.currentObject ?? extractSingleCurrentObject(pickedItems);
    const ok = attachment
      ? await chat.start(input.trim(), attachment, undefined, activeRoute)
      : chat.sessionId
        ? await chat.send(permitted, activeRoute, obj, true, composed)
        : await chat.start(composed, undefined, permitted, activeRoute, obj, true);
    if (ok) {
      bridgeStatesRef.current = {};
      clearInput();
      setPickedItems([]);
      if (quote || attachment) onClearQuote();
    }
  }

  return (
    <>
      <div ref={scrollRef} className="companion-sheet-scroll">
        {!modelReady && (
          <CalmEmptyCard
            compact
            title="尚未配置可用模型"
            description="不连模型也能先翻看已有教材、错题与历史对话，配置好模型后即可实时提问。"
            action={
              <Button variant="tonal" size="sm" onClick={onOpenSettings}>
                前往学习设置
              </Button>
            }
            offlineAction={
              <Button variant="text" size="sm" onClick={() => onOpenFull('/materials')}>
                先看材料库
              </Button>
            }
          />
        )}
        {turns.length > 0 || pending ? (
          <TurnArtifactInteractionContext.Provider value={turnArtifactCallbacks}>
            <ol className="drawer-thread">
              {turns.map((turn, i) => (
                <ThreadTurn
                  variant="drawer"
                  key={turn.turnId ?? i}
                  turn={turn}
                  sessionId={chat.sessionId ?? undefined}
                  mounts={turn.turnId ? (mountsByTurnId.get(turn.turnId) ?? EMPTY_MOUNTS) : EMPTY_MOUNTS}
                  applySnapshot={chat.applySnapshot}
                  onNavigate={onOpenFull}
                  reload={chat.reload}
                />
              ))}
              {pending && (
                <PendingThreadTurn
                  variant="drawer"
                  chat={chat}
                  progress={chat.reconnecting ? '正在重连…' : chat.progressLabel || '同伴正在处理…'}
                  pendingMounts={pendingMounts}
                  onNavigate={onOpenFull}
                />
              )}
            </ol>
          </TurnArtifactInteractionContext.Provider>
        ) : modelReady ? (
          <CalmEmptyCard compact title="随时问同伴" description="直接写下卡住的一步，或点上方「引用」带上当前页面内容。" />
        ) : null}
        {!pending && sessionDown && (
          <RecoveryGuide
            status={sessionStatus === 'unknown' ? 'unknown' : 'failed'}
            detail={chat.session?.error}
            onResend={() => chat.retry()}
            onOpenPrivacy={() => onOpenFull('/me?section=privacy')}
          />
        )}
        {chat.accountConflict && <Banner tone="amber">模型接收方已变更。请核对当前模型后再发送。</Banner>}
        {chat.problem && (
          <Banner
            tone="danger"
            action={
              <Button variant="text" size="sm" onClick={chat.retry}>
                重试
              </Button>
            }
          >
            {chat.problem.message}
          </Banner>
        )}
        <JumpToLatestButton visible={showJumpToLatest} onClick={() => scrollToBottom(true)} />
      </div>
      <footer className="m3-sheet-footer">
        <form className="companion-drawer-composer" onSubmit={e => void handleSubmit(e)}>
          {(quote || attachment) && (
            <div className="companion-quote-chip">
              <span>
                {attachment?.selection?.once ? '仅本轮 · ' : ''}
                {attachment?.text ?? quote}
                {attachment && activeRoute && (
                  <small>
                    {' '}
                    · 接收方 {URL.canParse(activeRoute.baseUrl) ? new URL(activeRoute.baseUrl).host : activeRoute.providerId} /{' '}
                    {activeRoute.model}
                  </small>
                )}
              </span>
              <IconButton label="移除引用" size="sm" onClick={onClearQuote}>
                <Icon name="close" />
              </IconButton>
            </div>
          )}
          {pickedItems.length > 0 && (
            <StudyObjectChips
              items={pickedItems}
              disabled={!modelReady || pending}
              onRemove={item => setPickedItems(prev => prev.filter(p => studyObjectKey(p) !== studyObjectKey(item)))}
            />
          )}
          <textarea
            ref={textareaRef}
            rows={2}
            value={input}
            onChange={e => setInput(e.target.value)}
            disabled={!modelReady || pending}
            onKeyDown={e => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !isImeComposing(e)) e.currentTarget.form?.requestSubmit();
            }}
            placeholder={
              modelReady ? (pickedItems.length ? '补充一句想问的，或直接发送…' : '写下卡住的那一步…') : '配置模型后即可直接在这里提问'
            }
          />
          <div className="companion-drawer-actions">
            {!attachment && (
              <StudyObjectPickerTrigger
                selected={pickedItems}
                onChange={setPickedItems}
                label="选学习项"
                title="选择要带入对话的学习项"
                confirmLabel="带入对话"
                disabled={!modelReady || pending}
              />
            )}
            <span className="drawer-hint companion-kbd-hint">⌘ / Ctrl + Enter 发送</span>
            {pending && chat.sessionId ? (
              <Button type="button" variant="danger" size="sm" disabled={chat.cancelling} onClick={() => void chat.cancel()}>
                {chat.cancelling ? '正在停止…' : '停止生成'}
              </Button>
            ) : (
              <Button
                type="submit"
                variant="filled"
                size="sm"
                trailingIcon={<Icon name="send" />}
                disabled={!modelReady || pending || (!input.trim() && !pickedItems.length && (!quote || Boolean(attachment)))}
              >
                发送
              </Button>
            )}
          </div>
        </form>
      </footer>
    </>
  );
}

export function CompanionDrawer({
  open,
  route,
  pageLabel,
  settings,
  chats,
  onClose,
  onOpenCompanion,
  onOpenSettings,
  pendingCitation,
}: {
  open: boolean;
  route: string;
  pageLabel: string;
  settings: Settings | undefined;
  chats: Resource<ChatLink[]>;
  onClose: () => void;
  onOpenCompanion: (href: string) => void;
  onOpenSettings: () => void;
  pendingCitation?:
    | {
        title: string;
        text: string;
        attachment?: StudyAttachment;
        topic?: string;
        seq: number;
        currentObject?: CurrentObject | undefined;
        focusLabel?: string | undefined;
      }
    | undefined;
}) {
  const [quote, setQuote] = useState('');
  const [attachment, setAttachment] = useState<StudyAttachment>();
  const [selectionSeq, setSelectionSeq] = useState(0);
  const [contextTitle, setContextTitle] = useState(pageLabel);
  const [activeSession, setActiveSession] = useState<Session | undefined>(undefined);
  const [showHistory, setShowHistory] = useState(false);
  const [loadingSession, setLoadingSession] = useState(false);
  const [sessionError, setSessionError] = useState('');
  const lastCitationSeq = useRef(0);
  const [citationFocus, setCitationFocus] = useState<DrawerFocus | null>(null);
  const [dismissedFocusKey, setDismissedFocusKey] = useState('');

  useEffect(() => {
    if (open)
      setContextTitle(document.querySelector<HTMLHeadingElement>('#main-content h1, #main-content h2')?.textContent?.trim() || pageLabel);
  }, [open, route, pageLabel]);

  useEffect(() => {
    if (!pendingCitation || pendingCitation.seq === lastCitationSeq.current) return;
    lastCitationSeq.current = pendingCitation.seq;
    setAttachment(pendingCitation.attachment);
    setDismissedFocusKey('');
    setShowHistory(false);
    if (pendingCitation.attachment) {
      setActiveSession(undefined);
      setSelectionSeq(pendingCitation.seq);
      setCitationFocus({ label: pendingCitation.title });
      setQuote('');
      return;
    }
    const topic = pendingCitation.topic?.trim();
    const excerpt = pendingCitation.text.trim() || pendingCitation.title.trim();
    const obj = isValidCurrentObject(pendingCitation.currentObject) ? pendingCitation.currentObject : null;
    const label = pendingCitation.focusLabel?.trim() || pendingCitation.title.trim();
    setCitationFocus(obj || label ? { label: label || '这条学习记录', ...(obj ? { currentObject: obj } : {}) } : null);
    setQuote(`【引用学习项：${pendingCitation.title.trim()}】${topic ? `\n主题：${topic}` : ''}\n${excerpt.slice(0, 800)}`);
  }, [pendingCitation]);

  const routeRecordId = RECORD_ROUTE.exec(route)?.[1];
  const recordRes = useLiveResource<FocusableRecord>({
    path: routeRecordId ? `/workspace/access/records/${encodeURIComponent(routeRecordId)}` : null,
    enabled: open && Boolean(routeRecordId),
  });
  const routeFocus = useMemo<DrawerFocus | null>(() => {
    if (routeRecordId)
      return recordRes.data && recordRes.data.id === routeRecordId && Number.isSafeInteger(recordRes.data.rev)
        ? focusFromRecord(recordRes.data)
        : null;
    const label = PAPER_ROUTE.test(route) ? '答题书桌' : SAVED_ROUTE.test(route) ? '这份已保存材料' : null;
    return label ? { label } : null;
  }, [routeRecordId, recordRes.data, route]);

  const activeFocus = citationFocus ?? routeFocus;
  const activeFocusKey = activeFocus?.currentObject
    ? `obj:${activeFocus.currentObject.kind}:${activeFocus.currentObject.id}:${activeFocus.currentObject.rev}`
    : activeFocus
      ? `label:${routeRecordId ?? route}:${activeFocus.label}`
      : '';
  const shownFocus = activeFocus && activeFocusKey !== dismissedFocusKey ? activeFocus : null;
  useEffect(() => {
    setDismissedFocusKey('');
  }, [route]);

  async function openHistory(chatId: string) {
    setLoadingSession(true);
    setSessionError('');
    try {
      const loaded = await api<Session>(sessionPath(chatId));
      if (loaded.caseId === 'companion' || loaded.caseId === 'riding') {
        setAttachment(undefined);
        setActiveSession(loaded);
        setShowHistory(false);
      } else {
        onOpenCompanion(`/classroom?session=${encodeURIComponent(chatId)}`);
      }
    } catch {
      setSessionError('暂时无法读取这段历史对话。');
    } finally {
      setLoadingSession(false);
    }
  }

  const recentChats = useMemo(
    () => (chats.data ?? []).filter(i => i.caseId === 'companion' || i.caseId === 'riding').slice(0, 6),
    [chats.data],
  );
  const focusLabelText = shownFocus ? shownFocus.label : contextTitle;
  const fullHref = activeSession ? `/companion?session=${encodeURIComponent(activeSession.id)}` : '/companion';

  return (
    <DialogHost
      open={open}
      variant="side"
      dockable
      onClose={onClose}
      showScrim={false}
      className="companion-sheet"
      title="学习同伴"
      ariaLabel="学习同伴"
      headerActions={
        <>
          {recentChats.length > 0 && (
            <Button variant="text" size="sm" onClick={() => setShowHistory(v => !v)}>
              {showHistory ? '返回对话' : '历史'}
            </Button>
          )}
          {activeSession && !showHistory && (
            <Button variant="text" size="sm" onClick={() => setActiveSession(undefined)}>
              新对话
            </Button>
          )}
          <Button variant="text" size="sm" onClick={() => onOpenCompanion(fullHref)}>
            完整页
          </Button>
        </>
      }
      stickySubbar={
        <div className="companion-focus-bar">
          <span
            className={shownFocus?.currentObject ? 'drawer-focus-dot drawer-focus-dot--bound' : 'drawer-focus-dot'}
            aria-hidden="true"
          />
          <span className="companion-focus-bar-label" title={focusLabelText}>
            {shownFocus ? `聚焦：${focusLabelText}` : `当前：${focusLabelText}`}
          </span>
          {!SAVED_ROUTE.test(route) && !RECORD_ROUTE.test(route) && !attachment && (
            <Button
              variant="tonal"
              size="sm"
              onClick={() => {
                const selection = window.getSelection();
                if (selection?.anchorNode?.parentElement?.closest('[data-ask-scope][data-source-id]')) return;
                setQuote(`【引用当前页面：${pageLabel}】\n${(selection?.toString().trim() || contextTitle || pageLabel).slice(0, 800)}`);
                setShowHistory(false);
              }}
            >
              引用
            </Button>
          )}
          {shownFocus && (
            <IconButton label="取消聚焦" size="sm" onClick={() => setDismissedFocusKey(activeFocusKey)}>
              <Icon name="close" />
            </IconButton>
          )}
        </div>
      }
    >
      {showHistory ? (
        <div className="companion-sheet-scroll">
          {loadingSession && (
            <p className="drawer-hint" role="status">
              正在读取历史对话…
            </p>
          )}
          {sessionError && <Banner tone="danger">{sessionError}</Banner>}
          {chats.error && <Banner tone="amber">暂时无法读取最近对话。</Banner>}
          {recentChats.length > 0 ? (
            <SegmentedList ariaLabel="最近对话">
              {recentChats.map(item => (
                <SegmentedItem key={item.id}>
                  <button type="button" className="companion-history-btn" onClick={() => void openHistory(item.id)}>
                    <span>{item.title}</span>
                    <Icon name="chevron" />
                  </button>
                </SegmentedItem>
              ))}
            </SegmentedList>
          ) : !chats.error ? (
            <CalmEmptyCard compact title="还没有历史对话" description="开始提问后，最近的对话会保存在这里。" />
          ) : null}
        </div>
      ) : (
        <DrawerThread
          key={activeSession?.id ?? `new:${selectionSeq}`}
          open={open}
          initial={activeSession}
          settings={settings}
          quote={quote}
          attachment={attachment}
          onClearQuote={() => {
            setQuote('');
            setAttachment(undefined);
          }}
          onOpenSettings={onOpenSettings}
          onReloadChats={chats.reload}
          onOpenFull={onOpenCompanion}
          activeFocus={shownFocus ?? undefined}
        />
      )}
    </DialogHost>
  );
}
