const TOKEN_NAMES = [
  '--surface', '--surface-container-lowest', '--surface-container-low', '--surface-container', '--surface-container-high',
  '--on-surface', '--on-surface-variant', '--outline', '--outline-variant',
  '--primary', '--on-primary', '--primary-container', '--on-primary-container',
  '--secondary', '--secondary-container', '--on-secondary-container',
  '--tertiary', '--tertiary-container', '--on-tertiary-container',
  '--pulse', '--error', '--error-container', '--info-container', '--on-info-container',
  '--on-error', '--on-error-container', '--font-sans', '--font-mono',
  '--motion-expressive-spatial-fast', '--dur-expressive-spatial-fast',
  '--motion-standard-spatial-fast', '--dur-standard-spatial-fast',
  '--motion-standard-spatial-default', '--dur-standard-spatial-default',
  '--motion-effects-fast', '--dur-effects-fast',
] as const;

export function readM3ETokens(): { theme: 'dark' | 'light'; tokens: Record<string, string> } {
  if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') return { theme: 'light', tokens: {} };
  const root = document.documentElement;
  const styles = getComputedStyle(root);
  const tokens: Record<string, string> = {};
  for (const name of TOKEN_NAMES) {
    const val = styles.getPropertyValue(name).trim();
    if (val) tokens[name] = val;
  }
  return { theme: root.dataset.theme === 'dark' ? 'dark' : 'light', tokens };
}

export const makeNonce = () =>
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `mc-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
