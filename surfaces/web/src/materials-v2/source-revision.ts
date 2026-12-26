import { requestId } from '../api';
import { defineWindowEvent } from '../ui/event-bus';

const changed = defineWindowEvent<string>('mangekyo:original-updated');
export const verifiedOriginal = defineWindowEvent<{ id: string; enabled: boolean }>('mangekyo:original-verified');

export function invalidateOriginal(id: string) {
  changed.dispatch(id);
  try { localStorage.setItem(changed.name, id + ':' + requestId()); } catch { /* Focus still revalidates. */ }
}

export function watchOriginal(id: string, invalidate: () => void) {
  const local = (event: Event) => { if ((event as CustomEvent<string>).detail === id) invalidate(); };
  const remote = (event: StorageEvent) => {
    if (event.key === changed.name && event.newValue?.startsWith(id + ':')) invalidate();
  };
  window.addEventListener(changed.name, local);
  window.addEventListener('storage', remote);
  return () => {
    window.removeEventListener(changed.name, local);
    window.removeEventListener('storage', remote);
  };
}
