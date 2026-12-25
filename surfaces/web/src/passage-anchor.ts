/** Fixed-revision passage anchoring shared by MaterialOriginal citation resolution and
 *  the annotations list jump-to-occurrence. Pure DOM helpers, no React. */

export type PassageLocator = { quote: string; start?: number | undefined; end?: number | undefined; occurrenceIndex?: number | undefined };

/** Locate the exact quote occurrence in `full` honoring occurrenceIndex for duplicate quotes. */
export function findOccurrence(full: string, locator: PassageLocator): number {
  if (typeof locator.start === 'number' && locator.start >= 0 && full.slice(locator.start, locator.end) === locator.quote) return locator.start;
  let cursor = 0;
  let remaining = locator.occurrenceIndex ?? 0;
  let index = -1;
  while ((index = full.indexOf(locator.quote, cursor)) >= 0) {
    if (remaining <= 0) return index;
    remaining -= 1;
    cursor = index + 1;
  }
  return full.indexOf(locator.quote);
}

/** Build a DOM Range covering the quote occurrence inside `root`, or null if not found. */
export function rangeForQuote(root: HTMLElement, locator: PassageLocator): Range | null {
  const full = root.textContent ?? '';
  const index = findOccurrence(full, locator);
  if (index < 0) return null;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let offset = 0;
  let startNode: Text | null = null;
  let startOffset = 0;
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    const len = node.data.length;
    if (!startNode && offset + len > index) { startNode = node; startOffset = index - offset; }
    if (startNode && offset + len >= index + locator.quote.length) {
      const range = document.createRange();
      range.setStart(startNode, startOffset);
      range.setEnd(node, index + locator.quote.length - offset);
      return range;
    }
    offset += len;
  }
  return null;
}

/** Scroll the matched occurrence into view and flash it via the CSS Custom Highlight API. */
export function scrollToQuote(root: HTMLElement, locator: PassageLocator): boolean {
  const range = rangeForQuote(root, locator);
  if (!range) return false;
  range.startContainer.parentElement?.scrollIntoView({
    block: 'center',
    behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
  });
  if (root.scrollHeight > root.clientHeight && typeof range.getBoundingClientRect === 'function') {
    const delta = range.getBoundingClientRect().top - root.getBoundingClientRect().top;
    root.scrollTop += delta - root.clientHeight / 2;
  }
  try {
    const registry = (CSS as unknown as { highlights?: Map<string, unknown> }).highlights;
    const Ctor = (globalThis as unknown as { Highlight?: new (...r: Range[]) => unknown }).Highlight;
    if (registry && Ctor) registry.set('mangekyo-passage', new Ctor(range));
  } catch { /* Custom Highlight API unavailable: the scroll alone still lands the passage. */ }
  return true;
}
