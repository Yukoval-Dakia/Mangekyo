import { createHash } from 'node:crypto';
import {
  canonicalJsonString, deletionWatermark, readAuthChangedTick, readFactWatermarkState, timingSafeEqual,
  type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { citationSigner } from '../core/settings.ts';
import { listMemoryHolds } from './memory-holds.ts';

export type ReadCursorEntry =
  | 'workspace_search'
  | 'knowledge_traversal'
  | 'companion_inventory'
  | 'practice_trajectory'
  | 'submission_catalog'
  | 'discussion_history'
  | 'sdk_attempts'
  | 'sdk_evidence_slice'
  | 'sdk_questions'
  | 'sdk_kg_prereqs';

export const READ_CURSOR_MAX_LENGTH = 512;
const CURSOR_PATTERN = /^rc1\.([A-Za-z0-9_-]{2,460})\.([A-Za-z0-9_-]{16})$/u;

const sha256Hex = (value: string) => createHash('sha256').update(value).digest('hex');

function normalizeJsonValue(value: unknown): unknown {
  if (value === undefined || value === null) return null;
  if (Array.isArray(value)) return value.map(item => normalizeJsonValue(item));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) out[k] = normalizeJsonValue(v);
    }
    return out;
  }
  return value;
}

export type ReadCursorAuthorityInput = Readonly<{
  entry: ReadCursorEntry;
  purpose: string;
  recipient: string;
  query: unknown;
  root?: Readonly<{ id: string; rev: number; accessEpoch: string }> | undefined;
  holds?: ReadonlySet<string> | undefined;
}>;

/**
 * Snapshot-bound cursor authority digest. Any change to fact watermark, auth barrier,
 * deletion watermark, memory holds, purpose, recipient, root version/epoch, or query
 * parameters produces a different digest and invalidates every previously issued cursor.
 * Read-only local effect receipts do not advance fact/auth/deletion watermarks.
 */
export async function readCursorAuthority(
  tx: ReadTransaction,
  input: ReadCursorAuthorityInput,
): Promise<string> {
  const [factWatermark, authTick, delWatermark, held] = await Promise.all([
    readFactWatermarkState(tx),
    readAuthChangedTick(tx),
    deletionWatermark(tx),
    input.holds ? Promise.resolve(input.holds) : listMemoryHolds(tx),
  ]);
  const holdsDigest = sha256Hex(canonicalJsonString([...held].sort()));
  const queryDigest = sha256Hex(canonicalJsonString(normalizeJsonValue(input.query)));
  const rootDigest = input.root ? sha256Hex(canonicalJsonString(input.root)) : '';
  return sha256Hex(canonicalJsonString([
    'rc1',
    tx.learner,
    input.entry,
    input.purpose,
    input.recipient,
    factWatermark.observed,
    authTick,
    delWatermark,
    holdsDigest,
    queryDigest,
    rootDigest,
  ]));
}

export function isReadCursorSyntax(value: unknown): value is string {
  return typeof value === 'string' && value.length <= READ_CURSOR_MAX_LENGTH && CURSOR_PATTERN.test(value);
}

export function encodeReadCursor(authorityDigest: string, payload: unknown): string {
  const encoded = Buffer.from(canonicalJsonString(payload), 'utf8').toString('base64url');
  const mac = citationSigner.sign(`${authorityDigest}.${encoded}`);
  const token = `rc1.${encoded}.${mac}`;
  if (token.length > READ_CURSOR_MAX_LENGTH) {
    throw new Error('Read cursor exceeded maximum length.');
  }
  return token;
}

export type DecodedReadCursor<T> =
  | { readonly ok: true; readonly payload: T }
  | { readonly ok: false; readonly code: 'invalid_args' | 'basis_stale'; readonly message: string };

export function decodeReadCursor<T>(
  raw: unknown,
  authorityDigest: string,
  parse: (value: unknown) => T | undefined,
): DecodedReadCursor<T> {
  if (typeof raw !== 'string' || raw.length > READ_CURSOR_MAX_LENGTH) {
    return { ok: false, code: 'invalid_args', message: '请使用上次结果中的有效 cursor。' };
  }
  const match = CURSOR_PATTERN.exec(raw);
  if (!match) {
    return { ok: false, code: 'invalid_args', message: '请使用上次结果中的有效 cursor。' };
  }
  const [, encoded, mac] = match;
  if (!encoded || !mac) {
    return { ok: false, code: 'invalid_args', message: '请使用上次结果中的有效 cursor。' };
  }
  const expected = citationSigner.sign(`${authorityDigest}.${encoded}`);
  const macBuf = Buffer.from(mac, 'utf8');
  const expBuf = Buffer.from(expected, 'utf8');
  if (macBuf.length !== expBuf.length || !timingSafeEqual(macBuf, expBuf)) {
    return { ok: false, code: 'basis_stale', message: '查询条件、权限或快照已变化，请去掉 cursor 重新查询。' };
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, code: 'invalid_args', message: 'cursor 载荷无效。' };
  }
  const payload = parse(parsedJson);
  if (payload === undefined) {
    return { ok: false, code: 'invalid_args', message: 'cursor 位置参数无效。' };
  }
  return { ok: true, payload };
}
