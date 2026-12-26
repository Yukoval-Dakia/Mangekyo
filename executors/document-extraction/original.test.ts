import { readFile, readdir, stat } from 'node:fs/promises';
import { tempDir } from '../connectors/test/local.ts';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { digest, openOwnedOriginalFiles } from './original.ts';

it('encrypts each page and destroys keys on expiry, completion and cancellation', async () => {
  const root = await tempDir('intake-encrypted-');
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
  const expiry = Date.now() + 24 * 60 * 60 * 1000;
  const { withEphemeralOriginals, shredEphemeral } = objects;
  await expect(withEphemeralOriginals('beyond', entries, expiry + 1_000_000, async () => {})).rejects.toThrow('24');
  await withEphemeralOriginals('expiry', entries, expiry, async read => {
    const location = join(ephemeralRoot, 'expiry'), key = join(location, 'ephemeral-key');
    expect((await stat(key)).mode & 0o777).toBe(0o600);
    expect((await readFile(key)).readBigInt64BE()).toBe(BigInt(expiry));
    const first = await readFile(join(location, 'original'));
    expect(first.includes(bytes)).toBe(false);
    expect(first.equals(await readFile(join(location, 'page-2')))).toBe(false);
    expect(await read(2, original)).toEqual(bytes);
    using clock = vi.spyOn(Date, 'now').mockReturnValue(expiry);
    await expect(read(1, original)).rejects.toThrow('unavailable');
    expect(await readdir(location)).toEqual(['store-id']);
  });
  await expect(withEphemeralOriginals('expiry', entries, expiry, async () => {})).rejects.toThrow('conflict');
  await withEphemeralOriginals('done', entries, expiry, async read => expect(await read(1, original)).toEqual(bytes));
  expect(await readdir(join(ephemeralRoot, 'done'))).toEqual(['store-id']);
  const cancel = new AbortController();
  await withEphemeralOriginals('cancel', entries, expiry, async read => {
    cancel.abort();
    await shredEphemeral('cancel');
    await expect(read(1, original)).rejects.toThrow('unavailable');
  }, cancel.signal);
  expect(await readdir(join(ephemeralRoot, 'cancel'))).toEqual(['store-id']);
});
