import { useState, type ReactNode } from 'react';
import { api, formatLearnerError, requestId, runResearchMaintenance, submissionId } from '../api';
import { Banner, Button, Chip, Disclosure, SurfaceCard, showUndoToast, useLiveResource, type ChipTone } from '../ui';
import { changeStandingDirective, directivePath, subscribeDirectives } from '../standing-directives';
import { useResource } from '../workspace';

type ActivePackSummary = {
  title: string;
  disciplines: readonly string[];
  rules: readonly string[];
  eventHookCount: number;
  calculatorAllowed: boolean;
  strictPrecision: boolean;
};
type ResearchState = { enabled: boolean; pace: string; jitPrep: boolean; activePacks?: readonly ActivePackSummary[] };
type DirectiveRow = {
  id: string; rev: number;
  directive: { text: string; status: 'active' | 'paused' | 'cancelled'; fireCount: number };
};
type PlaybookEntry = {
  id: string; rev: number; status: string; polarity?: 'effective' | 'anti_pattern' | string;
  triggerWhen: readonly string[]; actionHow: readonly string[];
  governance: { sticky?: true; learnerPin?: boolean };
  evidence: {
    summary?: {
      muHat: number;
      probPositive: number;
      nEff: number;
      distinctDays: number;
      eligiblePairs?: number;
      verdict?: 'provisional_effective' | 'verified' | 'anti_verified' | 'demoted' | 'stale_review' | 'inconclusive' | string;
    };
  } | null;
};
type DraftSummary = { id: string; title: string; status: string };
type DraftDetail = { id: string; page: { summary?: string; blocks?: readonly { content?: string; text?: string; markdown?: string }[] } };

const PACE_LABELS: Readonly<Record<string, string>> = { gentle: '低频', standard: '常规', active: '高频' };
const PLAYBOOK_META: Readonly<Record<string, { label: string; tone: ChipTone }>> = {
  provisional_effective: { label: '初步有效', tone: 'neutral' },
  verified: { label: '已验证', tone: 'sage' }, candidate: { label: '观察中', tone: 'neutral' },
  disputed: { label: '有分歧', tone: 'amber' }, stale_review: { label: '待复核', tone: 'amber' }, demoted: { label: '建议退役', tone: 'amber' },
};

function draftExcerpt(detail: DraftDetail): string {
  const raw = detail.page.summary?.trim()
    || (detail.page.blocks ?? []).map(b => b.content ?? b.markdown ?? b.text ?? '').filter(Boolean).join(' ').trim();
  return raw ? `${raw.slice(0, 140)}${raw.length > 140 ? '…' : ''}` : '草稿复查通过后，会自动加入你的教材。';
}

function liftCaption(entry: PlaybookEntry): string {
  const s = entry.evidence?.summary;
  if (!s) return '还要再观察几天才知道有没有用';
  switch (s.verdict) {
    case 'provisional_effective':
      return '用这个方法后，你在日常练习中的表现好于预期。还需要独立前后测来验证。';
    case 'verified':
      return typeof s.eligiblePairs === 'number' && s.eligiblePairs > 0
        ? `已通过 ${s.eligiblePairs} 组独立前后测验证，这套做法确实有帮助`
        : '已通过独立前后测验证，这套做法确实有帮助';
    case 'stale_review':
      return '60 天没有新证据了，先放着等复核';
    case 'demoted':
      return entry.polarity === 'anti_pattern'
        ? '独立前后测显示这套做法其实有帮助，这条雷区提示已解除'
        : '你表达过不适用或练习表现偏弱，已建议先停用';
    case 'anti_verified':
      return '根据你的反馈或练习表现，这条雷区提示已生效，建议避开';
    default:
      return s.distinctDays > 0
        ? `还在攒证据：目前观测到 ${s.distinctDays} 天，再多几次才敢下结论`
        : '还在攒证据：样本还不够，再多几次才敢下结论';
  }
}

function DeskRow({ title, sub, actions, body, callout }: {
  title: string; sub: string; actions: ReactNode; body?: ReactNode; callout?: boolean;
}) {
  const actionBox = <div className="me-v2-goal-actions">{actions}</div>;
  const copy = <div><div className="sd-row-title">{title}</div><p className="me-v2-foot">{sub}</p></div>;
  return (
    <div className={callout ? 'sd-callout' : 'sd-row'}>
      {callout ? <div className="me-v2-card-head">{copy}{actionBox}</div> : <>{copy}{actionBox}</>}
      {body}
    </div>
  );
}

function DeskSection({ label, count, empty, foot, children }: {
  label: string; count: number; empty: string; foot?: string; children: ReactNode;
}) {
  return (
    <section className="sd-section" aria-label={label}>
      <span className="sd-label">{label}（{count}）</span>
      {count > 0 ? children : <p className="me-v2-empty-inline">{empty}</p>}
      {foot && <p className="me-v2-foot">{foot}</p>}
    </section>
  );
}

export function FacultyDeskCard() {
  const settings = useResource<ResearchState>('/research/settings');
  const directives = useLiveResource<DirectiveRow[]>({
    path: directivePath, subscribe: subscribeDirectives, refreshOnFocus: true, watchDeletionWatermark: true,
  });
  const playbooks = useResource<{ entries: readonly PlaybookEntry[] }>('/research/playbooks/effectiveness');
  const drafts = useResource<{ drafts: readonly DraftSummary[] }>('/research/faculty-drafts');
  const [busyKey, setBusyKey] = useState('');
  const [error, setError] = useState('');
  const [preview, setPreview] = useState<DraftDetail | null>(null);
  const [dismissed, setDismissed] = useState<readonly string[]>([]);

  async function runAction(key: string, task: () => Promise<string>) {
    if (busyKey) return;
    setBusyKey(key);
    setError('');
    try {
      showUndoToast({ phase: 'success', message: await task(), durationMs: 3500 });
    } catch (failure) {
      const msg = formatLearnerError(failure);
      setError(msg);
      showUndoToast({ phase: 'error', message: msg, durationMs: 4500 });
    } finally {
      setBusyKey('');
    }
  }

  const offlinePost = (key: string, path: string, body: Record<string, unknown>, reload: () => void, done: string) =>
    void runAction(key, async () => {
      await api(path, { method: 'POST', body: { ...body, requestId: submissionId() } });
      reload();
      return done;
    });

  const runCruise = () => void runAction('cruise', async () => {
    const res = await runResearchMaintenance();
    directives.reload();
    playbooks.reload();
    drafts.reload();
    if (res.ran === false && res.reason === 'care_paused') return '安心暂停期间，教研团会暂停整理。';
    return res.ran === false ? '先安心学习，教研团稍后会继续整理。' : '教研团已完成这次整理。';
  });

  const busy = Boolean(busyKey);
  const directiveRows = directives.data ?? [];
  const playbookRows = playbooks.data?.entries ?? [];
  const visibleDrafts = (drafts.data?.drafts ?? []).filter(d => !dismissed.includes(d.id));
  const activeCruise = settings.data?.enabled ?? false;
  const packs = settings.data?.activePacks ?? [];

  return (
    <SurfaceCard as="article" tone="lowest" className="me-v2-subcard sd-panel" aria-labelledby="me-v2-faculty">
      <div className="me-v2-card-head">
        <div>
          <h2 id="me-v2-faculty">教研团工作台</h2>
          <p className="me-v2-card-sub">空闲时持续跟踪错因、实证教学法并准备草稿，前台学习始终优先。</p>
        </div>
        <div className="me-v2-goal-actions">
          <Chip tone={activeCruise ? 'sage' : 'neutral'}>
            {activeCruise ? `自动整理 · ${PACE_LABELS[settings.data?.pace ?? 'standard'] ?? '常规'}` : '自动整理已暂停'}
          </Chip>
          <Button size="sm" variant="tonal" disabled={busy} onClick={runCruise}>{busyKey === 'cruise' ? '整理中…' : '立即整理'}</Button>
        </div>
      </div>
      {error && <Banner tone="danger">{error}</Banner>}

      <DeskSection label="长期嘱托" count={directiveRows.length} empty="暂无长期嘱托。"
        foot="告诉同伴你希望长期关注什么，确认回复中的草案后生效。">
        {directiveRows.map(row => {
          const on = row.directive.status === 'active';
          const toggleText = on ? '已暂停这条嘱托。' : '已恢复这条嘱托。';
          const act = async (action: 'pause' | 'resume' | 'cancel', done: string) => {
            if (busy) return;
            setBusyKey(row.id);
            try {
              await changeStandingDirective({ action, id: row.id, expectedRev: row.rev }, done);
            } finally { setBusyKey(''); }
          };
          return (
            <DeskRow
              key={row.id} title={row.directive.text} sub={`${on ? '生效中' : '已暂停'} · 已触发 ${row.directive.fireCount} 次`}
              actions={<>
                <Button size="sm" variant="text" disabled={busy} onClick={() => act(on ? 'pause' : 'resume', toggleText)}>
                  {on ? '暂停' : '恢复'}
                </Button>
                <Button size="sm" variant="text" disabled={busy} onClick={() => act('cancel', '已停用这条嘱托。')}>停用</Button>
              </>}
            />
          );
        })}
      </DeskSection>

      <DeskSection label="教学法实证本" count={playbookRows.length} empty="多练几次后，这里会列出哪些讲法也能帮你解新题。">
        {playbookRows.slice(0, 6).map(entry => {
          const meta = PLAYBOOK_META[entry.status] ?? { label: '观察中', tone: 'neutral' as const };
          const pinned = Boolean(entry.governance.learnerPin);
          const gov = (action: 'pin' | 'unpin' | 'delete', done: string) =>
            offlinePost(
              `pb:${entry.id}`, '/research/playbooks/govern',
              { id: entry.id, expectedRev: entry.rev, action }, playbooks.reload, done,
            );
          const pinText = pinned ? '已取消保留置顶。' : '已保留并置顶该教学法。';
          return (
            <DeskRow
              key={entry.id} title={entry.actionHow[0] || entry.triggerWhen[0] || '教学法策略'} sub={liftCaption(entry)}
              actions={<>
                <Chip tone={meta.tone}>{meta.label}</Chip>
                <Button size="sm" variant={pinned ? 'filled' : 'tonal'} disabled={busy}
                  onClick={() => gov(pinned ? 'unpin' : 'pin', pinText)}>
                  {pinned ? '已保留' : '保留'}
                </Button>
                <Button size="sm" variant="text" disabled={busy} onClick={() => gov('delete', '已退役该教学法。')}>退役</Button>
              </>}
            />
          );
        })}
      </DeskSection>

      <DeskSection label="教研团备课草稿" count={visibleDrafts.length} empty="暂时没有需要你查看的备课草稿。">
        {visibleDrafts.map(item => (
          <DeskRow
            key={item.id} callout title={item.title} sub={item.status}
            body={preview?.id === item.id ? <p>{draftExcerpt(preview)}</p> : undefined}
            actions={<>
              <Button size="sm" variant="text" disabled={busy} onClick={() => {
                if (preview?.id === item.id) {
                  setPreview(null);
                  return;
                }
                void runAction(`read:${item.id}`, async () => {
                  setPreview(await api<DraftDetail>(`/research/faculty-drafts/${encodeURIComponent(item.id)}`));
                  return '已展开草稿预览。';
                });
              }}>{preview?.id === item.id ? '收起' : '预览'}</Button>
              <Button size="sm" variant="filled" disabled={busy} onClick={() => void runAction(`retry:${item.id}`, async () => {
                const path = `/research/faculty-drafts/${encodeURIComponent(item.id)}/retry`;
                await api(path, { method: 'POST', body: { requestId: requestId() } });
                if (preview?.id === item.id) setPreview(null);
                drafts.reload();
                return '已请教研团复查草稿，通过后会自动加入你的教材。';
              })}>{busyKey === `retry:${item.id}` ? '复查中…' : '请教研团复查'}</Button>
              <Button size="sm" variant="text" disabled={busy} onClick={() => {
                if (preview?.id === item.id) setPreview(null);
                setDismissed(prev => [...prev, item.id]);
              }}>退回暂存</Button>
            </>}
          />
        ))}
      </DeskSection>
      {packs.length > 0 && (
        <Disclosure className="sd-packs" summary={`当前启用的学科教研包：${packs.map(p => p.title).join(' · ')}`}>
          {packs.map((pack, index) => (
            <div className="me-v2-foot" key={index}>
              <p><strong className="sd-row-title">{pack.title}</strong>
                {pack.disciplines.length > 0 && ` · ${pack.disciplines.join('、')}`}
              </p>
              {pack.rules.length > 0 && <p>{pack.rules.join('；')}</p>}
              <p>
                课后自动整理 {pack.eventHookCount} 项 · {pack.calculatorAllowed ? '允许计算器' : '禁用计算器'}
                {pack.strictPrecision && !pack.rules.includes('严格核对有效数字') && ' · 严格核对有效数字'}
              </p>
            </div>
          ))}
        </Disclosure>
      )}
    </SurfaceCard>
  );
}
