import { memo, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import "../companion.css";
import { api, isCarePauseTurn, sessionPath, type Session, type Settings, type Turn } from "../api";
import { teachingPage, type CurrentObject } from "../current-record";
import { useConversation } from "../conversation";
import { Icon } from "../icons";
import { Message } from "../message";
import { chatRoute } from "../model-route";
import type { ChatLink, Resource } from "../workspace";
import { RecoveryGuide } from "../recovery";
import { TurnArtifacts, type ApplySnapshot } from "../presentation/TurnArtifact";
import type { ArtifactSnapshotV1 } from "../presentation/session-artifacts";
import { Banner, Button, EmptyState, IconButton, isImeComposing, JumpToLatestButton, SegmentedItem, SegmentedList, SideSheet, useAutoScrollFeed, usePersistentDraft } from "../ui";
import { AgentThinkingSteps, TurnFootnote } from "./AgentThinkingSteps";
import { CarePauseNotice } from "./CarePauseNotice";
import { CompanionWriteReceipt, TurnConsentControl } from "./turn-receipts";
import { RelationReceipt } from "../relation-receipt";
import { PageWriteReceipt } from "../textbook/PageWriteReceipt";
import { StudyCards } from "../study-tools";

const ULID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const RECORD_ROUTE = /^\/materials\/records\/([0-9A-HJKMNP-TV-Z]{26})/;
const PAPER_ROUTE = /^\/papers\/([0-9A-HJKMNP-TV-Z]{26})/;
const SAVED_ROUTE = /^\/materials\/saved\/([0-9A-HJKMNP-TV-Z]{26})/;
const EMPTY_MOUNTS: readonly ArtifactSnapshotV1[] = [];

export type DrawerFocus = { label: string; currentObject?: CurrentObject };
type FocusableRecord = { id: string; rev: number; title: string; kind?: string; category?: string; teaching?: boolean };

function isValidCurrentObject(value: unknown): value is CurrentObject {
  if (!value || typeof value !== "object" || Object.keys(value).length !== 3) return false;
  const c = value as { kind?: unknown; id?: unknown; rev?: unknown };
  return (c.kind === "attempt" || c.kind === "page") && typeof c.id === "string" && ULID_PATTERN.test(c.id) && typeof c.rev === "number" && Number.isSafeInteger(c.rev) && c.rev > 0;
}

function focusFromRecord(record: FocusableRecord): DrawerFocus {
  if (Number.isSafeInteger(record.rev) && record.rev > 0) {
    if (record.category === "attempt" || record.kind === "attempt") return { label: record.title, currentObject: { kind: "attempt", id: record.id, rev: record.rev } };
    if (teachingPage(record)) return { label: record.title, currentObject: { kind: "page", id: record.id, rev: record.rev } };
  }
  return { label: record.title };
}

const DrawerTurnItem = memo(function DrawerTurnItem({
  turn, sessionId, mounts, applySnapshot, onNavigate, reload,
}: {
  turn: Turn;
  sessionId?: string | undefined;
  mounts: readonly ArtifactSnapshotV1[];
  applySnapshot: ApplySnapshot;
  onNavigate: (href: string) => void;
  reload: () => void;
}) {
  const carePause = isCarePauseTurn(turn);
  return (
    <li className="drawer-turn">
      {turn.answer && <div className="companion-drawer-user">{turn.answer}</div>}
      <article className="companion-drawer-reply">
        <Message text={turn.message} onNavigate={onNavigate} />
        {carePause && <CarePauseNotice />}
        {mounts.length > 0 && <TurnArtifacts mounts={[...mounts]} apply={applySnapshot} live={false} />}
        {!!turn.writes?.length && (
          <ul className="read-list" aria-label="学习记录回执">
            {turn.writes.map(item =>
              item.relation ? (
                <RelationReceipt
                  key={'relation:' + (item.relation.status === 'proposed' ? item.relation.proposalId : `${item.id}:${item.rev}`)}
                  id={item.id}
                  rev={item.rev}
                  relation={item.relation}
                />
              ) : item.page ? (
                <PageWriteReceipt
                  key={item.page.status === 'proposed' ? item.page.proposalId : `${item.id}:${item.rev}`}
                  id={item.id}
                  rev={item.rev}
                  title={item.title}
                  page={item.page}
                />
              ) : (
                <CompanionWriteReceipt key={`${item.id}:${item.rev}`} item={item} />
              ),
            )}
          </ul>
        )}
        {turn.recall && sessionId && <StudyCards kit={turn.recall} sessionId={sessionId} />}
        {!carePause && (
          <TurnFootnote
            turn={turn}
            onNavigate={onNavigate}
            extra={turn.turnId && turn.backgroundUnderstanding
              ? <TurnConsentControl turnId={turn.turnId} grant={turn.backgroundUnderstanding} reload={reload} />
              : undefined}
          />
        )}
      </article>
    </li>
  );
});

function DrawerThread({
  open, initial, settings, quote, onClearQuote, onOpenSettings, onReloadChats, onOpenFull, activeFocus,
}: {
  open: boolean;
  initial?: Session | undefined;
  settings: Settings | undefined;
  quote: string;
  onClearQuote: () => void;
  onOpenSettings: () => void;
  onReloadChats: () => void;
  onOpenFull: (href: string) => void;
  activeFocus?: DrawerFocus | undefined;
}) {
  const chat = useConversation("companion", open, initial, false);
  const draftKey = `draft:drawer:${initial?.id ?? chat.sessionId ?? "new"}`;
  const [input, setInput, clearInput] = usePersistentDraft(draftKey);
  const scrollRef = useRef<HTMLDivElement>(null);
  const activeRoute = settings ? chatRoute(settings, "companion") : undefined;
  const permitted = useMemo(
    () => (settings?.mcpServers ?? []).filter(s => s.enabled && s.allowedTools.length).map(({ id, url, allowedTools }) => ({ id, url, allowedTools })),
    [settings?.mcpServers],
  );
  const modelReady = Boolean(activeRoute);
  const turns = chat.session?.turns ?? [];
  const pending = chat.busy || chat.session?.status === "pending";
  const sessionStatus = chat.session?.status;
  const sessionDown = sessionStatus === "failed" || sessionStatus === "unknown" || chat.invalidated;

  useEffect(() => {
    if (chat.sessionId && !initial) onReloadChats();
  }, [chat.sessionId, initial, onReloadChats]);

  const { showJumpToLatest, scrollToBottom, pinToBottom } = useAutoScrollFeed({
    containerRef: scrollRef,
    active: open,
    threshold: 48,
    deps: [turns.length, chat.streamingReply, pending],
  });

  const mountsByTurnId = useMemo(() => {
    const map = new Map<string, ArtifactSnapshotV1[]>();
    for (const m of chat.session?.mounts ?? []) {
      const list = map.get(m.turnId);
      if (list) list.push(m);
      else map.set(m.turnId, [m]);
    }
    return map;
  }, [chat.session?.mounts]);

  const pendingMounts = chat.session?.status === "pending" && chat.session.currentTurnId ? mountsByTurnId.get(chat.session.currentTurnId) ?? EMPTY_MOUNTS : EMPTY_MOUNTS;

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (!modelReady || pending) return;
    const composed = [quote, input.trim()].filter(Boolean).join("\n\n");
    if (!composed) return;
    pinToBottom();
    const obj = activeFocus?.currentObject;
    const ok = chat.sessionId
      ? await chat.send(permitted, activeRoute, obj, true, composed)
      : await chat.start(composed, undefined, permitted, activeRoute, obj, true);
    if (ok) {
      clearInput();
      if (quote) onClearQuote();
    }
  }

  return (
    <>
      <div
        ref={scrollRef}
        className="companion-sheet-scroll"
      >
        {!modelReady && (
          <Banner tone="info" action={<Button variant="tonal" size="sm" onClick={onOpenSettings}>前往学习设置</Button>}>
            尚未配置可用模型，学习同伴暂时无法生成回复。你可以先配置模型，或查看已有对话。
          </Banner>
        )}
        {turns.length > 0 || pending ? (
          <ol className="drawer-thread">
            {turns.map((turn, i) => (
              <DrawerTurnItem
                key={turn.turnId ?? i}
                turn={turn}
                sessionId={chat.sessionId ?? undefined}
                mounts={turn.turnId ? mountsByTurnId.get(turn.turnId) ?? EMPTY_MOUNTS : EMPTY_MOUNTS}
                applySnapshot={chat.applySnapshot}
                onNavigate={onOpenFull}
                reload={chat.reload}
              />
            ))}
            {pending && (
              <li className="drawer-turn" key={chat.session?.status === "pending" ? chat.session.currentTurnId : "sending"}>
                {(chat.sendingAnswer || chat.session?.pendingAnswer) && (
                  <div className="companion-drawer-user">{chat.sendingAnswer || chat.session?.pendingAnswer}</div>
                )}
                <article className="companion-drawer-reply">
                  <AgentThinkingSteps chat={chat} progress={chat.reconnecting ? "正在重连…" : chat.progressLabel || "同伴正在处理…"} />
                  {chat.streamingReply && <Message text={chat.streamingReply} streaming onNavigate={onOpenFull} />}
                  {pendingMounts.length > 0 && <TurnArtifacts mounts={[...pendingMounts]} apply={chat.applySnapshot} live />}
                </article>
              </li>
            )}
          </ol>
        ) : modelReady ? (
          <EmptyState compact title="随时问同伴" description="直接写下卡住的一步，或点上方「引用」带上当前页面内容。" />
        ) : null}

        {!pending && sessionDown && (
          <RecoveryGuide status={sessionStatus === "unknown" ? "unknown" : "failed"} detail={chat.session?.error} onResend={() => chat.retry()} onOpenPrivacy={() => onOpenFull("/me?section=privacy")} />
        )}
        {chat.problem && (
          <Banner tone="danger" action={<Button variant="text" size="sm" onClick={chat.retry}>重试</Button>}>{chat.problem.message}</Banner>
        )}
        <JumpToLatestButton visible={showJumpToLatest} onClick={() => scrollToBottom(true)} />
      </div>

      <footer className="m3-sheet-footer">
        <form className="companion-drawer-composer" onSubmit={e => void handleSubmit(e)}>
          {quote && (
            <div className="companion-quote-chip">
              <span>{quote}</span>
              <IconButton label="移除引用" size="sm" onClick={onClearQuote}><Icon name="close" /></IconButton>
            </div>
          )}
          <textarea
            rows={2}
            value={input}
            onChange={e => setInput(e.target.value)}
            onKeyDown={e => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !isImeComposing(e)) e.currentTarget.form?.requestSubmit(); }}
            placeholder={modelReady ? "写下卡住的那一步…" : "配置模型后即可直接在这里提问"}
            disabled={!modelReady || pending}
          />
          <div className="companion-drawer-actions">
            <span className="drawer-hint companion-kbd-hint">⌘ / Ctrl + Enter 发送</span>
            {pending && chat.sessionId ? (
              <Button type="button" variant="danger" size="sm" disabled={chat.cancelling} onClick={() => void chat.cancel()}>
                {chat.cancelling ? "正在停止…" : "停止生成"}
              </Button>
            ) : (
              <Button type="submit" variant="filled" size="sm" trailingIcon={<Icon name="send" />} disabled={!modelReady || pending || (!input.trim() && !quote)}>发送</Button>
            )}
          </div>
        </form>
      </footer>
    </>
  );
}

export function CompanionDrawer({
  open, route, pageLabel, settings, chats, onClose, onOpenCompanion, onOpenSettings, pendingCitation,
}: {
  open: boolean;
  route: string;
  pageLabel: string;
  settings: Settings | undefined;
  chats: Resource<ChatLink[]>;
  onClose: () => void;
  onOpenCompanion: (href: string) => void;
  onOpenSettings: () => void;
  pendingCitation?: { title: string; text: string; topic?: string; seq: number; currentObject?: CurrentObject | undefined; focusLabel?: string | undefined } | undefined;
}) {
  const [quote, setQuote] = useState("");
  const [contextTitle, setContextTitle] = useState(pageLabel);
  const [selectedText, setSelectedText] = useState("");
  const [activeSession, setActiveSession] = useState<Session | undefined>(undefined);
  const [showHistory, setShowHistory] = useState(false);
  const [loadingSession, setLoadingSession] = useState(false);
  const [sessionError, setSessionError] = useState("");
  const lastCitationSeq = useRef(0);
  const [citationFocus, setCitationFocus] = useState<DrawerFocus | null>(null);
  const [routeRecordFocus, setRouteRecordFocus] = useState<{ key: string; focus: DrawerFocus } | null>(null);
  const [dismissedFocusKey, setDismissedFocusKey] = useState("");

  useEffect(() => {
    if (!open) return;
    const heading = document.querySelector<HTMLHeadingElement>("#main-content h1, #main-content h2")?.textContent?.trim();
    setContextTitle(heading || pageLabel);
    setSelectedText(window.getSelection()?.toString().trim() ?? "");
  }, [open, route, pageLabel]);

  useEffect(() => {
    if (!pendingCitation || pendingCitation.seq === lastCitationSeq.current) return;
    lastCitationSeq.current = pendingCitation.seq;
    const topic = pendingCitation.topic?.trim();
    const excerpt = pendingCitation.text.trim() || pendingCitation.title.trim();
    const obj = isValidCurrentObject(pendingCitation.currentObject) ? pendingCitation.currentObject : null;
    const label = pendingCitation.focusLabel?.trim() || pendingCitation.title.trim();
    setCitationFocus(obj || label ? { label: label || "这条学习记录", ...(obj ? { currentObject: obj } : {}) } : null);
    setDismissedFocusKey("");
    setShowHistory(false);
    setQuote(`【引用学习项：${pendingCitation.title.trim()}】` + (topic ? `\n主题：${topic}` : "") + `\n${excerpt.slice(0, 800)}`);
  }, [pendingCitation]);

  const routeRecordId = RECORD_ROUTE.exec(route)?.[1];
  const isPaperRoute = PAPER_ROUTE.test(route);
  const isSavedRoute = SAVED_ROUTE.test(route);

  useEffect(() => {
    if (!open || !routeRecordId) return;
    const controller = new AbortController();
    api<FocusableRecord>(`/workspace/access/records/${encodeURIComponent(routeRecordId)}`, { signal: controller.signal })
      .then(record => {
        if (!controller.signal.aborted && record && typeof record.id === "string" && Number.isSafeInteger(record.rev)) {
          setRouteRecordFocus({ key: `${record.id}:${record.rev}`, focus: focusFromRecord(record) });
        }
      })
      .catch(() => {});
    return () => controller.abort();
  }, [open, routeRecordId]);

  const routeFocus = useMemo<DrawerFocus | null>(() => {
    if (routeRecordId) return routeRecordFocus?.key.startsWith(`${routeRecordId}:`) ? routeRecordFocus.focus : null;
    const label = isPaperRoute ? "答题书桌" : isSavedRoute ? "这份已保存材料" : null;
    return label ? { label } : null;
  }, [routeRecordId, routeRecordFocus, isPaperRoute, isSavedRoute]);

  const activeFocus = citationFocus ?? routeFocus;
  const activeFocusKey = activeFocus?.currentObject
    ? `obj:${activeFocus.currentObject.kind}:${activeFocus.currentObject.id}:${activeFocus.currentObject.rev}`
    : activeFocus ? `label:${routeRecordId ?? route}:${activeFocus.label}` : "";
  const shownFocus = activeFocus && activeFocusKey !== dismissedFocusKey ? activeFocus : null;

  useEffect(() => { setDismissedFocusKey(""); }, [route]);

  function citeCurrent() {
    setQuote(`【引用当前页面：${pageLabel}】\n${(selectedText || contextTitle || pageLabel).slice(0, 800)}`);
    setShowHistory(false);
  }

  async function openHistory(chatId: string) {
    setLoadingSession(true);
    setSessionError("");
    try {
      const loaded = await api<Session>(sessionPath(chatId));
      if (loaded.caseId === "companion" || loaded.caseId === "riding") {
        setActiveSession(loaded);
        setShowHistory(false);
      } else {
        onOpenCompanion(`/classroom?session=${encodeURIComponent(chatId)}`);
      }
    } catch {
      setSessionError("暂时无法读取这段历史对话。");
    } finally {
      setLoadingSession(false);
    }
  }

  const recentChats = useMemo(() => (chats.data ?? []).filter(i => i.caseId === "companion" || i.caseId === "riding").slice(0, 6), [chats.data]);
  const focusLabelText = shownFocus ? shownFocus.label : contextTitle;
  const fullHref = activeSession ? `/companion?session=${encodeURIComponent(activeSession.id)}` : "/companion";

  return (
    <SideSheet
      open={open}
      onClose={onClose}
      showScrim={false}
      className="companion-sheet"
      title="学习同伴"
      ariaLabel="学习同伴"
      headerActions={
        <>
          {recentChats.length > 0 && <Button variant="text" size="sm" onClick={() => setShowHistory(v => !v)}>{showHistory ? "返回对话" : "历史"}</Button>}
          {activeSession && !showHistory && <Button variant="text" size="sm" onClick={() => setActiveSession(undefined)}>新对话</Button>}
          <Button variant="text" size="sm" onClick={() => onOpenCompanion(fullHref)}>完整页</Button>
        </>
      }
      stickySubbar={
        <div className="companion-focus-bar">
          <span className={shownFocus?.currentObject ? "drawer-focus-dot drawer-focus-dot--bound" : "drawer-focus-dot"} aria-hidden="true" />
          <span className="companion-focus-bar-label" title={focusLabelText}>{shownFocus ? `聚焦：${focusLabelText}` : `当前：${focusLabelText}`}</span>
          <Button variant="tonal" size="sm" onClick={citeCurrent}>引用</Button>
          {shownFocus && <IconButton label="取消聚焦" size="sm" onClick={() => setDismissedFocusKey(activeFocusKey)}><Icon name="close" /></IconButton>}
        </div>
      }
    >
      {showHistory ? (
        <div className="companion-sheet-scroll">
          {loadingSession && <p className="drawer-hint" role="status">正在读取历史对话…</p>}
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
            <EmptyState compact title="还没有历史对话" description="开始提问后，最近的对话会保存在这里。" />
          ) : null}
        </div>
      ) : (
        <DrawerThread
          key={activeSession?.id ?? "new"}
          open={open}
          initial={activeSession}
          settings={settings}
          quote={quote}
          onClearQuote={() => setQuote("")}
          onOpenSettings={onOpenSettings}
          onReloadChats={chats.reload}
          onOpenFull={onOpenCompanion}
          activeFocus={shownFocus ?? undefined}
        />
      )}
    </SideSheet>
  );
}
