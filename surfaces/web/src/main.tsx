import './styles/index.css';
import { createRoot } from 'react-dom/client';
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { api, type OnboardingStatus, type Session, type Settings } from './api';
import { builtinPackFromRoute } from './builtin-packs';
import {
  ReadState,
  SavedMaterial,
  EditDialog,
  materialPath,
  useResource,
  type Workspace,
  type ChatLink,
} from './workspace';
import { pendingErasures } from './erasure';
import { AppShell, destinations } from './shell/AppShell';
import { TodaySurface } from './today-v2/TodaySurface';
import { handleSpaNavigation } from './today-v2/shared';
import type { Duration } from './today-v2/today-types';
import type { CompanionCitation } from './workbook-v2';

(() => {
  try {
    const stored = localStorage.getItem('mangekyo:theme');
    const dark = stored === 'dark' || (!stored && window.matchMedia?.('(prefers-color-scheme: dark)').matches);
    const theme = dark ? 'dark' : 'light';
    document.documentElement.dataset.theme = theme;
    const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (meta) meta.content = dark ? '#111412' : '#F8F9F5';
  } catch {
    document.documentElement.dataset.theme = 'light';
  }
})();

const PrintPaper = lazy(() => import('./print-paper'));
const StudioTextbooks = lazy(() => import('./textbook/StudioTextbooks'));
const IssuedPapers = lazy(() => import('./issued-papers'));
const WorkbookSurface = lazy(() => import('./workbook-v2').then(m => ({ default: m.WorkbookSurface })));
const PaperList = lazy(() => import('./workbook-v2/PaperList').then(m => ({ default: m.PaperList })));
const PaperAuthorPage = lazy(() => import('./workbook-v2/PaperAuthorPage').then(m => ({ default: m.PaperAuthorPage })));
const MaterialsPage = lazy(() => import('./materials-page').then(m => ({ default: m.MaterialsPage })));
const OnboardingSurface = lazy(() => import('./onboarding').then(m => ({ default: m.OnboardingSurface })));
const IntakeSurface = lazy(() => import('./today-v2/IntakeSurface').then(m => ({ default: m.IntakeSurface })));
const MeSurface = lazy(() => import('./me-v2').then(m => ({ default: m.MeSurface })));
const MemoryOverviewPanel = lazy(() => import('./memory-overview').then(m => ({ default: m.MemoryOverviewPanel })));
const MemorizePage = lazy(() => import('./memorize/MemorizePage').then(m => ({ default: m.MemorizePage })));
const Companion = lazy(() => import('./companion').then(m => ({ default: m.Companion })));
const ClassroomStart = lazy(() => import('./classroom-start').then(m => ({ default: m.ClassroomStart })));
const ClassroomRoom = lazy(() => import('./classroom').then(m => ({ default: m.ClassroomRoom })));
const ClassroomPrint = lazy(() => import('./classroom-print').then(m => ({ default: m.ClassroomPrint })));
const SettingsDialog = lazy(() => import('./settings').then(m => ({ default: m.SettingsDialog })));
const NotionSettings = lazy(() => import('./notion-settings').then(m => ({ default: m.NotionSettings })));
const TextbookAccessDialog = lazy(() => import('./workspace-access').then(m => ({ default: m.TextbookAccessDialog })));
const StarterLesson = lazy(() => import('./starter').then(m => ({ default: m.StarterLesson })));
const StarterPractice = lazy(() => import('./starter').then(m => ({ default: m.StarterPractice })));
const WorkspaceLibrary = lazy(() => import('./workspace-records').then(m => ({ default: m.WorkspaceLibrary })));
const WorkspaceRecord = lazy(() => import('./workspace-records').then(m => ({ default: m.WorkspaceRecord })));
const Organizer = lazy(() => import('./organizer').then(m => ({ default: m.Organizer })));
const Mistakes = lazy(() => import('./review').then(m => ({ default: m.Mistakes })));
const RetentionPosttests = lazy(() => import('./retention-posttests').then(m => ({ default: m.RetentionPosttests })));
const VocabRehearsal = lazy(() => import('./today-v2/VocabRehearsal').then(m => ({ default: m.VocabRehearsal })));

function useAiRunning(): boolean {
  const [running, setRunning] = useState(false);
  useEffect(() => {
    let controller: AbortController | undefined;
    function refresh() {
      if (document.hidden) return;
      controller?.abort();
      const { signal } = (controller = new AbortController());
      void api<{ running?: { state?: string }[] }>('/ai/activity', { signal, cache: 'no-store' })
        .then(activity => {
          if (!signal.aborted) setRunning((activity.running ?? []).some(item => item.state === 'running' || item.state === 'queued'));
        })
        .catch(() => { if (!signal.aborted) setRunning(false); });
    }
    refresh();
    const timer = window.setInterval(refresh, 30_000);
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('online', refresh);
    return () => {
      controller?.abort();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('online', refresh);
    };
  }, []);
  return running;
}

function TodayActivityRedirect({ kind, id, rev, onNavigate }: {
  kind: 'activity' | 'pack'; id: string; rev: number; onNavigate: (href: string, replace?: boolean) => void;
}) {
  const [error, setError] = useState('');
  useEffect(() => {
    if (kind === 'pack') { onNavigate('/today', true); return; }
    const controller = new AbortController();
    const query = new URLSearchParams({ kind: 'activity', id, rev: String(rev) });
    void api<{ kind?: string; id?: string; rev?: number; href?: string }>('/today/open?' + query, { signal: controller.signal })
      .then(value => {
        if (controller.signal.aborted) return;
        if (value.kind === 'activity' && value.id === id && value.rev === rev && typeof value.href === 'string') {
          const target = new URL(value.href, location.origin);
          if (target.origin === location.origin && target.pathname !== '/today') {
            if (/^\/papers\/[0-9A-HJKMNP-TV-Z]{26}$/.test(target.pathname)) target.searchParams.set('from', '/today');
            onNavigate(target.pathname + target.search + target.hash, true);
            return;
          }
        }
        setError('活动版本或入口不符。');
      })
      .catch(() => { if (!controller.signal.aborted) setError('无法打开这个活动，请返回今天重试。'); });
    return () => controller.abort();
  }, [kind, id, rev, onNavigate]);
  if (error) return <p role="alert">{error} <a href="/today">返回今天</a></p>;
  return <p role="status">正在打开活动…</p>;
}

function hasTodayActivity(params: URLSearchParams): boolean {
  const kind = params.get('kind');
  const rev = Number(params.get('rev'));
  return (kind === 'pack' || kind === 'activity' || kind === 'vocab') && Boolean(params.get('id')) && Number.isSafeInteger(rev) && rev > 0;
}

const routeAliases: Record<string, string> = { '/': '/today', '/plan': '/today', '/workbook': '/papers' };
const ONBOARDING_DISMISSED_KEY = 'mangekyo:onboarding-dismissed:v1';

function readRoute() {
  return { pathname: location.pathname, search: location.search };
}

function resolveBreadcrumb(path: string, search: string, paperFromToday: boolean): string[] {
  if (path === '/today' || path === '/plan') return ['今天'];
  if (path === '/memorize') return ['材料', '词书与背诵'];
  if (path === '/memorize/session') return ['材料', '词书与背诵', '背诵'];
  if (path === '/onboarding') return ['快速设置'];
  if (path === '/companion') return ['同伴'];
  if (path === '/me') return ['我'];
  if (path === '/me/memory') return ['我', '记忆网络'];
  if (path === '/materials') {
    const params = new URLSearchParams(search);
    if (params.get('pack')) {
      return params.get('kind') === 'practice' ? ['材料', '内置练习'] : ['材料', '内置讲义'];
    }
    return ['材料'];
  }
  if (path === '/materials/workspace') return ['材料', '学习记录'];
  if (path.startsWith('/materials/records/')) return ['材料', '记录详情'];
  if (path === '/materials/riding') return ['材料', '示例讲义'];
  if (path.startsWith('/materials/saved/')) return ['材料', '已存材料'];
  if (path === '/textbooks') return ['材料', '教材'];
  if (path === '/textbooks/page') return ['材料', '教材编辑'];
  if (path === '/intake') return ['材料', '交入'];
  if (path === '/review') return ['材料', '错题回看'];
  if (path === '/notes') return ['材料', '笔记'];
  if (path === '/papers/issued') return ['材料', '已发试卷'];
  if (path === '/papers' || path.startsWith('/papers/')) return [paperFromToday ? '今天' : '材料', '试卷'];
  if (path.startsWith('/practice/')) return ['材料', '练习'];
  if (path === '/classroom' || path.startsWith('/classroom/')) return ['课堂'];
  return ['今天'];
}

function App() {
  const [routeState, setRouteState] = useState(readRoute);
  const [legacyError, setLegacyError] = useState(false);
  const [onboardingDismissed, setOnboardingDismissed] = useState(() => {
    try { return sessionStorage.getItem(ONBOARDING_DISMISSED_KEY) === '1'; } catch { return false; }
  });
  const navigate = useCallback((href: string, replace = false) => {
    const target = new URL(href, location.origin);
    if (location.pathname === '/onboarding' && (target.pathname === '/today' || target.pathname === '/')) {
      try { sessionStorage.setItem(ONBOARDING_DISMISSED_KEY, '1'); } catch {}
      setOnboardingDismissed(true);
    }
    const nextUrl = target.pathname + target.search + target.hash;
    const samePath = target.pathname === location.pathname;
    if (replace) history.replaceState(null, '', nextUrl);
    else if (!samePath || target.search !== location.search || target.hash !== location.hash) {
      history.pushState(null, '', nextUrl);
    }
    setRouteState({ pathname: target.pathname, search: target.search });
    if (!target.hash && !samePath) window.scrollTo(0, 0);
  }, []);
  const dismissOnboarding = useCallback(() => {
    try { sessionStorage.setItem(ONBOARDING_DISMISSED_KEY, '1'); } catch {}
    setOnboardingDismissed(true);
    navigate('/today');
  }, [navigate]);

  useEffect(() => {
    const handlePop = () => setRouteState(readRoute());
    window.addEventListener('popstate', handlePop);
    return () => window.removeEventListener('popstate', handlePop);
  }, []);

  const legacy = routeState.pathname === '/' ? new URLSearchParams(routeState.search).get('session') : null;

  const path = routeAliases[routeState.pathname] ?? routeState.pathname;

  useEffect(() => {
    if (path !== routeState.pathname && !legacy) navigate(path + routeState.search + location.hash, true);
  }, [path, routeState.pathname, routeState.search, legacy, navigate]);
  useEffect(() => {
    if (path === '/classroom/first45') navigate('/classroom', true);
  }, [path, navigate]);
  useEffect(() => {
    // 旧深链兼容：材料页的「试卷与课堂」混合子页已彻底拆分，老链接统一落到独立课堂。
    if (path === '/materials') {
      const query = new URLSearchParams(routeState.search);
      if (query.get('tab') !== 'classroom' && query.get('view') !== 'classroom') return;
      query.delete('tab');
      query.delete('view');
      navigate(`/classroom${query.size ? '?' + query : ''}${location.hash}`, true);
    }
  }, [path, routeState.search, navigate]);
  useEffect(() => {
    // Wave E：/memorize 软重定向到材料页「词书与记忆库」分区；/memorize/session 保留专注舞台。
    if (routeState.pathname === '/memorize') navigate('/materials?tab=memorize', true);
  }, [routeState.pathname, navigate]);

  const printPaperMatch = /^\/papers\/([0-9A-HJKMNP-TV-Z]{26})\/print$/.exec(path);
  const builtinPack = builtinPackFromRoute(path, routeState.search);
  const routeKey = path + routeState.search;
  const paperDetail = /^\/papers\/[0-9A-HJKMNP-TV-Z]{26}$/.test(path);
  const paperFromToday = paperDetail && new URLSearchParams(routeState.search).get('from') === '/today';
  const memorizeFromToday = path === '/memorize/session' && new URLSearchParams(routeState.search).get('from') === '/today';
  const active = paperFromToday || memorizeFromToday ? '/today' :
    path === '/classroom' || path.startsWith('/classroom/') ? '/classroom' :
    path === '/companion' ? '/companion' :
    ['/materials','/papers','/practice','/intake','/notes','/review','/textbooks','/memorize'].some(group => path === group || path.startsWith(group+'/'))
      ? '/materials'
      : path === '/me' || path === '/me/memory' || path === '/onboarding'
      ? '/me'
      : '/today';
  const surfaceKey = active.slice(1);
  const section = destinations.find((x) => x.path === active)?.text ?? '今天';
  const breadcrumb = resolveBreadcrumb(path, routeState.search, paperFromToday);
  const [dialog, setDialog] = useState<'settings' | 'textbook-access' | 'material' | 'goal' | null>(null);
  const [textbookVersion, setTextbookVersion] = useState(0);
  const [notice, setNotice] = useState('');
  const opener = useRef<HTMLElement | null>(null);
  const posttest = path === '/today' ? new URLSearchParams(routeState.search).get('posttest') : null;
  const [aiActivityRequest, setAiActivityRequest] = useState(0);
  const [companionCitation, setCompanionCitation] = useState<
    | { title: string; text: string; topic?: string; seq: number; currentObject?: import('./current-record').CurrentObject | undefined; focusLabel?: string | undefined }
    | undefined
  >(undefined);
  const needsOverview = !printPaperMatch && posttest === null && !paperDetail;
  const library = useResource<Workspace>(needsOverview ? '/workspace' : null);
  const chats = useResource<ChatLink[]>(needsOverview ? '/conversations' : null);
  const settings = useResource<Settings>(!printPaperMatch && posttest === null ? '/settings' : null);
  const onboarding = useResource<OnboardingStatus>(needsOverview ? '/onboarding/status' : null);
  const aiRunning = useAiRunning();
  const todayParamsObj = path === '/today' ? new URLSearchParams(routeState.search) : null;
  const shouldGateTodayToOnboarding =
    path === '/today' &&
    posttest === null &&
    !hasTodayActivity(todayParamsObj!) &&
    todayParamsObj!.get('debugPack') !== '1' &&
    !onboardingDismissed;
  const redirectTodayToOnboarding = shouldGateTodayToOnboarding && Boolean(onboarding.data && (onboarding.data.needsOnboarding ?? !onboarding.data.completed));
  const checkingOnboarding = shouldGateTodayToOnboarding && onboarding.data === undefined && !onboarding.error;
  useEffect(() => {
    if (redirectTodayToOnboarding) navigate('/onboarding', true);
  }, [redirectTodayToOnboarding, navigate]);
  useEffect(() => {
    document.title = (breadcrumb[breadcrumb.length - 1] ?? section) + ' · Mangekyō';
  }, [breadcrumb, section]);
  useEffect(() => {
    if (!legacy) return;
    setLegacyError(false);
    const c = new AbortController();
    api<Session>('/sessions/' + encodeURIComponent(legacy), { signal: c.signal })
      .then((s) => {
        if (c.signal.aborted) return;
        navigate(
          (['riding', 'companion'].includes(s.caseId) ? '/companion' : '/classroom') +
            '?session=' +
            encodeURIComponent(s.id),
          true,
        );
      })
      .catch(() => {
        if (!c.signal.aborted) setLegacyError(true);
      });
    return () => c.abort();
  }, [legacy, navigate]);

  if (printPaperMatch?.[1]) {
    return (
      <Suspense fallback={<p role="status">正在打开打印卷…</p>}>
        <PrintPaper id={printPaperMatch[1]} />
      </Suspense>
    );
  }

  function open(kind: 'settings' | 'textbook-access' | 'material' | 'goal') {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setNotice('');
    setDialog(kind);
  }
  function citeToCompanion(citation: {
    title: string;
    text: string;
    topic?: string;
    currentObject?: import('./current-record').CurrentObject | undefined;
    focusLabel?: string | undefined;
  }) {
    setCompanionCitation({ ...citation, seq: Date.now() });
  }
  function citeWorkbookToCompanion(citation: CompanionCitation) {
    if (citation.kind === 'question') {
      citeToCompanion({
        title: citation.title,
        text: citation.excerpt,
        ...(citation.focusLabel ? { focusLabel: citation.focusLabel } : {}),
        ...(citation.currentObject ? { currentObject: citation.currentObject } : {}),
      });
    } else {
      citeToCompanion({
        title: citation.title,
        text: `手写过程图附件 ${citation.originalId}（第 ${citation.rev} 版）`,
        ...(citation.title ? { focusLabel: citation.title } : {}),
      });
    }
  }
  function close() {
    if (path === '/textbooks/page' && (dialog === 'textbook-access' || dialog === 'settings')) setTextbookVersion(n => n + 1);
    setDialog(null);
    opener.current?.focus();
  }
  let content;
  if (legacy)
    content = legacyError ? (
      <p>
        无法打开这次对话。<a href="/companion">返回同伴</a>
      </p>
    ) : (
      <p role="status">正在打开对话…</p>
    );
  else if (path === '/today') {
    const params = todayParamsObj!;
    const modeParam = params.get('mode');
    const mode = modeParam === 'one-hand' || modeParam === 'voice' ? modeParam : 'any';
    const durationParam = params.get('duration');
    const duration: Duration | undefined =
      durationParam === '3min' || durationParam === '5min' || durationParam === '15min' || durationParam === '30min+' || durationParam === '45min+' ? durationParam : undefined;
    if (posttest !== null) content = <RetentionPosttests key={routeKey} selected={posttest} />;
    else if (hasTodayActivity(params)) {
      const kind = params.get('kind');
      const id = params.get('id')!;
      const rev = Number(params.get('rev'));
      content = kind === 'vocab'
        ? <VocabRehearsal key={routeKey} id={id} rev={rev} mode={mode} duration={duration} />
        : <TodayActivityRedirect key={routeKey} kind={kind === 'pack' ? 'pack' : 'activity'} id={id} rev={rev} onNavigate={navigate} />;
    }
    else if (checkingOnboarding) content = <p role="status">正在准备学习空间…</p>;
    else if (redirectTodayToOnboarding) content = (
      <OnboardingSurface
        key="onboarding"
        onNavigate={navigate}
        onOpenSettings={() => open('settings')}
        onSkip={dismissOnboarding}
        onApplied={() => {
          try { sessionStorage.removeItem(ONBOARDING_DISMISSED_KEY); } catch {}
          setOnboardingDismissed(false);
          library.reload();
          onboarding.reload();
        }}
      />
    );
    else {
      content = (
        <TodaySurface
          key={surfaceKey}
          mode={mode}
          {...(duration ? { duration } : {})}
          emptyLibrary={Boolean(library.data !== undefined && (library.data.materials ?? []).length === 0 && !(onboarding.data?.completed) && onboarding.data?.needsOnboarding !== false)}
          onNavigate={navigate}
          onOpenOnboarding={() => navigate('/onboarding')}
        />
      );
    }
  }
  else if (path === '/onboarding') content = (
    <OnboardingSurface
      key="onboarding"
      onNavigate={navigate}
      onOpenSettings={() => open('settings')}
      onSkip={dismissOnboarding}
      onApplied={() => {
        try { sessionStorage.removeItem(ONBOARDING_DISMISSED_KEY); } catch {}
        setOnboardingDismissed(false);
        library.reload();
        onboarding.reload();
      }}
    />
  );
  else if (builtinPack) content = builtinPack.kind === 'practice' ? <StarterPractice pack={builtinPack} /> : <StarterLesson pack={builtinPack} />;
  else if (path === '/materials') content = (
    <MaterialsPage
      key={surfaceKey}
      materials={library.data?.materials ?? []}
      onNavigate={navigate}
      onCaptureMaterial={() => navigate('/intake')}
      onOpenTextbookAccess={() => open('textbook-access')}
      onCiteToCompanion={citeToCompanion}
      settings={settings.data}
    />
  );
  else if (path === '/materials/workspace') content = <WorkspaceLibrary key={path} />;
  else if (path.startsWith('/materials/records/')) content = <WorkspaceRecord id={path.split('/')[3]!} />;
  else if (path === '/memorize') content = <p role="status">正在打开词书…</p>;
  else if (path === '/memorize/session') content = (
    <MemorizePage key={routeKey} search={routeState.search} onNavigate={navigate} />
  );
  else if (path === '/textbooks' || path === '/textbooks/page') content = (
    <Suspense fallback={<p role="status">正在打开教材…</p>}>
      <StudioTextbooks key={textbookVersion} openAccess={() => open('textbook-access')} openGoal={() => open('goal')} editor={path.endsWith('/page')} />
    </Suspense>
  );
  else if (path === '/intake') content = (
    <IntakeSurface onNavigate={navigate} onMaterialSaved={library.reload} />
  );
  else if (path === '/review') content = <Mistakes />;
  else if (path === '/papers/issued') content = <IssuedPapers />;
  else if (path === '/papers' || path.startsWith('/papers/')) {
    const id = path.slice('/papers/'.length);
    if (!id) content = <PaperList />;
    else if (id === 'new') {
      content = !library.data ? <ReadState resource={library} /> : (
        <PaperAuthorPage materials={library.data.materials ?? []} onNavigate={navigate} />
      );
    } else {
      content = <>
        {!paperDetail && <a className="text-button" href={'/papers/' + id + '/print'}>打开打印版</a>}
        <WorkbookSurface
          key={id}
          paperId={id}
          printHref={'/papers/' + id + '/print'}
          onCiteToCompanion={citeWorkbookToCompanion}
          onNavigateQuestion={navigate}
          modelSettings={settings}
        />
      </>;
    }
  }
  else if (path === '/notes') content = <Organizer key={path} section="notes" materials={library.data?.materials ?? []} />;
  else if (path.startsWith('/materials/saved/'))
    content = (
      <SavedMaterial
        library={library}
        id={path.slice('/materials/saved/'.length)}
        settings={settings.data}
        onNavigate={navigate}
      />
    );
  else if (path === '/classroom') {
    // 早期工程 Demo（/classroom/first45）已下线：统一回到正式开课入口。
    content = <ClassroomStart key="classroom" settings={settings.data} onNavigate={navigate} />;
  }
  else if (path === '/classroom/session' || /^\/classroom\/[0-9A-HJKMNP-TV-Z]{26}(?:\/print)?$/.test(path)) {
    const id = path === '/classroom/session' ? new URLSearchParams(routeState.search).get('id') ?? '' : path.split('/')[2]!;
    const preview = path.endsWith('/print');
    content = /^[0-9A-HJKMNP-TV-Z]{26}$/.test(id)
      ? <>{!preview && <div className="classroom-screen"><ClassroomRoom id={id} onOpenAiActivity={() => setAiActivityRequest(Date.now())} /></div>}<ClassroomPrint id={id} preview={preview} /></>
      : <p role="status">请从课堂选择要继续的课程。</p>;
  }
  else if (path === '/companion') content = <Companion key={surfaceKey} chats={chats} settings={settings.data} />;
  else if (path === '/me' || path === '/me/memory') {
    const erasureIds = pendingErasures();
    content = (
      <MeSurface
        key={surfaceKey}
        library={library}
        settings={settings.data}
        onNavigate={navigate}
        onOpenGoalEditor={() => open('goal')}
        onOpenSettings={() => open('settings')}
        renderMemoryOverview={() => (
          <Suspense fallback={<p role="status">正在加载记忆网络…</p>}>
            <MemoryOverviewPanel
              settings={settings.data}
              onNavigate={navigate}
            />
          </Suspense>
        )}
        renderNotionSettings={() => (
          <Suspense fallback={<p role="status">正在加载 Notion 设置…</p>}>
            <NotionSettings />
          </Suspense>
        )}
        renderErasure={() => (
          <div className="me-v2-stack">
            {erasureIds.length ? (
              <ul className="me-v2-erasure-list">
                {erasureIds.map(id => (
                  <li key={id}>
                    <a className="text-button" href={materialPath(id)}>
                      查看待核对的原件删除请求 · {id.slice(-6)}
                    </a>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="me-v2-empty-inline">暂无待核对的删除请求。</p>
            )}
            <p className="me-v2-foot">
              请在材料详情中发起原件的永久删除。
            </p>
          </div>
        )}
      />
    );
  }
  else content = (
    <section className="tv2" aria-label="页面不存在">
      <header className="tv2-bar">
        <div className="tv2-bar-title">
          <h1>这个页面不存在</h1>
          <span className="tv2-muted">地址可能已经变化。</span>
        </div>
      </header>
      <a className="tv2-btn tv2-btn--primary" href="/today" onClick={event => handleSpaNavigation(event, '/today', navigate)}>返回今天</a>
    </section>
  );
  return (
    <>
      <AppShell
        route={routeKey}
        active={active}
        breadcrumb={breadcrumb}
        settings={settings.data}
        chats={chats}
        materials={library.data?.materials ?? []}
        onNavigate={href => navigate(href)}
        onOpenSettings={() => open('settings')}
        aiActivityRequest={aiActivityRequest}
        running={aiRunning}
        companionCitation={companionCitation}
        onSavedMaterial={href => {
          library.reload();
          navigate(href);
        }}
      >
        <Suspense fallback={<p role="status">正在加载页面…</p>}>
          {content}
        </Suspense>
        <p className="visually-hidden" role="status">
          {notice}
        </p>
      </AppShell>
      <Suspense fallback={null}>
        {dialog === 'textbook-access' && <TextbookAccessDialog onClose={close} onNavigate={navigate} />}
        {dialog === 'settings' && (
          <SettingsDialog
            onOpenResearch={() => {
              close();
              navigate('/me?section=models');
            }}
            onClose={close}
            onSave={value => {
              settings.replace(value);
              setNotice('设置已保存。');
            }}
          />
        )}
      </Suspense>
      {(dialog === 'material' || dialog === 'goal') && (
        <EditDialog
          kind={dialog}
          currentGoal={library.data?.goal ?? ''}
          close={close}
          saved={(id) => {
            if (id) {
              close();
              library.reload();
              navigate(materialPath(id));
            } else {
              close();
              library.reload();
              setNotice('学习目标已保存。');
            }
          }}
        />
      )}
    </>
  );
}
const root = document.getElementById('root');
if (root) {
  createRoot(root).render(<App />);
}

if (import.meta.env.PROD && 'serviceWorker' in navigator)
  void navigator.serviceWorker.register('/offline-shell.js').catch(() => {});
