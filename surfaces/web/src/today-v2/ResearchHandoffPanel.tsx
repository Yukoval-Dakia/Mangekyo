import { useState } from 'react';
import { api, ApiError, requestId } from '../api';
import { Icon } from '../icons';
import { safeInternalHref } from '../shared/safe-navigation';
import { BreathDot, Chip, Dot, cleanHumanText, handleSpaNavigation } from './shared';

export type PanelProposal = {
  id: string;
  kind: string;
  status: string;
  title: string;
  summary: string;
  actions?: {
    accept?: { method: 'POST'; path: string; body?: Record<string, unknown> };
    reject?: { method: 'POST'; path: string; body?: Record<string, unknown> };
  };
};

export type PanelHandoff = {
  id: string;
  channel: string;
  status: string;
  title: string;
  summary: string;
  basisCount?: number;
  href?: string | null;
};

function stripApiPrefix(path: string): string {
  return path.startsWith('/api/') ? path.slice(4) : path;
}

const PROPOSAL_KIND_LABELS: Readonly<Record<string, string>> = {
  relation: '图谱连边',
  knowledge_edge: '图谱连边',
  graph_evolution: '图谱演进',
  knowledge_evolution: '图谱演进',
  question_meta: '题库元信息',
  iqdb: '题库元信息',
  textbook: '教材修订',
  textbook_revision: '教材修订',
};

function proposalKindLabel(kind: string | undefined): string {
  return (kind && PROPOSAL_KIND_LABELS[kind]) || '学习建议';
}

function cleanText(value: unknown): string {
  return cleanHumanText(value) ?? '';
}

export function ResearchHandoffPanel({
  pendingProposals,
  handoffs,
  runningCount,
  onOpenAiActivity,
  onNavigate,
  onRefresh,
}: {
  pendingProposals: readonly PanelProposal[];
  handoffs: readonly PanelHandoff[];
  runningCount: number;
  onOpenAiActivity?: (() => void) | undefined;
  onNavigate?: ((href: string) => void) | undefined;
  onRefresh: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [busyProposalId, setBusyProposalId] = useState('');
  const [proposalError, setProposalError] = useState('');
  const [proposalNote, setProposalNote] = useState('');

  const visibleProposals = pendingProposals
    .filter((item) => item && item.status === 'pending')
    .filter((item) => cleanText(item.title) || cleanText(item.summary));

  const visibleHandoffs = handoffs
    .filter((item) => item && (cleanText(item.title) || cleanText(item.summary)))
    .slice(0, 2);

  const displayed = expanded ? visibleProposals : visibleProposals.slice(0, 3);
  const extraCount = Math.max(0, visibleProposals.length - 3);
  const busy = busyProposalId !== '';

  // 空态彻底不渲染：只有真实的待确认提案、新交班或进行中任务才占首页栏位。
  if (visibleProposals.length === 0 && visibleHandoffs.length === 0 && runningCount === 0) return null;

  async function invokeProposal(proposal: PanelProposal, action: 'accept' | 'reject') {
    if (busyProposalId) return;
    const spec = proposal.actions?.[action];
    if (!spec || spec.method !== 'POST' || typeof spec.path !== 'string' || !spec.path) return;
    setBusyProposalId(proposal.id);
    setProposalError('');
    setProposalNote('');
    try {
      const body: Record<string, unknown> = { ...(spec.body ?? {}) };
      if (typeof body.requestId !== 'string' || !body.requestId) body.requestId = requestId();
      await api(stripApiPrefix(spec.path), { method: 'POST', body });
      setProposalNote(action === 'accept' ? '已采纳该条建议。' : '已忽略该条建议。');
      onRefresh();
    } catch (failure) {
      setProposalError(
        failure instanceof ApiError && failure.message
          ? failure.message
          : '这条建议暂时未能处理，请重试。',
      );
    } finally {
      setBusyProposalId('');
    }
  }

  const headMeta: string[] = [];
  if (visibleProposals.length > 0) headMeta.push(`${visibleProposals.length} 条待确认`);
  if (visibleHandoffs.length > 0) headMeta.push(`${visibleHandoffs.length} 份新成果`);
  if (runningCount > 0) headMeta.push(`${runningCount} 项进行中`);

  return (
    <section className="tv2-research" aria-label="后台教研交班">
      <div className="tv2-research-head">
        <div className="tv2-research-title">
          {runningCount > 0 ? <BreathDot /> : <Dot />}
          <div className="tv2-research-title-copy">
            <strong>后台教研交班</strong>
            {headMeta.length > 0 && <span className="tv2-research-meta">{headMeta.join(' · ')}</span>}
          </div>
        </div>
        <div className="tv2-research-tools">
          {onOpenAiActivity && (
            <button
              type="button"
              className="tv2-btn tv2-btn--ghost tv2-btn--sm"
              onClick={onOpenAiActivity}
            >
              查看运作明细
            </button>
          )}
        </div>
      </div>


      {proposalNote && (
        <div className="tv2-research-status" role="status">
          <Dot />
          <span>{proposalNote}</span>
        </div>
      )}
      {proposalError && (
        <div className="tv2-research-status tv2-research-status--problem" role="alert">
          <Dot tone="amber" />
          <span>{proposalError}</span>
        </div>
      )}

      {visibleProposals.length > 0 && (
        <ul className="m3e-seg-list tv2-research-list" aria-label="待确认的教研建议">
          {displayed.map((proposal) => {
            const title = cleanText(proposal.title);
            const summary = cleanText(proposal.summary);
            const showSummary = Boolean(summary && summary !== title);
            const canAccept = Boolean(
              proposal.actions?.accept &&
                proposal.actions.accept.method === 'POST' &&
                proposal.actions.accept.path,
            );
            const canReject = Boolean(
              proposal.actions?.reject &&
                proposal.actions.reject.method === 'POST' &&
                proposal.actions.reject.path,
            );
            const proposalBusy = busyProposalId === proposal.id;
            return (
              <li className="m3e-seg-item tv2-research-item" key={proposal.id}>
                <div className="tv2-research-item-copy">
                  <div className="tv2-research-item-head">
                    <strong>{title || summary || '一条待确认建议'}</strong>
                    <Chip tone="neutral">{proposalKindLabel(proposal.kind)}</Chip>
                  </div>
                  {showSummary && <p className="tv2-research-item-summary">{summary}</p>}
                </div>
                {(canAccept || canReject) && (
                  <div className="tv2-research-item-actions">
                    {canAccept && (
                      <button
                        type="button"
                        className="tv2-btn tv2-btn--tonal tv2-btn--sm"
                        disabled={busy}
                        onClick={() => void invokeProposal(proposal, 'accept')}
                      >
                        {proposalBusy ? '处理中…' : '采纳'}
                      </button>
                    )}
                    {canReject && (
                      <button
                        type="button"
                        className="tv2-btn tv2-btn--ghost tv2-btn--sm"
                        disabled={busy}
                        onClick={() => void invokeProposal(proposal, 'reject')}
                      >
                        忽略
                      </button>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {extraCount > 0 && (
        <div className="tv2-research-more">
          <button
            type="button"
            className="tv2-btn tv2-btn--ghost tv2-btn--sm"
            aria-expanded={expanded}
            onClick={() => setExpanded((current) => !current)}
          >
            {expanded ? '收起' : `展开全部 ${visibleProposals.length} 条`}
          </button>
          {onOpenAiActivity && (
            <button
              type="button"
              className="tv2-btn tv2-btn--ghost tv2-btn--sm"
              onClick={onOpenAiActivity}
            >
              查看全部
            </button>
          )}
        </div>
      )}

      {visibleHandoffs.length > 0 && (
        <div className="tv2-research-handoffs" aria-label="后台刚备好的成果">
          {visibleHandoffs.map((item) => {
            const title = cleanText(item.title);
            const summary = cleanText(item.summary);
            const heading = title || summary || '一份教研成果';
            const meta: string[] = [];
            if (typeof item.basisCount === 'number' && item.basisCount > 0) {
              meta.push(`依据 ${item.basisCount} 条`);
            }
            const href = safeInternalHref(item.href) ?? null;
            return (
              <div className="tv2-research-handoff" key={item.id}>
                {href ? (
                  <a
                    className="tv2-research-handoff-link"
                    href={href}
                    onClick={(event) => handleSpaNavigation(event, href, onNavigate)}
                  >
                    <strong>{heading}</strong>
                    <Icon name="chevron" />
                  </a>
                ) : (
                  <strong className="tv2-research-handoff-heading">{heading}</strong>
                )}
                {summary && summary !== heading && (
                  <span className="tv2-research-handoff-summary">{summary}</span>
                )}
                {meta.length > 0 && <span className="tv2-research-handoff-meta">{meta.join(' · ')}</span>}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
