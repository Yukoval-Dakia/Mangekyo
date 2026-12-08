import { useEffect, useState } from 'react';
import { normalizeVisualMode, type ArtifactVisualMode } from '../../../shared/presentation/index.ts';

export { normalizeVisualMode };

const STORAGE_KEY = 'mangekyo:visual-mode';
const SETTINGS_SAVED_EVENT = 'mangekyo:settings-saved';

export function readStoredVisualMode(): ArtifactVisualMode {
  try {
    return normalizeVisualMode(localStorage.getItem(STORAGE_KEY));
  } catch {
    return 'auto';
  }
}

export function writeStoredVisualMode(mode: ArtifactVisualMode): void {
  try {
    localStorage.setItem(STORAGE_KEY, mode);
  } catch {
    // Ignore storage failures in restricted contexts.
  }
}

export function syncVisualModeFromServer(mode: unknown): ArtifactVisualMode {
  if (mode === undefined || mode === null || mode === '') return readStoredVisualMode();
  const next = normalizeVisualMode(mode);
  const prev = readStoredVisualMode();
  writeStoredVisualMode(next);
  if (next !== prev && typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(SETTINGS_SAVED_EVENT, { detail: { visualMode: next } }));
  }
  return next;
}

export function resolveEffectiveVisualMode(
  override: ArtifactVisualMode | undefined,
  docMode: ArtifactVisualMode | undefined,
  globalMode: ArtifactVisualMode,
): ArtifactVisualMode {
  return override ?? (globalMode === 'simple' ? 'simple' : (docMode ?? globalMode));
}

export function useVisualMode(override?: ArtifactVisualMode): ArtifactVisualMode {
  const [mode, setMode] = useState<ArtifactVisualMode>(() => override ?? readStoredVisualMode());

  useEffect(() => {
    if (override) {
      setMode(override);
      return;
    }
    const sync = (event: Event) => {
      const detail = (event as CustomEvent<{ visualMode?: unknown }>).detail;
      if (detail && 'visualMode' in detail) {
        const next = normalizeVisualMode(detail.visualMode);
        writeStoredVisualMode(next);
        setMode(next);
        return;
      }
      setMode(readStoredVisualMode());
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === STORAGE_KEY) setMode(normalizeVisualMode(event.newValue));
    };
    window.addEventListener(SETTINGS_SAVED_EVENT, sync);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(SETTINGS_SAVED_EVENT, sync);
      window.removeEventListener('storage', onStorage);
    };
  }, [override]);

  return override ?? mode;
}
