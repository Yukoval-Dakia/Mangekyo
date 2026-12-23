import { lazy, Suspense, useEffect, useRef, useState, type ComponentType, type MouseEvent, type ReactNode } from 'react';
import {
  AUTH_REQUIRED_EVENT, AUTH_RESTORED_EVENT, isAuthRequired, remember, remembered, type Settings, type StudyAttachment,
} from '../api';
import type { CurrentObject } from '../current-record';
import { subscribeDeletionWatermark } from '../deletion-watermark';
import { Icon, Mark, type IconName } from '../icons';
import { OfflineStatus } from '../offline-status';
import { cloudAudioPlayer } from '../shared/cloud-tts';
import { isSafeInternalHref } from '../shared/safe-navigation';
import { defineWindowEvent } from '../ui/event-bus';
import { isImeComposing } from '../ui/ime';
import { UndoToastHost } from '../ui/UndoToast';
import type { ChatLink, Material, Resource } from '../workspace';
import { CarePauseContext, useShellCarePause } from './care-pause';
import { CarePauseNotice } from './CarePauseNotice';
import { CommandPalette } from './CommandPalette';
import { CrisisSupportSheet } from './CrisisSupportSheet';
import { HelpSheet } from './HelpSheet';
import { AuthGate } from './AuthGate';
import {
  CLASSROOM_CURIOSITY_STATE_EVENT, classroomRoomIdentity, clearPendingCompanionBacktrace,
  clearPendingCompanionDraft, clearPendingScratchAsk, companionReferenceInvalidated, focusClassroomCopilot,
  focusCompanionComposer, isClassroomCuriosityAllowed, OPEN_DESK_LENS_EVENT, OPEN_PEN_SCRATCH_EVENT,
  UPDATE_SPOILER_SHIELD_EVENT,
  type BacktraceLensPayload, type DeskLensSlot, type OpenDeskLensDetail, type SpoilerShieldState,
} from './desk-lens-events';
import { captureSafePageSelection, isCompanionRoute } from './copilot-context';
import { isPenScratchRoute, PenScratchLayer } from './PenScratchLayer';
import { useCuriosityHandoff } from './curiosity-handoff';
import { busy, useUpdates } from './update-signal';
import { UpdateReadyBar } from './UpdateReadyBar';

const lazyNamed = <M extends Record<K, ComponentType<any>>, K extends keyof M>(load: () => Promise<M>, key: K) =>
  lazy(() => load().then(m => ({ default: m[key] })));

const AiActivityDrawer = lazyNamed(() => import('./AiActivityDrawer'), 'AiActivityDrawer');
const UnifiedDeskLens = lazyNamed(() => import('./DeskLens'), 'UnifiedDeskLens');
const UnifiedCaptureSheet = lazyNamed(() => import('../ui/UnifiedCaptureSheet'), 'UnifiedCaptureSheet');

export type ReferenceRequest = {
  readingAid?: import('./ReferenceWorkslot').ReadingAidRequest;
  recall?: import('./inline-citations').RecallCitation;
  ref?: string | undefined; id?: string | undefined; title?: string | undefined;
  returnAnchor?: { route: string; blockId?: string | undefined; scrollY: number } | undefined;
};

export type CompanionCitationPayload = {
  title: string; text: string; attachment?: StudyAttachment; topic?: string;
  currentObject?: CurrentObject | undefined; focusLabel?: string | undefined;
  paperId?: string | undefined; paperRev?: number | undefined; itemId?: string | undefined;
};

export type CompanionSelectionPayload = {
  readonly title: string;
  readonly text: string;
  readonly seq: number;
};

export const OPEN_REFERENCE_EVENT = 'mangekyo:open-reference';
export const CITE_TO_COMPANION_EVENT = 'mangekyo:cite-to-companion';
export const OPEN_HELP_SHEET_EVENT = 'mangekyo:open-help';
const openReferenceEvent = defineWindowEvent<ReferenceRequest>(OPEN_REFERENCE_EVENT);
const citeToCompanionEvent = defineWindowEvent<CompanionCitationPayload>(CITE_TO_COMPANION_EVENT);
const openHelpSheetEvent = defineWindowEvent(OPEN_HELP_SHEET_EVENT);
export const openReferenceWorkslot = (req: ReferenceRequest) => openReferenceEvent.dispatch(req);
export const citeToCompanionDrawer = (citation: CompanionCitationPayload) => citeToCompanionEvent.dispatch(citation);
export const openHelpSheet = () => openHelpSheetEvent.dispatch();

export const destinations: { path: string; text: string; icon: IconName }[] = [
  { path: '/today', text: '今天', icon: 'today' },
  { path: '/classroom', text: '课堂', icon: 'classroom' },
  { path: '/companion', text: '同伴', icon: 'chat' },
  { path: '/materials', text: '材料', icon: 'book' },
  { path: '/me', text: '我', icon: 'person' },
];

function applyThemeToDocument(theme: 'light' | 'dark') {
  document.documentElement.dataset.theme = theme;
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (meta) meta.content = theme === 'dark' ? '#0E1210' : '#F3F6F0';
}

const FOCUS_ROUTE_RE = new RegExp(
  '^/(?:papers/[0-9A-HJKMNP-TV-Z]{26}(?:\\?|/|$)|memorize/session(?:\\?|$)|' +
  'classroom/(?:session(?:\\?|/|$)|[0-9A-HJKMNP-TV-Z]{26}(?:\\?|/|$)))',
);

export function AppShell({
  route, navSeq = 0, active, breadcrumb, settings, chats, onNavigate, onOpenSettings, onSavedMaterial,
  captureRequest, aiActivityRequest, companionCitation, running, children,
}: {
  route: string; navSeq?: number; active: string; breadcrumb: string[]; settings: Settings | undefined;
  chats: Resource<ChatLink[]>; materials: Material[]; onNavigate: (href: string, replace?: boolean) => void;
  onOpenSettings: () => void; onSavedMaterial: () => void; captureRequest?: number; aiActivityRequest?: number | undefined;
  companionCitation?: (CompanionCitationPayload & { seq: number }) | undefined; running: boolean; children: ReactNode;
}) {
  const updates = useUpdates();
  const inProgress = busy(updates.data?.state?.status);
  useEffect(() => {
    if (!inProgress) return;
    const timer = window.setInterval(() => updates.refresh(), 1500);
    return () => window.clearInterval(timer);
  }, [inProgress, updates.refresh]);

  const [drawer, setDrawer] = useState<'none' | 'ai' | DeskLensSlot>('none');
  const [lensSlot, setLensSlot] = useState<DeskLensSlot>('companion');
  const [margin, setMargin] = useState<OpenDeskLensDetail['margin']>();
  const [lensMounted, setLensMounted] = useState(false);
  const [classroomCuriosityKey, setClassroomCuriosityKey] = useState<string | null>(null);
  const [, setCuriosityPolicyTick] = useState(0);
  const classroomRoom = classroomRoomIdentity(route);
  const onClassroomRoom = classroomRoom !== null;
  const classroomRoomKey = classroomRoom?.roomKey ?? null;
  const classroomRoomRef = useRef(classroomRoom);
  classroomRoomRef.current = classroomRoom;
  const classroomCuriosityKeyRef = useRef(classroomCuriosityKey);
  classroomCuriosityKeyRef.current = classroomCuriosityKey;
  const [referenceRequest, setReferenceRequest] = useState<ReferenceRequest | undefined>(undefined);
  useEffect(() => {
    if (!referenceRequest?.returnAnchor && !referenceRequest?.recall) return;
    const close = () => {
      setReferenceRequest(undefined);
      setDrawer(slot => slot === 'reference' ? 'none' : slot);
    };
    const unsubscribe = subscribeDeletionWatermark(close, true);
    window.addEventListener(companionReferenceInvalidated.name, close);
    return () => {
      unsubscribe();
      window.removeEventListener(companionReferenceInvalidated.name, close);
    };
  }, [referenceRequest]);
  const [backtracePayload, setBacktracePayload] = useState<BacktraceLensPayload | undefined>(undefined);
  const [explicitSpoilerShield, setExplicitSpoilerShield] = useState<SpoilerShieldState | undefined>(undefined);
  const [penScratchOpen, setPenScratchOpen] = useState(false);
  const [readingReturn, setReadingReturn] = useState<(() => void) | null>(null);
  const [captureOpen, setCaptureOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [help, setHelp] = useState<'support' | 'shortcuts' | null>(null);
  const care = useShellCarePause();
  const careActiveRef = useRef(care.active);
  careActiveRef.current = care.active;
  useEffect(() => {
    if (!care.active) return;
    cloudAudioPlayer.setCarePaused(true);
    return () => cloudAudioPlayer.setCarePaused(false);
  }, [care.active]);
  const [authRequired, setAuthRequired] = useState(() => isAuthRequired());
  const [authHint, setAuthHint] = useState<string | undefined>(undefined);
  const layersRef = useRef({ penScratchOpen, paletteOpen, help, captureOpen, drawer, authRequired });
  layersRef.current = { penScratchOpen, paletteOpen, help, captureOpen, drawer, authRequired };
  const seqs = useRef({ ai: 0, cite: 0, propCite: 0, sel: 0 });
  const [activeCitation, setActiveCitation] = useState<(CompanionCitationPayload & { seq: number }) | undefined>(undefined);
  const [activeSelection, setActiveSelection] = useState<CompanionSelectionPayload | undefined>(undefined);
  const [companionFocusSeq, setCompanionFocusSeq] = useState(0);
  const pendingButtonSelectionRef = useRef<{ readonly text: string | null; readonly at: number } | null>(null);
  const pageLabel = breadcrumb.join(' / ') || '今天';
  const onCompanionPage = isCompanionRoute(route);
  const shellNavRef = useRef({ route, pageLabel, onCompanionPage });
  shellNavRef.current = { route, pageLabel, onCompanionPage };
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    const saved = remembered('theme');
    if (saved === 'light' || saved === 'dark') return saved;
    return typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  });

  const openLens = (
    slot: DeskLensSlot,
    target?: OpenDeskLensDetail['margin'],
    curiosityRoomKey: string | null = null,
  ) => {
    setMargin(() => target);
    setLensMounted(true);
    setLensSlot(slot);
    setDrawer(slot);
    setClassroomCuriosityKey(slot === 'companion' ? curiosityRoomKey : null);
    if (slot === 'companion') setCompanionFocusSeq(n => n + 1);
  };

  const invokeCopilot = (cachedSelection?: string | null) => {
    const layers = layersRef.current;
    if (layers.authRequired) return;
    const nav = shellNavRef.current;
    const room = classroomRoomRef.current;
    if (nav.onCompanionPage) {
      setPaletteOpen(false);
      setHelp(null);
      setCaptureOpen(false);
      focusCompanionComposer({ target: 'page' });
      return;
    }
    if (room) {
      setPaletteOpen(false);
      setHelp(null);
      setCaptureOpen(false);
      if (!room.isPrint) {
        const quote = cachedSelection !== undefined ? cachedSelection : captureSafePageSelection(nav.route);
        focusClassroomCopilot(quote ? { quote } : {});
      }
      return;
    }
    if (layers.drawer === 'companion' && !layers.paletteOpen && !layers.help && !layers.captureOpen) {
      setDrawer('none');
      return;
    }
    const selectedText = cachedSelection !== undefined ? cachedSelection : captureSafePageSelection(nav.route);
    if (selectedText) {
      setActiveSelection({ title: nav.pageLabel, text: selectedText, seq: ++seqs.current.sel });
    }
    setPaletteOpen(false);
    setHelp(null);
    setCaptureOpen(false);
    openLens('companion');
  };

  const prevRouteRef = useRef(route);
  useEffect(() => {
    setExplicitSpoilerShield(undefined);
    if (prevRouteRef.current === route) return;
    prevRouteRef.current = route;
    setActiveSelection(undefined);
    pendingButtonSelectionRef.current = null;
    clearPendingCompanionBacktrace();
    clearPendingScratchAsk();
    clearPendingCompanionDraft();
    if (classroomCuriosityKeyRef.current && classroomCuriosityKeyRef.current !== classroomRoomKey) {
      setClassroomCuriosityKey(null);
      setDrawer(prev => (prev === 'companion' ? 'none' : prev));
    }
  }, [route, classroomRoomKey]);

  const openCapture = () => setCaptureOpen(true);
  useEffect(() => {
    if (captureRequest) setCaptureOpen(true);
  }, [captureRequest]);

  useEffect(() => {
    if (!aiActivityRequest || aiActivityRequest === seqs.current.ai) return;
    seqs.current.ai = aiActivityRequest;
    setDrawer('ai');
  }, [aiActivityRequest]);

  useEffect(() => {
    if (!companionCitation || companionCitation.seq === seqs.current.propCite) return;
    seqs.current.propCite = companionCitation.seq;
    if (onClassroomRoom) return;
    setActiveCitation({ ...companionCitation, seq: ++seqs.current.cite });
    openLens('companion');
  }, [companionCitation, onClassroomRoom]);

  useEffect(() => {
    const onCite = (event: Event) => {
      const detail = (event as CustomEvent<CompanionCitationPayload>).detail;
      if (!detail || typeof detail.title !== 'string' || typeof detail.text !== 'string') return;
      if (classroomRoomRef.current) return;
      setActiveCitation({ ...detail, seq: ++seqs.current.cite });
      openLens('companion');
    };
    const onOpenHelp = () => setHelp('support');
    const clearTransientSelection = () => {
      setActiveSelection(undefined);
      pendingButtonSelectionRef.current = null;
    };
    const onWatermarkChange = () => {
      clearTransientSelection();
      setPaletteOpen(false);
    };
    const onAuthRequired = (event: Event) => {
      const detail = (event as CustomEvent<{ message?: string }>).detail;
      if (detail?.message) setAuthHint(detail.message);
      clearTransientSelection();
      setPaletteOpen(false);
      setDrawer('none');
      setAuthRequired(true);
    };
    const onAuthRestored = () => {
      clearTransientSelection();
      setAuthRequired(false);
      setAuthHint(undefined);
    };
    if (isAuthRequired()) setAuthRequired(true);
    const onOpenReference = (event: Event) => {
      const detail = (event as CustomEvent<ReferenceRequest>).detail;
      if (!detail || (!detail.ref && !detail.id && !detail.readingAid && !detail.recall)) return;
      setReadingReturn(null);
      setReferenceRequest(detail);
      openLens('reference');
    };
    const onOpenDeskLens = (event: Event) => {
      const detail = (event as CustomEvent<OpenDeskLensDetail>).detail;
      if (!detail || !['companion', 'reference', 'backtrace'].includes(detail.slot)) return;
      const room = classroomRoomRef.current;
      if (detail.slot === 'companion' && room) {
        const isCuriosity = Boolean(
          detail.backtrace?.curiosity && detail.backtrace.prompt?.trim() && !detail.scratchAsk,
        );
        const allowed = !room.isPrint && !careActiveRef.current
          && isClassroomCuriosityAllowed(room.roomKey) === true;
        if (!isCuriosity || !allowed) {
          event.stopImmediatePropagation();
          clearPendingCompanionBacktrace();
          clearPendingScratchAsk();
          return;
        }
        clearPendingScratchAsk();
        openLens('companion', detail.margin, room.roomKey);
        return;
      }
      if (detail.backtrace && !detail.backtrace.curiosity) setBacktracePayload(detail.backtrace);
      openLens(detail.slot, detail.margin);
    };
    const onCuriosityState = () => setCuriosityPolicyTick(n => n + 1);
    const onSpoilerShield = (event: Event) => {
      const detail = (event as CustomEvent<SpoilerShieldState>).detail;
      if (detail && typeof detail.active === 'boolean') setExplicitSpoilerShield(detail);
    };
    const onOpenPenScratch = (event: Event) => {
      const detail = (event as CustomEvent<{ open?: boolean }>).detail;
      setPenScratchOpen(prev => (typeof detail?.open === 'boolean' ? detail.open : !prev));
    };
    const shortcut = (event: KeyboardEvent) => {
      if (isImeComposing(event) || event.defaultPrevented) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        if (layersRef.current.authRequired) return;
        event.preventDefault();
        setDrawer('none');
        setHelp(null);
        setCaptureOpen(false);
        setPaletteOpen(open => !open);
        return;
      }
      if (
        (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey
        && (event.key.toLowerCase() === 'j' || event.code === 'KeyJ')
      ) {
        event.preventDefault();
        invokeCopilot();
        return;
      }
      if ((event.metaKey || event.ctrlKey) && !event.altKey && (event.key === '/' || (!event.shiftKey && event.code === 'Slash'))) {
        event.preventDefault();
        setHelp(open => open === 'shortcuts' ? null : 'shortcuts');
        return;
      }
      if (event.key === 'Escape') {
        const layers = layersRef.current;
        if (layers.help) setHelp(null);
        else if (layers.penScratchOpen) setPenScratchOpen(false);
        else if (layers.paletteOpen) setPaletteOpen(false);
        else if (layers.captureOpen) setCaptureOpen(false);
        else if (layers.drawer !== 'none') setDrawer('none');
        else return;
        event.preventDefault();
      }
    };
    const query = window.matchMedia?.('(prefers-color-scheme: dark)');
    const syncTheme = () => {
      if (query && !remembered('theme')) setTheme(query.matches ? 'dark' : 'light');
    };
    const entries: readonly [string, EventListener][] = [
      [AUTH_REQUIRED_EVENT, onAuthRequired], [AUTH_RESTORED_EVENT, onAuthRestored],
      [CITE_TO_COMPANION_EVENT, onCite], [CLASSROOM_CURIOSITY_STATE_EVENT, onCuriosityState],
      [OPEN_DESK_LENS_EVENT, onOpenDeskLens], [OPEN_HELP_SHEET_EVENT, onOpenHelp],
      [OPEN_PEN_SCRATCH_EVENT, onOpenPenScratch], [OPEN_REFERENCE_EVENT, onOpenReference],
      [UPDATE_SPOILER_SHIELD_EVENT, onSpoilerShield], ['keydown', shortcut as EventListener],
    ];
    const unsubscribeWatermark = subscribeDeletionWatermark(onWatermarkChange, true);
    for (const [ev, fn] of entries) window.addEventListener(ev, fn);
    query?.addEventListener('change', syncTheme);
    return () => {
      unsubscribeWatermark();
      for (const [ev, fn] of entries) window.removeEventListener(ev, fn);
      query?.removeEventListener('change', syncTheme);
    };
  }, []);

  useEffect(() => applyThemeToDocument(theme), [theme]);

  const switchTheme = () => {
    const next = theme === 'dark' ? 'light' : 'dark';
    setTheme(next);
    remember('theme', next);
  };

  const navigate = (href: string) => {
    onNavigate(href);
    setDrawer('none');
    setCaptureOpen(false);
    setPaletteOpen(false);
  };
  const exploration = useCuriosityHandoff(route, navSeq, navigate, settings, chats);

  const navigateReference = (href: string) => {
    const target = new URL(href, location.origin);
    if (target.pathname === location.pathname && target.search === location.search) location.hash = target.hash;
    else onNavigate(href);
  };

  const openReadingOriginal = (href: string, returnToReading: () => void) => {
    setDrawer('none');
    setReadingReturn(() => returnToReading);
    navigateReference(href);
  };

  function interceptLinks(event: MouseEvent<HTMLDivElement>) {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const target = event.target instanceof Element ? event.target.closest('a[href]') : null;
    if (!(target instanceof HTMLAnchorElement) || (target.target && target.target !== '_self') || target.hasAttribute('download')) return;
    const rawHref = target.getAttribute('href');
    if (!rawHref || rawHref.startsWith('#')) return;
    let url: URL;
    try {
      url = new URL(target.href, window.location.origin);
    } catch {
      return;
    }
    const href = url.pathname + url.search + url.hash;
    if (url.origin !== window.location.origin || !isSafeInternalHref(href)) return;
    event.preventDefault();
    navigate(href);
  }

  const focusingPaper = FOCUS_ROUTE_RE.test(route) || (route.startsWith('/today?') && /[?&]kind=(?:vocab|pack)(?:&|$)/.test(route));
  const updateQuiet = focusingPaper || /^\/classroom(?:\/|$)/.test(route);
  const updateBadge = !updateQuiet && Boolean(updates.data?.available);
  const stale = Boolean(updates.boot && updates.served && updates.boot !== updates.served);
  const showMemoryReturn =
    typeof location !== 'undefined' && location.pathname !== '/me/memory' &&
    new URLSearchParams(location.search).get('from') === '/me/memory';
  const allowClassroomCuriosity = Boolean(
    classroomRoom && !classroomRoom.isPrint && !care.active
      && classroomCuriosityKey === classroomRoomKey
      && isClassroomCuriosityAllowed(classroomRoom.roomKey) === true,
  );
  useEffect(() => {
    if (onClassroomRoom && drawer === 'companion' && !allowClassroomCuriosity) {
      setDrawer('none');
    }
  }, [onClassroomRoom, drawer, allowClassroomCuriosity]);
  useEffect(() => {
    if (classroomCuriosityKey && (drawer !== 'companion' || !allowClassroomCuriosity)) {
      setClassroomCuriosityKey(null);
    }
  }, [classroomCuriosityKey, drawer, allowClassroomCuriosity]);
  const focusBackHref = route.startsWith('/today?')
    ? '/today'
    : active === '/materials'
      ? (route.startsWith('/memorize') ? '/materials?tab=memorize' : '/materials?tab=papers')
      : active;
  const lensOpen = drawer === 'companion' || drawer === 'reference' || drawer === 'backtrace';
  useEffect(() => {
    if (!lensOpen) setMargin(undefined);
  }, [lensOpen]);
  const showPenScratchToggle = isPenScratchRoute(route) && !/^\/papers\//.test(route);
  const themeLabel = theme === 'dark' ? '切换到浅色主题' : '切换到深色主题';
  const focusBackLabel = breadcrumb[0] ? `返回${breadcrumb[0]}` : '返回';
  const hasParentLink = breadcrumb.length > 1 && destinations.some(d => d.path === active);

  const nav = (className: string) => (
    <nav className={className} aria-label="主导航">
      {destinations.map(d => (
        <a key={d.path} href={d.path} aria-current={active === d.path ? 'page' : undefined}
          aria-label={d.path === '/me' && updateBadge ? '我，有新版本可用' : d.text}>
          <span className="rail-nav-pill">
            <Icon name={d.icon} />
            {d.path === '/me' && updateBadge && <i className="update-dot" aria-hidden="true" />}
          </span>
          <span className="rail-nav-label">{d.text}</span>
        </a>
      ))}
    </nav>
  );

  const shell = (
    <div className="product-shell" data-calm-deescalate={care.active || undefined}
      data-focus={focusingPaper || undefined} data-drawer={drawer}
      data-workslot-open={lensOpen ? 'true' : undefined} onClick={interceptLinks}>
      <a className="skip-content" href="#main-content">跳到正文</a>
      {!focusingPaper && (
        <aside className="side-rail" aria-label="全局导航">
          <a className="rail-brand" href="/today" aria-label="Mangekyō 首页">
            <Mark /><span className="rail-brand-name">Mangekyō</span>
          </a>
          <button className="rail-fab" type="button" onClick={openCapture} aria-label="交入材料">
            <Icon name="plus" /><span>交入</span>
          </button>
          {nav('rail-nav')}
          <div className="rail-utilities">
            <button type="button" onClick={() => setPaletteOpen(true)} aria-label="快速搜索与命令（⌘K）" title="快速搜索与命令（⌘K）">
              <Icon name="search" /><span className="rail-util-label">搜索</span>
            </button>
            <button type="button" onClick={switchTheme} aria-label={themeLabel} title={themeLabel}>
              <Icon name={theme === 'dark' ? 'sun' : 'theme'} /><span className="rail-util-label">{theme === 'dark' ? '浅色' : '深色'}</span>
            </button>
            <button type="button" onClick={() => setHelp('shortcuts')} aria-label="快捷键速查" title="快捷键速查（⌘/）">
              <kbd>⌘/</kbd>
            </button>
          </div>
        </aside>
      )}
      <div className="shell-body">
        <header className="app-top-bar">
          <div className="top-left">
            {focusingPaper && (
              <a className="focus-back" href={focusBackHref} aria-label={focusBackLabel}>
                <span className="back-chevron" aria-hidden="true">‹</span>
                <span className="focus-back-label">{focusBackLabel}</span>
              </a>
            )}
            <nav className="breadcrumb" data-has-parent={hasParentLink ? 'true' : undefined} aria-label="当前位置">
              {breadcrumb.map((item, index) => {
                const isLast = index === breadcrumb.length - 1;
                const isParentLink = index === 0 && hasParentLink;
                const itemClass = isLast ? 'breadcrumb-item breadcrumb-current' : 'breadcrumb-item';
                return (
                  <span key={`${index}-${item}`} className={itemClass}>
                    {index > 0 && <i className="breadcrumb-sep" aria-hidden="true">/</i>}
                    {isParentLink ? (
                      <a className="breadcrumb-parent" href={active} aria-label={`返回${item}`} title={item}>
                        <span className="back-chevron breadcrumb-parent-chevron" aria-hidden="true">‹</span>
                        <span className="breadcrumb-label">{item}</span>
                      </a>
                    ) : (
                      <span className="breadcrumb-label">{item}</span>
                    )}
                  </span>
                );
              })}
            </nav>
          </div>
          <div className="top-actions">
            <button type="button" className="top-support" onClick={() => setHelp('support')}>需要帮助</button>
            {!focusingPaper && (
              <>
                <button type="button" className="icon-button top-mobile-search" aria-label="快速搜索与命令"
                  title="快速搜索与命令（⌘K）" onClick={() => setPaletteOpen(true)}><Icon name="search" /></button>
                <button type="button" className="icon-button top-mobile-theme" onClick={switchTheme}
                  aria-label={themeLabel} title={themeLabel}><Icon name={theme === 'dark' ? 'sun' : 'theme'} /></button>
              </>
            )}
            {showPenScratchToggle && (
              <button type="button" className="icon-button top-pen-scratch" aria-pressed={penScratchOpen} aria-label="手写草稿层"
                title="手写草稿层（支持 Apple Pencil 落笔即写）" onClick={() => setPenScratchOpen(v => !v)}>
                <Icon name="practice" />
              </button>
            )}
            {!focusingPaper && (
              <button className="icon-button top-ai-dot" type="button" aria-pressed={drawer === 'ai'}
                aria-label={running ? '后台整理进行中，点击查看状态' : 'AI 运作与待确认建议'}
                title={running ? '后台整理进行中' : 'AI 运作与待确认建议'}
                onClick={() => setDrawer(drawer === 'ai' ? 'none' : 'ai')}>
                {running ? <i className="m3-breathe" aria-hidden="true" /> : <Icon name="history" />}
              </button>
            )}
            {!onCompanionPage && !onClassroomRoom && (
              <button
                className="drawer-switch"
                type="button"
                aria-pressed={drawer === 'companion'}
                aria-label="呼出学习同伴（⌘J）"
                title="学习同伴 / Copilot（⌘J）"
                onMouseDown={() => {
                  const text = captureSafePageSelection(route);
                  pendingButtonSelectionRef.current = { text, at: Date.now() };
                }}
                onClick={() => {
                  const cached = pendingButtonSelectionRef.current;
                  pendingButtonSelectionRef.current = null;
                  const text = cached && Date.now() - cached.at < 1500 ? cached.text : undefined;
                  invokeCopilot(text);
                }}
              >
                <Icon name="chat" />
                <span className="drawer-switch-label">同伴</span>
                <kbd className="drawer-switch-kbd" aria-hidden="true">⌘J</kbd>
              </button>
            )}
            {!focusingPaper && (
              <button className="icon-button top-settings-button" type="button" onClick={onOpenSettings}
                aria-label={updateBadge ? '学习设置，有新版本可用' : '学习设置'}>
                <Icon name="settings" />
                {updateBadge && <i className="update-dot" aria-hidden="true" />}
              </button>
            )}
          </div>
        </header>
        <main id="main-content" className="page-body">
          {care.active && <CarePauseNotice />}
          <OfflineStatus onOpenMaterial={href => { onSavedMaterial(); navigate(href); }} />
          {!updateQuiet && <UpdateReadyBar stale={stale} data={updates.data} />}
          {readingReturn && (
            <button type="button" className="text-button" onClick={() => {
              setReadingReturn(null);
              readingReturn();
            }}>回到原句</button>
          )}
          {showMemoryReturn && <nav aria-label="返回记忆网络"><a className="text-button" href="/me/memory">‹ 返回记忆网络</a></nav>}
          {exploration.render(children)}
        </main>
      </div>
      {!focusingPaper && nav('mobile-nav')}
      {!focusingPaper && (
        <button type="button" className="mobile-capture-fab" aria-label="交入材料" title="交入材料" onClick={openCapture}>
          <Icon name="plus" />
        </button>
      )}
      <PenScratchLayer route={route} open={penScratchOpen} onOpenChange={setPenScratchOpen} />
      <Suspense fallback={null}>
        {drawer === 'ai' && <AiActivityDrawer open onClose={() => setDrawer('none')} onNavigate={navigate} />}
        {(lensMounted || lensOpen) && (
          <UnifiedDeskLens onOpenExploration={exploration.open}
            margin={margin} open={lensOpen} slot={lensSlot}
            onSlotChange={slot => {
              if (onClassroomRoom && slot === 'companion' && !allowClassroomCuriosity) {
                setDrawer('none');
                return;
              }
              openLens(slot, undefined, slot === 'companion' ? classroomCuriosityKey : null);
            }}
            onClose={() => setDrawer('none')}
            route={route} pageLabel={pageLabel} settings={settings} chats={chats} onNavigate={navigate}
            onOpenSettings={() => {
              setDrawer('none');
              onOpenSettings();
            }}
            pendingCitation={activeCitation} pendingSelection={activeSelection} focusComposerSeq={companionFocusSeq}
            referenceRequest={referenceRequest}
            onNavigateOriginal={openReadingOriginal} onReturnNavigate={navigateReference} backtrace={backtracePayload}
            onAskFromBacktrace={payload => {
              const text = [payload.mistakeSummary, payload.anchorText, payload.prompt, payload.summary].filter(Boolean).join('\n');
              setActiveCitation({
                title: payload.conceptTitle || payload.title,
                topic: payload.conceptTitle ? `来源对照 · ${payload.title}` : '来源对照',
                text: text || payload.title, seq: ++seqs.current.cite,
              });
              openLens('companion');
            }}
            onInspectBacktraceReference={payload => {
              if (!payload.conceptId) return;
              setReferenceRequest({ id: payload.conceptId, title: payload.conceptTitle || payload.title });
              openLens('reference');
            }}
            spoilerShield={explicitSpoilerShield}
          />
        )}
        {captureOpen && (
          <UnifiedCaptureSheet
            onClose={() => setCaptureOpen(false)}
            onSaved={result => { if (result.metadata) onSavedMaterial(); }}
            onNavigate={navigate}
          />
        )}
      </Suspense>
      {paletteOpen && (
        <CommandPalette
          open
          route={route}
          pageLabel={pageLabel}
          onClose={() => setPaletteOpen(false)}
          onNavigate={navigate}
          onHelp={setHelp}
        />
      )}
      {help === 'shortcuts' && <HelpSheet onClose={() => setHelp(null)} />}
      {help === 'support' && <CrisisSupportSheet onClose={() => setHelp(null)} />}
      <UndoToastHost />
      {authRequired && (
        <AuthGate hint={authHint} onUnlocked={() => {
          setAuthRequired(false);
          setAuthHint(undefined);
          window.location.reload();
        }} />
      )}
    </div>
  );
  return <CarePauseContext.Provider value={care}>{shell}</CarePauseContext.Provider>;
}
