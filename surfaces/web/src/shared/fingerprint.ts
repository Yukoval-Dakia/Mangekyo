export async function fingerprint(bytes: Uint8Array<ArrayBuffer>) {
  // Plain HTTP LAN lacks SubtleCrypto; local lookup never replaces server byte verification.
  if (!crypto.subtle) {
    let hash = 2166136261;
    for (const byte of bytes) hash = Math.imul(hash ^ byte, 16777619);
    return `${bytes.length}-${(hash >>> 0).toString(16)}`;
  }
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), n => n.toString(16).padStart(2, '0')).join('');
}
