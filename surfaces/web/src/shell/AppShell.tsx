import { lazy, Suspense, useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { Icon, Mark, type IconName } from "../icons";
import { remembered, remember, type Settings } from "../api";
import type { CurrentObject } from "../current-record";
import { OfflineStatus } from "../offline-status";
import type { ChatLink, Material, Resource } from "../workspace";
import { AiActivityDrawer } from "./AiActivityDrawer";
import { CompanionDrawer } from "./CompanionDrawer";
import { HelpSheet } from "./HelpSheet";
import { QuickCaptureModal, type QuickModalMode } from "./QuickCaptureModal";
import { isSafeInternalHref } from "../shared/safe-navigation";
import { busy, useUpdates } from "./update-signal";
import { UpdateReadyBar } from "./UpdateReadyBar";
import { ErrorBoundary, isImeComposing, UndoToastHost } from "../ui";

const CommandPalette = lazy(() => import("./CommandPalette"));

// 主导航五处表面（桌面与移动端 100% 同构）+ 全局随处交入 FAB
export const destinations: { path: string; text: string; icon: IconName }[] = [
  { path: "/today", text: "今天", icon: "today" },
  { path: "/classroom", text: "课堂", icon: "classroom" },
  { path: "/companion", text: "同伴", icon: "chat" },
  { path: "/materials", text: "材料", icon: "book" },
  { path: "/me", text: "我", icon: "person" },
];

export const mobileDestinations = destinations;

export type CompanionCitationPayload = {
  title: string;
  text: string;
  topic?: string;
  currentObject?: CurrentObject | undefined;
  focusLabel?: string | undefined;
};

export const CITE_TO_COMPANION_EVENT = "mangekyo:cite-to-companion";

export function citeToCompanionDrawer(citation: CompanionCitationPayload) {
  window.dispatchEvent(new CustomEvent<CompanionCitationPayload>(CITE_TO_COMPANION_EVENT, { detail: citation }));
}

export const OPEN_HELP_SHEET_EVENT = "mangekyo:open-help";

export function openHelpSheet() {
  window.dispatchEvent(new CustomEvent(OPEN_HELP_SHEET_EVENT));
}

function applyThemeToDocument(theme: "light" | "dark") {
  document.documentElement.dataset.theme = theme;
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (meta) meta.content = theme === "dark" ? "#111412" : "#F8F9F5";
}

export function AppShell({
  route,
  active,
  breadcrumb,
  settings,
  chats,
  materials,
  onNavigate,
  onOpenSettings,
  onSavedMaterial,
  aiActivityRequest,
  companionCitation,
  running,
  children,
}: {
  route: string;
  active: string;
  breadcrumb: string[];
  settings: Settings | undefined;
  chats: Resource<ChatLink[]>;
  materials: Material[];
  onNavigate: (href: string, replace?: boolean) => void;
  onOpenSettings: () => void;
  onSavedMaterial: (href: string) => void;
  aiActivityRequest?: number | undefined;
  companionCitation?: (CompanionCitationPayload & { seq: number }) | undefined;
  running: boolean;
  children: ReactNode;
}) {
  const updates = useUpdates(30_000);
  const inProgress = busy(updates.data?.state?.status);
  useEffect(() => {
    if (!inProgress) return;
    const timer = window.setInterval(() => updates.refresh(), 1500);
    return () => window.clearInterval(timer);
  }, [inProgress, updates.refresh]);
  const [drawer, setDrawer] = useState<"none" | "ai" | "companion">("none");
  const [quickModal, setQuickModal] = useState<QuickModalMode | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [help, setHelp] = useState(false);
  const lastAiRequest = useRef(0);
  const citationSeq = useRef(0);
  const lastPropCitationSeq = useRef(0);
  const [activeCitation, setActiveCitation] = useState<(CompanionCitationPayload & { seq: number }) | undefined>(undefined);
  const [theme, setTheme] = useState<"light" | "dark">(() => {
    const saved = remembered("theme");
    if (saved === "light" || saved === "dark") return saved;
    return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  });

  useEffect(() => {
    if (!aiActivityRequest || aiActivityRequest === lastAiRequest.current) return;
    lastAiRequest.current = aiActivityRequest;
    setDrawer("ai");
  }, [aiActivityRequest]);

  useEffect(() => {
    if (!companionCitation || companionCitation.seq === lastPropCitationSeq.current) return;
    lastPropCitationSeq.current = companionCitation.seq;
    setActiveCitation({ ...companionCitation, seq: ++citationSeq.current });
    setDrawer("companion");
  }, [companionCitation]);

  useEffect(() => {
    function onCite(event: Event) {
      const detail = (event as CustomEvent<CompanionCitationPayload>).detail;
      if (!detail || typeof detail.title !== "string" || typeof detail.text !== "string") return;
      setActiveCitation({ ...detail, seq: ++citationSeq.current });
      setDrawer("companion");
    }
    window.addEventListener(CITE_TO_COMPANION_EVENT, onCite);
    return () => window.removeEventListener(CITE_TO_COMPANION_EVENT, onCite);
  }, []);

  useEffect(() => {
    function onOpenHelp() {
      setHelp(true);
    }
    window.addEventListener(OPEN_HELP_SHEET_EVENT, onOpenHelp);
    return () => window.removeEventListener(OPEN_HELP_SHEET_EVENT, onOpenHelp);
  }, []);

  useEffect(() => {
    applyThemeToDocument(theme);
  }, [theme]);

  useEffect(() => {
    const query = window.matchMedia?.("(prefers-color-scheme: dark)");
    if (!query) return;
    function syncSystemTheme() {
      if (!remembered("theme")) setTheme(query.matches ? "dark" : "light");
    }
    query.addEventListener("change", syncSystemTheme);
    return () => query.removeEventListener("change", syncSystemTheme);
  }, []);

  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (isImeComposing(event) || event.defaultPrevented) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setDrawer("none");
        setPaletteOpen(open => !open);
      }
      if (event.key === "Escape") setDrawer("none");
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, []);

  function switchTheme() {
    const next = theme === "dark" ? "light" : "dark";
    setTheme(next);
    remember("theme", next);
  }

  function navigate(href: string) {
    setDrawer("none");
    setQuickModal(null);
    setPaletteOpen(false);
    onNavigate(href);
  }

  function interceptLinks(event: MouseEvent<HTMLDivElement>) {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    const target = event.target instanceof Element ? event.target.closest("a[href]") : null;
    if (!(target instanceof HTMLAnchorElement)) return;
    if (target.target && target.target !== "_self") return;
    if (target.hasAttribute("download")) return;
    const rawHref = target.getAttribute("href");
    if (!rawHref || rawHref.startsWith("#")) return;
    let url: URL;
    try {
      url = new URL(target.href, window.location.origin);
    } catch {
      return;
    }
    if (url.origin !== window.location.origin) return;
    const href = url.pathname + url.search + url.hash;
    if (!isSafeInternalHref(href)) return;
    event.preventDefault();
    navigate(href);
  }

  // 专注态（做卷 / 背诵 / 原句回看 / 短练 / 进行中课堂）：全端隐藏主导航，保留唯一返回 + 同伴协同入口。
  const focusingPaper =
    /^\/(?:papers\/[0-9A-HJKMNP-TV-Z]{26}(?:\?|\/|$)|memorize\/session(?:\?|$)|classroom\/(?:session(?:\?|\/|$)|[0-9A-HJKMNP-TV-Z]{26}(?:\?|\/|$)))/.test(route) ||
    (route.startsWith("/today?") && /[?&]kind=(?:vocab|pack)(?:&|$)/.test(route));
  const updateQuiet = focusingPaper || /^\/classroom(?:\/|$)/.test(route);
  const updateBadge = !updateQuiet && !!updates.data?.available;
  const stale = !!updates.boot && !!updates.served && updates.boot !== updates.served;
  const showMemoryReturn = location.pathname !== "/me/memory" &&
    new URLSearchParams(location.search).get("from") === "/me/memory";
  const onCompanionPage = route === "/companion" || route.startsWith("/companion?");
  const focusBackHref = route.startsWith("/today?")
    ? "/today"
    : active === "/materials"
      ? route.startsWith("/memorize") ? "/materials?tab=memorize" : "/materials?tab=papers"
      : active;

  const nav = (className: string) => (
    <nav className={className} aria-label="主导航">
      {destinations.map(destination => (
        <a
          key={destination.path}
          href={destination.path}
          aria-current={active === destination.path ? "page" : undefined}
          aria-label={
            destination.path === "/me" && updateBadge
              ? "我，有新版本可用"
              : destination.text
          }
        >
          <span className="rail-nav-pill">
            <Icon name={destination.icon} />
            {destination.path === "/me" && updateBadge && <i className="update-dot" aria-hidden="true" />}
          </span>
          <span className="rail-nav-label">{destination.text}</span>
        </a>
      ))}
    </nav>
  );

  return (
    <div className="product-shell" data-focus={focusingPaper || undefined} data-drawer={drawer} onClick={interceptLinks}>
      <a className="skip-content" href="#main-content">跳到正文</a>
      {!focusingPaper && (
        <aside className="side-rail" aria-label="全局导航">
          <a className="rail-brand" href="/today" aria-label="Mangekyō 首页">
            <Mark />
            <span className="rail-brand-name">Mangekyō</span>
          </a>
          <button className="rail-fab" type="button" onClick={() => setQuickModal("capture")} aria-label="交入材料">
            <Icon name="plus" />
            <span>交入</span>
          </button>
          {nav("rail-nav")}
          <div className="rail-utilities">
            <button type="button" onClick={() => setPaletteOpen(true)} aria-label="快速搜索与命令（⌘K）" title="快速搜索与命令（⌘K）">
              <Icon name="search" />
              <span className="rail-util-label">搜索</span>
            </button>
            <button
              type="button"
              onClick={switchTheme}
              aria-label={theme === "dark" ? "切换到浅色主题" : "切换到深色主题"}
              title={theme === "dark" ? "切换到浅色主题" : "切换到深色主题"}
            >
              <Icon name={theme === "dark" ? "sun" : "theme"} />
              <span className="rail-util-label">{theme === "dark" ? "浅色" : "深色"}</span>
            </button>
            <button type="button" onClick={() => setHelp(true)} aria-label="需要帮助" title="需要帮助">
              <Icon name="help" />
              <span className="rail-util-label">帮助</span>
            </button>
          </div>
        </aside>
      )}

      <div className="shell-body">
        <header className="app-top-bar">
          <div className="top-left">
            {focusingPaper && <a className="focus-back" href={focusBackHref}>‹ 返回{breadcrumb[0]}</a>}
            <nav className="breadcrumb" aria-label="当前位置">
              {breadcrumb.map((item, index) => (
                <span key={item + index}>
                  {index > 0 && <i className="breadcrumb-sep" aria-hidden="true">/</i>}
                  {index === 0 && breadcrumb.length > 1 && destinations.some(destination => destination.path === active)
                    ? <a href={active}>{item}</a> : item}
                </span>
              ))}
            </nav>
          </div>
          <div className="top-actions">
            {!focusingPaper && (
              <button
                type="button"
                className="icon-button top-mobile-capture"
                aria-label="交入材料"
                title="交入材料"
                onClick={() => setQuickModal("capture")}
              >
                <Icon name="plus" />
              </button>
            )}
            {!focusingPaper && (
              <button
                type="button"
                className="icon-button top-mobile-theme"
                onClick={switchTheme}
                aria-label={theme === "dark" ? "切换到浅色主题" : "切换到深色主题"}
                title={theme === "dark" ? "切换到浅色主题" : "切换到深色主题"}
              >
                <Icon name={theme === "dark" ? "sun" : "theme"} />
              </button>
            )}
            {!focusingPaper && running && (
              <button
                className="icon-button top-ai-dot"
                type="button"
                aria-pressed={drawer === "ai"}
                aria-label="后台整理进行中，点击查看状态"
                title="后台整理进行中"
                onClick={() => setDrawer(drawer === "ai" ? "none" : "ai")}
              >
                <i className="m3-breathe" aria-hidden="true" />
              </button>
            )}
            {!onCompanionPage && (
              <button
                className="drawer-switch"
                type="button"
                aria-pressed={drawer === "companion"}
                aria-label="学习同伴"
                onClick={() => setDrawer(drawer === "companion" ? "none" : "companion")}
              >
                <Icon name="chat" />
                <span className="drawer-switch-label">同伴</span>
              </button>
            )}
            {!focusingPaper && (
              <button className="icon-button top-settings-button" type="button" onClick={onOpenSettings} aria-label={updateBadge ? "学习设置，有新版本可用" : "学习设置"}>
                <Icon name="settings" />
                {updateBadge && <i className="update-dot" aria-hidden="true" />}
              </button>
            )}
          </div>
        </header>
        <main id="main-content" className="page-body">
          <OfflineStatus />
          {!updateQuiet && <UpdateReadyBar stale={stale} data={updates.data} />}
          {showMemoryReturn && (
            <nav aria-label="返回记忆网络">
              <a className="text-button" href="/me/memory">‹ 返回记忆网络</a>
            </nav>
          )}
          <div key={active} className="page-stage">
            {children}
          </div>
        </main>
      </div>

      {!focusingPaper && nav("mobile-nav")}

      <div className="drawer-scrim" data-open={drawer !== "none"} onClick={() => setDrawer("none")} aria-hidden="true" />
      <ErrorBoundary scope="drawer" resetKey={drawer === "ai" ? "ai-open" : "ai-closed"}>
        <AiActivityDrawer
          open={drawer === "ai"}
          onClose={() => setDrawer("none")}
          onNavigate={navigate}
        />
      </ErrorBoundary>
      <ErrorBoundary scope="drawer" resetKey={drawer === "companion" ? "cmp-open" : "cmp-closed"}>
        <CompanionDrawer
          open={drawer === "companion"}
          route={route}
          pageLabel={breadcrumb.join(" / ") || "今天"}
          settings={settings}
          chats={chats}
          onClose={() => setDrawer("none")}
          onOpenCompanion={navigate}
          onOpenSettings={() => {
            setDrawer("none");
            onOpenSettings();
          }}
          pendingCitation={activeCitation}
        />
      </ErrorBoundary>
      {quickModal && (
        <QuickCaptureModal
          initialMode={quickModal}
          materials={materials}
          chats={chats.data ?? []}
          onClose={() => setQuickModal(null)}
          onSaved={href => {
            setQuickModal(null);
            onSavedMaterial(href);
          }}
          onNavigate={navigate}
        />
      )}
      {paletteOpen && (
        <Suspense fallback={null}>
          <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)} onNavigate={navigate} />
        </Suspense>
      )}
      {help && <HelpSheet onClose={() => setHelp(false)} />}
      <UndoToastHost />
    </div>
  );
}
