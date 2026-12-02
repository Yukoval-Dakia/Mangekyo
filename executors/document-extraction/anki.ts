import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { inflateRawSync, zstdDecompressSync } from 'node:zlib';

export type VocabMediaRef = {
  readonly key: string;
  readonly kind: 'audio' | 'image';
  readonly bytes: Buffer;
  readonly sha256: string;
  readonly size: number;
  readonly mediaType: string;
};
export type ParsedVocabEntry = {
  readonly head: string;
  readonly lang: 'en' | 'zh';
  readonly gloss: string;
  readonly phonetic?: string;
  readonly example?: string;
  readonly cloze?: { readonly target: string; readonly hint?: string };
  readonly mediaKeys: readonly string[];
  readonly tags: readonly string[];
};
export type AnkiParseResult = {
  readonly deckName: string;
  readonly lang: 'en' | 'zh';
  readonly entries: readonly ParsedVocabEntry[];
  readonly media: readonly VocabMediaRef[];
  readonly stats: { readonly total: number; readonly merged: number; readonly skipped: number };
  readonly warnings: readonly string[];
  /** 字段识别结果（源字段名或列号），仅供界面如实展示。 */
  readonly mapping?: { readonly head: string; readonly gloss: string; readonly example?: string; readonly phonetic?: string };
};
export class VocabImportError extends Error {
  readonly status: 422 | 413 | 400;
  constructor(status: 422 | 413 | 400, message: string) {
    super(message);
    this.status = status;
  }
}

export const vocabApkgFileLimit = 50 * 1024 * 1024;
const unzipTotalLimit = 150 * 1024 * 1024;
const bombRatio = 100;
const bombFloor = 10 * 1024 * 1024;
const mediaFileLimit = 2 * 1024 * 1024;
const mediaTotalLimit = 100 * 1024 * 1024;
const entriesCap = 5000;
export const vocabMediaCountLimit = 512;
const mediaKeyLimit = 96;
const stagingTtlMs = 15 * 60 * 1000;

const audioTypes: Record<string, string> = {
  '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.opus': 'audio/opus',
};
const imageTypes: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
};

function fail(status: 422 | 413 | 400, message: string): never {
  throw new VocabImportError(status, message);
}

function extensionOf(name: string) {
  const index = name.lastIndexOf('.');
  return index < 0 ? '' : name.slice(index).toLowerCase();
}

function sanitizeMediaKey(name: string) {
  const base = name.split(/[\\/]/).pop() ?? name;
  return base.replace(/[\x00-\x1f\x7f-\x9f]/g, '').slice(0, mediaKeyLimit);
}

/** 与 modules/learner/study-mark.ts 的 studyKey 语义一致；executor 自带实现、不跨包引用。 */
function studyKey(lang: 'en' | 'zh', text: string) {
  const source = lang === 'en' ? text.toLowerCase() : text;
  return source.replace(/[\s\p{P}\p{S}]/gu, '');
}

const entityMap: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
function decodeEntities(text: string) {
  return text.replace(/&(#x?[0-9a-fA-F]+|\w+);/g, (whole, body: string) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const code = Number.parseInt(body.slice(2), 16);
      return Number.isSafeInteger(code) && code > 0 ? String.fromCodePoint(code) : whole;
    }
    if (body.startsWith('#')) {
      const code = Number.parseInt(body.slice(1), 10);
      return Number.isSafeInteger(code) && code > 0 ? String.fromCodePoint(code) : whole;
    }
    return entityMap[body] ?? whole;
  });
}

type CleanedField = {
  readonly text: string;
  readonly mediaRefs: readonly string[];
  readonly cloze?: { readonly target: string; readonly hint?: string };
};

function stripTagBlock(input: string, tag: string): string {
  const lower = input.toLowerCase();
  const open = `<${tag}`, close = `</${tag}`;
  let out = '', cursor = 0;
  for (;;) {
    const start = lower.indexOf(open, cursor);
    if (start < 0) return cursor === 0 ? input : out + input.slice(cursor);
    const endTag = lower.indexOf(close, start + open.length);
    if (endTag < 0) return out + input.slice(cursor);
    const gt = lower.indexOf('>', endTag + close.length);
    if (gt < 0) return out + input.slice(cursor);
    out += input.slice(cursor, start);
    cursor = gt + 1;
  }
}

function cleanHtml(raw: string): CleanedField {
  let source = stripTagBlock(stripTagBlock(raw, 'script'), 'style');
  const mediaRefs: string[] = [];
  source = source.replace(/\[sound:([^\]]+)\]/g, (_whole, name: string) => {
    const key = sanitizeMediaKey(decodeEntities(name.trim()));
    if (key) mediaRefs.push(key);
    return ' ';
  });
  source = source.replace(/<img\b[^>]*\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>/gi,
    (_whole, doubleQuoted?: string, singleQuoted?: string, bare?: string) => {
      const key = sanitizeMediaKey(decodeEntities((doubleQuoted ?? singleQuoted ?? bare ?? '').trim()));
      if (key) mediaRefs.push(key);
      return ' ';
    });
  let cloze: CleanedField['cloze'];
  source = source.replace(/\{\{c\d+::([^:}]+?)(?:::([^}]*))?\}\}/g, (_whole, target: string, hint?: string) => {
    if (!cloze) cloze = hint ? { target, hint } : { target };
    return target;
  });
  const text = decodeEntities(
    source
      .replace(/<br\b[^>]*\/?>/gi, '\n')
      .replace(/<\/(?:div|p|li|tr)>/gi, '\n')
      .replace(/<(?:div|p|li|tr)\b[^>]*>/gi, '\n')
      .replace(/<[^>]+>/g, ''),
  ).replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return { text, mediaRefs, ...(cloze ? { cloze } : {}) };
}

/* ---- protobuf：最小 varint/length-delimited 解码，仅供 Anki media 索引 ---- */

type ProtoReader = { readonly bytes: Uint8Array; offset: number };
function readVarint(reader: ProtoReader): number {
  let value = 0, shift = 0;
  for (;;) {
    if (reader.offset >= reader.bytes.length) fail(422, '牌组媒体索引损坏。');
    const byte = reader.bytes[reader.offset++]!;
    value += (byte & 0x7f) * 2 ** shift;
    if (!(byte & 0x80)) return value;
    shift += 7;
    if (shift > 42) fail(422, '牌组媒体索引损坏。');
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
  if (wire === 0) { readVarint(reader); return; }
  if (wire === 2) { readLengthDelimited(reader); return; }
  if (wire === 1) { reader.offset += 8; return; }
  if (wire === 5) { reader.offset += 4; return; }
  fail(422, '牌组媒体索引损坏。');
}

function parseMediaEntryProto(bytes: Uint8Array) {
  const reader: ProtoReader = { bytes, offset: 0 };
  let name = '';
  let legacyIndex: number | undefined;
  let sha1: Uint8Array | undefined;
  while (reader.offset < bytes.length) {
    const key = readVarint(reader);
    const field = key >> 3, wire = key & 7;
    if (field === 1 && wire === 2) name = new TextDecoder().decode(readLengthDelimited(reader));
    else if (field === 3 && wire === 2) sha1 = readLengthDelimited(reader);
    else if (field === 255 && wire === 0) legacyIndex = readVarint(reader);
    else skipField(reader, wire);
  }
  return { name, legacyIndex, sha1 };
}

/** media 索引：先按 JSON `{index: name}`，失败按 protobuf MediaEntries。返回逻辑文件名 → zip 内条目名。 */
function parseMediaIndex(input: Buffer, metaHint: Buffer | undefined): Map<string, string> {
  let bytes = input;
  const zstdMagic = bytes.length >= 4 && bytes.readUInt32LE(0) === 0xfd2fb528;
  let metaZstd = false;
  if (metaHint) {
    try {
      const meta = JSON.parse(metaHint.toString('utf8')) as Record<string, unknown>;
      metaZstd = meta.zstd === true || meta.comp === true || meta.comp === 1;
    } catch { metaZstd = false; }
  }
  if (zstdMagic || metaZstd) {
    try {
      const decompressed = Buffer.from(zstdDecompressSync(bytes, { maxOutputLength: 16 * 1024 * 1024 }));
      if (bytes.length > 0 && decompressed.length > bombFloor && decompressed.length / bytes.length > bombRatio) {
        fail(422, '压缩包内容异常，已拒绝导入。');
      }
      bytes = decompressed;
    } catch (error) {
      if (error instanceof VocabImportError) throw error;
      if (zstdMagic) fail(422, '牌组媒体索引解压失败。');
    }
  }
  const mapping = new Map<string, string>();
  const text = bytes.toString('utf8').trim();
  if (text.startsWith('{')) {
    try {
      const json = JSON.parse(text) as Record<string, unknown>;
      for (const [index, name] of Object.entries(json)) {
        if (typeof name === 'string' && name.trim()) mapping.set(name, index);
      }
      if (json && typeof json === 'object') return mapping;
    } catch { /* 非法 JSON 时继续尝试 protobuf */ }
  }
  if (!bytes.length) return mapping;
  const reader: ProtoReader = { bytes, offset: 0 };
  while (reader.offset < bytes.length) {
    const key = readVarint(reader);
    const field = key >> 3, wire = key & 7;
    if (field === 1 && wire === 2) {
      const entry = parseMediaEntryProto(readLengthDelimited(reader));
      if (!entry.name) continue;
      const zipName = entry.legacyIndex !== undefined ? String(entry.legacyIndex)
        : entry.sha1 ? Buffer.from(entry.sha1).toString('hex') : undefined;
      if (zipName) mapping.set(entry.name, zipName);
    } else skipField(reader, wire);
  }
  return mapping;
}

/* ---- zip：先扫中央目录 enforcing 配额，再按需用 zlib 硬上限懒解压 ---- */

type ZipScanEntry = {
  readonly name: string;
  readonly compression: number;
  readonly compressed: number;
  readonly size: number;
  readonly localHeaderOffset: number;
};
const maxZipEntries = 20_000;

function scanZip(bytes: Buffer): ZipScanEntry[] {
  if (bytes.length < 22) fail(400, '压缩包无法读取，文件可能已损坏。');
  let eocd = -1;
  const minOffset = Math.max(0, bytes.length - 65557);
  for (let i = bytes.length - 22; i >= minOffset; i -= 1) {
    if (bytes.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) fail(400, '压缩包无法读取，文件可能已损坏。');
  let entryCount = bytes.readUInt16LE(eocd + 10);
  let cdOffset = bytes.readUInt32LE(eocd + 16);
  if (eocd >= 20 && bytes.readUInt32LE(eocd - 20) === 0x07064b50) {
    const z64Off = Number(bytes.readBigUInt64LE(eocd - 12));
    if (Number.isSafeInteger(z64Off) && z64Off >= 0 && z64Off + 56 <= bytes.length && bytes.readUInt32LE(z64Off) === 0x06064b50) {
      entryCount = Number(bytes.readBigUInt64LE(z64Off + 32));
      cdOffset = Number(bytes.readBigUInt64LE(z64Off + 48));
    }
  }
  if (!Number.isSafeInteger(entryCount) || entryCount < 0 || entryCount > maxZipEntries || cdOffset > bytes.length) {
    fail(422, '压缩包内容异常，已拒绝导入。');
  }
  const entries: ZipScanEntry[] = [];
  const seen = new Set<string>();
  let pos = cdOffset;
  for (let i = 0; i < entryCount; i += 1) {
    if (pos + 46 > bytes.length || bytes.readUInt32LE(pos) !== 0x02014b50) fail(400, '压缩包无法读取，文件可能已损坏。');
    const compression = bytes.readUInt16LE(pos + 10);
    const compressed = bytes.readUInt32LE(pos + 20);
    const size = bytes.readUInt32LE(pos + 24);
    const nameLen = bytes.readUInt16LE(pos + 28);
    const extraLen = bytes.readUInt16LE(pos + 30);
    const commentLen = bytes.readUInt16LE(pos + 32);
    const localHeaderOffset = bytes.readUInt32LE(pos + 42);
    const nextPos = pos + 46 + nameLen + extraLen + commentLen;
    if (nextPos > bytes.length) fail(400, '压缩包无法读取，文件可能已损坏。');
    const name = bytes.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    if (seen.has(name)) fail(422, '压缩包包含重复条目，已拒绝导入。');
    seen.add(name);
    entries.push({ name, compression, compressed, size, localHeaderOffset });
    pos = nextPos;
  }
  return entries;
}

function enforceZipQuotas(bytes: Buffer, entries: readonly ZipScanEntry[]) {
  if (bytes.length > vocabApkgFileLimit) fail(413, '文件超过 50MB 上限。');
  const total = entries.reduce((sum, entry) => sum + entry.size, 0);
  if (total > unzipTotalLimit) fail(413, '牌组解压后超过 150MB 上限。');
  const compressed = entries.reduce((sum, entry) => sum + entry.compressed, 0);
  if (compressed > 0 && total / compressed > bombRatio && total > bombFloor) fail(422, '压缩包内容异常，已拒绝导入。');
}

function extractZipFiles(bytes: Buffer, scan: readonly ZipScanEntry[], wanted: ReadonlySet<string>, sizeLimit: number, totalLimit = sizeLimit): Map<string, Buffer> {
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
    const remaining = totalLimit - actual;
    const entryLimit = Math.min(sizeLimit, remaining);
    if (entryLimit < 0) fail(413, '牌组内容超过大小上限。');
    const slice = bytes.subarray(dataStart, dataEnd);
    let data: Buffer;
    if (entry.compression === 0) {
      if (slice.length > entryLimit) fail(413, '牌组内容超过大小上限。');
      data = Buffer.from(slice);
    } else if (entry.compression === 8) {
      try {
        data = inflateRawSync(slice, { maxOutputLength: entryLimit });
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ERR_BUFFER_TOO_LARGE') fail(413, '牌组内容超过大小上限。');
        fail(422, '压缩包内容解压失败。');
      }
    } else {
      fail(422, '压缩包内容解压失败。');
    }
    if (entry.compressed > 0 && data.length > bombFloor && data.length / entry.compressed > bombRatio) {
      fail(422, '压缩包内容异常，已拒绝导入。');
    }
    actual += data.length;
    if (actual > totalLimit) fail(413, '牌组内容超过大小上限。');
    out.set(entry.name, data);
  }
  return out;
}

/* ---- SQLite 集合读取：写临时文件后以只读打开，finally 关闭删除 ---- */

type RawNote = {
  readonly mid: string;
  readonly tags: readonly string[];
  readonly fields: readonly string[];
  readonly deck?: string;
};
type CollectionData = {
  readonly notes: readonly RawNote[];
  readonly models: ReadonlyMap<string, readonly string[]>;
  readonly fallbackDeck?: string;
};

function tableExists(db: DatabaseSync, name: string) {
  const row = db.prepare(`SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name) as { n: number };
  return Number(row.n) > 0;
}

function jsonObject(text: unknown): Record<string, unknown> | undefined {
  if (typeof text !== 'string' || !text.trim()) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

function fieldNamesFromModel(model: unknown): readonly string[] {
  if (!model || typeof model !== 'object') return [];
  const flds = (model as Record<string, unknown>).flds;
  if (!Array.isArray(flds)) return [];
  return flds
    .map((field, index) => {
      const record = field as Record<string, unknown> | null;
      const ord = record && typeof record.ord === 'number' ? record.ord : index;
      return { ord, name: record && typeof record.name === 'string' ? record.name : '' };
    })
    .sort((a, b) => a.ord - b.ord)
    .map(field => field.name);
}

const sqlKey = (value: unknown) => typeof value === 'string' ? value : String(Number(value));

function readCollection(sqlite: Buffer): CollectionData {
  const directory = mkdtempSync(join(tmpdir(), 'mangekyo-anki-'));
  const path = join(directory, 'collection.sqlite');
  let db: DatabaseSync | undefined;
  try {
    writeFileSync(path, sqlite, { mode: 0o600 });
    db = new DatabaseSync(path, { readOnly: true });
    for (const obj of db.prepare(`SELECT type, sql FROM sqlite_master`).all() as { type: unknown; sql: unknown }[]) {
      if (obj.type === 'view' || obj.type === 'trigger') fail(422, '牌组数据库包含不受支持的视图或触发器。');
      if (typeof obj.sql === 'string' && /^\s*create\s+virtual\s+table\b/i.test(obj.sql)) {
        fail(422, '牌组数据库包含不受支持的虚拟表。');
      }
    }
    const colRow = db.prepare('SELECT models, decks FROM col LIMIT 1').get() as { models?: unknown; decks?: unknown } | undefined;
    const colModels = jsonObject(colRow?.models);
    const colDecks = jsonObject(colRow?.decks);
    const models = new Map<string, readonly string[]>();
    if (tableExists(db, 'notetypes')) {
      try {
        for (const row of db.prepare('SELECT id, config FROM notetypes LIMIT 1000').all() as { id: unknown; config: unknown }[]) {
          const names = fieldNamesFromModel(jsonObject(row.config));
          if (names.length) models.set(sqlKey(row.id), names);
        }
      } catch { /* 新库缺 config 列时回落 col.models */ }
    }
    if (!models.size && colModels) {
      for (const [mid, model] of Object.entries(colModels)) {
        const names = fieldNamesFromModel(model);
        if (names.length) models.set(mid, names);
      }
    }
    const deckNames = new Map<string, string>();
    if (tableExists(db, 'decks')) {
      try {
        for (const row of db.prepare('SELECT id, name FROM decks LIMIT 1000').all() as { id: unknown; name: unknown }[]) {
          if (typeof row.name === 'string' && row.name) deckNames.set(sqlKey(row.id), row.name);
        }
      } catch { /* 老库无独立 decks 表时走 col.decks */ }
    }
    if (!deckNames.size && colDecks) {
      for (const [did, deck] of Object.entries(colDecks)) {
        const name = (deck as Record<string, unknown> | null)?.name;
        if (typeof name === 'string' && name) deckNames.set(did, name);
      }
    }
    const noteDeck = new Map<string, string>();
    if (tableExists(db, 'cards')) {
      for (const row of db.prepare('SELECT nid, did FROM cards LIMIT 100000').all() as { nid: unknown; did: unknown }[]) {
        const nid = sqlKey(row.nid);
        if (!noteDeck.has(nid)) {
          const name = deckNames.get(sqlKey(row.did));
          if (name) noteDeck.set(nid, name);
        }
      }
    }
    const notes: RawNote[] = [];
    for (const row of db.prepare('SELECT id, mid, tags, flds FROM notes LIMIT 20001').all() as { id: unknown; mid: unknown; tags: unknown; flds: unknown }[]) {
      const nid = sqlKey(row.id);
      const fields = typeof row.flds === 'string' ? row.flds.split('\x1f') : [];
      const tags = typeof row.tags === 'string' ? row.tags.split(/\s+/).filter(Boolean) : [];
      const deck = noteDeck.get(nid);
      notes.push({ mid: sqlKey(row.mid), tags, fields, ...(deck ? { deck } : {}) });
    }
    const counts = new Map<string, number>();
    for (const note of notes) if (note.deck) counts.set(note.deck, (counts.get(note.deck) ?? 0) + 1);
    const fallbackDeck = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
    return { notes, models, ...(fallbackDeck ? { fallbackDeck } : {}) };
  } catch (error) {
    if (error instanceof VocabImportError) throw error;
    fail(422, '牌组数据库无法读取，文件可能已损坏。');
  } finally {
    if (db) try { db.close(); } catch { /* 忽略关闭失败 */ }
    rmSync(directory, { recursive: true, force: true });
  }
}

/* ---- tsv/csv/txt 解码与行列解析 ---- */

function decodeTextFile(bytes: Buffer, warnings: string[]): string {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    const swapped = Buffer.alloc(bytes.length - 2);
    for (let index = 2; index + 1 < bytes.length; index += 2) {
      swapped[index - 2] = bytes[index + 1]!;
      swapped[index - 1] = bytes[index]!;
    }
    return new TextDecoder('utf-16le').decode(swapped);
  }
  try {
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return decoded.startsWith('﻿') ? decoded.slice(1) : decoded;
  } catch {
    try {
      return new TextDecoder('gb18030').decode(bytes);
    } catch {
      warnings.push('文件编码无法识别，已按 latin1 读取，部分字符可能失真。');
      return new TextDecoder('latin1').decode(bytes);
    }
  }
}

function parseDelimitedRows(text: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], cell = '', quoted = false, started = false;
  const pushCell = () => { row.push(cell); cell = ''; };
  const pushRow = () => {
    pushCell();
    rows.push(row);
    row = [];
  };
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (quoted) {
      if (char === '"' && text[index + 1] === '"') { cell += '"'; index += 1; }
      else if (char === '"') quoted = false;
      else cell += char;
      continue;
    }
    if (char === '"' && cell === '' && !started) {
      quoted = true;
      started = true;
      continue;
    }
    if (char === delimiter) {
      pushCell();
      started = false;
      continue;
    }
    if (char === '\n') {
      pushRow();
      started = false;
      continue;
    }
    if (char === '\r') continue;
    cell += char;
  }
  if (cell !== '' || row.length) pushRow();
  return rows.map(cells => cells.map(value => value.trim())).filter(cells => cells.some(Boolean));
}

function splitPlainLine(line: string): string[] {
  const dash = line.indexOf(' - ');
  if (dash > 0) return [line.slice(0, dash), line.slice(dash + 3)];
  const comma = line.search(/[,，]/);
  if (comma > 0) return [line.slice(0, comma), line.slice(comma + 1)];
  return [line];
}

function parseTextRows(text: string): string[][] {
  const normalized = text.replace(/\r\n?/g, '\n');
  const firstLine = normalized.split('\n', 1)[0] ?? '';
  const counts = new Map<string, number>();
  for (const delimiter of ['\t', ',', ';', '|']) {
    const count = firstLine.split(delimiter).length - 1;
    if (count > 0) counts.set(delimiter, count);
  }
  const best = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
  if (best) return parseDelimitedRows(normalized, best[0]);
  return normalized.split('\n').map(line => line.trim()).filter(Boolean).map(splitPlainLine);
}

const headerWords = ['word', 'term', 'head', 'definition', 'meaning', 'vocab', '词头', '单词', '词汇', '词', '释义', '意思', '例句'];
function looksLikeHeader(cells: readonly string[]) {
  return cells.some(cell => headerWords.some(word => cell.trim().toLowerCase() === word || cell.trim() === word));
}

/* ---- 字段推断 ---- */

type FieldRole = 'head' | 'gloss' | 'example' | 'phonetic' | 'tags' | undefined;
const roleKeywords: [Exclude<FieldRole, undefined>, readonly string[]][] = [
  ['head', ['word', 'term', 'front', 'head', '词头', '单词', '词汇', '正面']],
  ['gloss', ['definition', 'meaning', 'back', 'gloss', '释义', '意思', '背面', '解释']],
  ['example', ['example', 'sentence', '例句', '句子']],
  ['phonetic', ['phonetic', 'pronunciation', '音标', '发音']],
  ['tags', ['tags', '标签']],
];

function roleForName(name: string): FieldRole {
  const lowered = name.trim().toLowerCase();
  if (!lowered) return undefined;
  for (const [role, words] of roleKeywords) {
    if (words.some(word => lowered.includes(word))) return role;
  }
  return undefined;
}

type RoleMap = { head: number; gloss?: number; example?: number; phonetic?: number };

function inferRolesByName(names: readonly string[], columnCount: number): RoleMap | undefined {
  const byRole = new Map<string, number>();
  names.forEach((name, index) => {
    if (index >= columnCount) return;
    const role = roleForName(name);
    if (role && role !== 'tags' && !byRole.has(role)) byRole.set(role, index);
  });
  const head = byRole.get('head');
  const gloss = byRole.get('gloss');
  if (head === undefined || gloss === undefined) return undefined;
  const result: RoleMap = { head };
  result.gloss = gloss;
  const example = byRole.get('example'), phonetic = byRole.get('phonetic');
  if (example !== undefined) result.example = example;
  if (phonetic !== undefined) result.phonetic = phonetic;
  return result;
}

function inferRolesByContent(rows: readonly (readonly string[])[]): RoleMap {
  const width = Math.max(...rows.map(row => row.length), 1);
  const column = (index: number) => rows.map(row => row[index] ?? '').filter(Boolean);
  const isSentence = (value: string) => value.length >= 25 && (/\s/.test(value) || /[。！？]/.test(value));
  let example: number | undefined;
  for (let index = 0; index < width; index += 1) {
    const values = column(index);
    if (values.length && index !== 0 && values.filter(isSentence).length >= Math.ceil(values.length / 2)) {
      example = index;
      break;
    }
  }
  let gloss: number | undefined;
  for (let index = 1; index < width; index += 1) {
    if (index === example) continue;
    if (column(index).length) { gloss = index; break; }
  }
  const result: RoleMap = { head: 0 };
  if (gloss !== undefined) result.gloss = gloss;
  if (example !== undefined) result.example = example;
  return result;
}

/* ---- 装配、去重、语言 ---- */

const hasHan = (text: string) => /\p{Script=Han}/u.test(text);

function assembleEntry(cells: readonly string[], roles: RoleMap, tags: readonly string[]): ParsedVocabEntry | undefined {
  const cleaned = cells.map(cell => cleanHtml(cell));
  const headField = cleaned[roles.head];
  const head = (headField?.text ?? '').slice(0, 200).trim();
  if (!head) return undefined;
  const gloss = roles.gloss !== undefined ? (cleaned[roles.gloss]?.text ?? '').trim() : '';
  const example = roles.example !== undefined ? (cleaned[roles.example]?.text ?? '').trim() : '';
  const phonetic = roles.phonetic !== undefined ? (cleaned[roles.phonetic]?.text ?? '').trim() : '';
  const mediaKeys = [...new Set(cleaned.flatMap(field => field.mediaRefs))];
  const cloze = cleaned.map(field => field.cloze).find(Boolean);
  return {
    head,
    lang: hasHan(head) ? 'zh' : 'en',
    gloss,
    ...(phonetic ? { phonetic: phonetic.slice(0, 120) } : {}),
    ...(example ? { example: example.slice(0, 600) } : {}),
    ...(cloze ? { cloze } : {}),
    mediaKeys,
    tags: tags.slice(0, 24),
  };
}

function mergeRank(entry: ParsedVocabEntry) {
  const hasAudio = entry.mediaKeys.some(key => audioTypes[extensionOf(key)]) ? 4 : 0;
  return hasAudio + (entry.example ? 2 : 0) + Math.min(entry.gloss.length, 400) / 1000;
}

function mergeEntries(entries: readonly ParsedVocabEntry[]): { merged: ParsedVocabEntry[]; mergedCount: number } {
  const byKey = new Map<string, ParsedVocabEntry>();
  let mergedCount = 0;
  for (const entry of entries) {
    const key = `${entry.lang}:${studyKey(entry.lang, entry.head)}`;
    if (!key.split(':')[1]) continue;
    const existing = byKey.get(key);
    if (!existing) { byKey.set(key, entry); continue; }
    mergedCount += 1;
    const winner = mergeRank(entry) > mergeRank(existing) ? entry : existing;
    const loser = winner === entry ? existing : entry;
    byKey.set(key, {
      ...winner,
      gloss: winner.gloss || loser.gloss,
      ...(!winner.phonetic && loser.phonetic ? { phonetic: loser.phonetic } : {}),
      ...(!winner.example && loser.example ? { example: loser.example } : {}),
      ...(!winner.cloze && loser.cloze ? { cloze: loser.cloze } : {}),
      mediaKeys: [...new Set([...winner.mediaKeys, ...loser.mediaKeys])],
      tags: [...new Set([...winner.tags, ...loser.tags])].slice(0, 24),
    });
  }
  return { merged: [...byKey.values()], mergedCount };
}

function finishResult(
  deckName: string,
  entries: readonly ParsedVocabEntry[],
  total: number,
  extraSkipped: number,
  media: readonly VocabMediaRef[],
  warnings: string[],
  mapping?: AnkiParseResult['mapping'],
): AnkiParseResult {
  const { merged, mergedCount } = mergeEntries(entries);
  const capped = merged.slice(0, entriesCap);
  const skipped = extraSkipped + Math.max(0, merged.length - capped.length);
  if (merged.length > entriesCap) warnings.push(`词条超过 ${entriesCap} 条上限，已截断。`);
  const zhCount = capped.filter(entry => entry.lang === 'zh').length;
  return {
    deckName: deckName.trim() || '导入词书',
    lang: zhCount * 2 >= capped.length ? 'zh' : 'en',
    entries: capped,
    media,
    stats: { total, merged: mergedCount, skipped },
    warnings,
    ...(mapping ? { mapping } : {}),
  };
}

/* ---- 媒体白名单收集 ---- */

function collectMedia(
  zipBytes: Buffer,
  scan: readonly ZipScanEntry[],
  index: ReadonlyMap<string, string>,
  referenced: ReadonlySet<string>,
  warnings: string[],
): VocabMediaRef[] {
  const byZipName = new Map(scan.map(entry => [entry.name, entry]));
  const wanted = new Map<string, { logical: string; entry: ZipScanEntry }>();
  let oversized = 0, disallowed = 0;
  for (const logical of referenced) {
    const zipName = index.get(logical) ?? (byZipName.has(logical) ? logical : undefined);
    if (!zipName) continue;
    const entry = byZipName.get(zipName);
    if (!entry) continue;
    const extension = extensionOf(logical);
    if (!audioTypes[extension] && !imageTypes[extension]) { disallowed += 1; continue; }
    if (entry.size > mediaFileLimit) { oversized += 1; continue; }
    if (!wanted.has(zipName)) wanted.set(zipName, { logical, entry });
  }
  if (oversized) warnings.push(`${oversized} 个媒体文件超过 2MB 已跳过。`);
  if (disallowed) warnings.push(`${disallowed} 个媒体文件类型不支持已跳过。`);
  let total = 0;
  for (const { entry } of wanted.values()) total += entry.size;
  if (total > mediaTotalLimit) {
    warnings.push('媒体总量超过 100MB，已跳过全部媒体。');
    return [];
  }
  if (!wanted.size) return [];
  const selected = [...wanted.entries()].sort((a, b) => a[0].localeCompare(b[0])).slice(0, vocabMediaCountLimit);
  if (wanted.size > selected.length) warnings.push(`媒体超过 ${vocabMediaCountLimit} 个上限，已保留前 ${selected.length} 个，其余安全跳过。`);
  const files = extractZipFiles(zipBytes, scan, new Set(selected.map(([zipName]) => zipName)), mediaFileLimit, mediaTotalLimit);
  const media: VocabMediaRef[] = [];
  const usedKeys = new Set<string>();
  for (const [zipName, { logical }] of selected) {
    if (media.length >= vocabMediaCountLimit) break;
    const bytes = files.get(zipName);
    if (!bytes || !bytes.length) continue;
    let key = sanitizeMediaKey(logical);
    if (!key) continue;
    while (usedKeys.has(key)) key = `m-${key}`;
    usedKeys.add(key);
    const extension = extensionOf(logical);
    const kind = audioTypes[extension] ? 'audio' as const : 'image' as const;
    media.push({
      key, kind, bytes,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      size: bytes.length,
      mediaType: (audioTypes[extension] ?? imageTypes[extension])!,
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
  const collectionName = names.has('collection.anki21b') ? 'collection.anki21b'
    : names.has('collection.anki21') ? 'collection.anki21'
    : names.has('collection.anki2') ? 'collection.anki2' : undefined;
  if (!collectionName) fail(422, '这不是一个可识别的 Anki 牌组（缺少集合数据库）。');
  const collectionFiles = extractZipFiles(bytes, scan, new Set([collectionName]), unzipTotalLimit);
  let sqlite = collectionFiles.get(collectionName);
  if (!sqlite) fail(422, '牌组集合数据库读取失败。');
  if (collectionName === 'collection.anki21b') {
    const compressedLen = sqlite.length;
    try {
      sqlite = Buffer.from(zstdDecompressSync(sqlite, { maxOutputLength: unzipTotalLimit }));
    } catch {
      fail(422, '牌组集合数据库解压失败。');
    }
    if (compressedLen > 0 && sqlite.length > bombFloor && sqlite.length / compressedLen > bombRatio) {
      fail(422, '压缩包内容异常，已拒绝导入。');
    }
  }
  const data = readCollection(sqlite);
  if (!data.notes.length) fail(422, '牌组里没有任何词条。');
  const indexNames = ['media', 'meta'].filter(name => names.has(name));
  const indexFiles = indexNames.length ? extractZipFiles(bytes, scan, new Set(indexNames), unzipTotalLimit) : new Map<string, Buffer>();
  const mediaIndex = indexFiles.has('media') ? parseMediaIndex(indexFiles.get('media')!, indexFiles.get('meta')) : new Map<string, string>();
  const rowsByMid = new Map<string, string[][]>();
  for (const note of data.notes) {
    let bucket = rowsByMid.get(note.mid);
    if (!bucket) { bucket = []; rowsByMid.set(note.mid, bucket); }
    if (bucket.length < 200) bucket.push(note.fields as string[]);
  }
  const rolesFor = (mid: string, width: number): RoleMap => {
    const names = data.models.get(mid) ?? [];
    return inferRolesByName(names, width) ?? inferRolesByContent(rowsByMid.get(mid) ?? []);
  };
  const rolesCache = new Map<string, RoleMap>();
  const entries: ParsedVocabEntry[] = [];
  let emptyHead = 0;
  for (const note of data.notes) {
    const cacheKey = `${note.mid}:${note.fields.length}`;
    if (!rolesCache.has(cacheKey)) rolesCache.set(cacheKey, rolesFor(note.mid, note.fields.length));
    const entry = assembleEntry(note.fields, rolesCache.get(cacheKey)!, note.tags);
    if (entry) entries.push(entry);
    else emptyHead += 1;
  }
  if (!entries.length) fail(422, '牌组里没有可用的词条。');
  const referenced = new Set(entries.flatMap(entry => entry.mediaKeys));
  const media = referenced.size ? collectMedia(bytes, scan, mediaIndex, referenced, warnings) : [];
  const keptKeys = new Set(media.map(item => item.key));
  const cleanedEntries = entries.map(entry => {
    const mediaKeys = entry.mediaKeys.filter(key => keptKeys.has(key));
    return mediaKeys.length === entry.mediaKeys.length ? entry : { ...entry, mediaKeys };
  });
  const firstDeck = data.notes.find(note => note.deck)?.deck ?? data.fallbackDeck;
  const deckName = firstDeck ? firstDeck.split('::').pop()! : filename.replace(/\.[^.]+$/, '');
  if (emptyHead) warnings.push(`${emptyHead} 条词条缺少词头已跳过。`);
  const firstNote = data.notes.find(note => note.fields.length);
  let mapping: AnkiParseResult['mapping'];
  if (firstNote) {
    const roles = rolesCache.get(`${firstNote.mid}:${firstNote.fields.length}`) ?? rolesFor(firstNote.mid, firstNote.fields.length);
    const names = data.models.get(firstNote.mid) ?? [];
    const label = (index: number | undefined) => (index !== undefined ? names[index] || `第 ${index + 1} 列` : undefined);
    mapping = { head: label(roles.head) ?? '词头', gloss: label(roles.gloss) ?? '释义', ...(roles.example !== undefined ? { example: label(roles.example)! } : {}), ...(roles.phonetic !== undefined ? { phonetic: label(roles.phonetic)! } : {}) };
  }
  return finishResult(deckName, cleanedEntries, data.notes.length, emptyHead, media, warnings, mapping);
}

function parseTextImport(filename: string, bytes: Buffer): AnkiParseResult {
  const warnings: string[] = [];
  const text = decodeTextFile(bytes, warnings);
  let rows = parseTextRows(text);
  if (!rows.length) fail(422, '文件里没有可导入的词条。');
  let headerNames: readonly string[] = [];
  if (rows.length > 1 && looksLikeHeader(rows[0]!)) {
    headerNames = rows[0]!;
    rows = rows.slice(1);
  }
  if (!rows.length) fail(422, '文件里没有可导入的词条。');
  const width = Math.max(...rows.map(row => row.length));
  const roles = (headerNames.length ? inferRolesByName(headerNames, width) : undefined) ?? inferRolesByContent(rows);
  const entries: ParsedVocabEntry[] = [];
  let emptyHead = 0;
  for (const row of rows) {
    const entry = assembleEntry(row, roles, []);
    if (entry) entries.push(entry);
    else emptyHead += 1;
  }
  if (!entries.length) fail(422, '文件里没有可用的词条。');
  if (emptyHead) warnings.push(`${emptyHead} 条词条缺少词头已跳过。`);
  const label = (index: number | undefined) => (index !== undefined ? headerNames[index] || `第 ${index + 1} 列` : undefined);
  const mapping = { head: label(roles.head) ?? '词头', gloss: label(roles.gloss) ?? '释义', ...(roles.example !== undefined ? { example: label(roles.example)! } : {}), ...(roles.phonetic !== undefined ? { phonetic: label(roles.phonetic)! } : {}) };
  return finishResult(filename.replace(/\.[^.]+$/, ''), entries, rows.length, emptyHead, [], warnings, mapping);
}

export function parseVocabImport(filename: string, bytes: Buffer): AnkiParseResult {
  if (!Buffer.isBuffer(bytes) || !bytes.length) fail(400, '文件内容为空。');
  if (bytes.length > vocabApkgFileLimit) fail(413, '文件超过 50MB 上限。');
  if (bytes.length >= 2 && bytes[0] === 0x50 && bytes[1] === 0x4b) return parseApkg(filename, bytes);
  const extension = extensionOf(filename);
  if (extension === '.apkg') fail(400, '压缩包无法读取，文件可能已损坏。');
  if (extension === '.tsv' || extension === '.csv' || extension === '.txt') return parseTextImport(filename, bytes);
  fail(422, '仅支持 .apkg / .tsv / .csv / .txt 词书文件。');
}

/** 宿主只组装命令，不再重复解析响应与媒体页号。 */
export function vocabImportPreview(result: AnkiParseResult, previewToken: string) {
  return { previewToken, deckName: result.deckName, lang: result.lang, warnings: result.warnings, mapping: result.mapping ?? {},
    counts: { total: result.stats.total, merged: result.stats.merged, skipped: result.stats.skipped, kept: result.entries.length },
    sample: result.entries.slice(0, 3).map(entry => ({ head: entry.head, gloss: entry.gloss,
      ...(entry.example === undefined ? {} : { example: entry.example }),
      hasAudio: entry.mediaKeys.some(key => result.media.some(media => media.key === key && media.kind === 'audio')),
      ...(entry.phonetic === undefined ? {} : { phonetic: entry.phonetic }) })) };
}
export function vocabImportMedia(input: VocabStagedImport['media']) {
  const sorted = [...input].sort((a, b) => a.key.localeCompare(b.key));
  return { sorted, manifest: sorted.map((item, index) => ({ key: item.key, kind: item.kind, sha256: item.sha256, size: item.size, mediaType: item.mediaType, page: index + 1 })) };
}
export function vocabMediaMetadata(value: unknown) {
  const meta = value as { name?: unknown; mediaType?: unknown; size?: unknown; sha256?: unknown };
  if (typeof meta?.name !== 'string' || typeof meta.mediaType !== 'string' || typeof meta.size !== 'number' || typeof meta.sha256 !== 'string') throw new VocabStagingError('conflict', '原件的存储归属或内容不匹配。');
  return { name: meta.name, mediaType: meta.mediaType, size: meta.size, sha256: meta.sha256 };
}
export function vocabImportFailure(error: unknown): { status: number; message: string } | undefined {
  const typed = error as { status?: number; code?: string; message?: string };
  if (typed?.status === 400 || typed?.status === 413 || typed?.status === 422) return { status: typed.status, message: typed.message ?? '导入文件无效。' };
  if (typed?.code === 'missing' || typed?.code === 'conflict' || typed?.code === 'expired')
    return { status: typed.code === 'conflict' ? 409 : typed.code === 'expired' ? 410 : 404, message: typed.message ?? '导入暂存无效。' };
  return undefined;
}

export function safeVocabMediaKey(value: string): string | undefined {
  try { return decodeURIComponent(value); }
  catch { return undefined; }
}

/* ---- multipart 边界解析（runtime 薄宿主用） ---- */

export function parseMultipartFile(bytes: Buffer, contentType: string): { readonly filename: string; readonly bytes: Buffer } {
  const match = /multipart\/form-data\s*;\s*boundary=("([^"]+)"|[^;\s]+)/i.exec(contentType);
  if (!match) fail(400, '请求不是有效的 multipart 上传。');
  const boundary = Buffer.from(`--${match[2] ?? match[1]!}`, 'latin1');
  const parts: Buffer[] = [];
  let cursor = bytes.indexOf(boundary);
  while (cursor >= 0) {
    const bodyStart = cursor + boundary.length;
    const next = bytes.indexOf(boundary, bodyStart);
    parts.push(bytes.subarray(bodyStart, next < 0 ? bytes.length : next));
    if (next < 0) break;
    cursor = next;
    if (bytes.subarray(cursor + boundary.length, cursor + boundary.length + 2).toString('latin1') === '--') break;
  }
  for (const part of parts) {
    const headerEnd = part.indexOf('\r\n\r\n');
    if (headerEnd < 0) continue;
    const header = part.subarray(0, headerEnd).toString('utf8');
    if (!/content-disposition:[^\n]*\bname="file"/i.test(header)) continue;
    const extMatch = /\bfilename\*\s*=\s*utf-8''([^;\r\n]+)/i.exec(header);
    const filenameMatch = /\bfilename="([^"]*)"/i.exec(header);
    const rawName = (extMatch?.[1] ? safeVocabMediaKey(extMatch[1].trim()) : undefined) ?? filenameMatch?.[1] ?? 'import.bin';
    let body = part.subarray(headerEnd + 4);
    if (body.length >= 2 && body[body.length - 2] === 0x0d && body[body.length - 1] === 0x0a) body = body.subarray(0, body.length - 2);
    if (!body.length) fail(400, '上传的文件内容为空。');
    return { filename: sanitizeMediaKey(rawName) || 'import.bin', bytes: Buffer.from(body) };
  }
  fail(400, 'multipart 请求里没有 file 字段。');
}

/* ---- 明文暂存目录：<root>/vocabstage-<token>，store-id 属主标记 + 15 分钟 TTL sweep ---- */

export type VocabStagedImport = {
  readonly token: string;
  readonly result: {
    readonly deckName: string;
    readonly lang: 'en' | 'zh';
    readonly entries: readonly ParsedVocabEntry[];
    readonly stats: AnkiParseResult['stats'];
    readonly warnings: readonly string[];
  };
  readonly media: readonly VocabMediaRef[];
};

const stagingTokenPattern = /^[0-9a-f]{32}$/;
const stagingDigestPattern = /^[0-9a-f]{64}$/;

function assertStagingName(token: string) {
  if (!stagingTokenPattern.test(token)) throw new VocabImportError(400, '暂存标识无效。');
}

/** 暂存错误与导入解析错误分开：code 供 runtime 映射 404/409/410。 */
export class VocabStagingError extends Error {
  constructor(readonly code: 'missing' | 'conflict' | 'expired' | 'invalid', message: string) {
    super(message);
  }
}

export async function stageVocabStaging(root: string, result: AnkiParseResult, owner: string): Promise<string> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const token = randomBytes(16).toString('hex');
  const directory = join(root, `vocabstage-${token}`);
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
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

async function assertStagingOwner(directory: string, owner: string) {
  const marker = await readFile(join(directory, 'store-id'), 'utf8').catch(() => undefined);
  if (marker === undefined) throw new VocabStagingError('missing', '导入暂存不存在或已过期。');
  if (marker !== owner) throw new VocabStagingError('conflict', '导入暂存归属不匹配。');
}

export async function readVocabStaging(root: string, token: string, owner: string): Promise<VocabStagedImport> {
  assertStagingName(token);
  const directory = join(root, `vocabstage-${token}`);
  await assertStagingOwner(directory, owner);
  let meta: { expiresAt?: unknown; result?: unknown };
  try {
    meta = JSON.parse(await readFile(join(directory, 'meta.json'), 'utf8')) as typeof meta;
  } catch {
    throw new VocabStagingError('missing', '导入暂存不存在或已过期。');
  }
  if (typeof meta.expiresAt !== 'number' || Date.now() >= meta.expiresAt) {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    throw new VocabStagingError('expired', '导入预览已过期，请重新上传。');
  }
  const result = meta.result as VocabStagedImport['result'];
  if (!result || !Array.isArray(result.entries)) throw new VocabStagingError('missing', '导入暂存不存在或已过期。');
  const mediaMeta = JSON.parse(await readFile(join(directory, 'media.json'), 'utf8').catch(() => '[]')) as Omit<VocabMediaRef, 'bytes'>[];
  const media: VocabMediaRef[] = [];
  for (const item of mediaMeta) {
    if (!stagingDigestPattern.test(item.sha256)) continue;
    const bytes = await readFile(join(directory, `media-${item.sha256}`)).catch(() => undefined);
    if (bytes && bytes.length === item.size) media.push({ ...item, bytes });
  }
  return { token, result, media };
}

/** 首次导入的事实与媒体均已提交后立即清理；任何回滚路径不会调用这里。 */
export async function discardVocabStaging(root: string, token: string): Promise<void> {
  assertStagingName(token);
  await rm(join(root, `vocabstage-${token}`), { recursive: true, force: true });
}

const stagingSweeps = new Set<string>();
export async function sweepVocabStaging(root: string): Promise<void> {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => [] as import('node:fs').Dirent[]);
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^vocabstage-[0-9a-f]{32}$/.test(entry.name)) continue;
    const directory = join(root, entry.name);
    const meta = await readFile(join(directory, 'meta.json'), 'utf8').then(text => JSON.parse(text) as { expiresAt?: unknown }).catch(() => undefined);
    const expired = typeof meta?.expiresAt === 'number' && Date.now() >= meta.expiresAt;
    const broken = !meta || typeof meta.expiresAt !== 'number';
    if (expired || broken) await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** 幂等注册每分钟 sweep 一次；读取路径本身也强制 TTL。 */
export function scheduleVocabStagingSweep(root: string) {
  if (stagingSweeps.has(root)) return;
  stagingSweeps.add(root);
  void sweepVocabStaging(root);
  setInterval(() => void sweepVocabStaging(root), 60_000).unref();
}

export const vocabStagingTtlMs = stagingTtlMs;
