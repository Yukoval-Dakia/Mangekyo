import { readFile } from 'node:fs/promises';
import { PdfReturnError } from './pdf-return-extractor-contract.ts';

const fontPath = import.meta.resolve('@expo-google-fonts/noto-sans-sc/400Regular/NotoSansSC_400Regular.ttf');
const directoryHeader = 12;
const directoryEntry = 16;
let font: Promise<Buffer> | undefined;

export function pdfPrintFont() {
  return font ??= readFile(new URL(fontPath)).then(alignGlyphs);
}

function checksum(bytes: Buffer) {
  let sum = 0;
  for (let i = 0; i < bytes.length; i += 4) sum = (sum + bytes.readUInt32BE(i)) >>> 0;
  return sum;
}

/** Fontkit uses short `loca` offsets for small subsets. That format stores offsets
 * in two-byte units, so glyphs with odd byte lengths must be padded before subsetting. */
function alignGlyphs(bytes: Buffer) {
  const recordsEnd = directoryHeader + bytes.readUInt16BE(4) * directoryEntry;
  const tables = new Map<string, Buffer>();
  for (let record = directoryHeader; record < recordsEnd; record += directoryEntry) {
    const tag = bytes.toString('ascii', record, record + 4);
    const offset = bytes.readUInt32BE(record + 8), length = bytes.readUInt32BE(record + 12);
    tables.set(tag, bytes.subarray(offset, offset + length));
  }
  const originalHead = tables.get('head'), locations = tables.get('loca'), glyphs = tables.get('glyf');
  if (!originalHead || !locations || !glyphs || originalHead.readInt16BE(50) !== 1)
    throw new PdfReturnError('PDF 字体缺少长格式字形位置表。');

  const alignedLocations = Buffer.alloc(locations.length);
  const alignedGlyphs = Buffer.alloc(glyphs.length + locations.length / 4);
  let target = 0;
  for (let entry = 0; entry < locations.length - 4; entry += 4) {
    const start = locations.readUInt32BE(entry), end = locations.readUInt32BE(entry + 4);
    alignedLocations.writeUInt32BE(target, entry);
    const size = glyphs.copy(alignedGlyphs, target, start, end);
    target += size + (size % 2);
  }
  alignedLocations.writeUInt32BE(target, locations.length - 4);
  const head = Buffer.from(originalHead);
  head.writeUInt32BE(0, 8);
  tables.set('head', head);
  tables.set('loca', alignedLocations);
  tables.set('glyf', alignedGlyphs.subarray(0, target));

  const paddedSize = (length: number) => Math.ceil(length / 4) * 4;
  const output = Buffer.alloc(recordsEnd + [...tables.values()].reduce((size, table) => size + paddedSize(table.length), 0));
  bytes.copy(output, 0, 0, recordsEnd);
  let offset = recordsEnd;
  let headOffset = 0;
  for (const [i, [tag, table]] of [...tables].entries()) {
    const record = directoryHeader + i * directoryEntry;
    const end = offset + paddedSize(table.length);
    table.copy(output, offset);
    output.writeUInt32BE(checksum(output.subarray(offset, end)), record + 4);
    output.writeUInt32BE(offset, record + 8);
    output.writeUInt32BE(table.length, record + 12);
    if (tag === 'head') headOffset = offset;
    offset = end;
  }
  output.writeUInt32BE((0xb1b0afba - checksum(output)) >>> 0, headOffset + 8);
  return output;
}
