import { zipSync, strToU8, type Zippable } from 'fflate';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { zstdCompressSync } from 'node:zlib';
import { expect, it } from 'vitest';
import {
  parseVocabImport,
  readVocabStaging,
  stageVocabStaging,
  sweepVocabStaging,
  vocabApkgFileLimit,
  VocabImportError,
  vocabImportMedia,
  vocabMediaCountLimit,
} from './anki.ts';
import importVocabDeck from '../../modules/content/commands/import-vocab-deck.ts';

const sep = '\x1f';
function buildSqlite(setup: (db: DatabaseSync) => void): Buffer {
  const dir = mkdtempSync(join(tmpdir(), 'anki-fixture-'));
  const path = join(dir, 'c.sqlite');
  const db = new DatabaseSync(path);
  db.exec('CREATE TABLE col (models text, decks text); CREATE TABLE notes (id integer, guid text, mid integer, tags text, flds text); CREATE TABLE cards (nid integer, did integer);');
  setup(db);
  db.close();
  const bytes = readFileSync(path);
  rmSync(dir, { recursive: true, force: true });
  return bytes;
}
const insertNote = (db: DatabaseSync, id: number, mid: number, tags: string, flds: string) => {
  db.prepare('INSERT INTO notes VALUES (?,?,?,?,?)').run(id, `g${id}`, mid, tags, flds);
  db.prepare('INSERT INTO cards VALUES (?,?)').run(id, 1);
};
function anki2Db() {
  return buildSqlite(db => {
    const models = { '100': { flds: [{ name: 'Word', ord: 0 }, { name: 'Definition', ord: 1 }, { name: 'Example', ord: 2 }, { name: 'Phonetic', ord: 3 }] } };
    db.prepare('INSERT INTO col VALUES (?,?)').run(JSON.stringify(models), JSON.stringify({ '1': { name: 'Test Deck' } }));
    insertNote(db, 1, 100, 'fruit food', `apple${sep}a fruit &amp; more[sound:evil.exe][sound:big.mp3][sound:huge.mp3]${sep}<div>I ate an {{c1::apple::fruit}} <b>yesterday</b>.[sound:apple.mp3]</div>${sep}[ˈæpəl]`);
    insertNote(db, 2, 100, '', `Apple${sep}a fruit${sep}${sep}`);
    insertNote(db, 3, 100, '', `banana${sep}a yellow fruit${sep}She likes bananas very much indeed${sep}`);
    insertNote(db, 4, 100, '', `${sep}no head at all${sep}${sep}`);
  });
}
const varint = (value: number) => {
  const out: number[] = [];
  while (value > 0x7f) { out.push((value & 0x7f) | 0x80); value >>>= 7; }
  out.push(value);
  return Buffer.from(out);
};
const ld = (field: number, bytes: Buffer) => Buffer.concat([varint(field << 3 | 2), varint(bytes.length), bytes]);
const sha1Hex = 'ab'.repeat(20);
const protoMediaIndex = () => ld(1, Buffer.concat([ld(1, Buffer.from('sound.mp3')), ld(3, Buffer.from(sha1Hex, 'hex'))]));
function anki21bDb() {
  return buildSqlite(db => {
    db.exec('CREATE TABLE notetypes (id integer, name text, config text); CREATE TABLE decks (id integer, name text);');
    db.prepare('INSERT INTO notetypes VALUES (?,?,?)').run(200, 'basic', JSON.stringify({ flds: [{ name: '词头', ord: 0 }, { name: '释义', ord: 1 }] }));
    db.prepare('INSERT INTO decks VALUES (?,?)').run(1, '中文词书');
    db.prepare('INSERT INTO col VALUES (?,?)').run('', '');
    insertNote(db, 9, 200, '', `词汇[sound:sound.mp3]${sep}vocabulary`);
  });
}
const mp3 = Buffer.from('fake-mp3-bytes');
const apkg = (files: Zippable) => Buffer.from(zipSync(files));

it('parses anki2 collection with media whitelist, cloze, dedup and html cleaning', () => {
  const mediaIndex = JSON.stringify({ '0': 'apple.mp3', '1': 'evil.exe', '2': 'big.mp3', '3': 'huge.mp3' });
  const zip = apkg({
    'collection.anki2': anki2Db(), media: strToU8(mediaIndex),
    '0': [new Uint8Array(1.2 * 1024 * 1024), { level: 9 }], '1': strToU8('exe'), '2': [new Uint8Array(1.2 * 1024 * 1024), { level: 9 }], '3': [new Uint8Array(2 * 1024 * 1024 + 1), { level: 9 }],
  });
  const result = parseVocabImport('deck.apkg', zip);
  expect(result.deckName).toBe('Test Deck');
  expect(result.stats).toEqual({ total: 4, merged: 1, skipped: 1 });
  expect(result.entries.length).toBe(2);
  const apple = result.entries.find(entry => entry.head === 'apple')!;
  expect(apple.gloss).toContain('a fruit & more');
  expect(apple.example).toBe('I ate an apple yesterday.');
  expect(apple.cloze).toEqual({ target: 'apple', hint: 'fruit' });
  expect(apple.phonetic).toBe('[ˈæpəl]');
  expect(apple.tags).toEqual(['fruit', 'food']);
  expect(result.media.map(item => item.key)).toEqual(['apple.mp3', 'big.mp3']);
  expect([result.media.reduce((sum, item) => sum + item.size, 0) > 2 * 1024 * 1024, result.warnings.join()]).toEqual([true, expect.stringContaining('超过 2MB')]);
  expect(result.media[0]!.mediaType).toBe('audio/mpeg');
  expect(result.warnings.join()).toMatch(/类型不支持/);
});

it('parses anki21b zstd collection with notetypes table and protobuf media index', () => {
  const zip = apkg({ 'collection.anki21b': zstdCompressSync(anki21bDb()), media: protoMediaIndex(), [sha1Hex]: mp3 });
  const result = parseVocabImport('zh.apkg', zip);
  expect(result.deckName).toBe('中文词书');
  expect(result.lang).toBe('zh');
  expect(result.entries[0]).toMatchObject({ head: '词汇', gloss: 'vocabulary', lang: 'zh' });
  expect(result.media.map(item => item.key)).toEqual(['sound.mp3']);
});

it('decodes gb18030 tsv, csv with header and quoted cells, and dash txt', () => {
  const word = [0xba, 0xba, 0xd3, 0xef];
  const tsv = Buffer.concat([Buffer.from([...word, 0x09]), Buffer.from('word\n'), Buffer.from([...word, 0x09]), Buffer.from('word dup\n')]);
  const result = parseVocabImport('v.tsv', tsv);
  expect(result.entries[0]).toMatchObject({ head: '汉语', gloss: 'word dup', lang: 'zh' });
  const csv = parseVocabImport('v.csv', Buffer.from('Word,Definition,Example\ncat,a small pet,"The cat sat, quietly."\n'));
  expect(csv.entries[0]).toMatchObject({ head: 'cat', gloss: 'a small pet', example: 'The cat sat, quietly.' });
  const txt = parseVocabImport('v.txt', Buffer.from('ephemeral - lasting a short time\n'));
  expect(txt.entries[0]).toMatchObject({ head: 'ephemeral', gloss: 'lasting a short time' });
  const mixedLines = [
    ...Array.from({ length: 10 }, (_, i) => `辛亥革命第${i + 1}条历史意义是什么？\t推翻君主专制制度`),
    ...Array.from({ length: 15 }, (_, i) => `word${i + 1}\t释义 ${i + 1}`),
  ].join('\n');
  const mixed = parseVocabImport('history-en.tsv', Buffer.from(mixedLines + '\n'));
  expect(mixed.entries).toHaveLength(25);
  expect(mixed.lang).toBe('mixed');
});

it('rejects zip/zstd bombs, corrupt archives and unsupported files with status codes', () => {
  const bomb = apkg({ big: [new Uint8Array(11 * 1024 * 1024), { level: 9 }] });
  try { parseVocabImport('bomb.apkg', bomb); expect.unreachable(); } catch (error) { expect((error as VocabImportError).status).toBe(422); }
  const zstdBomb = apkg({ 'collection.anki21b': zstdCompressSync(new Uint8Array(151 * 1024 * 1024)) });
  try { parseVocabImport('bomb.apkg', zstdBomb); expect.unreachable(); } catch (error) { expect((error as VocabImportError).status).toBe(422); }
  try { parseVocabImport('x.apkg', Buffer.from('not a zip')); expect.unreachable(); } catch (error) { expect((error as VocabImportError).status).toBe(400); }
  try { parseVocabImport('x.bin', Buffer.from('xx')); expect.unreachable(); } catch (error) { expect((error as VocabImportError).status).toBe(422); }
});

it('stages, reads back and sweeps plaintext vocab staging with owner marker', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vocabstage-test-'));
  const owner = `${'A'.repeat(26)}:${'B'.repeat(26)}`;
  const result = parseVocabImport('v.tsv', Buffer.from('cat\ta small pet\n'));
  const token = await stageVocabStaging(root, result, owner);
  const staged = await readVocabStaging(root, token, owner);
  expect(staged.result.entries[0]).toMatchObject({ head: 'cat' });
  await expect(readVocabStaging(root, token, `${'C'.repeat(26)}:${'D'.repeat(26)}`)).rejects.toThrow('归属不匹配');
  const metaPath = join(root, `vocabstage-${token}`, 'meta.json');
  const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
  meta.expiresAt = Date.now() - 1;
  writeFileSync(metaPath, JSON.stringify(meta));
  await sweepVocabStaging(root);
  await expect(readVocabStaging(root, token, owner)).rejects.toThrow('不存在');
  rmSync(root, { recursive: true, force: true });
});

it('stages real Anki media names by digest and caps imported media', async () => {
  const db = buildSqlite(database => {
    database.prepare('INSERT INTO col VALUES (?,?)').run(JSON.stringify({ '100': { flds: [{ name: 'Word' }, { name: 'Definition' }] } }), JSON.stringify({ '1': { name: 'Names' } }));
    insertNote(database, 1, 100, '', `apple[sound:apple.mp3]${sep}fruit`);
    insertNote(database, 2, 100, '', `dont[sound:don't.mp3]${sep}contraction`);
    insertNote(database, 3, 100, '', `成语[sound:成语.mp3]${sep}idiom`);
  });
  const files: Zippable = { 'collection.anki2': db, media: strToU8(JSON.stringify({ '0': 'apple.mp3', '3': "don't.mp3", '4': '成语.mp3' })), '0': mp3, '3': mp3, '4': mp3 };
  const result = parseVocabImport('names.apkg', apkg(files));
  const root = mkdtempSync(join(tmpdir(), 'vocabstage-names-'));
  const token = await stageVocabStaging(root, result, 'owner');
  expect((await readVocabStaging(root, token, 'owner')).media.map(item => item.key).sort()).toEqual(['apple.mp3', "don't.mp3", '成语.mp3'].sort());
  expect(readFileSync(join(root, `vocabstage-${token}`, `media-${result.media[0]!.sha256}`)).equals(mp3)).toBe(true);
  rmSync(root, { recursive: true, force: true });
});

it('maps IELTS/ECDICT fields (Word/UK/Audio/JianMin/WordRoot/LiJu/List), strips HTML/[sound] & passes vocabDeck validation', () => {
  const db = buildSqlite(database => {
    const models = {
      '1571905372521': {
        flds: ['Word', 'UK', 'Audio', 'JianMin', 'WordRoot', 'LiJu', 'List'].map((name, ord) => ({ name, ord })),
      },
    };
    database.prepare('INSERT INTO col VALUES (?,?)').run(
      JSON.stringify(models),
      JSON.stringify({ '1': { name: '新东方 雅思 乱序版' } }),
    );
    const jm = '<div class="bdy" id="ecdict"><div class="hwd">activate</div><span class="ipa">[\'æktiveit]</span>' +
      '<div class="dcb"><span class="pos">vt.</span> <span class="dcn">使活动, 使激活</span></div></div>';
    const lj = '<span class="lijv">\xa0»The burglar alarm is activated by movement.</span><br>&nbsp;&nbsp;' +
      '<font color="#039">\xa0这防盗警报器一动就会响。</font>';
    const manyTags = Array.from({ length: 20 }, (_, i) => `t${i}`).join(' ');
    insertNote(database, 1, 1571905372521, manyTags, `activate${sep}[ˈæk.tɪ.veɪt]${sep}[sound:_activate.wav]${sep}${jm}${sep}${sep}${lj}${sep}List06`);
    // Missing UK phonetic -> recover IPA from JianMin; missing JianMin -> recover Chinese line from LiJu.
    const jmOnlyIpa = '<div class="bdy"><div class="hwd">reunion</div><span class="ipa">[ri:\'ju:njən]</span></div>';
    insertNote(database, 2, 1571905372521, 'List06', `reunion${sep}${sep}[sound:_reunion.wav]${sep}${jmOnlyIpa}${sep}${sep}<span class="lijv">\xa0»a family reunion</span><br>家人团聚${sep}List06`);
    insertNote(database, 3, 1571905372521, 'List06', `enable${sep}[ɪˈneɪ.b<sup>ə</sup>l]${sep}[sound:_enable.wav]${sep}${sep}${sep}<span class="lijv">\xa0»The software enables access.</span><br>使能够访问${sep}List06`);
  });
  const media = JSON.stringify({ '0': '_activate.wav', '1': '_reunion.wav', '2': '_enable.wav', '3': 'OIP.noext123' });
  const result = parseVocabImport('remake.apkg', apkg({
    'collection.anki2': db, media: strToU8(media), '0': mp3, '1': mp3, '2': mp3, '3': mp3,
  }));
  expect(result.mapping).toEqual({ head: 'Word', gloss: 'JianMin', example: 'LiJu', phonetic: 'UK' });
  expect(result.entries).toHaveLength(3);
  expect(result.entries[0]).toMatchObject({
    head: 'activate', phonetic: '[ˈæk.tɪ.veɪt]', gloss: 'vt. 使活动, 使激活',
    example: 'The burglar alarm is activated by movement.\n这防盗警报器一动就会响。',
    mediaKeys: ['_activate.wav'],
  });
  expect(result.entries[0]!.tags).toHaveLength(16);
  expect(result.entries[1]).toMatchObject({ head: 'reunion', phonetic: "[ri:'ju:njən]", gloss: '家人团聚' });
  expect(result.entries[2]).toMatchObject({ head: 'enable', phonetic: '[ɪˈneɪ.bəl]', gloss: '使能够访问' });
  const { manifest } = vocabImportMedia(result.media);
  expect(() => importVocabDeck.schema.parse({
    deckId: '01ARZ3NDEKTSV4RRFFQ69G5FAV', title: result.deckName, lang: result.lang,
    enabled: true, entries: result.entries, media: manifest,
  })).not.toThrow();
});

// Builds 560 notes plus a 560-entry zip; CI worker contention outgrows the 5s default (MAN-225).
it('lazily extracts only capped 512 numeric-sorted media entries from large multi-entry zips and allows 64MiB ceiling', { timeout: 60_000 }, () => {
  expect(vocabApkgFileLimit).toBe(64 * 1024 * 1024);
  const totalNotes = 560;
  const db = buildSqlite(database => {
    const models = { '1': { flds: [{ name: 'Word', ord: 0 }, { name: 'Definition', ord: 1 }, { name: 'Audio', ord: 2 }] } };
    database.prepare('INSERT INTO col VALUES (?,?)').run(JSON.stringify(models), JSON.stringify({ '1': { name: 'Large Media Deck' } }));
    for (let i = 0; i < totalNotes; i += 1) {
      insertNote(database, i + 1, 1, '', `word${i}${sep}gloss ${i}${sep}[sound:w${i}.wav]`);
    }
  });
  const mediaMap: Record<string, string> = {};
  const files: Zippable = { 'collection.anki2': db };
  for (let i = 0; i < totalNotes; i += 1) {
    mediaMap[String(i)] = `w${i}.wav`;
    files[String(i)] = mp3;
  }
  files.media = strToU8(JSON.stringify(mediaMap));
  const result = parseVocabImport('large.apkg', apkg(files));
  expect(result.entries).toHaveLength(totalNotes);
  expect(result.media).toHaveLength(vocabMediaCountLimit);
  // Numeric sorting preserves first 512 entries (0..511), not lexicographic '100' before '2'.
  expect(result.entries[0]!.mediaKeys).toEqual(['w0.wav']);
  expect(result.entries[2]!.mediaKeys).toEqual(['w2.wav']);
  expect(result.entries[511]!.mediaKeys).toEqual(['w511.wav']);
  expect(result.entries[512]!.mediaKeys).toEqual([]);
  expect(result.warnings.join()).toContain('512');
});
