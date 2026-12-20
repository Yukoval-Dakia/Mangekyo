import { zipSync, type Zippable } from 'fflate';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { expect, it } from 'vitest';
import { parseVocabImport } from './anki.ts';

const apkg = (files: Zippable) => Buffer.from(zipSync(files));

it('rejects zip/zstd bombs, corrupt archives and unsupported files with status codes', () => {
  const bomb = apkg({ big: [new Uint8Array(11 * 1024 * 1024), { level: 9 }] });
  const zstdBomb = apkg({ 'collection.anki21b': zstdCompressSync(new Uint8Array(151 * 1024 * 1024)) });
  for (const [name, data, status] of [
    ['bomb.apkg', bomb, 422], ['bomb.apkg', zstdBomb, 422],
    ['x.apkg', Buffer.from('not a zip'), 400], ['x.bin', Buffer.from('xx'), 422],
  ] as const) expect(() => parseVocabImport(name, data)).toThrow(expect.objectContaining({ status }));
});

it('respects named roles, keeps a literal header word and flags media-first inferred columns', () => {
  const parse = (tsv: string) => parseVocabImport('deck.tsv', Buffer.from(tsv));
  const named = parse('Back\tFront\tExample\n甲\ta long head\tx\n\tbroken\ty');
  expect([named.entries.map(e => [e.head, e.gloss]), named.stats.skipped]).toEqual([[['a long head', '甲']], 1]);
  const inferred = parse('[sound:x.mp3]\tword\tdefinition text\n[sound:y.mp3]\ttree\ta tall plant');
  expect([inferred.entries.map(e => e.head), inferred.mapping?.needsConfirmation, inferred.warnings.length > 0])
    .toEqual([['word', 'tree'], true, true]);
  expect(parse('\tmissing\ncat\t猫').entries).toMatchObject([{ head: 'cat', gloss: '猫' }]);
  expect([
    parse('Word\tFront\tBack\nx\ty\tz').mapping?.needsConfirmation,
    parse('a longer explanation\toak\tshort\nanother explanation\tash\t').entries.map(e => e.head),
    parse('Question\tAnswer\nWhat?\tYes').deckKind,
    parse('Question\tAnswer\tKind\n求2+2\t4\tvocab').deckKind,
    parse('Question\tAnswer\tKind\n求2+2\t4\tvocab\n牛顿第二定律\t$F=ma$\tformula').deckKind,
    parse('Word\tMeaning\tKind\n牛顿第二定律\t$F=ma$\tformula').deckKind,
    parse('Word\tMeaning\nWhat is this long phrase?\t$a=b$\n$c=d$').deckKind,
  ]).toEqual([true, ['oak', 'ash'], 'qa', 'vocab', 'mixed', 'qa', 'vocab']);
});

it('uses modern Anki field ordinals before length inference', () => {
  const dir = mkdtempSync(join(tmpdir(), 'anki-columns-')), file = join(dir, 'collection.anki2');
  try {
    const db = new DatabaseSync(file);
    try {
      db.exec(`CREATE TABLE col(models, decks); CREATE TABLE fields(ntid, ord, name);
        INSERT INTO fields VALUES (1, 1, 'Front'), (1, 0, 'Back');
        CREATE TABLE notes(id, mid, tags, flds);
        INSERT INTO notes VALUES (1, 1, '', 'short' || char(31) || 'a long question');`);
    } finally { db.close(); }
    const result = parseVocabImport('fixture.apkg', apkg({ 'collection.anki2': readFileSync(file) }));
    expect(result.entries).toMatchObject([{ head: 'a long question', gloss: 'short' }]);
    expect(result.mapping?.needsConfirmation).toBeFalsy();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
