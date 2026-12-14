import { zipSync, type Zippable } from 'fflate';
import { zstdCompressSync } from 'node:zlib';
import { expect, it } from 'vitest';
import { parseVocabImport } from './anki.ts';

const apkg = (files: Zippable) => Buffer.from(zipSync(files));

it('rejects zip/zstd bombs, corrupt archives and unsupported files with status codes', () => {
  const bomb = apkg({ big: [new Uint8Array(11 * 1024 * 1024), { level: 9 }] });
  const zstdBomb = apkg({ 'collection.anki21b': zstdCompressSync(new Uint8Array(151 * 1024 * 1024)) });
  for (const [name, data, status] of [
    ['bomb.apkg', bomb, 422],
    ['bomb.apkg', zstdBomb, 422],
    ['x.apkg', Buffer.from('not a zip'), 400],
    ['x.bin', Buffer.from('xx'), 422],
  ] as const) {
    expect(() => parseVocabImport(name, data)).toThrow(expect.objectContaining({ status }));
  }
});
