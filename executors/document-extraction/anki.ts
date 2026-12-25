import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync, type Dirent } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { inflateRawSync, zstdDecompressSync } from 'node:zlib';

export type VocabMediaRef = {
  readonly key: string; readonly kind: 'audio' | 'image'; readonly bytes: Buffer;
  readonly sha256: string; readonly size: number; readonly mediaType: string;
};
export type ParsedCardKind = 'vocab' | 'formula' | 'concept_pair' | 'fact';
export type ParsedDeckKind = 'vocab' | 'qa' | 'mixed';
export type ParsedVocabEntry = {
  readonly head: string; readonly lang: 'en' | 'zh'; readonly gloss: string;
  readonly kind?: ParsedCardKind;
  readonly phonetic?: string; readonly example?: string;
  readonly cloze?: { readonly target: string; readonly hint?: string; readonly formOf?: string };
  readonly mediaKeys: readonly string[]; readonly tags: readonly string[];
};
export type AnkiParseResult = {
  readonly deckName: string; readonly lang: 'en' | 'zh' | 'mixed';
  readonly deckKind?: ParsedDeckKind;
  readonly entries: readonly ParsedVocabEntry[]; readonly media: readonly VocabMediaRef[];
  readonly stats: { readonly total: number; readonly merged: number; readonly skipped: number };
  readonly warnings: readonly string[];
  readonly mapping?: {
    readonly head: string; readonly gloss: string; readonly example?: string; readonly phonetic?: string;
    readonly needsConfirmation?: boolean;
  };
};

export class VocabImportError extends Error {
  constructor(readonly status: 422 | 413 | 400, message: string) { super(message); }
}
export class VocabStagingError extends Error {
  constructor(readonly code: 'missing' | 'conflict' | 'expired' | 'invalid', message: string) { super(message); }
}
export const vocabApkgFileLimit = 64 * 1024 * 1024;
export const vocabMediaCountLimit = 512;
const [unzipTotalLimit, bombRatio, bombFloor] = [200 * 1024 * 1024, 100, 10 * 1024 * 1024];
const [mediaFileLimit, mediaTotalLimit, entriesCap] = [2 * 1024 * 1024, 100 * 1024 * 1024, 5000];
const [stagingTtlMs, maxZipEntries] = [15 * 60 * 1000, 50_000];
const [stagingTokenPattern, stagingDigestPattern] = [/^[0-9a-f]{32}$/, /^[0-9a-f]{64}$/];
const phoneticPattern = /^[\[/(][^\]/)]{1,80}[\]/)]$/;
const audioTypes: Readonly<Record<string, string>> = {
  '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.opus': 'audio/opus',
};
const imageTypes: Readonly<Record<string, string>> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
};
const entityMap: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
function fail(status: 422 | 413 | 400, message: string): never {
  throw new VocabImportError(status, message);
}
const rmQuiet = (path: string) => rm(path, { recursive: true, force: true }).catch(() => undefined);
const assertDecompressRatio = (compressed: number, uncompressed: number) => {
  if (compressed > 0 && uncompressed > bombFloor && uncompressed / compressed > bombRatio)
    fail(422, '压缩包内容异常，已拒绝导入。');
};
function decompressZstd(bytes: Buffer, maxOutputLength: number, errorMessage: string, strict: boolean): Buffer {
  try {
    const out = Buffer.from(zstdDecompressSync(bytes, { maxOutputLength }));
    assertDecompressRatio(bytes.length, out.length);
    return out;
  } catch (error) {
    if (error instanceof VocabImportError) throw error;
    if (strict) fail(422, errorMessage);
    return bytes;
  }
}
const extensionOf = (name: string) => {
  const index = name.lastIndexOf('.');
  return index < 0 ? '' : name.slice(index).toLowerCase();
};
const sanitizeMediaKey = (name: string) =>
  (name.split(/[\\/]/).pop() ?? name).replace(/[\x00-\x1f\x7f-\x9f]/g, '').slice(0, 96);
/** 与 modules/learner/views/study-mark.ts 的 studyKey 语义一致；executor 自带实现、不跨包引用。 */
const studyKey = (lang: 'en' | 'zh', text: string) =>
  (lang === 'en' ? text.toLowerCase() : text).replace(/[\s\p{P}\p{S}]/gu, '');

function decodeEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|\w+);/g, (whole, body: string) => {
    if (!body.startsWith('#')) return entityMap[body] ?? whole;
    const hex = body[1] === 'x' || body[1] === 'X';
    const code = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
    return Number.isSafeInteger(code) && code > 0 ? String.fromCodePoint(code) : whole;
  });
}

function stripTagBlock(input: string, tag: string): string {
  const lower = input.toLowerCase();
  const [open, close] = [`<${tag}`, `</${tag}`];
  let out = '';
  let cursor = 0;
  for (;;) {
    const start = lower.indexOf(open, cursor);
    if (start < 0) return cursor === 0 ? input : out + input.slice(cursor);
    const endTag = lower.indexOf(close, start + open.length);
    const gt = endTag < 0 ? -1 : lower.indexOf('>', endTag + close.length);
    if (gt < 0) return out + input.slice(cursor);
    out += input.slice(cursor, start);
    cursor = gt + 1;
  }
}

function cleanHtml(raw: string) {
  let source = stripTagBlock(stripTagBlock(raw, 'script'), 'style');
  const mediaRefs: string[] = [];
  const pushRef = (rawName: string) => {
    const key = sanitizeMediaKey(decodeEntities(rawName.trim()));
    if (key) mediaRefs.push(key);
    return ' ';
  };
  const clozes: NonNullable<ParsedVocabEntry['cloze']>[] = [];
  source = source
    .replace(/\[sound:([^\]]+)\]/g, (_w, name: string) => pushRef(name))
    .replace(
      /<img\b[^>]*\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>/gi,
      (_w, dq?: string, sq?: string, bare?: string) => pushRef(dq ?? sq ?? bare ?? ''),
    )
    .replace(/\{\{c\d+::([^:}]+?)(?:::([^}]*))?\}\}/g, (_w, rawTarget: string, rawHint?: string) => {
      const target = decodeEntities(rawTarget.replace(/<[^>]+>/g, '')).trim();
      const hint = rawHint?.trim().slice(0, 200);
      if (target && target.length <= 200) clozes.push(hint ? { target, hint } : { target });
      return rawTarget;
    });
  const htmlStripped = source
    .replace(/<br\b[^>]*\/?>/gi, '\n')
    .replace(/<\/?(?:div|p|li|tr|hr|h[1-6])\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '');
  const text = decodeEntities(htmlStripped)
    .replace(/[\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]/g, ' ')
    .replace(/[\u200b-\u200d\ufeff\x00]/g, '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(line => line.replace(/[ \t]+/g, ' ').trim().replace(/^»\s*/, ''))
    .filter(Boolean)
    .join('\n');
  return { text, mediaRefs, clozes };
}

/* ---- protobuf：最小 varint/length-delimited 解码，仅供 Anki media 索引 ---- */
type ProtoReader = { readonly bytes: Uint8Array; offset: number };
function readVarint(reader: ProtoReader): number {
  let value = 0;
  for (let shift = 0; ; shift += 7) {
    if (reader.offset >= reader.bytes.length || shift > 42) fail(422, '牌组媒体索引损坏。');
    const byte = reader.bytes[reader.offset++]!;
    value += (byte & 0x7f) * 2 ** shift;
    if (!(byte & 0x80)) return value;
  }
}
function readLengthDelimited(reader: ProtoReader): Uint8Array {
  const length = readVarint(reader);
  if (reader.offset + length > reader.bytes.length) fail(422, '牌组媒体索引损坏。');
  const slice = reader.bytes.subarray(reader.offset, reader.offset + length);
  reader.offset += length;
  return slice;
}
function skipField(reader: ProtoReader, wire: number) {
  if (wire === 0) readVarint(reader);
  else if (wire === 2) readLengthDelimited(reader);
  else if (wire === 1) reader.offset += 8;
  else if (wire === 5) reader.offset += 4;
  else fail(422, '牌组媒体索引损坏。');
}
function parseMediaEntryProto(bytes: Uint8Array) {
  const reader: ProtoReader = { bytes, offset: 0 };
  let name = '';
  let legacyIndex: number | undefined;
  let sha1: Uint8Array | undefined;
  while (reader.offset < bytes.length) {
    const key = readVarint(reader);
    const [field, wire] = [key >> 3, key & 7];
    if (field === 1 && wire === 2) name = new TextDecoder().decode(readLengthDelimited(reader));
    else if (field === 3 && wire === 2) sha1 = readLengthDelimited(reader);
    else if (field === 255 && wire === 0) legacyIndex = readVarint(reader);
    else skipField(reader, wire);
  }
  return { name, legacyIndex, sha1 };
}
function jsonObject(text: unknown): Record<string, unknown> | undefined {
  if (typeof text !== 'string' || !text.trim()) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}
/** media 索引：先按 JSON `{index: name}`，失败按 protobuf MediaEntries。返回逻辑文件名 → zip 内条目名。 */
function parseMediaIndex(input: Buffer, metaHint: Buffer | undefined): Map<string, string> {
  const zstdMagic = input.length >= 4 && input.readUInt32LE(0) === 0xfd2fb528;
  const meta = metaHint ? jsonObject(metaHint.toString('utf8')) : undefined;
  const metaZstd = meta?.zstd === true || meta?.comp === true || meta?.comp === 1;
  const bytes =
    zstdMagic || metaZstd ? decompressZstd(input, 16 * 1024 * 1024, '牌组媒体索引解压失败。', zstdMagic) : input;
  const mapping = new Map<string, string>();
  const text = bytes.toString('utf8').trim();
  const json = text.startsWith('{') ? jsonObject(text) : undefined;
  if (json) {
    for (const [index, name] of Object.entries(json)) {
      if (typeof name === 'string' && name.trim()) mapping.set(name, index);
    }
    return mapping;
  }
  const reader: ProtoReader = { bytes, offset: 0 };
  while (reader.offset < bytes.length) {
    const key = readVarint(reader);
    if (key >> 3 === 1 && (key & 7) === 2) {
      const entry = parseMediaEntryProto(readLengthDelimited(reader));
      const zipName =
        entry.legacyIndex !== undefined ? String(entry.legacyIndex) : entry.sha1 ? Buffer.from(entry.sha1).toString('hex') : undefined;
      if (entry.name && zipName) mapping.set(entry.name, zipName);
    } else skipField(reader, key & 7);
  }
  return mapping;
}
/* ---- zip：先扫中央目录 enforcing 配额，再按需用 zlib 硬上限懒解压 ---- */
type ZipScanEntry = {
  readonly name: string; readonly compression: number; readonly compressed: number;
  readonly size: number; readonly localHeaderOffset: number;
};
function scanZip(bytes: Buffer): ZipScanEntry[] {
  if (bytes.length < 22) fail(400, '压缩包无法读取，文件可能已损坏。');
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i -= 1) {
    if (bytes.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) fail(400, '压缩包无法读取，文件可能已损坏。');
  let [entryCount, cdOffset] = [bytes.readUInt16LE(eocd + 10), bytes.readUInt32LE(eocd + 16)];
  if (eocd >= 20 && bytes.readUInt32LE(eocd - 20) === 0x07064b50) {
    const z64Off = Number(bytes.readBigUInt64LE(eocd - 12));
    if (Number.isSafeInteger(z64Off) && z64Off >= 0 && z64Off + 56 <= bytes.length && bytes.readUInt32LE(z64Off) === 0x06064b50) {
      entryCount = Number(bytes.readBigUInt64LE(z64Off + 32));
      cdOffset = Number(bytes.readBigUInt64LE(z64Off + 48));
    }
  }
  if (!Number.isSafeInteger(entryCount) || entryCount < 0 || entryCount > maxZipEntries || cdOffset > bytes.length)
    fail(422, '压缩包内容异常，已拒绝导入。');
  const entries: ZipScanEntry[] = [];
  const seen = new Set<string>();
  let pos = cdOffset;
  for (let i = 0; i < entryCount; i += 1) {
    if (pos + 46 > bytes.length || bytes.readUInt32LE(pos) !== 0x02014b50) fail(400, '压缩包无法读取，文件可能已损坏。');
    const nameLen = bytes.readUInt16LE(pos + 28);
    const nextPos = pos + 46 + nameLen + bytes.readUInt16LE(pos + 30) + bytes.readUInt16LE(pos + 32);
    if (nextPos > bytes.length) fail(400, '压缩包无法读取，文件可能已损坏。');
    const name = bytes.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    if (seen.has(name)) fail(422, '压缩包包含重复条目，已拒绝导入。');
    seen.add(name);
    entries.push({
      name, compression: bytes.readUInt16LE(pos + 10), compressed: bytes.readUInt32LE(pos + 20),
      size: bytes.readUInt32LE(pos + 24), localHeaderOffset: bytes.readUInt32LE(pos + 42),
    });
    pos = nextPos;
  }
  return entries;
}
function enforceZipQuotas(bytes: Buffer, entries: readonly ZipScanEntry[]) {
  if (bytes.length > vocabApkgFileLimit) fail(413, '文件超过 64MB 上限。');
  const total = entries.reduce((sum, entry) => sum + entry.size, 0);
  if (total > unzipTotalLimit) fail(413, '牌组解压后超过 200MB 上限。');
  assertDecompressRatio(entries.reduce((sum, entry) => sum + entry.compressed, 0), total);
}
function extractZipFiles(
  bytes: Buffer, scan: readonly ZipScanEntry[], wanted: ReadonlySet<string>, sizeLimit: number, totalLimit = sizeLimit,
): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  let actual = 0;
  for (const entry of scan) {
    if (!wanted.has(entry.name)) continue;
    if (entry.size > sizeLimit) fail(413, '牌组内容超过大小上限。');
    const off = entry.localHeaderOffset;
    if (off + 30 > bytes.length || bytes.readUInt32LE(off) !== 0x04034b50) fail(422, '压缩包内容解压失败。');
    const dataStart = off + 30 + bytes.readUInt16LE(off + 26) + bytes.readUInt16LE(off + 28);
    const dataEnd = dataStart + entry.compressed;
    if (dataEnd > bytes.length) fail(422, '压缩包内容解压失败。');
    const entryLimit = Math.min(sizeLimit, totalLimit - actual);
    if (entryLimit < 0) fail(413, '牌组内容超过大小上限。');
    const slice = bytes.subarray(dataStart, dataEnd);
    let data: Buffer;
    if (entry.compression === 0) {
      if (slice.length > entryLimit) fail(413, '牌组内容超过大小上限。');
      data = Buffer.from(slice);
    } else if (entry.compression === 8) {
      try { data = inflateRawSync(slice, { maxOutputLength: entryLimit }); }
      catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ERR_BUFFER_TOO_LARGE') fail(413, '牌组内容超过大小上限。');
        fail(422, '压缩包内容解压失败。');
      }
    } else fail(422, '压缩包内容解压失败。');
    assertDecompressRatio(entry.compressed, data.length);
    actual += data.length;
    if (actual > totalLimit) fail(413, '牌组内容超过大小上限。');
    out.set(entry.name, data);
  }
  return out;
}
/* ---- SQLite 集合读取：写临时文件后以只读打开，finally 关闭删除 ---- */
type RawNote = { readonly mid: string; readonly tags: readonly string[]; readonly fields: readonly string[]; readonly deck?: string };
const sqlKey = (value: unknown) => (typeof value === 'string' ? value : String(Number(value)));
function fieldNamesFromModel(model: unknown): readonly string[] {
  const flds = model && typeof model === 'object' ? (model as Record<string, unknown>).flds : undefined;
  if (!Array.isArray(flds)) return [];
  return flds
    .map((field, index) => {
      const rec = field as Record<string, unknown> | null;
      return { ord: rec && typeof rec.ord === 'number' ? rec.ord : index, name: rec && typeof rec.name === 'string' ? rec.name : '' };
    })
    .sort((a, b) => a.ord - b.ord)
    .map(field => field.name);
}
function readCollection(sqlite: Buffer) {
  const directory = mkdtempSync(join(tmpdir(), 'mangekyo-anki-'));
  const path = join(directory, 'collection.sqlite');
  let db: DatabaseSync | undefined;
  try {
    writeFileSync(path, sqlite, { mode: 0o600 });
    db = new DatabaseSync(path, { readOnly: true });
    const hasTable = (name: string) =>
      Number((db!.prepare(`SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name) as { n: number }).n) > 0;
    const tryAll = <T>(table: string, sql: string): T[] => {
      if (!hasTable(table)) return [];
      try { return db!.prepare(sql).all() as T[]; } catch { return []; }
    };
    for (const obj of db.prepare('SELECT type, sql FROM sqlite_master').all() as { type: unknown; sql: unknown }[]) {
      if (obj.type === 'view' || obj.type === 'trigger') fail(422, '牌组数据库包含不受支持的视图或触发器。');
      if (typeof obj.sql === 'string' && /^\s*create\s+virtual\s+table\b/i.test(obj.sql))
        fail(422, '牌组数据库包含不受支持的虚拟表。');
    }
    const colRow = db.prepare('SELECT models, decks FROM col LIMIT 1').get() as { models?: unknown; decks?: unknown } | undefined;
    const loadIndex = <V>(
      table: string, sql: string, colVal: unknown,
      fromRow: (r: Record<string, unknown>) => V | undefined, fromJson: (v: unknown) => V | undefined,
    ) => {
      const map = new Map<string, V>();
      for (const row of tryAll<Record<string, unknown>>(table, sql)) {
        const val = fromRow(row);
        if (val !== undefined) map.set(sqlKey(row.id), val);
      }
      if (!map.size) {
        for (const [id, entry] of Object.entries(jsonObject(colVal) ?? {})) {
          const val = fromJson(entry);
          if (val !== undefined) map.set(id, val);
        }
      }
      return map;
    };
    const nonEmptyNames = (v: unknown) => {
      const n = fieldNamesFromModel(v);
      return n.length ? n : undefined;
    };
    const strName = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
    const models = loadIndex(
      'notetypes', 'SELECT id, config FROM notetypes LIMIT 1000', colRow?.models,
      r => nonEmptyNames(jsonObject(r.config)), nonEmptyNames,
    );
    const fields = tryAll<{ ntid: number; ord: number; name: string }>(
      'fields', 'SELECT ntid, ord, name FROM fields ORDER BY ntid, ord LIMIT 20000',
    );
    for (const [mid, rows] of Map.groupBy(fields, row => sqlKey(row.ntid))) {
      if (rows.every((row, i) => row.ord === i && typeof row.name === 'string')) models.set(mid, rows.map(r => r.name));
    }
    const deckNames = loadIndex(
      'decks', 'SELECT id, name FROM decks LIMIT 1000', colRow?.decks,
      r => strName(r.name), v => strName((v as Record<string, unknown> | null)?.name),
    );
    const noteDeck = new Map<string, string>();
    for (const row of tryAll<{ nid: unknown; did: unknown }>('cards', 'SELECT nid, did FROM cards LIMIT 100000')) {
      const [nid, name] = [sqlKey(row.nid), deckNames.get(sqlKey(row.did))];
      if (name && !noteDeck.has(nid)) noteDeck.set(nid, name);
    }
    const notes: RawNote[] = [];
    const counts = new Map<string, number>();
    const noteRows = db.prepare('SELECT id, mid, tags, flds FROM notes LIMIT 20001').all() as {
      id: unknown; mid: unknown; tags: unknown; flds: unknown;
    }[];
    for (const row of noteRows) {
      const deck = noteDeck.get(sqlKey(row.id));
      if (deck) counts.set(deck, (counts.get(deck) ?? 0) + 1);
      notes.push({
        mid: sqlKey(row.mid),
        tags: typeof row.tags === 'string' ? row.tags.split(/\s+/).filter(Boolean) : [],
        fields: typeof row.flds === 'string' ? row.flds.split('\x1f') : [],
        ...(deck ? { deck } : {}),
      });
    }
    const fallbackDeck = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
    return { notes, models, ...(fallbackDeck ? { fallbackDeck } : {}) };
  } catch (error) {
    if (error instanceof VocabImportError) throw error;
    fail(422, '牌组数据库无法读取，文件可能已损坏。');
  } finally {
    if (db) try { db.close(); } catch { /* ignore */ }
    rmSync(directory, { recursive: true, force: true });
  }
}
/* ---- tsv/csv/txt 解码与行列解析 ---- */
function decodeTextFile(bytes: Buffer, warnings: string[]): string {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    const evenEnd = bytes.length - ((bytes.length - 2) % 2);
    return new TextDecoder('utf-16le').decode(Buffer.from(bytes.subarray(2, evenEnd)).swap16());
  }
  try {
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return decoded.startsWith('\uFEFF') ? decoded.slice(1) : decoded;
  } catch {
    try { return new TextDecoder('gb18030').decode(bytes); }
    catch {
      warnings.push('文件编码无法识别，已按 latin1 读取，部分字符可能失真。');
      return new TextDecoder('latin1').decode(bytes);
    }
  }
}
function parseDelimitedRows(text: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let [quoted, started] = [false, false];
  const pushRow = () => {
    row.push(cell);
    rows.push(row);
    [row, cell] = [[], ''];
  };
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i += 1; }
      else if (ch === '"') quoted = false;
      else cell += ch;
      continue;
    }
    if (ch === '"' && cell === '' && !started) [quoted, started] = [true, true];
    else if (ch === delimiter) {
      row.push(cell);
      [cell, started] = ['', false];
    } else if (ch === '\n') {
      pushRow();
      started = false;
    } else if (ch !== '\r') cell += ch;
  }
  if (cell !== '' || row.length) pushRow();
  return rows.map(cells => cells.map(value => value.trim())).filter(cells => cells.some(Boolean));
}
function parseTextRows(text: string): string[][] {
  const normalized = text.replace(/\r\n?/g, '\n');
  const firstLine = normalized.split('\n', 1)[0] ?? '';
  const best = ['\t', ',', ';', '|']
    .map(d => [d, firstLine.split(d).length - 1] as const)
    .filter(([, count]) => count > 0)
    .sort((a, b) => b[1] - a[1])[0];
  if (best) return parseDelimitedRows(normalized, best[0]);
  return normalized.split('\n').map(line => line.trim()).filter(Boolean).map(line => {
    const dash = line.indexOf(' - ');
    if (dash > 0) return [line.slice(0, dash), line.slice(dash + 3)];
    const comma = line.search(/[,，]/);
    return comma > 0 ? [line.slice(0, comma), line.slice(comma + 1)] : [line];
  });
}
/* ---- 字段推断、装配、去重 ---- */
type FieldRole = 'head' | 'gloss' | 'example' | 'phonetic' | 'tags' | 'kind' | 'forms';
type RoleMap = {
  head: number; gloss?: number; example?: number; phonetic?: number; kind?: number; forms?: number;
  inferred?: boolean; schemaKind?: 'vocab' | 'fact';
};
const qaHeadAliases: ReadonlySet<string> = new Set(['question', 'q', 'prompt', '问题', '题面', '题目']);
const qaGlossAliases: ReadonlySet<string> = new Set(['answer', 'a', 'solution', '答案', '解答', '解析']);
const vocabHeadAliases: ReadonlySet<string> = new Set(['word', 'term', 'vocab', '词头', '单词', '词汇', 'danci', 'cihui']);
const parsedCardKindSet: ReadonlySet<string> = new Set(['vocab', 'formula', 'concept_pair', 'fact']);
const roleSpecs: readonly (readonly [FieldRole, readonly string[], readonly string[]])[] = [
  ['head', ['front', 'head', 'expression', '正面', ...vocabHeadAliases, ...qaHeadAliases], []],
  [
    'gloss',
    [
      'definition', 'meaning', 'back', 'gloss', 'jianmin', 'shiyi', 'translation',
      'chinese', 'explain', '释义', '简明', '意思', ...qaGlossAliases,
    ],
    ['cn', 'zh', 'def', 'mean', 'trans', '背面', '解释', '中文', '翻译'],
  ],
  ['example', ['example', 'sentence', 'liju', 'lijv', 'usage', 'context', '例句', '句子', '语境'], ['eg', 'ex']],
  ['phonetic', ['phonetic', 'pronunciation', 'yinbiao', 'accent', '音标', '发音', '英音', '美音'], ['uk', 'us', 'ipa', 'kk', 'dj']],
  ['tags', ['tags', '标签'], ['tag', 'list', 'unit', 'group']],
  ['kind', ['kind', 'cardkind', 'card_kind', '卡型'], []],
  ['forms', ['forms', 'wordforms', '词形'], []],
];
function namedColumns(names: readonly string[]) {
  const columns = new Map<FieldRole, number>();
  let ambiguous = false;
  let qaHeader = false;
  let vocabHeader = false;
  for (const [index, raw] of names.entries()) {
    const name = raw.trim().toLowerCase();
    const role = roleSpecs.find(([, aliases, codes]) => aliases.includes(name) || codes.includes(name))?.[0];
    if (role && columns.has(role)) ambiguous = true;
    else if (role) columns.set(role, index);
    if (qaHeadAliases.has(name) || qaGlossAliases.has(name)) qaHeader = true;
    if (vocabHeadAliases.has(name) || role === 'phonetic') vocabHeader = true;
  }
  const schemaKind: RoleMap['schemaKind'] = qaHeader && !vocabHeader ? 'fact' : vocabHeader ? 'vocab' : undefined;
  return { columns, ambiguous, schemaKind };
}

function resolveRoles(names: readonly string[], rows: readonly (readonly string[])[]): RoleMap {
  const { columns: named, ambiguous, schemaKind } = namedColumns(names);
  const roles: Partial<RoleMap> = {
    ...Object.fromEntries(named), inferred: ambiguous, ...(schemaKind ? { schemaKind } : {}),
  };
  if (roles.head !== undefined && roles.gloss !== undefined) return { ...roles, head: roles.head };
  const sample = rows.slice(0, 60).map(row => row.map(cleanHtml));
  const width = Math.max(...sample.map(row => row.length), 0);
  const candidates = [];
  for (let i = 0; i < width; i++) {
    if ([...named.values()].includes(i)) continue;
    const values = sample.flatMap(row => row[i]?.text ? [row[i]!] : []);
    if (!values.length) continue;
    if (width > 2 && roles.phonetic === undefined && values.every(v => phoneticPattern.test(v.text))) {
      roles.phonetic = i;
      continue;
    }
    const lengths = values.map(v => v.text.length).sort((a, b) => a - b);
    const media = values.filter(v => v.mediaRefs.length || v.clozes.length).length;
    candidates.push({ i, coverage: values.length - media, median: lengths[Math.floor(lengths.length / 2)]! });
  }
  // Prefer populated text to optional media. For a two-column pair keep the deck's declared order.
  if (candidates.length > 2) candidates.sort((a, b) => b.coverage - a.coverage || a.median - b.median);
  const head = roles.head ?? candidates.shift()?.i ?? -1;
  const gloss = roles.gloss ?? candidates.shift()?.i;
  if (roles.example === undefined && candidates[0]?.coverage && candidates[0].median >= 25) {
    roles.example = candidates[0].i;
  }
  return { ...roles, head, ...(gloss !== undefined ? { gloss } : {}), inferred: true };
}

function buildMapping(roles: RoleMap, names: readonly string[]): NonNullable<AnkiParseResult['mapping']> {
  const label = (index: number | undefined) => (index !== undefined ? names[index] || `第 ${index + 1} 列` : undefined);
  return {
    ...(roles.inferred ? { needsConfirmation: true } : {}),
    head: label(roles.head) ?? '词头', gloss: label(roles.gloss) ?? '释义',
    ...(roles.example !== undefined ? { example: label(roles.example)! } : {}),
    ...(roles.phonetic !== undefined ? { phonetic: label(roles.phonetic)! } : {}),
  };
}
const hasHan = (text: string) => /\p{Script=Han}/u.test(text);
function trimLinesToCap(text: string, cap: number): string {
  if (text.length <= cap) return text;
  let out = '';
  for (const line of text.split('\n')) {
    const next = out ? `${out}\n${line}` : line;
    if (next.length > cap) break;
    out = next;
  }
  return (out || text.slice(0, cap)).trim();
}
function cleanGlossAndPhonetic(rawGloss: string, headKey: string, lang: 'en' | 'zh', existingPhonetic: string) {
  let phonetic = existingPhonetic;
  const lines = rawGloss.split('\n').map(l => l.trim()).filter(Boolean);
  let start = lines.length && headKey && studyKey(lang, lines[0]!) === headKey ? 1 : 0;
  if (start < lines.length && phoneticPattern.test(lines[start]!)) {
    if (!phonetic) phonetic = lines[start]!;
    start += 1;
  }
  return { gloss: lines.slice(start).join('\n').trim(), phonetic };
}
const targetText = (value: string) => value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
function assembleEntry(
  cells: readonly string[], roles: RoleMap, tags: readonly string[], stampSchemaKind = false,
): ParsedVocabEntry | 'empty_head' | 'empty_gloss' {
  const cleaned = cells.map(cleanHtml);
  const head = (cleaned[roles.head]?.text ?? '').replace(/\s+/g, ' ').slice(0, 200).trim();
  if (!head) return 'empty_head';
  const lang: 'en' | 'zh' = hasHan(head) ? 'zh' : 'en';
  const headKey = studyKey(lang, head);
  const field = (idx: number | undefined) => (idx !== undefined ? (cleaned[idx]?.text ?? '').trim() : '');
  const example = trimLinesToCap(field(roles.example), 600);
  const parsed = cleanGlossAndPhonetic(field(roles.gloss), headKey, lang, field(roles.phonetic));
  const gloss = trimLinesToCap(parsed.gloss, 2000);
  if (!gloss) return 'empty_gloss';
  const phonetic = parsed.phonetic.replace(/\s+/g, ' ').slice(0, 120).trim();
  // 多空只取本词头或用户在同一行 Forms 列明确列出的词形。保留冲突目标供预览和重开时复核。
  const blanks = cleaned.flatMap(item => item.clozes);
  const forms = new Set(field(roles.forms).split(/[,;|\n，；、]/u).map(targetText).filter(Boolean));
  const exact = blanks.find(blank => targetText(blank.target) === targetText(head));
  const form = blanks.find(blank => forms.has(targetText(blank.target)));
  const cloze = exact ?? (form ? { ...form, formOf: head } : blanks[0]);
  const rawKind = field(roles.kind).toLowerCase();
  const kind: ParsedCardKind | undefined = parsedCardKindSet.has(rawKind)
    ? (rawKind as ParsedCardKind)
    : stampSchemaKind ? roles.schemaKind : undefined;
  return {
    head, lang, gloss,
    ...(kind ? { kind } : {}),
    ...(phonetic ? { phonetic } : {}),
    ...(example ? { example } : {}),
    ...(cloze ? { cloze } : {}),
    mediaKeys: [...new Set(cleaned.flatMap(item => item.mediaRefs))].slice(0, 32),
    tags: tags.map(t => t.trim().slice(0, 64)).filter(Boolean).slice(0, 16),
  };
}
function assembleBatch<T>(
  items: readonly T[],
  partsOf: (item: T) => {
    fields: readonly string[]; roles: RoleMap; tags: readonly string[]; stampSchemaKind?: boolean;
  },
  emptyMessage: string,
  warnings: string[],
) {
  const entries: ParsedVocabEntry[] = [];
  let [emptyHead, emptyGloss] = [0, 0];
  for (const item of items) {
    const { fields, roles, tags, stampSchemaKind } = partsOf(item);
    const entry = assembleEntry(fields, roles, tags, stampSchemaKind);
    if (entry === 'empty_head') emptyHead += 1;
    else if (entry === 'empty_gloss') emptyGloss += 1;
    else entries.push(entry);
  }
  if (!entries.length) fail(422, emptyMessage);
  if (emptyHead) warnings.push(`${emptyHead} 条词条缺少词头已跳过。`);
  if (emptyGloss) warnings.push(`${emptyGloss} 条词条缺少释义已跳过。`);
  return { entries, emptyHead: emptyHead + emptyGloss };
}
const mergeRank = (entry: ParsedVocabEntry) =>
  (entry.mediaKeys.some(key => audioTypes[extensionOf(key)]) ? 4 : 0) + (entry.example ? 2 : 0) + Math.min(entry.gloss.length, 400) / 1000;
function mergeEntries(entries: readonly ParsedVocabEntry[]) {
  const byKey = new Map<string, ParsedVocabEntry>();
  let mergedCount = 0;
  for (const entry of entries) {
    const normalized = studyKey(entry.lang, entry.head);
    if (!normalized) continue;
    const key = `${entry.lang}:${normalized}`;
    const existing = byKey.get(key);
    if (!existing) { byKey.set(key, entry); continue; }
    mergedCount += 1;
    const [winner, loser] = mergeRank(entry) > mergeRank(existing) ? [entry, existing] : [existing, entry];
    byKey.set(key, {
      ...winner, gloss: winner.gloss || loser.gloss,
      ...(!winner.phonetic && loser.phonetic ? { phonetic: loser.phonetic } : {}),
      ...(!winner.example && loser.example ? { example: loser.example } : {}),
      ...(!winner.cloze && loser.cloze ? { cloze: loser.cloze } : {}),
      mediaKeys: [...new Set([...winner.mediaKeys, ...loser.mediaKeys])].slice(0, 32),
      tags: [...new Set([...winner.tags, ...loser.tags])].slice(0, 16),
    });
  }
  return { merged: [...byKey.values()], mergedCount };
}
function deriveDeckKind(entries: readonly ParsedVocabEntry[], schemaDeckKind?: ParsedDeckKind): ParsedDeckKind {
  let qaCount = 0;
  let vocabCount = 0;
  for (const entry of entries) {
    if (entry.kind === 'formula' || entry.kind === 'fact') qaCount += 1;
    else if (entry.kind === 'vocab' || entry.kind === 'concept_pair') vocabCount += 1;
  }
  if (qaCount > 0 && vocabCount > 0) return 'mixed';
  if (qaCount > 0) return 'qa';
  if (vocabCount > 0) return 'vocab';
  return schemaDeckKind ?? 'vocab';
}

function finishResult(
  deckName: string, entries: readonly ParsedVocabEntry[], total: number, extraSkipped: number,
  media: readonly VocabMediaRef[], warnings: string[], mapping?: AnkiParseResult['mapping'],
  schemaDeckKind?: ParsedDeckKind,
): AnkiParseResult {
  if (mapping?.needsConfirmation) warnings.unshift('部分字段的对应关系不明确，请在导入前核对词头与释义。');
  const { merged, mergedCount } = mergeEntries(entries);
  const capped = merged.slice(0, entriesCap);
  const skipped = extraSkipped + Math.max(0, merged.length - capped.length);
  if (merged.length > entriesCap) warnings.push(`词条超过 ${entriesCap} 条上限，已截断。`);
  const zhCount = capped.filter(entry => entry.lang === 'zh').length;
  const enCount = capped.length - zhCount;
  const lang: 'en' | 'zh' | 'mixed' =
    zhCount > 0 && enCount > 0 && Math.min(zhCount, enCount) * 5 >= capped.length ? 'mixed' : zhCount >= enCount ? 'zh' : 'en';
  const deckKind = deriveDeckKind(capped, schemaDeckKind);
  const conflicts = capped.filter(({ head, cloze, kind }) => cloze && targetText(cloze.formOf ?? '') !== targetText(head)
    && targetText(cloze.target) !== targetText(head) && kind !== 'fact' && kind !== 'formula');
  if (conflicts.length && deckKind !== 'qa') {
    const sample = conflicts.slice(0, 3).map(e => `「${e.head}」挖空为「${e.cloze!.target}」`).join('、');
    warnings.unshift(`${conflicts.length} 条挖空无法对应词头（${sample}）。将按词头翻卡自核。可修正挖空或在 Forms 列注明词形后重新导入。`);
  }
  return {
    deckName: (deckName.trim() || '导入词书').slice(0, 200), lang, deckKind,
    entries: capped, media, stats: { total, merged: mergedCount, skipped }, warnings,
    ...(mapping ? { mapping } : {}),
  };
}
/* ---- 媒体白名单收集 ---- */
const compareZipMediaKey = (a: string, b: string) =>
  /^\d+$/.test(a) && /^\d+$/.test(b) ? Number(a) - Number(b) : a.localeCompare(b);
function collectMedia(
  zipBytes: Buffer, scan: readonly ZipScanEntry[], index: ReadonlyMap<string, string>,
  referenced: ReadonlySet<string>, warnings: string[],
): VocabMediaRef[] {
  const byZipName = new Map(scan.map(entry => [entry.name, entry]));
  const wanted = new Map<string, { logical: string; entry: ZipScanEntry }>();
  let [oversized, disallowed] = [0, 0];
  for (const logical of referenced) {
    const zipName = index.get(logical) ?? (byZipName.has(logical) ? logical : undefined);
    const entry = zipName ? byZipName.get(zipName) : undefined;
    if (!zipName || !entry) continue;
    const ext = extensionOf(logical);
    if (!audioTypes[ext] && !imageTypes[ext]) disallowed += 1;
    else if (entry.size > mediaFileLimit) oversized += 1;
    else if (!wanted.has(zipName)) wanted.set(zipName, { logical, entry });
  }
  if (oversized) warnings.push(`${oversized} 个媒体文件超过 2MB 已跳过。`);
  if (disallowed) warnings.push(`${disallowed} 个媒体文件类型不支持已跳过。`);
  if (!wanted.size) return [];
  const sorted = [...wanted.entries()].sort((a, b) => compareZipMediaKey(a[0], b[0]));
  const selected = sorted.slice(0, vocabMediaCountLimit);
  if (sorted.length > selected.length)
    warnings.push(`媒体超过 ${vocabMediaCountLimit} 个上限，已保留前 ${selected.length} 个，其余安全跳过。`);
  if (selected.reduce((sum, [, { entry }]) => sum + entry.size, 0) > mediaTotalLimit) {
    warnings.push('选中媒体总量超过 100MB，已跳过全部媒体。');
    return [];
  }
  const files = extractZipFiles(zipBytes, scan, new Set(selected.map(([zipName]) => zipName)), mediaFileLimit, mediaTotalLimit);
  const media: VocabMediaRef[] = [];
  const usedKeys = new Set<string>();
  for (const [zipName, { logical }] of selected) {
    const bytes = files.get(zipName);
    let key = sanitizeMediaKey(logical);
    if (!bytes?.length || !key) continue;
    while (usedKeys.has(key)) key = `m-${key}`;
    usedKeys.add(key);
    const ext = extensionOf(logical);
    media.push({
      key, kind: audioTypes[ext] ? 'audio' : 'image', bytes,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      size: bytes.length, mediaType: (audioTypes[ext] ?? imageTypes[ext])!,
    });
  }
  return media;
}
/* ---- 入口：.apkg / 文本 ---- */
function parseApkg(filename: string, bytes: Buffer): AnkiParseResult {
  const warnings: string[] = [];
  const scan = scanZip(bytes);
  enforceZipQuotas(bytes, scan);
  const names = new Set(scan.map(entry => entry.name));
  const collectionName = ['collection.anki21b', 'collection.anki21', 'collection.anki2'].find(n => names.has(n));
  if (!collectionName) fail(422, '这不是一个可识别的 Anki 牌组（缺少集合数据库）。');
  let sqlite = extractZipFiles(bytes, scan, new Set([collectionName]), unzipTotalLimit).get(collectionName);
  if (!sqlite) fail(422, '牌组集合数据库读取失败。');
  if (collectionName === 'collection.anki21b') {
    sqlite = decompressZstd(sqlite, unzipTotalLimit, '牌组集合数据库解压失败。', true);
  }
  const data = readCollection(sqlite);
  if (!data.notes.length) fail(422, '牌组里没有任何词条。');
  const indexNames = ['media', 'meta'].filter(name => names.has(name));
  const idxFiles = indexNames.length ? extractZipFiles(bytes, scan, new Set(indexNames), unzipTotalLimit) : new Map<string, Buffer>();
  const mediaIndex = idxFiles.has('media') ? parseMediaIndex(idxFiles.get('media')!, idxFiles.get('meta')) : new Map<string, string>();
  const rowsByMid = new Map<string, string[][]>();
  for (const note of data.notes) {
    const bucket = rowsByMid.get(note.mid) ?? [];
    if (!rowsByMid.has(note.mid)) rowsByMid.set(note.mid, bucket);
    if (bucket.length < 60) bucket.push(note.fields as string[]);
  }
  const rolesCache = new Map<string, RoleMap>();
  for (const [mid, rows] of rowsByMid) rolesCache.set(mid, resolveRoles(data.models.get(mid) ?? [], rows));
  const schemaKinds = new Set([...rolesCache.values()].map(r => r.schemaKind).filter(Boolean));
  const mixedNotetypes = schemaKinds.size > 1;
  const schemaDeckKind: ParsedDeckKind | undefined = mixedNotetypes
    ? 'mixed'
    : schemaKinds.has('fact') ? 'qa' : undefined;
  const { entries, emptyHead } = assembleBatch(
    data.notes,
    note => ({
      fields: note.fields, roles: rolesCache.get(note.mid)!, tags: note.tags, stampSchemaKind: mixedNotetypes,
    }),
    '牌组里没有可用的词条。', warnings,
  );
  const referenced = new Set(entries.flatMap(entry => entry.mediaKeys));
  const media = referenced.size ? collectMedia(bytes, scan, mediaIndex, referenced, warnings) : [];
  const keptKeys = new Set(media.map(item => item.key));
  const cleanedEntries = entries.map(entry => {
    const mediaKeys = entry.mediaKeys.filter(key => keptKeys.has(key));
    return mediaKeys.length === entry.mediaKeys.length ? entry : { ...entry, mediaKeys };
  });
  const firstDeck = data.notes.find(note => note.deck)?.deck ?? data.fallbackDeck;
  const deckName = firstDeck ? firstDeck.split('::').pop()! : filename.replace(/\.[^.]+$/, '');
  const firstNote = data.notes.find(note => note.fields.length);
  const firstRoles = firstNote ? rolesCache.get(firstNote.mid) : undefined;
  const mapping = firstRoles && buildMapping(firstRoles, data.models.get(firstNote!.mid) ?? []);
  const inferred = [...rolesCache.values()].some(roles => roles.inferred);
  return finishResult(deckName, cleanedEntries, data.notes.length, emptyHead, media, warnings,
    mapping && inferred ? { ...mapping, needsConfirmation: true } : mapping, schemaDeckKind);
}
function parseTextImport(filename: string, bytes: Buffer): AnkiParseResult {
  const warnings: string[] = [];
  let rows = parseTextRows(decodeTextFile(bytes, warnings));
  if (!rows.length) fail(422, '文件里没有可导入的词条。');
  let headerNames: readonly string[] = [];
  const { columns: named } = namedColumns(rows[0]!);
  if (rows.length > 1 && named.has('head') && named.has('gloss')) [headerNames, rows] = [rows[0]!, rows.slice(1)];
  const roles = resolveRoles(headerNames, rows);
  const batch = assembleBatch(rows, row => ({ fields: row, roles, tags: [] }), '文件里没有可用的词条。', warnings);
  const mapping = buildMapping(roles, headerNames);
  const schemaDeckKind: ParsedDeckKind | undefined = roles.schemaKind === 'fact' ? 'qa' : undefined;
  const deckTitle = filename.replace(/\.[^.]+$/, '');
  return finishResult(
    deckTitle, batch.entries, rows.length, batch.emptyHead, [], warnings, mapping, schemaDeckKind,
  );
}
export function parseVocabImport(filename: string, bytes: Buffer): AnkiParseResult {
  if (!Buffer.isBuffer(bytes) || !bytes.length) fail(400, '文件内容为空。');
  if (bytes.length > vocabApkgFileLimit) fail(413, '文件超过 64MB 上限。');
  if (bytes.length >= 2 && bytes[0] === 0x50 && bytes[1] === 0x4b) return parseApkg(filename, bytes);
  const ext = extensionOf(filename);
  if (ext === '.apkg') fail(400, '压缩包无法读取，文件可能已损坏。');
  if (ext === '.tsv' || ext === '.csv' || ext === '.txt') return parseTextImport(filename, bytes);
  fail(422, '仅支持 .apkg / .tsv / .csv / .txt 词书文件。');
}
/* ---- 宿主辅助、multipart 解析与明文暂存 ---- */
export function vocabImportPreview(result: AnkiParseResult, previewToken: string) {
  const audioKeys = new Set(result.media.filter(media => media.kind === 'audio').map(media => media.key));
  return {
    previewToken, deckName: result.deckName, lang: result.lang,
    ...(result.deckKind ? { deckKind: result.deckKind } : {}),
    warnings: result.warnings, mapping: result.mapping ?? {},
    counts: { total: result.stats.total, merged: result.stats.merged, skipped: result.stats.skipped, kept: result.entries.length },
    sample: result.entries.slice(0, 3).map(entry => ({
      head: entry.head, gloss: entry.gloss,
      ...(entry.kind ? { kind: entry.kind } : {}),
      ...(entry.example === undefined ? {} : { example: entry.example }),
      hasAudio: entry.mediaKeys.some(key => audioKeys.has(key)),
      ...(entry.phonetic === undefined ? {} : { phonetic: entry.phonetic }),
    })),
  };
}
export function vocabImportMedia(input: VocabStagedImport['media']) {
  const sorted = [...input].sort((a, b) => a.key.localeCompare(b.key));
  return {
    sorted,
    manifest: sorted.map((item, index) => ({
      key: item.key, kind: item.kind, sha256: item.sha256, size: item.size, mediaType: item.mediaType, page: index + 1,
    })),
  };
}
export function vocabMediaMetadata(value: unknown) {
  const m = value as { name?: unknown; mediaType?: unknown; size?: unknown; sha256?: unknown };
  if (typeof m?.name !== 'string' || typeof m.mediaType !== 'string' || typeof m.size !== 'number' || typeof m.sha256 !== 'string')
    throw new VocabStagingError('conflict', '原件的存储归属或内容不匹配。');
  return { name: m.name, mediaType: m.mediaType, size: m.size, sha256: m.sha256 };
}
export function vocabImportFailure(error: unknown): { status: number; message: string } | undefined {
  const typed = error as { status?: number; code?: string; message?: string };
  if (typed?.status === 400 || typed?.status === 413 || typed?.status === 422) {
    return { status: typed.status, message: typed.message ?? '导入文件无效。' };
  }
  if (typed?.code === 'missing' || typed?.code === 'conflict' || typed?.code === 'expired') {
    const status = typed.code === 'conflict' ? 409 : typed.code === 'expired' ? 410 : 404;
    return { status, message: typed.message ?? '导入暂存无效。' };
  }
  return undefined;
}
export const safeVocabMediaKey = (value: string): string | undefined => {
  try { return decodeURIComponent(value); } catch { return undefined; }
};
export function parseMultipartFile(bytes: Buffer, contentType: string): { readonly filename: string; readonly bytes: Buffer } {
  const match = /multipart\/form-data\s*;\s*boundary=("([^"]+)"|[^;\s]+)/i.exec(contentType);
  if (!match) fail(400, '请求不是有效的 multipart 上传。');
  const boundary = Buffer.from(`--${match[2] ?? match[1]!}`, 'latin1');
  for (let cursor = bytes.indexOf(boundary); cursor >= 0; ) {
    const bodyStart = cursor + boundary.length;
    const next = bytes.indexOf(boundary, bodyStart);
    const part = bytes.subarray(bodyStart, next < 0 ? bytes.length : next);
    const headerEnd = part.indexOf('\r\n\r\n');
    if (headerEnd >= 0) {
      const header = part.subarray(0, headerEnd).toString('utf8');
      if (/content-disposition:[^\n]*\bname="file"/i.test(header)) {
        const extMatch = /\bfilename\*\s*=\s*utf-8''([^;\r\n]+)/i.exec(header);
        const filenameMatch = /\bfilename="([^"]*)"/i.exec(header);
        const rawName = (extMatch?.[1] ? safeVocabMediaKey(extMatch[1].trim()) : undefined) ?? filenameMatch?.[1] ?? 'import.bin';
        let body = part.subarray(headerEnd + 4);
        if (body.length >= 2 && body[body.length - 2] === 0x0d && body[body.length - 1] === 0x0a) body = body.subarray(0, body.length - 2);
        if (!body.length) fail(400, '上传的文件内容为空。');
        return { filename: sanitizeMediaKey(rawName) || 'import.bin', bytes: Buffer.from(body) };
      }
    }
    if (next < 0 || bytes.subarray(next + boundary.length, next + boundary.length + 2).toString('latin1') === '--') break;
    cursor = next;
  }
  fail(400, 'multipart 请求里没有 file 字段。');
}
export type VocabStagedImport = {
  readonly token: string; readonly result: Omit<AnkiParseResult, 'media' | 'mapping'>; readonly media: readonly VocabMediaRef[];
};
const stagingDir = (root: string, token: string): string => {
  if (!stagingTokenPattern.test(token)) throw new VocabImportError(400, '暂存标识无效。');
  return join(root, `vocabstage-${token}`);
};
const missingStaging = () => new VocabStagingError('missing', '导入暂存不存在或已过期。');
export async function stageVocabStaging(root: string, result: AnkiParseResult, owner: string): Promise<string> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const token = randomBytes(16).toString('hex');
  const directory = stagingDir(root, token);
  await mkdir(directory, { mode: 0o700 });
  try {
    await writeFile(join(directory, 'store-id'), owner, { mode: 0o600, flag: 'wx' });
    const { media, ...rest } = result;
    await writeFile(join(directory, 'meta.json'), JSON.stringify({ expiresAt: Date.now() + stagingTtlMs, result: rest }), { mode: 0o600 });
    for (const item of media) {
      if (!stagingDigestPattern.test(item.sha256)) throw new VocabImportError(422, '媒体摘要无效。');
      await writeFile(join(directory, `media-${item.sha256}`), item.bytes, { mode: 0o600 });
    }
    await writeFile(join(directory, 'media.json'), JSON.stringify(media.map(({ bytes: _bytes, ...meta }) => meta)), { mode: 0o600 });
    return token;
  } catch (error) {
    await rmQuiet(directory);
    throw error;
  }
}
export async function readVocabStaging(root: string, token: string, owner: string): Promise<VocabStagedImport> {
  const directory = stagingDir(root, token);
  const marker = await readFile(join(directory, 'store-id'), 'utf8').catch(() => undefined);
  if (marker === undefined) throw missingStaging();
  if (marker !== owner) throw new VocabStagingError('conflict', '导入暂存归属不匹配。');
  const meta = jsonObject(await readFile(join(directory, 'meta.json'), 'utf8').catch(() => ''));
  if (!meta) throw missingStaging();
  if (typeof meta.expiresAt !== 'number' || Date.now() >= meta.expiresAt) {
    await rmQuiet(directory);
    throw new VocabStagingError('expired', '导入预览已过期，请重新上传。');
  }
  const result = meta.result as VocabStagedImport['result'] | undefined;
  if (!result || !Array.isArray(result.entries)) throw missingStaging();
  const mediaMeta = JSON.parse(await readFile(join(directory, 'media.json'), 'utf8').catch(() => '[]')) as Omit<VocabMediaRef, 'bytes'>[];
  const media: VocabMediaRef[] = [];
  for (const item of mediaMeta) {
    if (!stagingDigestPattern.test(item.sha256)) continue;
    const bytes = await readFile(join(directory, `media-${item.sha256}`)).catch(() => undefined);
    if (bytes && bytes.length === item.size) media.push({ ...item, bytes });
  }
  return { token, result, media };
}
export const discardVocabStaging = async (root: string, token: string): Promise<void> => {
  await rm(stagingDir(root, token), { recursive: true, force: true });
};
const stagingSweeps = new Set<string>();
export async function sweepVocabStaging(root: string): Promise<void> {
  for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [] as Dirent[])) {
    if (!entry.isDirectory() || !/^vocabstage-[0-9a-f]{32}$/.test(entry.name)) continue;
    const directory = join(root, entry.name);
    const meta = jsonObject(await readFile(join(directory, 'meta.json'), 'utf8').catch(() => ''));
    if (!meta || typeof meta.expiresAt !== 'number' || Date.now() >= meta.expiresAt) await rmQuiet(directory);
  }
}
export function scheduleVocabStagingSweep(root: string) {
  if (stagingSweeps.has(root)) return;
  stagingSweeps.add(root);
  void sweepVocabStaging(root);
  setInterval(() => void sweepVocabStaging(root), 60_000).unref();
}
