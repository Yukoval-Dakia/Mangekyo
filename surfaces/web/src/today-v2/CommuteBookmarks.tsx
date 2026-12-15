import { useLayoutEffect, useRef, useState } from 'react';
import { Icon } from '../icons';
import type { CommuteBookmark } from '../shared/commute-audio';
import { Button, IconButton } from '../ui';

const PREVIEW_COUNT = 6;

// 期次来自串讲的段 ID。旧标记的时分不能还原日期，离线标记的当天也未必是播出日。
function episodeLabel(segmentId: string) {
  const day = /^(\d{4}-\d{2}-\d{2}):[a-z0-9]+:seg-.+$/.exec(segmentId)?.[1];
  if (!day) return '';
  const date = new Date(day);
  return Number.isFinite(date.getTime()) && date.toISOString().startsWith(day) ? `${day} 期` : '';
}

export function CommuteBookmarks({ items, onAsk, onRemove, focusPlayer }: {
  items: readonly CommuteBookmark[];
  onAsk: (item: CommuteBookmark) => void;
  onRemove: (item: CommuteBookmark) => void;
  focusPlayer: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const focused = useRef<{ button: HTMLElement; index: number; segmentId?: string } | null>(null);
  const remaining = items.length - PREVIEW_COUNT;

  useLayoutEffect(() => {
    if (remaining <= 0) setExpanded(false);
    // 等事务通知刷新列表后再交接焦点。等待期间用户已移到别处时不抢回。
    const target = focused.current;
    if (!target || target.button.isConnected) return;
    focused.current = null;
    if (document.activeElement !== document.body) return;
    // 新标记可能把当前行推入折叠区，展开按钮是重新找到它的入口。
    if (!expanded && items.slice(PREVIEW_COUNT).some(item => item.segmentId === target.segmentId)) {
      list.current?.querySelector<HTMLButtonElement>('button[aria-expanded]')?.focus();
      return;
    }
    const selector = target.button.classList.contains('tv2-commute-remove') ? '.tv2-commute-remove' : '.tv2-commute-ask';
    const actions = list.current?.querySelectorAll<HTMLButtonElement>(selector);
    if (actions?.length) actions[Math.min(target.index, actions.length - 1)]?.focus();
    else focusPlayer();
  }, [items, remaining, expanded, focusPlayer]);

  if (!items.length) return null;
  const episodes = items.map(item => episodeLabel(item.segmentId));
  const row = (item: CommuteBookmark, index: number) => {
    const duplicate = items.some((other, i) => i !== index && other.title === item.title && episodes[i] === episodes[index]);
    const status = item.persisted === 'saved' ? '已存入整理夹' : item.persisted === 'queued' ? '待同步' : '';
    const detail = [episodes[index], duplicate && `第 ${index + 1} 条`, item.savedAt, status].filter(Boolean).join(' · ');
    return (
      <div
        key={`item-${item.segmentId}`} className="tv2-commute-bookmark"
        onFocus={event => { focused.current = { button: event.target, index, segmentId: item.segmentId }; }}
      >
        <Button variant="tonal" size="sm" className="tv2-commute-ask" onClick={() => onAsk(item)}>
          <span>问同伴 · {item.title}</span>
          <span>{detail}</span>
        </Button>
        <IconButton
          className="tv2-commute-remove" label={`移除标记 ${item.title} · ${detail}`}
          onClick={event => {
            event.currentTarget.focus();
            onRemove(item);
          }}
        ><Icon name="close" /></IconButton>
      </div>
    );
  };
  const rows = items.slice(0, expanded ? items.length : PREVIEW_COUNT).map(row);
  if (remaining > 0) {
    rows.splice(PREVIEW_COUNT, 0,
      <Button
        key="expand" variant="text" size="sm" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
        onFocus={event => { focused.current = { button: event.currentTarget, index: PREVIEW_COUNT - 1 }; }}
      >
        {expanded ? '收起' : `展开其余 ${remaining} 条`}
      </Button>,
    );
  }
  return (
    <div
      ref={list} className="tv2-commute-bookmarks" role="group" aria-label="留着问同伴的问题"
      onBlur={event => { if (event.relatedTarget) focused.current = null; }}
    >
      <strong className="tv2-copilot-label">回桌前问同伴（{items.length}）</strong>
      {rows}
    </div>
  );
}
