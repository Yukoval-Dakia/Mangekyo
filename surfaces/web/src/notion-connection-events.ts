export type NotionRemote = 'rest' | 'mcp';
const connectionKey = (remote: NotionRemote) => `mangekyo:notion-connection:${remote}`;

export function publishNotionConnectionChange(remote: NotionRemote, revision: string = crypto.randomUUID()) {
  const key = connectionKey(remote);
  try { localStorage.setItem(key, revision); }
  catch { /* Same-document notification still works with storage disabled. */ }
  window.dispatchEvent(new Event(key));
}

export function subscribeNotionConnection(remote: NotionRemote, invalidate: () => void) {
  const key = connectionKey(remote);
  const read = () => { try { return localStorage.getItem(key); } catch { return null; } };
  let observed = read();
  const change = () => { observed = read(); invalidate(); };
  const storage = (event: StorageEvent) => { if (event.key === key) change(); };
  const restored = (event: PageTransitionEvent) => { if (event.persisted && read() !== observed) change(); };
  window.addEventListener(key, change);
  window.addEventListener('storage', storage);
  window.addEventListener('pageshow', restored);
  return () => {
    window.removeEventListener(key, change);
    window.removeEventListener('storage', storage);
    window.removeEventListener('pageshow', restored);
  };
}
