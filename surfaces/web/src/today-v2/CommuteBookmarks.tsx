import { useLayoutEffect, useRef, useState } from 'react';
import { Icon } from '../icons';
import type { CommuteBookmark } from '../shared/commute-audio';
import { Button, IconButton } from '../ui';

const PREVIEW_COUNT = 6;

// 期次来自串讲的段 ID。旧标记的时分不能还原日期，离线标记的当天也未必是播出日。
function episodeLabel(segmentId: string) {
  const match = /^(\d{4}-\d{2}-\d{2}):[a-z0-9]+:seg-(.+)$/.exec(segmentId);
  const day = match?.[1];
  if (!day) return '';
  const date = new Date(day);
  if (!Number.isFinite(date.getTime()) || !date.toISOString().startsWith(day)) return '';
  const part = /^(topic|crystal)-([1-9]\d*)$/.exec(match[2]!);
  return part ? `${day} 期 · ${part[1] === 'topic' ? '主题' : '错因'} ${part[2]}` : `${day} 期`;
}

// 缺少期次或同名同段时，只在本次列表内编号。保留仍在列表中的编号，不因插入或删除前一行而改名。
function useBookmarkLabels(items: readonly CommuteBookmark[]) {
  const [numbers, setNumbers] = useState(new Map<string, number>());
  const labels = items.map(item => episodeLabel(item.segmentId));
  const next = new Map<string, number>();
  let last = Math.max(0, ...numbers.values());
  items.forEach(({ segmentId, title }, index) => {
    const duplicate = items.some((item, i) => i !== index && item.title === title && labels[i] === labels[index]);
    if (!labels[index] || duplicate || numbers.has(segmentId)) {
      next.set(segmentId, numbers.get(segmentId) ?? ++last);
    }
  });
  if (next.size !== numbers.size || [...next.keys()].some(id => !numbers.has(id))) setNumbers(next);
  return items.map(({ segmentId }, i) => {
    const number = next.get(segmentId);
    return [labels[i], number && `标记 ${number}`].filter(Boolean).join(' · ');
  });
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
  const labels = useBookmarkLabels(items);
  const focusToggle = () => list.current?.querySelector<HTMLButtonElement>('[data-bookmark-toggle]')?.focus();

  useLayoutEffect(() => {
    if (remaining <= 0) setExpanded(false);
    // 等事务通知刷新列表后再交接焦点。等待期间用户已移到别处时不抢回。
    const target = focused.current;
    if (!target || target.button.isConnected) return;
    focused.current = null;
    const active = document.activeElement;
    if (active && active !== document.body && active !== document.documentElement) return;
    // 新标记可能把当前行推入折叠区，展开按钮是重新找到它的入口。
    if (!expanded && items.slice(PREVIEW_COUNT).some(item => item.segmentId === target.segmentId)) {
      focusToggle();
      return;
    }
    const action = target.button.dataset.bookmarkAction === 'remove' ? 'remove' : 'ask';
    const actions = list.current?.querySelectorAll<HTMLButtonElement>(`[data-bookmark-action="${action}"]`);
    if (actions?.length) actions[Math.min(target.index, actions.length - 1)]?.focus();
    else focusPlayer();
  }, [items, remaining, expanded, focusPlayer]);

  if (!items.length) return null;
  const row = (item: CommuteBookmark, index: number) => {
    const status = item.persisted === 'saved' ? '已存入个人笔记' : item.persisted === 'queued' ? '待同步' : '';
    const detail = [labels[index], item.savedAt, status].filter(Boolean).join(' · ');
    return (
      <div
        key={`item-${item.segmentId}`} className="tv2-commute-bookmark"
        onFocus={event => { focused.current = { button: event.target, index, segmentId: item.segmentId }; }}
      >
        <Button variant="tonal" size="sm" className="tv2-commute-ask" data-bookmark-action="ask" onClick={() => onAsk(item)}>
          <span>问同伴 · {item.title}</span>
          <span>{detail}</span>
        </Button>
        <IconButton
          className="tv2-commute-remove" data-bookmark-action="remove" label={`移除标记 ${item.title} · ${detail}`}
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
        key="expand" data-bookmark-toggle variant="text" size="sm" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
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
      {expanded && remaining > 0 && (
        <Button variant="text" size="sm" onClick={() => {
          setExpanded(false);
          focusToggle();
        }}>收起其余标记</Button>
      )}
    </div>
  );
}
