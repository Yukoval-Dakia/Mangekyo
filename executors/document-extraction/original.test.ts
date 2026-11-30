import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { digest, openOwnedOriginalFiles } from './original.ts';

it('encrypts each page and destroys keys on expiry, completion and cancellation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'intake-encrypted-'));
  const ephemeralRoot = join(root, 'temporary');
  const owner = 'A'.repeat(26) + ':' + 'B'.repeat(26);
  const scoped = (id: string) => join(root, id);
  const objects = openOwnedOriginalFiles(root, {
    ephemeral: true, ephemeralRoot, decode: value => value as typeof original, maximumSize: 1000,
    unavailable: () => new Error('unavailable'), conflict: () => new Error('conflict'),
    locations: async id => ({owner, scoped: scoped(id), legacy: join(root, 'old-' + id)}),
    unavailableOwner: () => false, whenUncommitted: async () => {},
  });
  const bytes = Buffer.from('private witness 20558');
  const original = {name: 'private title', mediaType: 'text/plain', size: bytes.length, sha256: digest(bytes)};
  const entries = [{bytes, original}, {bytes, original}];
  const clock = vi.spyOn(Date, 'now');
  const start = Date.now(), expiry = start + 24 * 60 * 60 * 1000;
  try {
    await expect(objects.withEphemeralOriginals('beyond', entries, expiry + 1_000_000, async () => {})).rejects.toThrow('24');
    await objects.withEphemeralOriginals('expiry', entries, expiry, async read => {
      const location = join(ephemeralRoot, 'expiry'), key = join(location, 'ephemeral-key');
      expect((await stat(key)).mode & 0o777).toBe(0o600);
      expect((await readFile(key)).readBigInt64BE()).toBe(BigInt(expiry));
      expect((await readFile(join(location, 'original'))).includes(bytes)).toBe(false);
      expect((await readFile(join(location, 'original'))).equals(await readFile(join(location, 'page-2')))).toBe(false);
      expect(await read(2, original)).toEqual(bytes);
      clock.mockReturnValue(expiry);
      await expect(read(1, original)).rejects.toThrow('unavailable');
      expect(await readdir(location)).toEqual(['store-id']);
      clock.mockRestore();
    });
    await expect(objects.withEphemeralOriginals('expiry', entries, expiry, async () => {})).rejects.toThrow('conflict');
    await objects.withEphemeralOriginals('done', entries, expiry, async read => expect(await read(1, original)).toEqual(bytes));
    expect(await readdir(join(ephemeralRoot, 'done'))).toEqual(['store-id']);
    const cancel = new AbortController();
    await objects.withEphemeralOriginals('cancel', entries, expiry, async read => {
      cancel.abort();
      await objects.shredEphemeral('cancel');
      await expect(read(1, original)).rejects.toThrow('unavailable');
    }, cancel.signal);
    expect(await readdir(join(ephemeralRoot, 'cancel'))).toEqual(['store-id']);
  } finally {
    clock.mockRestore();
    await rm(root, {recursive: true, force: true});
  }
});
