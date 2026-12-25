import { useEffect, useMemo, useState } from 'react';
import { api, type Settings } from '../api';
import { chatRoute, type Route } from '../model-route';
import { isInternalServiceHost, modelDisplayName } from '../settings-draft';

export function providerDisplayName(settings: Settings | undefined, route: Route | undefined): string | null {
  if (!route) return null;
  const provider = settings?.providers.find(p => p.id === route.providerId);
  const label = provider?.label.trim() ?? '';
  const vendor = provider?.vendorName?.trim();
  const address = route.baseUrl.trim();
  const endpoint = address.includes('://') ? address : `http://${address.startsWith(':') ? 'localhost' : ''}${address}`;
  const url = URL.canParse(endpoint) ? new URL(endpoint) : undefined;
  const legacy = label.includes('本地代理') || vendor?.includes('本地代理');
  const parts = label.split('·').map(part => part.trim());
  if (legacy || url?.port === '3425' || (url && isInternalServiceHost(url.hostname))) {
    // 内网入口也可能转发到外部服务，不能承诺仅在本机处理。
    const suffix = parts.length > 1 ? parts.at(-1) : undefined;
    const model = [route.model, provider?.model, suffix].map(modelDisplayName)
      .find(name => name.length > 1 && !name.includes('本地代理'));
    if (model) return `当前已配置的同伴模型（${model}）`;
    if (!settings && url?.port === '11434' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return '本机模型';
    return '当前已配置的同伴模型';
  }
  const service = modelDisplayName(vendor) || url?.hostname;
  const clean = parts.map(modelDisplayName).filter(Boolean).join(' · ');
  if (!clean || clean === '默认模型') return service || null;
  if (parts.length === 1 && service && (clean !== label || label === route.model)) return `${service} · ${clean}`;
  return clean;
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
    reviewedSettings: undefined as Settings | undefined,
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
      const reviewedSettings = await api<Settings>('/settings', { cache: 'no-store' });
      const next = chatRoute(reviewedSettings, task);
      if (!next || ((hasSource || accountConflict) && !next.accountRevision)) throw new Error();
      setRouteState({ route: next, reviewedSettings, reviewing: true, loading: false, error: '' });
    } catch { patchRoute({ loading: false, error: '暂时读不到当前模型配置，请打开学习设置确认后再试。' }); }
  }
  const { route, reviewing: reviewingRoute, loading: loadingRoute, error: routeError } = routeState;
  const routeUnavailable = !route || ((hasSource || hasShared) && !route.accountRevision);
  const routeChanged = useMemo(() => Boolean(allSettings && !sameRoute(route, chatRoute(allSettings, task))), [allSettings, route, task]);
  const sendBlocked = routeUnavailable || loadingRoute || (accountConflict && !reviewingRoute);

  return {
    route, reviewingRoute, loadingRoute, routeError, routeUnavailable, routeChanged, sendBlocked,
    recipient: providerDisplayName(routeState.reviewedSettings ?? allSettings, route),
    reviewNewRoute, finishReview: () => patchRoute({ reviewing: false }),
  };
}
