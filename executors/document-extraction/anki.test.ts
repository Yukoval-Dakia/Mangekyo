import { zipSync, type Zippable } from 'fflate';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { expect, it } from 'vitest';
import { parseVocabImport, vocabImportPreview } from './anki.ts';

const apkg = (files: Zippable) => Buffer.from(zipSync(files));

it('rejects zip/zstd bombs, corrupt archives and unsupported files with status codes', () => {
  const bomb = apkg({ big: [new Uint8Array(11 * 1024 * 1024), { level: 9 }] });
  const zstdBomb = apkg({ 'collection.anki21b': zstdCompressSync(new Uint8Array(151 * 1024 * 1024)) });
  for (const [name, data, status] of [
    ['bomb.apkg', bomb, 422], ['bomb.apkg', zstdBomb, 422],
    ['x.apkg', Buffer.from('not a zip'), 400], ['x.bin', Buffer.from('xx'), 422],
  ] as const) expect(() => parseVocabImport(name, data)).toThrow(expect.objectContaining({ status }));
});

const parse = (tsv: string) => parseVocabImport('deck.tsv', Buffer.from(tsv));

it.each([
  ['velocity', '{{c1::acceleration}}', '', { target: 'acceleration' }, true],
  ['take', '{{c1::took}}', 'taken,took', { target: 'took', formOf: 'take' }, false],
  ['take', '{{c1::took}} {{c2::TAKE}}', 'took', { target: 'TAKE' }, false],
] as const)('MAN-487 resolves %s against %s before preview', (head, example, forms, cloze, conflict) => {
  const deck = parse(`Word\tMeaning\tExample\tForms\n${head}\t释义\t${example}\t${forms}`);
  expect(deck.entries[0]?.cloze).toEqual(cloze);
  const preview = vocabImportPreview(deck, 'preview');
  expect(preview.sample).toMatchObject([{ head, gloss: '释义' }]);
  expect(preview.warnings).toEqual(conflict ? [expect.stringContaining(cloze.target)] : []);
  if (conflict) expect(preview.warnings[0]).toContain(head);
});

it('respects named roles, keeps a literal header word and flags media-first inferred columns', () => {
  const named = parse('Back\tFront\tExample\n甲\ta long head\tx\n\tbroken\ty');
  expect([named.entries.map(e => [e.head, e.gloss]), named.stats.skipped]).toEqual([[['a long head', '甲']], 1]);
  const inferred = parse('[sound:x.mp3]\tword\tdefinition text\n[sound:y.mp3]\ttree\ta tall plant');
  expect([inferred.entries.map(e => e.head), inferred.mapping?.needsConfirmation, inferred.warnings.length > 0])
    .toEqual([['word', 'tree'], true, true]);
  expect(parse('\tmissing\ncat\t猫').entries).toMatchObject([{ head: 'cat', gloss: '猫' }]);
  expect(parse('Word\tFront\tBack\nx\ty\tz').mapping?.needsConfirmation).toBe(true);
  const short = parse('a longer explanation\toak\tshort\nanother explanation\tash\t');
  expect(short.entries.map(e => e.head)).toEqual(['oak', 'ash']);
});

it.each([
  ['Question\tAnswer\nWhat?\tYes', 'qa'],
  ['Question\tAnswer\tKind\n求2+2\t4\tvocab', 'vocab'],
  ['Question\tAnswer\tKind\n求2+2\t4\tvocab\n牛顿第二定律\t$F=ma$\tformula', 'mixed'],
  ['Word\tMeaning\tKind\n牛顿第二定律\t$F=ma$\tformula', 'qa'],
  ['Word\tMeaning\nWhat is this long phrase?\t$a=b$\n$c=d$', 'vocab'],
])('classifies %s as %s', (tsv, kind) => {
  expect(parse(tsv).deckKind).toBe(kind);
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
