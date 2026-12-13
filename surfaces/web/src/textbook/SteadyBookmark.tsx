import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Disclosure } from '../ui/Disclosure';
import type { Block } from './contract.ts';
import { FaultInhibitionAnchorStrip, PersonalSedimentStrip, type ElasticBlockView } from './ElasticTextbookWidgets.tsx';
import { stripSymMarkup, tocEntryText } from './outline.ts';

export function useSteadyBookmarks(views?: ReadonlyMap<string, ElasticBlockView>) {
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    // 折角后清除该段的临时展开，保留同一书签内其他已展开的段落。
    setOpened(previous => {
      const remaining = [...previous].filter(id => views?.get(id)?.depth === 'collapsed');
      return remaining.length === previous.size ? previous : new Set(remaining);
    });
  }, [views]);

  function toggle(blocks: readonly Block[], open: boolean) {
    setOpened(previous => {
      const next = new Set(previous);
      for (const block of blocks) {
        if (open) next.add(block.id);
        else next.delete(block.id);
      }
      return next;
    });
  }

  function group(list: readonly Block[], hasChildren: (block: Block) => boolean) {
    const groups: Block[][] = [];
    let run: Block[] | undefined;
    for (const block of list) {
      // 子段隔开了两段正文，不能跟着父段一起藏进书签。
      if (hasChildren(block) || views?.get(block.id)?.depth !== 'collapsed') {
        run = undefined;
        groups.push([block]);
      } else if (run && opened.has(run[0]!.id) === opened.has(block.id)) {
        run.push(block);
      } else {
        run = [block];
        groups.push(run);
      }
    }
    return groups;
  }

  return { opened, toggle, group };
}

export function SteadyBookmark({ blocks, views, row, numbered, start, activeBlockId, open, onChange }: {
  blocks: readonly Block[];
  views: ReadonlyMap<string, ElasticBlockView>;
  row: (block: Block, open: boolean, orderNumber?: number) => ReactNode;
  numbered: boolean;
  start?: number;
  activeBlockId?: string;
  open: boolean;
  onChange: (open: boolean) => void;
}) {
  const pendingFocus = useRef<string | null>(null);
  const lastAutoOpened = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!activeBlockId) {
      lastAutoOpened.current = undefined;
      return;
    }
    if (activeBlockId !== lastAutoOpened.current && !open && blocks.some(block => block.id === activeBlockId)) {
      lastAutoOpened.current = activeBlockId;
      onChange(true);
    }
  }, [activeBlockId, blocks, onChange, open]);
  useEffect(() => {
    if (!open || !pendingFocus.current) return;
    const targetId = pendingFocus.current;
    pendingFocus.current = null;
    const target = document.getElementById(targetId);
    if (target instanceof HTMLElement) target.focus();
  }, [open]);

  const summary = blocks.slice(0, 2).map(block => {
    const line = views.get(block.id)?.collapsedInvariantLine;
    return (line ? stripSymMarkup(line) : tocEntryText(block.body).title).slice(0, 24);
  }).join('、');
  const items = blocks.map((block, index) => row(block, true, numbered && start !== undefined ? start + index : undefined));
  const collapsedSediments = open ? [] : blocks.flatMap(block => views.get(block.id)?.personalSediments ?? []);
  const collapsedAnchors = open ? [] : blocks.flatMap(block => {
    const anchor = views.get(block.id)?.inlineMeta.faultInhibitionAnchor;
    return anchor ? [{ id: block.id, anchor }] : [];
  });
  return (
    <li className="tb-bundle">
      {!open && blocks.map(block => (
        <span key={block.id} id={'tb-' + block.id} tabIndex={-1} onFocus={() => {
          pendingFocus.current = 'tb-' + block.id;
          onChange(true);
        }} />
      ))}
      <Disclosure open={open} onOpenChange={onChange} triggerClassName="tb-bundle-bar" summary={<>
        已稳固的 {blocks.length} 段基础推导
        <span> · 含{summary}</span>
        <strong>{open ? '收起' : '展开'}</strong>
      </>}>
        {open && (numbered
          ? <ol className="tb-bundle-items" {...(start !== undefined ? { start } : {})}>{items}</ol>
          : <ul className="tb-bundle-items">{items}</ul>)}
      </Disclosure>
      {!open && <PersonalSedimentStrip items={collapsedSediments} />}
      {!open && collapsedAnchors.map(({ id, anchor }) => <FaultInhibitionAnchorStrip key={id} anchor={anchor} />)}
    </li>
  );
}
