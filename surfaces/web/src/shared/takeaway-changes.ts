import { requestId } from '../api';

const changed = 'mangekyo:takeaways-changed';

// 只通知重新读取，不在标签页间传递概念或口诀。
export function notifyTakeawayChange() {
  window.dispatchEvent(new Event(changed));
  try { localStorage.setItem(changed, requestId()); } catch { /* 本页仍可更新 */ }
}

export function subscribeTakeawayChanges(refresh: () => void) {
  const sync = (event: StorageEvent) => { if (event.key === changed) refresh(); };
  window.addEventListener(changed, refresh);
  window.addEventListener('storage', sync);
  return () => {
    window.removeEventListener(changed, refresh);
    window.removeEventListener('storage', sync);
  };
}
