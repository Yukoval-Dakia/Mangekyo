import { memo, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { Turn } from '../api';
import { humanizeAgentStepLabel } from '../learning-labels';
import { Disclosure } from '../ui';
import { isImeComposing } from '../ui/ime';
import { handleInternalLinkClick } from '../shared/safe-navigation';
import { resolveTurnCitations, type TurnBasisChip } from './inline-citations';
import { openReferenceWorkslot } from './AppShell';

export interface LiveToolStep {
  readonly id: string;
  readonly name: string;
  readonly label: string;
  readonly summary?: string;
  readonly status: 'running' | 'done' | 'error';
  readonly durationMs?: number;
}

function readLive(chat: unknown) {
  if (!chat || typeof chat !== 'object') return { thinkingText: undefined, liveToolSteps: undefined, progressLabel: undefined };
  const s = chat as Record<string, unknown>;
  return {
    thinkingText: typeof s['thinkingText'] === 'string' ? (s['thinkingText'] as string) : undefined,
    liveToolSteps: Array.isArray(s['liveToolSteps']) ? (s['liveToolSteps'] as LiveToolStep[]) : undefined,
    progressLabel: typeof s['progressLabel'] === 'string' ? (s['progressLabel'] as string) : undefined,
  };
}

const stepGlyph = (status: LiveToolStep['status']) => (status === 'running' ? '…' : status === 'error' ? '!' : '✓');
const stepDuration = (ms?: number) => (typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? (ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`) : '');

/** 已完成 turn 绝不读取共享 chat 的 live 状态，根治新一轮生成时历史轮次误显「同伴正在处理」串台 Bug。 */
export const AgentThinkingSteps = memo(function AgentThinkingSteps({
  chat,
  progress,
  turn,
}: {
  chat?: unknown;
  progress?: string | undefined;
  turn?: Turn | undefined;
}) {
  const [expanded, setExpanded] = useState(false);

  if (turn) {
    const trace = turn.trace ?? [];
    if (!trace.length) return null;
    return (
      <div className="agent-done">
        <button type="button" className="agent-done-toggle" aria-expanded={expanded} onClick={() => setExpanded(v => !v)}>
          <span>已参考 {trace.length} 步过程</span>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ transform: expanded ? 'rotate(180deg)' : 'none', transition: 'transform 160ms ease' }}>
            <path d="m6 9 6 6 6-6" />
          </svg>
        </button>
        {expanded && (
          <div className="agent-done-body">
            <ol className="agent-steps agent-steps--done" aria-label="本轮处理步骤">
              {trace.map((step, i) => (
                <li className="agent-step agent-step--done" key={i}>
                  <span className="agent-step-icon" aria-hidden="true">✓</span>
                  <span className="agent-step-copy"><strong>{humanizeAgentStepLabel(step, '已核对相关学习资料')}</strong></span>
                </li>
              ))}
            </ol>
          </div>
        )}
      </div>
    );
  }

  const live = readLive(chat);
  const steps = live.liveToolSteps;
  if (!progress && !live.progressLabel && !live.thinkingText && !steps?.length) return null;

  const activeStep = steps?.find(s => s.status === 'running') ?? steps?.[steps.length - 1];
  const capsuleLabel = humanizeAgentStepLabel(
    activeStep ? activeStep.label || activeStep.name : progress ?? live.progressLabel,
    '同伴正在思考…',
  );
  const hasDetails = Boolean((steps && steps.length > 0) || live.thinkingText);

  return (
    <div className="agent-live agent-live--capsule" role="status" aria-label="同伴正在处理">
      <div className="agent-live-head">
        <span className="m3-breathe" aria-hidden="true" />
        <span className="agent-capsule-text">{capsuleLabel}</span>
        {steps && steps.length > 0 && (
          <span className="agent-capsule-count">{steps.filter(s => s.status === 'done').length}/{steps.length}</span>
        )}
        {hasDetails && (
          <button
            type="button"
            className="agent-capsule-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded(v => !v)}
          >
            {expanded ? '收起' : '过程'}
          </button>
        )}
      </div>
      {expanded && steps && steps.length > 0 && (
        <ol className="agent-steps" aria-label="实时处理步骤">
          {steps.map(step => (
            <li className={'agent-step agent-step--' + step.status} key={step.id}>
              <span className="agent-step-icon" aria-hidden="true">{stepGlyph(step.status)}</span>
              <span className="agent-step-copy">
                <strong>{humanizeAgentStepLabel(step.label || step.name, '处理相关步骤')}</strong>
                {step.summary && <small>{humanizeAgentStepLabel(step.summary, '')}</small>}
              </span>
              {stepDuration(step.durationMs) && <span className="agent-step-time">{stepDuration(step.durationMs)}</span>}
            </li>
          ))}
        </ol>
      )}
      {expanded && live.thinkingText && (
        <div className="agent-thinking-body"><p>{live.thinkingText}</p></div>
      )}
    </div>
  );
});

/** 1 行淡尾注（替代正文 [1][2] 学术角标）：点击原位预览摘录与依据，不直接跳页。 */
export const TurnFootnote = memo(function TurnFootnote({
  turn,
  onNavigate,
  extra,
}: {
  turn: Turn;
  onNavigate?: ((href: string) => void) | undefined;
  extra?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const resolved = useMemo(() => resolveTurnCitations(turn), [turn]);
  const basisItems: readonly TurnBasisChip[] = resolved.cited.length > 0 ? resolved.cited : resolved.all;
  const allItems = resolved.cited.length > 0 ? [...resolved.cited, ...resolved.background] : resolved.all;
  const rationale = useMemo(
    () => turn.reads.reduce((acc, item) => acc.replaceAll(item.id, item.title), turn.rationale).trim(),
    [turn.reads, turn.rationale],
  );
  useEffect(() => {
    if (!open) return;
    function closeOnEscape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented || isImeComposing(event)) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
    }
    document.addEventListener('keydown', closeOnEscape);
    return () => document.removeEventListener('keydown', closeOnEscape);
  }, [open]);
  const trace = turn.trace ?? [];
  const modelName = turn.reportedModel || turn.model;
  if (!allItems.length && !rationale && !trace.length && !modelName && !extra) return null;

  const previewChips = basisItems.slice(0, 2);
  const activeItem = allItems.find(item => item.key === selectedKey) ?? allItems[0];
  const excerpt = activeItem ? turn.reads.find(item => item.id === activeItem.id)?.text.trim() : undefined;

  function inspectChip(key: string) {
    if (open && selectedKey === key) setOpen(false);
    else {
      setSelectedKey(key);
      setOpen(true);
    }
  }

  return (
    <div className="companion-footnote">
      <div className="companion-footnote-line">
        {previewChips.length > 0 ? (
          <>
            <span className="companion-footnote-prefix">依据：</span>
            {previewChips.map((chip, index) => (
              <span key={chip.key} className="companion-footnote-entry">
                {index > 0 && <span aria-hidden="true"> · </span>}
                <button type="button" className="companion-footnote-trigger" aria-expanded={open && activeItem?.key === chip.key} onClick={() => inspectChip(chip.key)}>
                  {chip.badge}·{chip.label}
                </button>
              </span>
            ))}
            {basisItems.length > previewChips.length && (
              <button type="button" className="companion-footnote-trigger" aria-expanded={open} onClick={() => setOpen(v => !v)}>
                等 {basisItems.length} 项
              </button>
            )}
            <button type="button" className="companion-footnote-more" aria-expanded={open} onClick={() => setOpen(v => !v)}>
              {open ? '收起' : '详情'}
            </button>
          </>
        ) : (
          <button type="button" className="companion-footnote-trigger" aria-expanded={open} onClick={() => setOpen(v => !v)}>
            {trace.length > 0 ? `已参考 ${trace.length} 步过程 · 依据与详情` : '本轮依据与详情'}
          </button>
        )}
      </div>

      {open && (
        <div className="companion-footnote-panel" role="region" aria-label="本轮依据原位预览">
          {allItems.length > 1 && (
            <div className="companion-footnote-tabs" role="list" aria-label="参考来源">
              {allItems.map(chip => (
                <button key={chip.key} type="button" className="m3-cite" aria-pressed={activeItem?.key === chip.key} onClick={() => setSelectedKey(chip.key)}>
                  {chip.badge} · {chip.label}
                </button>
              ))}
            </div>
          )}
          {activeItem && (
            <div className="companion-footnote-preview">
              <div className="companion-footnote-preview-head">
                <strong>{activeItem.badge} · {activeItem.label}</strong>
                <button
                  type="button"
                  className="companion-footnote-jump"
                  onClick={() => {
                    // Open beside the active study surface: the companion drawer keeps its
                    // state and the main surface is never remounted.
                    openReferenceWorkslot({
                      id: activeItem.id,
                      title: `${activeItem.badge} · ${activeItem.label}`,
                      returnAnchor: {
                        route: window.location.pathname + window.location.search + window.location.hash,
                        scrollY: window.scrollY,
                      },
                    });
                  }}
                >工作位查看</button>
                {activeItem.href && (
                  <a href={activeItem.href} className="companion-footnote-jump" onClick={e => { if (onNavigate) handleInternalLinkClick(e, activeItem.href!, onNavigate, false); }}>
                    打开原件 ↗
                  </a>
                )}
              </div>
              {excerpt && <p className="companion-footnote-excerpt">{excerpt.length > 260 ? `${excerpt.slice(0, 260)}…` : excerpt}</p>}
            </div>
          )}
          {rationale && <p className="companion-footnote-rationale">{rationale}</p>}
          {trace.length > 0 && (
            <ol className="companion-footnote-trace" aria-label="本轮处理步骤">
              {trace.map((step, i) => <li key={i}>{step}</li>)}
            </ol>
          )}
          {(modelName || extra) && (
            <div className="companion-footnote-meta">
              {modelName && <span>模型：{modelName}</span>}
              {extra}
            </div>
          )}
        </div>
      )}
    </div>
  );
});
