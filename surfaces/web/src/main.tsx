import './styles/index.css';
import { createRoot } from 'react-dom/client';
import { lazy, Suspense, useCallback, useEffect, useRef, useState, type ComponentType } from 'react';
import { api, type OnboardingStatus, type Session, type Settings } from './api';
import { watchNoteDrafts } from './organizer-drafts';
import { useClassroomPreparations } from './classroom-preparations';
import type { ClassroomSubmission } from './classroom-start';
import type { CurrentObject } from './current-record';
import { ErasureRequestsList } from './erasure';
import { syncVisualModeFromServer } from './presentation/visual-mode';
import { isUlid } from './shared/safe-values';
import { AppShell, destinations } from './shell/AppShell';
import { useAiActivity, type AiActivity } from './shell/aiActivity';
import { TodaySurface } from './today-v2';
import type { Duration, TodayMode } from './today-v2/today-types';
import { Button } from './ui';
import { ErrorBoundary } from './ui/ErrorBoundary';
import type { CompanionCitation } from './workbook-v2';
import { EditDialog, ReadState, SavedMaterial, useResource, type ChatLink, type Workspace } from './workspace';

(() => {
  try {
    const stored = localStorage.getItem('mangekyo:theme');
    const dark = stored === 'dark' || (!stored && window.matchMedia?.('(prefers-color-scheme: dark)').matches);
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (meta) meta.content = dark ? '#0E1210' : '#F3F6F0';
  } catch {
    document.documentElement.dataset.theme = 'light';
  }
})();

const lazyNamed = <M extends Record<K, ComponentType<any>>, K extends keyof M>(
  load: () => Promise<M>,
  key: K) => lazy(() => load().then(m => ({ default: m[key] })));

const PrintPaper = lazy(() => import('./print-paper'));
const StudioTextbooks = lazy(() => import('./textbook/StudioTextbooks'));
const IssuedPapers = lazy(() => import('./issued-papers'));
const StudioCritiqueSurface = lazy(() => import('./studio-critique/StudioCritiqueSurface'));
const WorkbookSurface = lazyNamed(() => import('./workbook-v2'), 'WorkbookSurface');
const PaperList = lazyNamed(() => import('./workbook-v2/PaperList'), 'PaperList');
const PaperAuthorPage = lazyNamed(() => import('./workbook-v2/PaperAuthorPage'), 'PaperAuthorPage');
const MaterialsPage = lazyNamed(() => import('./materials-page'), 'MaterialsPage');
const OnboardingSurface = lazyNamed(() => import('./onboarding'), 'OnboardingSurface');
const IntakeSurface = lazyNamed(() => import('./today-v2/IntakeSurface'), 'IntakeSurface');
const MeSurface = lazyNamed(() => import('./me-v2'), 'MeSurface');
const MemoryOverviewPanel = lazyNamed(() => import('./memory-overview'), 'MemoryOverviewPanel');
const MemorizePage = lazyNamed(() => import('./memorize/MemorizePage'), 'MemorizePage');
const Companion = lazyNamed(() => import('./companion'), 'Companion');
const ClassroomStart = lazyNamed(() => import('./classroom-start'), 'ClassroomStart');
const ClassroomRoom = lazyNamed(() => import('./classroom'), 'ClassroomRoom');
const ClassroomPrint = lazy(() => import('./classroom-print').then(m => ({ default: m.ClassroomPrint })));
const SettingsDialog = lazyNamed(() => import('./settings'), 'SettingsDialog');
const TextbookAccessDialog = lazyNamed(() => import('./workspace-access'), 'TextbookAccessDialog');
const WorkspaceLibrary = lazyNamed(() => import('./workspace-records'), 'WorkspaceLibrary');
const WorkspaceRecord = lazyNamed(() => import('./workspace-records'), 'WorkspaceRecord');
const Organizer = lazyNamed(() => import('./organizer'), 'Organizer');
const Mistakes = lazyNamed(() => import('./review'), 'Mistakes');
const RetentionPosttests = lazyNamed(() => import('./retention-posttests'), 'RetentionPosttests');
const VocabRehearsal = lazyNamed(() => import('./today-v2/VocabRehearsal'), 'VocabRehearsal');

const isRunningAi = (activity: AiActivity | undefined) =>
  Boolean(activity?.running.some(item => item.state === 'running' || item.state === 'queued'));

const subscribeAiActivity = (reload: (force?: boolean, silent?: boolean) => void) => {
  const onOnline = () => reload(false, true);
  window.addEventListener('online', onOnline);
  return () => window.removeEventListener('online', onOnline);
};

function useAiRunning(): boolean {
  const { activity } = useAiActivity({
    pollIntervalMs: current => (isRunningAi(current) ? 30_000 : 0),
    subscribe: subscribeAiActivity,
  });
  return isRunningAi(activity);
}

function TodayActivityRedirect({ kind, id, rev, attempt, item, onNavigate,
}: {
  attempt: string | null; item: string | null;
  kind: 'activity' | 'pack'; id: string; rev: number; onNavigate: (href: string, replace?: boolean) => void;
}) {
  const [error, setError] = useState('');
  useEffect(() => {
    if (kind === 'pack') { onNavigate('/today', true); return; }
    const ctrl = new AbortController();
    const q = new URLSearchParams({ kind: 'activity', id, rev: String(rev) });
    void api<{ kind?: string; id?: string; rev?: number; href?: string }>(`/today/open?${q}`, { signal: ctrl.signal })
      .then(v => {
        if (ctrl.signal.aborted) return;
        if (v.kind === 'activity' && v.id === id && v.rev === rev && typeof v.href === 'string') {
          const target = new URL(v.href, location.origin);
          if (target.origin === location.origin && target.pathname !== '/today') {
            if (/^\/papers\/[0-9A-HJKMNP-TV-Z]{26}$/.test(target.pathname)) {
              target.searchParams.set('from', '/today');
              if (attempt && item && target.pathname === `/papers/${id}`) {
                target.searchParams.set('attempt', attempt);
                target.searchParams.set('item', item);
              }
            }
            onNavigate(target.pathname + target.search + target.hash, true);
            return;
          }
        }
        setError('活动版本或入口不符。');
      })
      .catch(() => { if (!ctrl.signal.aborted) setError('无法打开这个活动，请返回今天重试。'); });
    return () => ctrl.abort();
  }, [kind, id, rev, attempt, item, onNavigate]);
  if (error) return (
      <p role="alert">{error} <a href="/today">返回今天</a></p>
    );
  return <p role="status">正在打开活动…</p>;
}

const ROUTE_ALIASES: Record<string, string> = {
  '/': '/today',
  '/plan': '/today',
  '/workbook': '/papers',
  '/inbox': '/intake',
  '/studio/critique': '/studio-critique',
};

const EXACT_BREADCRUMBS: Record<string, string[]> = {
  '/today': ['今天'],
  '/plan': ['今天'],
  '/memorize': ['材料', '词书与背诵'],
  '/memorize/session': ['材料', '词书与背诵', '背诵'],
  '/onboarding': ['开始'],
  '/companion': ['同伴'],
  '/me': ['我'],
  '/me/memory': ['我', '记忆网络'],
  '/materials/workspace': ['材料', '学习记录'],
  '/textbooks': ['材料', '教材'],
  '/textbooks/page': ['材料', '活教材'],
  '/intake': ['材料', '交入'],
  '/review': ['材料', '错题回看'],
  '/notes': ['材料', '笔记'],
  '/studio-critique': ['材料', '精修工作室'],
  '/studio/critique': ['材料', '精修工作室'],
  '/papers/issued': ['材料', '已发试卷'],
  '/classroom': ['课堂'],
};

const MATERIALS_GROUPS = ['/materials', '/papers', '/practice', '/intake', '/notes', '/review', '/textbooks', '/memorize', '/studio-critique',
];
const VALID_DURATIONS = new Set<Duration>(['3min', '5min', '15min', '30min+', '45min+']);
const readRoute = () => ({ pathname: location.pathname, search: location.search });

function hasTodayActivity(params: URLSearchParams): boolean {
  const kind = params.get('kind');
  const rev = Number(params.get('rev'));
  return (kind === 'pack' || kind === 'activity' || kind === 'vocab') && Boolean(params.get('id')) && Number.isSafeInteger(rev) && rev > 0;
}

function resolveBreadcrumb(path: string, search: string, paperFromToday: boolean): string[] {
  if (path === '/materials') {
    const params = new URLSearchParams(search);
    return params.get('pack') ? ['材料', params.get('kind') === 'practice' ? '内置练习' : '内置讲义'] : ['材料'];
  }
  const exact = EXACT_BREADCRUMBS[path];
  if (exact) return exact;
  if (path.startsWith('/materials/records/')) return ['材料', '记录详情'];
  if (path.startsWith('/materials/saved/')) return ['材料', '已存材料'];
  if (path.startsWith('/textbooks/')) return ['材料', '活教材'];
  if (path === '/papers' || path.startsWith('/papers/')) return [paperFromToday ? '今天' : '材料', '试卷'];
  if (path.startsWith('/practice/')) return ['材料', '练习'];
  if (path.startsWith('/classroom/')) return ['课堂'];
  return ['今天'];
}

function resolveCanonicalRedirect(pathname: string, path: string, search: string, legacy: string | null): string | null {
  if (path !== pathname && !legacy) return path + search + location.hash;
  if (path === '/classroom/first45') return '/classroom';
  const tbMatch = path.match(/^\/textbooks\/([^/]+)$/);
  if (tbMatch && tbMatch[1] !== 'page') {
    const anchor = new URLSearchParams(location.hash.slice(1));
    if (!anchor.has('textbook')) {
      anchor.set('textbook', tbMatch[1]!);
      const query = new URLSearchParams(search);
      for (const key of ['rev', 'block', 'warmStart', 'warmRev']) {
        const value = query.get(key);
        if (value !== null && !anchor.has(key)) anchor.set(key, value);
      }
    }
    return `/textbooks/page${search}#${anchor}`;
  }
  if (path === '/materials') {
    const q = new URLSearchParams(search);
    if (q.get('tab') === 'classroom' || q.get('view') === 'classroom') {
      q.delete('tab');
      q.delete('view');
      return `/classroom${q.size ? `?${q}` : ''}${location.hash}`;
    }
  }
  if (pathname === '/memorize') return '/materials?tab=memorize';
  return null;
}

type CompanionCiteState = {
  title: string; text: string; topic?: string; seq: number;
  currentObject?: CurrentObject | undefined; focusLabel?: string | undefined;
  paperId?: string | undefined; paperRev?: number | undefined; itemId?: string | undefined;
};

function App() {
  useEffect(watchNoteDrafts, []);
  const [routeState, setRouteState] = useState(() => ({ ...readRoute(), seq: 0 }));
  const preparations = useClassroomPreparations();
  const classroomSubmission = useState<ClassroomSubmission>();
  const [legacyError, setLegacyError] = useState(false);
  const navigate = useCallback((href: string, replace = false) => {
    const target = new URL(href, location.origin);
    const nextUrl = target.pathname + target.search + target.hash;
    const samePath = target.pathname === location.pathname;
    const changedChapter = samePath && target.pathname === '/textbooks/page' && target.search === location.search &&
      target.hash !== location.hash;
    if (replace) history.replaceState(null, '', nextUrl);
    else if (!samePath || target.search !== location.search || target.hash !== location.hash) history.pushState(null, '', nextUrl);
    setRouteState(prev => ({ pathname: target.pathname, search: target.search, seq: prev.seq + 1 }));
    if (changedChapter) window.dispatchEvent(new HashChangeEvent('hashchange'));
    if (!target.hash && !samePath) window.scrollTo(0, 0);
  }, []);

  useEffect(() => {
    const handlePop = () => setRouteState(prev => ({ ...readRoute(), seq: prev.seq + 1 }));
    window.addEventListener('popstate', handlePop);
    return () => window.removeEventListener('popstate', handlePop);
  }, []);

  const legacy = routeState.pathname === '/' ? new URLSearchParams(routeState.search).get('session') : null;
  const path = ROUTE_ALIASES[routeState.pathname] ?? routeState.pathname;

  useEffect(() => {
    const target = resolveCanonicalRedirect(routeState.pathname, path, routeState.search, legacy);
    if (target) navigate(target, true);
  }, [routeState.pathname, path, routeState.search, legacy, navigate]);

  const printPaperMatch = /^\/papers\/([0-9A-HJKMNP-TV-Z]{26})\/print$/.exec(path);
  const routeKey = path + routeState.search;
  const paperDetail = /^\/papers\/[0-9A-HJKMNP-TV-Z]{26}$/.test(path);
  const searchParams = new URLSearchParams(routeState.search);
  const paperFromToday = paperDetail && searchParams.get('from') === '/today';
  const memorizeFromToday = path === '/memorize/session' && searchParams.get('from') === '/today';

  const active =
    paperFromToday || memorizeFromToday ? '/today'
      : path === '/classroom' || path.startsWith('/classroom/') ? '/classroom'
        : path === '/companion' ? '/companion'
          : MATERIALS_GROUPS.some(g => path === g || path.startsWith(`${g}/`)) ? '/materials'
            : path === '/me' || path === '/me/memory' || path === '/onboarding' ? '/me'
              : '/today';

  const surfaceKey = active.slice(1);
  const section = destinations.find(x => x.path === active)?.text ?? '今天';
  const breadcrumb = resolveBreadcrumb(path, routeState.search, paperFromToday);
  const [dialog, setDialog] = useState<'settings' | 'textbook-access' | 'goal' | null>(null);
  const [textbookVersion, setTextbookVersion] = useState(0);
  const [notice, setNotice] = useState('');
  const opener = useRef<HTMLElement | null>(null);
  const posttest = path === '/today' ? searchParams.get('posttest') || null : null;
  const [captureRequest, requestCapture] = useState(0);
  const [aiActivityRequest, setAiActivityRequest] = useState(0);
  const [companionCitation, setCompanionCitation] = useState<CompanionCiteState | undefined>(undefined);

  const needsOverview = !printPaperMatch && posttest === null && !paperDetail;
  const library = useResource<Workspace>(needsOverview ? '/workspace' : null);
  const chats = useResource<ChatLink[]>(needsOverview ? '/conversations' : null);
  const settings = useResource<Settings>(!printPaperMatch && posttest === null ? '/settings' : null);
  const onboarding = useResource<OnboardingStatus>(needsOverview ? '/onboarding/status' : null);
  const refreshOverview = () => {
    library.reload();
    onboarding.reload();
  };
  const aiRunning = useAiRunning();

  useEffect(() => {
    if (settings.data?.visualMode !== undefined) {
      syncVisualModeFromServer(settings.data.visualMode);
    }
  }, [settings.data?.visualMode]);

  useEffect(() => {
    document.title = `${breadcrumb[breadcrumb.length - 1] ?? section} · Mangekyō`;
  }, [breadcrumb, section]);

  useEffect(() => {
    if (!legacy) return;
    setLegacyError(false);
    const c = new AbortController();
    api<Session>(`/sessions/${encodeURIComponent(legacy)}`, { signal: c.signal })
      .then(s => {
        if (c.signal.aborted) return;
        const target = ['companion', 'riding'].includes(s.caseId)
          ? `/companion?session=${encodeURIComponent(s.id)}`
          : `/classroom/session?id=${encodeURIComponent(s.id)}`;
        navigate(target, true);
      })
      .catch(() => { if (!c.signal.aborted) setLegacyError(true); });
    return () => c.abort();
  }, [legacy, navigate]);

  if (printPaperMatch?.[1]) {
    return (
      <Suspense fallback={<p role="status">正在打开打印卷…</p>}>
        <PrintPaper id={printPaperMatch[1]} />
      </Suspense>
    );
  }

  function open(kind: 'settings' | 'textbook-access' | 'goal') {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setNotice('');
    setDialog(kind);
  }

  function citeToCompanion(citation: Omit<CompanionCiteState, 'seq'>) {
    setCompanionCitation({ ...citation, seq: Date.now() });
  }

  function citeWorkbookToCompanion(citation: CompanionCitation) {
    if (citation.kind === 'question') {
      citeToCompanion({
        title: citation.title, text: citation.excerpt,
        ...(citation.focusLabel ? { focusLabel: citation.focusLabel } : {}),
        ...(citation.currentObject ? { currentObject: citation.currentObject } : {}),
        ...(citation.paperId ? { paperId: citation.paperId } : {}),
        ...(citation.paperRev !== undefined ? { paperRev: citation.paperRev } : {}),
        ...(citation.itemId ? { itemId: citation.itemId } : {}),
      });
    } else {
      citeToCompanion({
        title: citation.title, text: `手写过程图附件 ${citation.originalId}（第 ${citation.rev} 版）`,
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
  if (legacy) {
    content = legacyError
      ? (
      <p>无法打开这次对话。<a href="/companion">返回同伴</a></p>
    ) : (
      <p role="status">正在打开对话…</p>
    );
  } else if (path === '/today') {
    const modeParam = searchParams.get('mode');
    const mode: TodayMode =
      modeParam === 'one-hand' || modeParam === 'voice' || modeParam === 'roam' ? modeParam
        : modeParam === 'listen_only' ? 'roam' : 'any';
    const durParam = searchParams.get('duration') as Duration | null;
    const duration = durParam && VALID_DURATIONS.has(durParam) ? durParam : undefined;
    if (posttest !== null) {
      content = <RetentionPosttests key={routeKey} selected={posttest} />;
    } else if (hasTodayActivity(searchParams)) {
      const kind = searchParams.get('kind');
      const id = searchParams.get('id')!;
      const rev = Number(searchParams.get('rev'));
      content = kind === 'vocab'
        ? (
          <VocabRehearsal key={routeKey} id={id} rev={rev} mode={mode} duration={duration} />
        ) : (
          <TodayActivityRedirect key={routeKey} kind={kind === 'pack' ? 'pack' : 'activity'} id={id} rev={rev}
            attempt={searchParams.get('attempt')} item={searchParams.get('item')} onNavigate={navigate} />
        );
    } else {
      content = (
        <TodaySurface
          posttests={<Suspense fallback={null}><RetentionPosttests /></Suspense>}
          key={surfaceKey} mode={mode} {...(duration ? { duration } : {})}
          emptyLibrary={Boolean(
            onboarding.data && !onboarding.data.hasDisciplines && !onboarding.data.hasConcepts &&
            (onboarding.data.hasGoal || (library.data && (library.data.materials ?? []).length === 0))
          )}
          onNavigate={navigate} hasModel={onboarding.data?.hasModel}
          onOpenSettings={() => open('settings')}
          onLibrarySaved={refreshOverview}
        />
      );
    }
  } else if (path === '/onboarding') {
    content = (
      <OnboardingSurface
        key="onboarding" onNavigate={navigate} onOpenSettings={() => open('settings')}
        hasModel={onboarding.data?.hasModel}
        status={onboarding.data}
        onApplied={refreshOverview}
      />
    );
  } else if (path === '/materials') {
    content = (
      <MaterialsPage
        key={surfaceKey} materials={library.data?.materials ?? []} onNavigate={navigate}
        onCaptureMaterial={() => requestCapture(seq => seq + 1)} onOpenTextbookAccess={() => open('textbook-access')}
        onRefreshMaterials={library.reload} onCiteToCompanion={citeToCompanion} settings={settings.data}
      />
    );
  } else if (path === '/materials/workspace') {
    content = <WorkspaceLibrary key={path} />;
  } else if (path.startsWith('/materials/records/')) {
    content = <WorkspaceRecord id={path.split('/')[3]!} />;
  } else if (path === '/memorize') {
    content = <p role="status">正在打开词书…</p>;
  } else if (path === '/memorize/session') {
    content = <MemorizePage key={routeKey} search={routeState.search} onNavigate={navigate} />;
  } else if (path.startsWith('/textbooks/') && path !== '/textbooks/page') {
    content = <p role="status">正在定位教材章节…</p>;
  } else if (path === '/textbooks' || path === '/textbooks/page') {
    content = (
      <Suspense fallback={<p role="status">正在打开教材…</p>}>
        <StudioTextbooks key={`${textbookVersion}:${routeKey}`} openAccess={() => open('textbook-access')}
          openGoal={() => open('goal')} editor={path !== '/textbooks'} />
      </Suspense>
    );
  } else if (path === '/intake') {
    content = <IntakeSurface onNavigate={navigate} library={library} />;
  } else if (path === '/review') {
    content = <Mistakes onNavigate={navigate} />;
  } else if (path === '/papers/issued') {
    content = <IssuedPapers />;
  } else if (path === '/papers' || path.startsWith('/papers/')) {
    const id = path.slice('/papers/'.length);
    if (!id) content = <PaperList />;
    else if (id === 'new') {
      content = !library.data ? (
        <ReadState resource={library} />
      ) : (
        <PaperAuthorPage materials={library.data.materials ?? []} onNavigate={navigate} />
      );
    } else {
      content = (
        <>
          {!paperDetail && (
            <a className="text-button" href={`/papers/${id}/print`}>打开打印版</a>
          )}
          <WorkbookSurface key={routeKey} paperId={id} printHref={`/papers/${id}/print`}
            onCiteToCompanion={citeWorkbookToCompanion} onNavigateQuestion={navigate} modelSettings={settings} />
        </>
      );
    }
  } else if (path === '/notes') {
    content = <Organizer key={path} section="notes" materials={library.data?.materials ?? []} />;
  } else if (path === '/studio-critique' || path === '/studio/critique') {
    content = <StudioCritiqueSurface key={surfaceKey} />;
  } else if (path.startsWith('/materials/saved/')) {
    content = (
      <SavedMaterial library={library} id={path.slice('/materials/saved/'.length)} settings={settings.data} onNavigate={navigate} />
    );
  } else if (path === '/classroom') {
    content = <ClassroomStart preparations={preparations} search={routeState.search} submission={classroomSubmission}
      settings={settings.data} onNavigate={navigate} />;
  } else if (path === '/classroom/session' || /^\/classroom\/[0-9A-HJKMNP-TV-Z]{26}(?:\/print)?$/.test(path)) {
    const id = path === '/classroom/session' ? (searchParams.get('id') ?? '') : path.split('/')[2]!;
    const preview = path.endsWith('/print');
    content = isUlid(id) ? (
      preview ? (
        <ClassroomPrint key={id} id={id} />
      ) : (
        <div className="classroom-screen"><ClassroomRoom id={id} onOpenAiActivity={() => setAiActivityRequest(Date.now())} /></div>
      )
    ) : (
      <p role="status">请从课堂选择要继续的课程。</p>
    );
  } else if (path === '/companion') {
    content = (
      <Companion key={surfaceKey} search={routeState.search} navSeq={routeState.seq} chats={chats} settings={settings.data} onNavigate={navigate} />
    );
  } else if (path === '/me' || path === '/me/memory') {
    content = (
      <MeSurface
        key={surfaceKey} library={library} settings={settings.data} onNavigate={navigate}
        onOpenGoalEditor={() => open('goal')} onOpenSettings={() => open('settings')}
        renderMemoryOverview={() => (
          <Suspense fallback={<p role="status">正在加载记忆网络…</p>}><MemoryOverviewPanel settings={settings.data} onNavigate={navigate} /></Suspense>
        )}
        renderErasure={() => <ErasureRequestsList onNavigate={navigate} />}
      />
    );
  } else {
    content = (
      <section className="tv2" aria-label="页面不存在">
        <header className="tv2-bar">
          <div className="tv2-bar-title"><h1>这个页面不存在</h1><span className="tv2-muted">地址可能已经变化。</span></div>
        </header>
        <div className="tv2-focus-actions"><Button variant="filled" href="/today" onNavigate={navigate}>返回今天</Button></div>
      </section>
    );
  }

  return (
    <>
      <AppShell
        route={routeKey} navSeq={routeState.seq} active={active} breadcrumb={breadcrumb} settings={settings.data}
        chats={chats} materials={library.data?.materials ?? []} onNavigate={href => navigate(href)}
        onOpenSettings={() => open('settings')} aiActivityRequest={aiActivityRequest}
        running={aiRunning} companionCitation={companionCitation}
        captureRequest={captureRequest} onSavedMaterial={library.reload}
      >
        <ErrorBoundary scope="page" resetKey={routeKey} onNavigateHome={() => navigate('/')}>
          <Suspense fallback={<p role="status">正在加载页面…</p>}>{content}</Suspense>
        </ErrorBoundary>
        <p className="visually-hidden" role="status">{notice}</p>
      </AppShell>
      <Suspense fallback={null}>
        {dialog === 'textbook-access' && <TextbookAccessDialog onClose={close} onNavigate={navigate} />}
        {dialog === 'settings' && (
          <SettingsDialog
            onOpenResearch={() => { close(); navigate('/me?section=models'); }} onClose={close}
            onSave={value => {
              settings.replace(value);
              onboarding.reload();
              setNotice('设置已保存。');
            }}
          />
        )}
      </Suspense>
      {dialog === 'goal' && (
        <EditDialog
          currentGoal={library.data?.goal ?? ''} close={close}
          saved={() => {
            close();
            library.reload();
            setNotice('学习目标已保存。');
          }}
        />
      )}
    </>
  );
}

const root = document.getElementById('root');
if (root) createRoot(root).render(<ErrorBoundary scope="root"><App /></ErrorBoundary>);
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  void navigator.serviceWorker.register('/offline-shell.js').catch(() => {});
}
