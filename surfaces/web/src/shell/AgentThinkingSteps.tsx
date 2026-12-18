import { stripMkxToFallback } from '@mangekyo/presentation-runtime/mkx';
import { memo, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { Turn } from '../api';
import { humanizeAgentStepLabel } from '../learning-labels';
import { handleInternalLinkClick } from '../shared/safe-navigation';
import { isRecord } from '../shared/safe-values';
import { isImeComposing } from '../ui/ime';
import { openReferenceWorkslot } from './AppShell';
import { resolveTurnCitations, type IndexedCitation } from './inline-citations';

export interface LiveToolStep {
  readonly id: string;
  readonly name: string;
  readonly label: string;
  readonly summary?: string;
  readonly status: 'running' | 'done' | 'error';
  readonly durationMs?: number;
}

function readLive(chat: unknown) {
  if (!isRecord(chat)) return { thinkingText: undefined, liveToolSteps: undefined, progressLabel: undefined };
  return {
    thinkingText: typeof chat.thinkingText === 'string' ? chat.thinkingText : undefined,
    liveToolSteps: Array.isArray(chat.liveToolSteps) ? (chat.liveToolSteps as LiveToolStep[]) : undefined,
    progressLabel: typeof chat.progressLabel === 'string' ? chat.progressLabel : undefined,
  };
}

const stepGlyph = (status: LiveToolStep['status']) => (status === 'running' ? '…' : status === 'error' ? '!' : '✓');
const stepDuration = (ms?: number) =>
  typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? (ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`) : '';

/** 已完成 turn 绝不读取共享 chat 的 live 状态，根治新一轮生成时历史轮次误显「同伴正在处理」串台 Bug。 */
export const AgentThinkingSteps = memo(function AgentThinkingSteps({ chat, progress, turn }: {
  chat?: unknown; progress?: string | undefined; turn?: Turn | undefined;
}) {
  const [expanded, setExpanded] = useState(false);
  if (turn) {
    const trace = turn.trace ?? [];
    if (!trace.length) return null;
    return (
      <div className="agent-done">
        <button type="button" className="agent-done-toggle" aria-expanded={expanded} onClick={() => setExpanded(v => !v)}>
          <span>已参考 {trace.length} 步过程</span>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"
            strokeLinejoin="round" aria-hidden="true" style={{ transform: expanded ? 'rotate(180deg)' : 'none', transition: 'transform 160ms ease' }}>
            <path d="m6 9 6 6 6-6" />
          </svg>
        </button>
        {expanded && (
          <div className="agent-done-body"><ol className="agent-steps agent-steps--done" aria-label="本轮处理步骤">
            {trace.map((step, i) => (
              <li className="agent-step agent-step--done" key={i}>
                <span className="agent-step-icon" aria-hidden="true">✓</span>
                <span className="agent-step-copy"><strong>{humanizeAgentStepLabel(step, '已核对相关学习资料')}</strong></span>
              </li>
            ))}
          </ol></div>
        )}
      </div>
    );
  }

  const live = readLive(chat);
  const steps = live.liveToolSteps;
  if (!progress && !live.progressLabel && !live.thinkingText && !steps?.length) return null;
  const activeStep = steps?.find((s) => s.status === 'running') ?? steps?.[steps.length - 1];
  const capsuleLabel = humanizeAgentStepLabel(
    activeStep ? activeStep.label || activeStep.name : progress ?? live.progressLabel,
    '同伴正在思考…',
  );
  const hasDetails = Boolean(steps?.length || live.thinkingText);

  return (
    <div className="agent-live agent-live--capsule" role="status" aria-label="同伴正在处理">
      <div className="agent-live-head">
        <span className="m3-breathe" aria-hidden="true" />
        <span className="agent-capsule-text">{capsuleLabel}</span>
        {steps && steps.length > 0 && (
          <span className="agent-capsule-count">{steps.filter((s) => s.status === 'done').length}/{steps.length}</span>
        )}
        {hasDetails && (
          <button type="button" className="agent-capsule-toggle" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)}>
            {expanded ? '收起' : '过程'}
          </button>
        )}
      </div>
      {expanded && steps && steps.length > 0 && (
        <ol className="agent-steps" aria-label="实时处理步骤">
          {steps.map((step) => (
            <li className={`agent-step agent-step--${step.status}`} key={step.id}>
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
      {expanded && live.thinkingText && <div className="agent-thinking-body"><p>{live.thinkingText}</p></div>}
    </div>
  );
});

function citationLabel(chip: IndexedCitation) {
  const title = chip.badge === chip.label ? chip.label : chip.badge + ' · ' + chip.label;
  return chip.index + '. ' + title;
}

/** 摘要和展开列表都只使用这条回复中已解析的引用。 */
export const TurnFootnote = memo(function TurnFootnote({ turn, onNavigate, extra }: {
  turn: Turn; onNavigate?: ((href: string) => void) | undefined; extra?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const cited = useMemo(() => resolveTurnCitations(turn).cited, [turn]);
  const rationale = useMemo(() => turn.reads.reduce((acc, item) => acc.replaceAll(item.id, item.title), turn.rationale).trim(), [turn.reads, turn.rationale]);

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
  if (!cited.length && !rationale && !trace.length && !modelName && !extra) return null;

  const previewChips = cited.slice(0, 2);
  const activeItem = cited.find((item) => item.key === selectedKey) ?? cited[0];
  const rawExcerpt = activeItem && !activeItem.recall
    ? turn.reads.find((item) => (item.id === activeItem.id || activeItem.readIds?.includes(item.id)) && item.text.trim())?.text.trim()
    : undefined;
  const excerpt = rawExcerpt && stripMkxToFallback(rawExcerpt);

  function inspectChip(key: string) {
    if (open && selectedKey === key) setOpen(false);
    else { setSelectedKey(key); setOpen(true); }
  }

  return (
    <div className="companion-footnote">
      <div className="companion-footnote-line">
        {previewChips.length > 0 ? (
          <>
            <span className="companion-footnote-prefix">本轮引用</span>
            {previewChips.map((chip, index) => (
              <span key={chip.key} className="companion-footnote-entry">
                {index > 0 && <span aria-hidden="true"> · </span>}
                <button type="button" className="companion-footnote-trigger" aria-expanded={open && activeItem?.key === chip.key} onClick={() => inspectChip(chip.key)}>
                  {citationLabel(chip)}
                </button>
              </span>
            ))}
            {cited.length > previewChips.length && (
              <button type="button" className="companion-footnote-trigger" aria-expanded={open} onClick={() => setOpen(v => !v)}>
                共 {cited.length} 项
              </button>
            )}
            <button type="button" className="companion-footnote-more" aria-expanded={open} onClick={() => setOpen(v => !v)}>
              {open ? '收起' : '详情'}
            </button>
          </>
        ) : (
          <button type="button" className="companion-footnote-trigger" aria-expanded={open} onClick={() => setOpen(v => !v)}>
            {trace.length > 0 ? `本轮详情 · ${trace.length} 步` : '本轮详情'}
          </button>
        )}
      </div>

      {open && (
        <div className="companion-footnote-panel" role="region" aria-label="本轮详情">
          {cited.length > 1 && (
            <div className="companion-footnote-tabs" role="group" aria-label="引用来源">
              {cited.map(chip => (
                <button key={chip.key} type="button" className="m3-cite" aria-pressed={activeItem?.key === chip.key} onClick={() => setSelectedKey(chip.key)}>
                  {citationLabel(chip)}
                </button>
              ))}
            </div>
          )}
          {activeItem && (
            <div className="companion-footnote-preview">
              <div className="companion-footnote-preview-head">
                <strong>{citationLabel(activeItem)}</strong>
                <button type="button" className="companion-footnote-jump" onClick={() => openReferenceWorkslot({
                  id: activeItem.id, title: citationLabel(activeItem),
                  ...(activeItem.recall && { recall: activeItem.recall }),
                  returnAnchor: { route: window.location.pathname + window.location.search + window.location.hash, scrollY: window.scrollY },
                })}>工作位查看</button>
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
              {trace.map((step, i) => <li key={i}>{humanizeAgentStepLabel(step, '已核对相关学习资料')}</li>)}
            </ol>
          )}
          {(modelName || extra) && (
            <div className="companion-footnote-meta">{modelName && <span>模型：{modelName}</span>}{extra}</div>
          )}
        </div>
      )}
    </div>
  );
});
