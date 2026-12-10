// Single source of truth for the kernel migration count (MAN-196).
// Both the release bundle builder and the migration guards use this parser.
// Counting lines that start a migration entry is intentionally strict: any new
// shape must be added here, so the count can never silently drift again.
export function kernelMigrationCount(schemaSource) {
  const startMatch = /const migrations[^\n]*? = \[/.exec(schemaSource);
  const start = startMatch?.index ?? -1;
  const end = schemaSource.indexOf('\n] as const;', start);
  if (start < 0 || end < 0) throw new Error('cannot locate kernel migration array');
  const body = schemaSource.slice(start, end);
  let count = 0;
  for (const line of body.split('\n')) {
    const trimmed = line.trim();
    // One-line or multiline migration entries: `tx => ...` / `async tx => ...`.
    if (/^(?:async\s+)?(?:tx\s*=>|\(tx\s*\)\s*=>)/.test(trimmed)) count += 1;
    // Named migration functions imported from other kernel modules.
    else if (/^migrate[A-Za-z0-9_]+,?$/.test(trimmed)) count += 1;
  }
  return count;
}
