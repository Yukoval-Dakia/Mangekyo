import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';

interface PageFeed {
  feed: Element | null;
  composer: HTMLElement;
  header: Element | null | undefined;
  last: Element | null | undefined;
  content: Element | null | undefined;
}

export interface AutoScrollOptions {
  readonly containerRef?: RefObject<HTMLElement | null> | undefined;
  readonly pageFeed?: () => PageFeed | undefined;
  readonly active?: boolean | undefined;
  readonly threshold?: number | undefined;
  readonly deps: readonly unknown[];
}

export const isNearScrollBottom = (scrollHeight: number, scrollTop: number, clientHeight: number, threshold = 48): boolean =>
  scrollHeight - scrollTop - clientHeight <= threshold;

function pagePosition({ composer, header, last, content }: PageFeed) {
  if (!last) return { visible: true, offset: 0 };
  const viewport = window.visualViewport;
  const top = Math.max(header?.getBoundingClientRect().bottom ?? 0, viewport?.offsetTop ?? 0);
  const box = composer.getBoundingClientRect();
  // Below the thread the composer leaves its sticky position. Target where it will be on return.
  const stickyTop = window.innerHeight - (parseFloat(getComputedStyle(composer).bottom) || 0) - box.height;
  const bottom = Math.min(stickyTop, viewport ? viewport.offsetTop + viewport.height : window.innerHeight);
  const end = last.getBoundingClientRect().bottom;
  const block = content?.getBoundingClientRect();
  const lineBottom = block?.bottom ?? end;
  const style = content && getComputedStyle(content);
  const lineHeight = style && block
    ? Math.min(block.height, parseFloat(style.lineHeight) || parseFloat(style.fontSize) || block.height)
    : 0;
  const lineTop = lineBottom - lineHeight;
  // Include the footer unless it would push the final line above the header on a short viewport.
  const fits = end - lineTop <= bottom - top;
  const offset = fits ? end - bottom : (lineTop + lineBottom - top - bottom) / 2;
  const visible = lineTop >= top - 1 && (fits ? end : lineBottom) <= Math.min(box.top, bottom) + 1;
  return { offset, visible };
}

export function useAutoScrollFeed({ containerRef, pageFeed, active = true, threshold = 48, deps }: AutoScrollOptions) {
  const pinnedRef = useRef(true);
  const pendingPageY = useRef<number | null>(null);
  const smoothingUntilRef = useRef(0);
  const [isAtBottom, setIsAtBottom] = useState(true);

  const syncPage = useCallback((fromScroll = false) => {
    const page = pageFeed?.();
    if (!page) return;
    const { visible, offset } = pagePosition(page);
    if (fromScroll) {
      // A small upward scroll can leave the centred line visible. Resume only at the target.
      pinnedRef.current = visible && offset <= 1 && (offset >= -threshold || window.scrollY === 0);
    } else if (pinnedRef.current && !visible && Math.abs(offset) > 1) {
      const previousY = window.scrollY;
      window.scrollBy(0, offset);
      if (window.scrollY !== previousY) pendingPageY.current = window.scrollY;
      return setIsAtBottom(pagePosition(page).visible);
    }
    setIsAtBottom(visible);
  }, [pageFeed, threshold]);

  const checkBottom = useCallback(() => {
    if (pageFeed) {
      // Hiding the jump button can resize the composer before our scroll event arrives.
      // Only a different position indicates an intervening scroll.
      const atRequestedPosition = pendingPageY.current === window.scrollY;
      pendingPageY.current = null;
      return syncPage(!atRequestedPosition);
    }
    const el = containerRef?.current;
    if (!el) return;
    const near = isNearScrollBottom(el.scrollHeight, el.scrollTop, el.clientHeight, threshold);
    if (near) smoothingUntilRef.current = 0;
    else if (performance.now() < smoothingUntilRef.current) return;
    pinnedRef.current = near;
    setIsAtBottom(near);
  }, [containerRef, pageFeed, syncPage, threshold]);

  useEffect(() => {
    if (!active) return;
    const target: HTMLElement | Window = containerRef?.current ?? window;
    const cancelSmooth = () => { smoothingUntilRef.current = 0; };
    target.addEventListener('scroll', checkBottom, { passive: true });
    target.addEventListener('wheel', cancelSmooth, { passive: true });
    target.addEventListener('touchstart', cancelSmooth, { passive: true });
    return () => {
      target.removeEventListener('scroll', checkBottom);
      target.removeEventListener('wheel', cancelSmooth);
      target.removeEventListener('touchstart', cancelSmooth);
    };
  }, [active, containerRef, checkBottom]);

  useEffect(() => {
    if (!active || !pageFeed) return;
    const page = pageFeed();
    if (!page) return;
    const resize = () => syncPage();
    const observer = new ResizeObserver(resize);
    for (const el of [page.feed, page.composer, page.header]) if (el) observer.observe(el);
    window.addEventListener('resize', resize);
    window.visualViewport?.addEventListener('resize', resize);
    window.visualViewport?.addEventListener('scroll', resize);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', resize);
      window.visualViewport?.removeEventListener('resize', resize);
      window.visualViewport?.removeEventListener('scroll', resize);
    };
  }, [active, pageFeed, syncPage]);

  const scrollToBottom = useCallback((smooth = false) => {
    pinnedRef.current = true;
    if (pageFeed) return syncPage();
    setIsAtBottom(true);
    smoothingUntilRef.current = smooth ? performance.now() + 900 : 0;
    const el = containerRef?.current;
    if (!el) return;
    if (smooth && typeof el.scrollTo === 'function') el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    else el.scrollTop = el.scrollHeight;
  }, [containerRef, pageFeed, syncPage]);

  useEffect(() => {
    if (active && pinnedRef.current) scrollToBottom();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, scrollToBottom, ...deps]);

  return {
    isAtBottom,
    showJumpToLatest: !isAtBottom,
    scrollToBottom,
    pinToBottom: () => {
      smoothingUntilRef.current = 0;
      pinnedRef.current = true;
    },
  };
}

export function JumpToLatestButton({ visible, onClick }: { readonly visible: boolean; readonly onClick: () => void }) {
  if (!visible) return null;
  return <button type="button" className="m3-jump-latest" onClick={onClick} aria-label="回到最新消息">↓ 回到最新</button>;
}
