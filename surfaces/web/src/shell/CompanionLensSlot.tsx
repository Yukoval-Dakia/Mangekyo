import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  api, AUTH_REQUIRED_EVENT, AUTH_RESTORED_EVENT, sessionPath, type Session, type Settings, type StudyAttachment,
} from '../api';
import { teachingPage, type CurrentObject } from '../current-record';
import { subscribeDeletionWatermark } from '../deletion-watermark';
import { Icon } from '../icons';
import { isRecord, isUlid } from '../shared/safe-values';
import { Banner, CalmEmptyCard, IconButton, SegmentedItem, SegmentedList, useLiveResource } from '../ui';
import type { ChatLink, Resource } from '../workspace';
import type { CompanionCitationPayload, CompanionSelectionPayload } from './AppShell';
import type { OpenExploration } from './curiosity-handoff';
import { resolveCopilotRouteContext } from './copilot-context';
import { CompanionCorePane, type DrawerFocus, type PaneSnapshot } from './CompanionCorePane';
import { encodeStructuredQuote } from './CompanionThreadParts';
import {
  ensureSessionHintTarget, PAPER_ROUTE, readPaperHintTarget, type PaperHintRef,
} from './companion-paper-hints';
import { SmBtn } from './DeskLensParts';
import {
  classroomRoomIdentity, clearPendingCompanionBacktrace, clearPendingCompanionDraft, clearPendingScratchAsk,
  consumeDirectPendingCompanionDraft, consumePendingCompanionBacktrace, consumePendingCompanionDraft,
  consumePendingScratchAsk, OPEN_DESK_LENS_EVENT, type BacktraceLensPayload, type OpenDeskLensDetail,
  type PendingCompanionDraft, type ScratchAskPayload,
} from './desk-lens-events';

const RECORD_ROUTE = /^\/materials\/records\/([0-9A-HJKMNP-TV-Z]{26})/;
const SAVED_ROUTE = /^\/materials\/saved\/([0-9A-HJKMNP-TV-Z]{26})/;
type FocusableRecord = { id: string; rev: number; title: string; kind?: string; category?: string; teaching?: boolean };
const isCompanionCase = (id: string) => id === 'companion';

const isValidCurrentObject = (v: unknown): v is CurrentObject => isRecord(v) && Object.keys(v).length === 3
  && (v.kind === 'attempt' || v.kind === 'page') && isUlid(v.id) && typeof v.rev === 'number' && Number.isSafeInteger(v.rev) && v.rev > 0;
const focusFromRecord = (r: FocusableRecord): DrawerFocus => {
  const kind = r.category === 'attempt' || r.kind === 'attempt' ? 'attempt' : teachingPage(r) ? 'page' : null;
  return kind && Number.isSafeInteger(r.rev) && r.rev > 0 ? { label: r.title,
    currentObject: { kind, id: r.id, rev: r.rev } } : { label: r.title };
};

export interface CompanionLensSlotProps {
  open: boolean;
  route: string;
  pageLabel: string;
  settings: Settings | undefined;
  chats: Resource<ChatLink[]>;
  onOpenCompanion: (href: string) => void;
  onOpenExploration?: OpenExploration;
  onOpenSettings: () => void;
  pendingCitation?: (CompanionCitationPayload & { seq: number }) | undefined;
  pendingSelection?: CompanionSelectionPayload | undefined;
  focusComposerSeq?: number | undefined;
}

function formatBacktraceCompanionQuote(incoming: BacktraceLensPayload): string {
  if (incoming.curiosity) return incoming.prompt?.trim() ?? '';
  if (incoming.motif) return `【${incoming.title}】\n${incoming.prompt}`;
  const parts = [
    incoming.mistakeSummary?.trim(),
    incoming.prompt?.trim(),
    incoming.anchorText?.trim() ? `锚点片段：${incoming.anchorText.trim()}` : '',
    incoming.summary?.trim(),
  ].filter(Boolean);
  return `【${incoming.title.trim()}】${parts.length ? `\n${parts.join('\n')}` : ''}`.slice(0, 1200);
}

export function CompanionLensSlot({ open, route, pageLabel, settings, chats, onOpenCompanion, onOpenExploration,
  onOpenSettings, pendingCitation, pendingSelection, focusComposerSeq }: CompanionLensSlotProps) {
  const [cite, setCite] = useState<{
    curiosity?: boolean | undefined;
    motif?: BacktraceLensPayload['motif'];
    quote: string;
    source?: 'explicit' | 'selection' | undefined;
    attachment?: StudyAttachment | undefined;
    seq: number;
    hintItem?: PaperHintRef | undefined;
    suggestedDraft?: { readonly text: string; readonly seq: number; readonly force?: boolean | undefined } | undefined;
  }>({ quote: '', seq: 0 });
  const draftSeqRef = useRef(0);
  const classroomRoom = classroomRoomIdentity(route);
  const classroomRoomRef = useRef(classroomRoom);
  classroomRoomRef.current = classroomRoom;
  const [scratchAsk, setScratchAsk] = useState<ScratchAskPayload | null>(() => {
    if (classroomRoom) {
      clearPendingScratchAsk();
      return null;
    }
    return consumePendingScratchAsk();
  });
  const scratchAskRef = useRef(scratchAsk);
  scratchAskRef.current = scratchAsk;
  const [contextTitle, setContextTitle] = useState(pageLabel);
  const [activeSession, setActiveSession] = useState<Session | undefined>(undefined);
  const [historyUi, setHistoryUi] = useState({ show: false, loading: false, error: '' });
  const lastCitationSeq = useRef(0);
  const lastSelectionSeq = useRef(0);
  const [citationFocus, setCitationFocus] = useState<DrawerFocus | null>(null);
  const [dismissedFocusKey, setDismissedFocusKey] = useState('');
  const [dismissedContextRoute, setDismissedContextRoute] = useState('');
  const patchHistory = (p: Partial<typeof historyUi>) => setHistoryUi(prev => ({ ...prev, ...p }));
  const patchCite = (p: Partial<typeof cite>) => setCite(prev => ({ ...prev, ...p }));
  const acceptDirectDraft = useCallback((incoming: PendingCompanionDraft) => {
    const text = incoming.draft.trim();
    if (!text) return;
    patchHistory({ show: false });
    setCite(prev => ({
      ...(prev.curiosity ? { quote: '', seq: prev.seq + 1 } : prev),
      suggestedDraft: { text, seq: ++draftSeqRef.current, force: true },
    }));
  }, []);
  const acceptBacktrace = useCallback((incoming: BacktraceLensPayload) => {
    clearPendingCompanionDraft();
    setDismissedFocusKey('');
    patchHistory({ show: false });
    if (incoming.motif || incoming.curiosity || incoming.sourceAsk) {
      setActiveSession(undefined);
      setScratchAsk(null);
    }
    const obj = isValidCurrentObject(incoming.currentObject) ? incoming.currentObject : undefined;
    setCitationFocus({
      label: incoming.conceptTitle?.trim() || incoming.title.trim(),
      ...(obj && { currentObject: obj }),
      textbookAsk: incoming.textbookAsk, sourceAsk: incoming.sourceAsk,
      ...(incoming.teachingAnchor && { teaching: { teachingAnchor: incoming.teachingAnchor, prompt: incoming.prompt } }),
    });
    setCite(previous => ({
      curiosity: incoming.curiosity, attachment: undefined, motif: incoming.motif, source: 'explicit',
      quote: incoming.sourceAsk ? '' : formatBacktraceCompanionQuote(incoming),
      seq: incoming.sourceAsk || incoming.motif || incoming.curiosity || previous.curiosity ? previous.seq + 1 : previous.seq,
      hintItem: incoming.itemId ? { paperId: incoming.paperId, itemId: incoming.itemId } : undefined,
      suggestedDraft: undefined,
    }));
  }, []);
  const acceptScratchAsk = useCallback((incoming: ScratchAskPayload) => {
    clearPendingCompanionDraft();
    setDismissedFocusKey('');
    patchHistory({ show: false });
    setCitationFocus({ label: incoming.context.title, textbookAsk: incoming.context.textbookAsk });
    setCite(previous => previous.curiosity ? { quote: '', seq: previous.seq + 1 }
      : previous.motif ? { ...previous, quote: '', source: undefined, motif: undefined, suggestedDraft: undefined }
        : { ...previous, suggestedDraft: undefined });
    setScratchAsk(incoming);
  }, []);
  useLayoutEffect(() => {
    if (scratchAsk) acceptScratchAsk(scratchAsk);
    const pendingBacktrace = consumePendingCompanionBacktrace();
    if (pendingBacktrace) acceptBacktrace(pendingBacktrace);
    else if (open && !classroomRoomRef.current && !pendingCitation) {
      const pendingDirect = consumeDirectPendingCompanionDraft();
      if (pendingDirect) acceptDirectDraft(pendingDirect);
    }
  }, []);
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onOpenLens = (event: Event) => {
      const detail = (event as CustomEvent<OpenDeskLensDetail>).detail;
      if (detail?.slot !== 'companion') return;
      if (detail.scratchAsk) {
        clearPendingScratchAsk();
        if (classroomRoomRef.current) return;
        acceptScratchAsk(detail.scratchAsk);
      } else if (detail.backtrace) {
        clearPendingCompanionBacktrace();
        acceptBacktrace(detail.backtrace);
      } else if (!classroomRoomRef.current) {
        const pendingDirect = consumeDirectPendingCompanionDraft();
        if (pendingDirect) acceptDirectDraft(pendingDirect);
      }
    };
    window.addEventListener(OPEN_DESK_LENS_EVENT, onOpenLens);
    return () => window.removeEventListener(OPEN_DESK_LENS_EVENT, onOpenLens);
  }, [acceptScratchAsk, acceptBacktrace, acceptDirectDraft]);
  useEffect(() => { if (open) setContextTitle(document.querySelector<HTMLHeadingElement>(
    '#main-content h1, #main-content h2')?.textContent?.trim() || pageLabel); }, [open, route, pageLabel]);
  useLayoutEffect(() => {
    if (!pendingCitation || pendingCitation.seq === lastCitationSeq.current) return;
    lastCitationSeq.current = pendingCitation.seq;
    setDismissedFocusKey('');
    patchHistory({ show: false });
    if (pendingCitation.attachment) {
      clearPendingCompanionDraft();
      setActiveSession(undefined);
      setCitationFocus({ label: pendingCitation.title });
      return setCite(prev => ({
        quote: '', source: 'explicit', attachment: pendingCitation.attachment, seq: prev.seq + 1,
      }));
    }
    const pendingDraft = consumePendingCompanionDraft();
    const matchedDraft = pendingDraft
      && pendingDraft.title === pendingCitation.title
      && (pendingDraft.topic ?? '') === (pendingCitation.topic ?? '')
      ? pendingDraft.draft.trim()
      : '';
    const topic = pendingCitation.topic?.trim();
    const excerpt = pendingCitation.text.trim();
    const obj = isValidCurrentObject(pendingCitation.currentObject) ? pendingCitation.currentObject : null;
    const label = pendingCitation.focusLabel?.trim() || pendingCitation.title.trim();
    setCitationFocus(obj || label ? { label: label || '这条学习记录', ...(obj ? { currentObject: obj } : {}) } : null);
    setCite(prev => ({
      seq: prev.curiosity ? prev.seq + 1 : prev.seq,
      source: 'explicit',
      quote: encodeStructuredQuote({ kind: 'item', title: pendingCitation.title, topic, excerpt }),
      hintItem: pendingCitation.itemId
        ? { paperId: pendingCitation.paperId, paperRev: pendingCitation.paperRev, itemId: pendingCitation.itemId }
        : undefined,
      suggestedDraft: matchedDraft ? { text: matchedDraft, seq: ++draftSeqRef.current } : undefined,
    }));
  }, [pendingCitation]);
  useLayoutEffect(() => {
    if (!pendingSelection || pendingSelection.seq === lastSelectionSeq.current) return;
    lastSelectionSeq.current = pendingSelection.seq;
    if (classroomRoomRef.current || SAVED_ROUTE.test(route) || scratchAskRef.current) return;
    patchHistory({ show: false });
    setCite(prev => {
      if (prev.curiosity || prev.attachment || (prev.quote && prev.source !== 'selection')) return prev;
      const current = readPaperHintTarget();
      return {
        ...prev,
        motif: undefined,
        source: 'selection',
        quote: encodeStructuredQuote({
          kind: 'page',
          title: pendingSelection.title,
          excerpt: pendingSelection.text,
        }),
        hintItem: current
          ? { paperId: current.paperId, paperRev: current.paperRev, itemId: current.itemId }
          : prev.hintItem,
      };
    });
  }, [pendingSelection, route]);
  const routePath = classroomRoom
    ? `classroom:${classroomRoom.roomKey}`
    : (route.split(/[?#]/)[0] ?? route);
  const prevRoutePath = useRef(routePath);
  useLayoutEffect(() => {
    if (cite.curiosity && (!open || historyUi.show || prevRoutePath.current !== routePath)) {
      setCite(prev => ({ seq: prev.seq + 1, quote: '' }));
      setCitationFocus(null);
      setActiveSession(undefined);
    }
  }, [open, routePath, cite.curiosity, historyUi.show]);
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const reset = () => {
      clearPendingCompanionDraft();
      setCitationFocus(null);
      setActiveSession(undefined);
      setDismissedContextRoute('');
      setCite(prev => (
        prev.curiosity
          ? { seq: prev.seq + 1, quote: '' }
          : prev.source === 'selection'
            ? { ...prev, quote: '', source: undefined, hintItem: undefined, suggestedDraft: undefined }
            : prev.suggestedDraft
              ? { ...prev, suggestedDraft: undefined }
              : prev
      ));
    };
    const unsubscribe = subscribeDeletionWatermark(reset, true);
    window.addEventListener(AUTH_REQUIRED_EVENT, reset);
    window.addEventListener(AUTH_RESTORED_EVENT, reset);
    return () => {
      unsubscribe();
      window.removeEventListener(AUTH_REQUIRED_EVENT, reset);
      window.removeEventListener(AUTH_RESTORED_EVENT, reset);
    };
  }, []);
  useEffect(() => {
    setDismissedFocusKey('');
    if (prevRoutePath.current === routePath) return;
    prevRoutePath.current = routePath;
    setCitationFocus(prev => prev?.sourceAsk ? null : prev);
    setScratchAsk(null);
    clearPendingScratchAsk();
    clearPendingCompanionBacktrace();
    clearPendingCompanionDraft();
  }, [route, routePath]);
  const routeRecordId = RECORD_ROUTE.exec(route)?.[1];
  const recordRes = useLiveResource<FocusableRecord>({ path: routeRecordId
    ? `/workspace/access/records/${encodeURIComponent(routeRecordId)}` : null, enabled: open && Boolean(routeRecordId) });
  const routeFocus = useMemo<DrawerFocus | null>(() => {
    if (routeRecordId) return recordRes.data?.id === routeRecordId &&
      Number.isSafeInteger(recordRes.data.rev) ? focusFromRecord(recordRes.data) : null;
    const label = PAPER_ROUTE.test(route) ? '答题书桌' : SAVED_ROUTE.test(route) ? '这份已保存材料' : null;
    return label ? { label } : null;
  }, [routeRecordId, recordRes.data, route]);
  const detachedCuriosity = Boolean(cite.curiosity && !cite.quote);
  const activeFocus = detachedCuriosity ? null : (citationFocus ?? routeFocus);
  const activeFocusKey = activeFocus?.currentObject
    ? `obj:${activeFocus.currentObject.kind}:${activeFocus.currentObject.id}:${activeFocus.currentObject.rev}`
    : activeFocus ? `label:${routeRecordId ?? route}:${activeFocus.label}` : '';
  const shownFocus = activeFocus && activeFocusKey !== dismissedFocusKey ? activeFocus : null;
  async function openHistory(chatId: string) {
    patchHistory({ loading: true, error: '' });
    try {
      const loaded = await api<Session>(sessionPath(chatId));
      if (!isCompanionCase(loaded.caseId)) return onOpenCompanion(`/classroom?session=${encodeURIComponent(chatId)}`);
      setCite({ seq: cite.seq, quote: cite.motif || cite.curiosity ? '' : cite.quote });
      setCitationFocus(prev => prev?.sourceAsk ? null : prev);
      setActiveSession(loaded);
      setHistoryUi({ show: false, loading: false, error: '' });
    } catch { patchHistory({ loading: false, error: '暂时无法读取这段历史对话。' }); }
  }
  const recentChats = useMemo(() => (chats.data ?? []).filter(i => isCompanionCase(i.caseId)).slice(0, 6), [chats.data]);
  const routeContext = useMemo(() => resolveCopilotRouteContext(route, pageLabel), [route, pageLabel]);
  const showRouteContext = !classroomRoom && !detachedCuriosity && !cite.curiosity && !historyUi.show;
  const contextCarryActive = showRouteContext && routeContext.carryInChat && dismissedContextRoute !== routePath;
  const contextDetail = contextTitle && contextTitle !== routeContext.badge && contextTitle !== pageLabel
    ? `${contextTitle} · ${routeContext.summary}`
    : routeContext.summary;
  const effectivePageContext = contextCarryActive
    ? { label: routeContext.badge, summary: contextDetail }
    : undefined;
  const focusLabelText = detachedCuriosity ? '仅本轮临时草稿' : shownFocus ? shownFocus.label : contextTitle;
  const snapshot = useRef<PaneSnapshot>(null);
  const transfer = useRef<AbortController | null>(null);
  const [moving, setMoving] = useState(false);
  const [moveError, setMoveError] = useState(false);
  const cancelMove = useCallback(() => {
    transfer.current?.abort();
    transfer.current = null;
    setMoving(false);
    setMoveError(false);
  }, []);
  useLayoutEffect(() => {
    cancelMove();
    return () => transfer.current?.abort();
  }, [cancelMove, open, cite.seq, cite.quote, historyUi.show, route]);
  function fullPage() {
    if (transfer.current) return;
    const snap = snapshot.current;
    const id = snap?.sessionId ?? activeSession?.id;
    if (id) {
      const current = readPaperHintTarget();
      const turnId = snap?.sessionId === id ? snap.currentTurnId : activeSession?.currentTurnId;
      const status = snap?.sessionId === id ? snap.status : activeSession?.status;
      if (current) {
        ensureSessionHintTarget(id, current, {
          priorTurnId: status === 'pending' ? null : (turnId ?? null),
          pending: status === 'pending',
        });
      }
      return onOpenCompanion(`/companion?session=${encodeURIComponent(id)}`);
    }
    if (!cite.curiosity) return onOpenCompanion('/companion');
    const supplement = snapshot.current?.supplement;
    if (!onOpenExploration || supplement === undefined || !cite.quote) return setMoveError(true);
    const controller = new AbortController();
    transfer.current = controller;
    setMoving(true);
    setMoveError(false);
    onOpenExploration({ quote: cite.quote, supplement }, controller.signal, () => {
      cancelMove();
      setMoveError(true);
    });
  }
  const citePage = () => {
    const sel = window.getSelection();
    if (sel?.anchorNode?.parentElement?.closest('[data-ask-scope][data-source-id]')) return;
    const current = readPaperHintTarget();
    patchCite({
      motif: undefined,
      source: 'explicit',
      suggestedDraft: undefined,
      quote: encodeStructuredQuote({
        kind: 'page',
        title: pageLabel,
        excerpt: sel?.toString().trim() || contextTitle || pageLabel,
      }),
      hintItem: current ? { paperId: current.paperId, paperRev: current.paperRev, itemId: current.itemId } : undefined,
    });
    patchHistory({ show: false });
  };
  return (
    <div className="desk-lens-companion-wrap" data-copilot-surface="companion-lens">
      <div className="desk-lens-toolbar">
        <div className="companion-focus-bar">
          <span className={`drawer-focus-dot${shownFocus?.currentObject ? ' drawer-focus-dot--bound' : ''}`} aria-hidden="true" />
          <span className="companion-focus-bar-label" title={focusLabelText}>
            {detachedCuriosity ? focusLabelText : shownFocus ? `聚焦：${focusLabelText}` : `当前：${focusLabelText}`}
          </span>
          {shownFocus && <IconButton label="取消聚焦" size="sm"
            onClick={() => setDismissedFocusKey(activeFocusKey)}><Icon name="close" /></IconButton>}
        </div>
        <div className="desk-lens-toolbar-actions">
          {!SAVED_ROUTE.test(route) && !RECORD_ROUTE.test(route) && !cite.attachment && !cite.curiosity && (
            <SmBtn v="tonal" onClick={citePage}>引用</SmBtn>
          )}
          {!classroomRoom && recentChats.length > 0 && (
            <SmBtn onClick={() => patchHistory({ show: !historyUi.show })}>
              {historyUi.show ? '返回对话' : '历史'}
            </SmBtn>
          )}
          {!classroomRoom && activeSession && !historyUi.show && <SmBtn onClick={() => {
            if (cite.motif || cite.curiosity) {
              setCite({ seq: cite.seq + 1, quote: '' });
              setCitationFocus(null);
            }
            setActiveSession(undefined);
          }}>新对话</SmBtn>}
          <SmBtn disabled={moving} onClick={fullPage}>完整页</SmBtn>
        </div>
      </div>
      {showRouteContext && (
        <div className="copilot-context-strip" data-context-route={routeContext.id}>
          <span className="copilot-context-badge">{routeContext.badge}</span>
          <span className="copilot-context-summary" title={contextDetail}>{contextDetail}</span>
          {routeContext.carryInChat && (
            <button
              type="button"
              className="copilot-context-toggle"
              aria-pressed={contextCarryActive}
              onClick={() => setDismissedContextRoute(prev => (prev === routePath ? '' : routePath))}
            >
              {contextCarryActive ? '已带入语境' : '带入语境'}
            </button>
          )}
        </div>
      )}
      {(moving || moveError) && <Banner tone="amber" action={<SmBtn onClick={cancelMove}>取消</SmBtn>}>
        {moving ? '正在打开完整页，原稿还在这里。' : '暂时无法交接，请留在侧栏继续编辑或稍后重试。'}
      </Banner>}
      {historyUi.show ? (
        <div className="companion-sheet-scroll">
          {historyUi.loading && <p className="drawer-hint" role="status">正在读取历史对话…</p>}
          {historyUi.error && <Banner tone="danger">{historyUi.error}</Banner>}
          {chats.error && <Banner tone="amber">暂时无法读取最近对话。</Banner>}
          {recentChats.length > 0 ? <SegmentedList ariaLabel="最近对话">{recentChats.map(item => (
            <SegmentedItem key={item.id}><button type="button" className="companion-history-btn"
              onClick={() => void openHistory(item.id)}><span>{item.title}</span><Icon name="chevron" /></button></SegmentedItem>
          ))}</SegmentedList> : !chats.error ? <CalmEmptyCard compact title="还没有历史对话" description="开始提问后，最近的对话会保存在这里。" /> : null}
        </div>
      ) : (
        <CompanionCorePane snapshot={snapshot} onDraftChange={cancelMove}
          key={activeSession?.id ?? (shownFocus?.sourceAsk ? `original:${shownFocus.sourceAsk.id}` : `new:${cite.seq}`)}
          mode="lens" active={open} initial={activeSession} settings={settings}
          curiosity={cite.curiosity} motif={cite.motif} quote={cite.quote} quoteHintItem={cite.hintItem}
          attachment={cite.attachment} suggestedDraft={cite.suggestedDraft}
          focusComposerSeq={focusComposerSeq}
          intentChips={showRouteContext ? routeContext.chips : undefined}
          pageContext={effectivePageContext}
          onClearQuote={(sent, keepPrivateDraft) => {
            if (!sent && citationFocus?.textbookAsk) setCitationFocus(null);
            if (cite.curiosity) {
              setCitationFocus(null);
              if (keepPrivateDraft) {
                setCite(prev => ({ curiosity: true, quote: '', seq: prev.seq }));
              } else {
                setCite(prev => ({ quote: '', seq: prev.seq + 1 }));
                setActiveSession(undefined);
              }
            } else {
              patchCite({
                quote: '',
                source: undefined,
                attachment: undefined,
                hintItem: undefined,
                suggestedDraft: undefined,
                motif: sent ? cite.motif : undefined,
              });
            }
          }}
          scratchAsk={scratchAsk} onClearScratch={() => {
            setScratchAsk(null);
            clearPendingScratchAsk();
          }}
          onSessionReady={setActiveSession} onOpenSettings={onOpenSettings} onReloadChats={chats.reload}
            onNavigate={onOpenCompanion} activeFocus={shownFocus ?? undefined} />
      )}
    </div>
  );
}
