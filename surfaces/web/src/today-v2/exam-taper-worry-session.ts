export const worryDumpDurationMs = 3 * 60_000;

/** The textarea is the only app-owned plaintext buffer. No callback receives its contents. */
export function startWorryDumpSession(
  field: Pick<HTMLTextAreaElement, 'value'>,
  lifecycle: Pick<Document, 'hidden' | 'addEventListener' | 'removeEventListener'>,
  onDiscard: () => void,
) {
  let open = true;
  const close = () => {
    if (!open) return;
    open = false;
    field.value = '';
    clearTimeout(timer);
    lifecycle.removeEventListener('visibilitychange', onVisibility);
    globalThis.removeEventListener?.('pagehide', discard);
  };
  function discard() {
    if (!open) return;
    close();
    onDiscard();
  }
  function onVisibility() {
    if (lifecycle.hidden) discard();
  }
  const timer = setTimeout(discard, worryDumpDurationMs);
  lifecycle.addEventListener('visibilitychange', onVisibility);
  globalThis.addEventListener?.('pagehide', discard);
  return close;
}
