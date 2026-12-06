import { useMemo } from 'react';
import { useMemorizeSession } from './useMemorizeSession';
import { SessionStage } from './SessionStage';
import { safeInternalHref } from '../shared/safe-navigation';
import './memorize.css';

/* /memorize/session 专注舞台：无底栏、零自评；队列来自 /api/memorize/session。
   /memorize 本身已在路由层软重定向到 /materials?tab=memorize。 */
export function MemorizePage({ search, onNavigate }: { readonly search: string; readonly onNavigate?: (href: string) => void }) {
  const params = useMemo(() => new URLSearchParams(search), [search]);
  const plan = params.get('plan') ?? undefined;
  const deck = params.get('deck') ?? undefined;
  const from = safeInternalHref(params.get('from')) ?? '/materials?tab=memorize';
  const session = useMemorizeSession(plan, deck);
  const exit = () => (onNavigate ?? ((href: string) => { location.href = href; }))(from);
  return <SessionStage session={session} fromHref={from} onExit={exit} onNavigate={onNavigate} />;
}
