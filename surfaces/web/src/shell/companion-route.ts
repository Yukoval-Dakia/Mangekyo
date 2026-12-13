import { useEffect, useMemo, useState } from 'react';
import { api, type Settings } from '../api';
import { chatRoute, type Route } from '../model-route';

export function providerDisplayName(settings: Settings | undefined, route: Route | undefined): string | null {
  const label = settings?.providers.find(p => p.id === route?.providerId)?.label.trim();
  if (label) return label;
  if (!route) return null;
  try {
    const host = new URL(route.baseUrl).hostname.toLowerCase();
    return ['localhost', '127.0.0.1', '[::1]', '::1'].includes(host) ? '本机模型' : host.replace(/^www\./, '').split('.')[0] || null;
  } catch { return null; }
}

const sameRoute = (a: Route | undefined, b: Route | undefined) => a === b ||
  Boolean(a && b && a.providerId === b.providerId && a.model === b.model &&
  a.baseUrl === b.baseUrl && a.accountRevision === b.accountRevision);

export function useCompanionRoute(allSettings: Settings | undefined, {
  preparing, hasSource, hasShared, accountConflict,
}: {
  preparing: boolean;
  hasSource: boolean;
  hasShared: boolean;
  accountConflict: boolean;
}) {
  const task = preparing ? 'preparation' : 'companion';
  const [routeState, setRouteState] = useState(() => ({
    route: allSettings && chatRoute(allSettings, task),
    reviewing: false,
    loading: false,
    error: '',
  }));
  const patchRoute = (p: Partial<typeof routeState>) => setRouteState(prev => ({ ...prev, ...p }));
  useEffect(() => {
    if (allSettings) setRouteState(prev => prev.route ? prev : { ...prev, route: chatRoute(allSettings, task) });
  }, [allSettings, task]);

  async function reviewNewRoute() {
    patchRoute({ loading: true, error: '' });
    try {
      const next = chatRoute(await api<Settings>('/settings'), task);
      if (!next || ((hasSource || accountConflict) && !next.accountRevision)) throw new Error();
      setRouteState({ route: next, reviewing: true, loading: false, error: '' });
    } catch { patchRoute({ loading: false, error: '暂时读不到当前模型配置，请打开学习设置确认后再试。' }); }
  }
  const { route, reviewing: reviewingRoute, loading: loadingRoute, error: routeError } = routeState;
  const routeUnavailable = !route || ((hasSource || hasShared) && !route.accountRevision);
  const routeChanged = useMemo(() => Boolean(allSettings && !sameRoute(route, chatRoute(allSettings, task))), [allSettings, route, task]);
  const sendBlocked = routeUnavailable || loadingRoute || (accountConflict && !reviewingRoute);

  return {
    route, reviewingRoute, loadingRoute, routeError, routeUnavailable, routeChanged, sendBlocked,
    reviewNewRoute, finishReview: () => patchRoute({ reviewing: false }),
  };
}
