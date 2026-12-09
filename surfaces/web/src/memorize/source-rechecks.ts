import { subscribeDeletionWatermark } from '../deletion-watermark';

export function subscribeSourceRechecks(revalidate: () => void) {
  const unsubscribe = subscribeDeletionWatermark(revalidate);
  window.addEventListener('focus', revalidate);
  window.addEventListener('pageshow', revalidate);
  return () => {
    unsubscribe();
    window.removeEventListener('focus', revalidate);
    window.removeEventListener('pageshow', revalidate);
  };
}
