import { latestKey } from '../deletion-watermark';

export function subscribeSourceRechecks(revalidate: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (event.key === latestKey) revalidate();
  };
  window.addEventListener('focus', revalidate);
  window.addEventListener(latestKey, revalidate);
  window.addEventListener('storage', onStorage);
  window.addEventListener('pageshow', revalidate);
  return () => {
    window.removeEventListener('focus', revalidate);
    window.removeEventListener(latestKey, revalidate);
    window.removeEventListener('storage', onStorage);
    window.removeEventListener('pageshow', revalidate);
  };
}
