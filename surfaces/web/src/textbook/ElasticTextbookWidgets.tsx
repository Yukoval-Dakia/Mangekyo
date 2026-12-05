import { useState, type ReactNode } from 'react';
import { showUndoToast } from '../ui/UndoToast';
import './textbook-elastic.css';

export interface ElasticBlockView {
  readonly blockId: string;
  readonly layer: 'skill_scaffold' | 'thought_note';
  readonly depth: 'collapsed' | 'expanded' | 'rethickening';
  readonly collapsedInvariantLine?: string;
  readonly derivationBadgeLabel?: '母源' | '现场推';
  readonly inlineMeta: {
    readonly thoughtPin?: string;
    readonly faultInhibitionAnchor?: { readonly trigger: string; readonly trap: string; readonly check: string };
    readonly physicalPageRef?: { readonly formatted: string };
    readonly marginAnnotation?: string;
  };
}
export interface ElasticBlockChromeProps {
  readonly block: ElasticBlockView;
  readonly expandAll?: boolean;
  readonly onPinMargin?: (blockId: string, marginText: string) => void;
  readonly children: ReactNode;
}
export interface ClassroomParkedPatchView {
  readonly patchId: string;
  readonly targetBlockId: string;
  readonly summary: string;
  readonly kind: 'explanation' | 'counterexample' | 'interaction';
  readonly expiresAt: string;
}
export interface ClassroomPatchBarProps {
  readonly l1Undo?: { readonly undoToken: string; readonly count: number };
  readonly parkedPatches: readonly ClassroomParkedPatchView[];
  readonly preExamCalmShield?: boolean;
  readonly onUndoL1?: (undoToken: string) => Promise<void> | void;
  readonly onAcceptPatch?: (patchId: string) => void;
  readonly onDismissPatch?: (patchId: string) => void;
}
export interface CraftEntryView {
  readonly id: string;
  readonly slangTitle: string;
  readonly actionRule: string;
  readonly scarWitnesses: readonly { readonly workRefId: string; readonly excerpt: string; readonly href?: string }[];
}
export interface CraftPlaybookPanelProps {
  readonly active: readonly CraftEntryView[];
  readonly graduated: readonly CraftEntryView[];
  readonly capReached?: boolean;
  readonly onRequestMergeOrRetire?: () => void;
  readonly onPrintPocketSheet?: () => void;
}
export interface MasteryMirrorCardProps {
  readonly card: {
    readonly conceptTitle: string;
    readonly past: { readonly weeksAgoLabel: string; readonly stuckExcerpt: string; readonly imageUrl?: string };
    readonly present: { readonly independentStepExcerpt: string };
  } | null;
}

const PATCH_TITLE = { interaction: '课堂互动块建议', counterexample: '课堂反例建议', explanation: '课堂讲解建议' } as const;

export function triggerClassroomUndoToast(undoToken: string, count: number, onUndo: (token?: string) => Promise<void> | void) {
  return showUndoToast({ phase: 'success', message: `已沉淀 ${count} 处课堂要点到教材`, undoToken, undoLabel: '10 秒撤回', durationMs: 10_000, onUndo });
}

export function ElasticBlockChrome({ block, expandAll = false, onPinMargin, children }: ElasticBlockChromeProps) {
  const [opened, setOpened] = useState(false);
  const { inlineMeta: m } = block;
  if (block.depth === 'collapsed' && !expandAll && !opened) {
    return (
      <div className="tb-elastic-collapsed" data-elastic-state="collapsed" data-block-id={block.blockId}>
        <span className="tb-elastic-invariant">{block.collapsedInvariantLine ?? '已稳不变量锚点'}</span>
        {block.derivationBadgeLabel && <span className="tb-elastic-pill">{block.derivationBadgeLabel}</span>}
        {m.physicalPageRef && <span className="tb-elastic-page">{m.physicalPageRef.formatted}</span>}
        <button type="button" className="tb-elastic-toggle" onClick={() => setOpened(true)}>展开细看</button>
      </div>
    );
  }
  const hasMeta = block.depth === 'rethickening' || m.thoughtPin || m.physicalPageRef || m.marginAnnotation;
  return (
    <div className="tb-elastic-block" data-elastic-state={block.depth} data-layer={block.layer}>
      {hasMeta && (
        <div className="tb-elastic-meta">
          {block.depth === 'rethickening' && <span className="tb-elastic-pill tb-elastic-pill--warm">临近遗忘阈值 · 已返厚</span>}
          {block.derivationBadgeLabel && <span className="tb-elastic-pill">{block.derivationBadgeLabel}</span>}
          {m.physicalPageRef && <span className="tb-elastic-page">{m.physicalPageRef.formatted}</span>}
          {m.thoughtPin && <span className="tb-elastic-pin">{m.thoughtPin}</span>}
          {m.marginAnnotation && onPinMargin && (
            <button type="button" className="tb-elastic-margin" onClick={() => onPinMargin(block.blockId, m.marginAnnotation!)}>书角批注：{m.marginAnnotation}</button>
          )}
        </div>
      )}
      {m.faultInhibitionAnchor && (
        <div className="tb-elastic-anchor" aria-label="易错抑制锚">
          <span>触发：{m.faultInhibitionAnchor.trigger}</span><span>陷阱：{m.faultInhibitionAnchor.trap}</span><span>核对：{m.faultInhibitionAnchor.check}</span>
        </div>
      )}
      {children}
      {block.depth === 'collapsed' && opened && !expandAll && (
        <button type="button" className="tb-elastic-toggle tb-elastic-toggle--fold" onClick={() => setOpened(false)}>收折为不变量</button>
      )}
    </div>
  );
}

export function ClassroomPatchBar({ l1Undo, parkedPatches, preExamCalmShield, onUndoL1, onAcceptPatch, onDismissPatch }: ClassroomPatchBarProps) {
  if (preExamCalmShield) return null;
  const visible = parkedPatches.slice(0, 2);
  if (!l1Undo && visible.length === 0) return null;
  return (
    <aside className="tb-patch-rail" aria-label="课堂沉淀边栏">
      {l1Undo && onUndoL1 && (
        <div className="tb-patch-l1"><span>已静默更新 {l1Undo.count} 处系统块</span><button type="button" onClick={() => void onUndoL1(l1Undo.undoToken)}>撤回</button></div>
      )}
      {visible.map(p => (
        <div key={p.patchId} className="tb-patch-card" data-patch-kind={p.kind}>
          <div className="tb-patch-head"><strong>{PATCH_TITLE[p.kind]}</strong><span className="tb-patch-ttl">14 天未处理自动归档</span></div>
          <p>{p.summary}</p>
          <div className="tb-patch-actions">
            {onAcceptPatch && <button type="button" onClick={() => onAcceptPatch(p.patchId)}>合并入本块</button>}
            {onDismissPatch && <button type="button" onClick={() => onDismissPatch(p.patchId)}>搁置</button>}
          </div>
        </div>
      ))}
    </aside>
  );
}

export function CraftPlaybookPanel({ active, graduated, capReached, onRequestMergeOrRetire, onPrintPocketSheet }: CraftPlaybookPanelProps) {
  const [showGrad, setShowGrad] = useState(false);
  return (
    <section className="tb-craft-panel" aria-label="我的手艺单">
      <header className="tb-craft-head">
        <div><h2>我的手艺单</h2><span className="tb-craft-count">{active.length} / 12 条在役</span></div>
        <div className="tb-craft-actions">
          {capReached && onRequestMergeOrRetire && <button type="button" onClick={onRequestMergeOrRetire}>合并或退役旧条</button>}
          <button type="button" onClick={() => (onPrintPocketSheet ? onPrintPocketSheet() : window.print())}>打印 1 页口袋单</button>
        </div>
      </header>
      <ol className="tb-craft-list">
        {active.slice(0, 12).map(e => (
          <li key={e.id} className="tb-craft-item">
            <strong>{e.slangTitle}</strong><p>{e.actionRule}</p>
            <div className="tb-craft-scars">{e.scarWitnesses.map(s => <a key={s.workRefId} href={s.href ?? `#work-${s.workRefId}`} className="tb-craft-scar">{s.excerpt}</a>)}</div>
          </li>
        ))}
      </ol>
      {graduated.length > 0 && (
        <div className="tb-craft-grad">
          <button type="button" onClick={() => setShowGrad(v => !v)}>已内化 · 毕业（{graduated.length}）{showGrad ? ' ▴' : ' ▾'}</button>
          {showGrad && <ul>{graduated.map(g => <li key={g.id}>{g.slangTitle} — {g.actionRule}</li>)}</ul>}
        </div>
      )}
    </section>
  );
}

export function MasteryMirrorCard({ card }: MasteryMirrorCardProps) {
  if (!card) return null;
  return (
    <section className="tb-mirror-card" aria-label="时光对照卡">
      <header className="tb-mirror-head"><h3>时光对照 · {card.conceptTitle}</h3></header>
      <div className="tb-mirror-grid">
        <div className="tb-mirror-col"><span className="tb-mirror-label">{card.past.weeksAgoLabel}</span>{card.past.imageUrl && <img src={card.past.imageUrl} alt="旧作原迹" className="tb-mirror-img" />}<p>{card.past.stuckExcerpt}</p></div>
        <div className="tb-mirror-col tb-mirror-col--now"><span className="tb-mirror-label">今天 · 无提示独立关键步</span><p>{card.present.independentStepExcerpt}</p></div>
      </div>
    </section>
  );
}
