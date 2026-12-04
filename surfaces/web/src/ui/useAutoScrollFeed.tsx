import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';

export interface AutoScrollOptions {
  readonly containerRef?: RefObject<HTMLElement | null> | undefined;
  readonly active?: boolean | undefined;
  readonly threshold?: number | undefined;
  readonly deps: readonly unknown[];
}

export function isNearScrollBottom(scrollHeight: number, scrollTop: number, clientHeight: number, threshold = 48): boolean {
  return scrollHeight - scrollTop - clientHeight <= threshold;
}

/**
 * Smart sticky-bottom scroll for streaming feeds.
 * Automatically unlocks when the user scrolls up > 48px and surfaces a "↓ 回到最新" pill.
 * Guards smooth scroll-to-bottom animations so intermediate frames never flip pinned state.
 */
export function useAutoScrollFeed({ containerRef, active = true, threshold = 48, deps }: AutoScrollOptions) {
  const pinnedRef = useRef(true);
  const smoothingUntilRef = useRef(0);
  const [isAtBottom, setIsAtBottom] = useState(true);

  const checkBottom = useCallback(() => {
    const el = containerRef?.current;
    const near = el
      ? isNearScrollBottom(el.scrollHeight, el.scrollTop, el.clientHeight, threshold)
      : isNearScrollBottom(document.documentElement.scrollHeight, window.scrollY, window.innerHeight, threshold);
    if (near) {
      smoothingUntilRef.current = 0;
    } else if (performance.now() < smoothingUntilRef.current) {
      // Programmatic smooth scroll is still traveling toward the bottom; keep pinned.
      return;
    }
    pinnedRef.current = near;
    setIsAtBottom(prev => (prev === near ? prev : near));
  }, [containerRef, threshold]);

  useEffect(() => {
    if (!active) return;
    const target: HTMLElement | Window = containerRef?.current ?? window;
    const cancelSmoothOnUserIntent = () => {
      smoothingUntilRef.current = 0;
    };
    target.addEventListener('scroll', checkBottom, { passive: true });
    target.addEventListener('wheel', cancelSmoothOnUserIntent, { passive: true });
    target.addEventListener('touchstart', cancelSmoothOnUserIntent, { passive: true });
    return () => {
      target.removeEventListener('scroll', checkBottom);
      target.removeEventListener('wheel', cancelSmoothOnUserIntent);
      target.removeEventListener('touchstart', cancelSmoothOnUserIntent);
    };
  }, [active, containerRef, checkBottom]);

  const scrollToBottom = useCallback(
    (smooth = false) => {
      pinnedRef.current = true;
      setIsAtBottom(true);
      smoothingUntilRef.current = smooth ? performance.now() + 900 : 0;
      const el = containerRef?.current;
      if (el) {
        if (smooth && typeof el.scrollTo === 'function') {
          el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
        } else {
          el.scrollTop = el.scrollHeight;
        }
      } else {
        const top = document.documentElement.scrollHeight;
        window.scrollTo({ top, behavior: smooth ? 'smooth' : 'auto' });
      }
    },
    [containerRef],
  );

  useEffect(() => {
    if (!active || !pinnedRef.current) return;
    const el = containerRef?.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    } else {
      window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'auto' });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, containerRef, ...deps]);

  return {
    isAtBottom,
    showJumpToLatest: !isAtBottom,
    scrollToBottom,
    pinToBottom: () => {
      smoothingUntilRef.current = 0;
      pinnedRef.current = true;
      setIsAtBottom(true);
    },
  };
}

export function JumpToLatestButton({
  visible,
  onClick,
}: {
  readonly visible: boolean;
  readonly onClick: () => void;
}) {
  if (!visible) return null;
  return (
    <button
      type="button"
      className="m3-jump-latest"
      onClick={onClick}
      aria-label="回到最新消息"
    >
      ↓ 回到最新
    </button>
  );
}
