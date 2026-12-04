import { canonicalJsonString, factId, isJson, type Json, type JsonObject, type LearnerId } from '@mangekyo/kernel';
import { isExternalSourceData, type SourceEnvelope } from './source.ts';

export type ExternalCursor = { readonly resourceId: string; readonly lastEditedTime: string };
export type ExternalRoot = { readonly kind: string; readonly id: string };
export type ExternalSelectionWitness = { readonly learner: LearnerId; readonly selectionId: string; readonly selectionEpoch: string };

const uuidPattern = /^(?:[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;
const genericIdPattern = /^[a-zA-Z0-9._:@/-]{1,128}$/;

export function externalResourceId(input: unknown): string {
  if (typeof input !== 'string' || !input.trim() || input !== input.trim()) {
    throw new Error('外部来源标识无效。');
  }
  if (uuidPattern.test(input)) {
    return input.replaceAll('-', '').toLowerCase().replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
  }
  if (!genericIdPattern.test(input)) throw new Error('外部来源标识无效。');
  return input;
}

export function externalTimestamp(input: unknown): string {
  if (typeof input !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(input)) {
    throw new Error('外部来源编辑时间无效。');
  }
  const exact = !input.includes('.') ? input.replace('Z', '.000Z') :
    input.replace(/\.(\d{1,3})Z$/, (_, ms: string) => '.' + ms.padEnd(3, '0') + 'Z');
  const parsed = new Date(input);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== exact) throw new Error('外部来源编辑时间无效。');
  return exact;
}

export function externalSelectionId(input: unknown): string {
  if (typeof input !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(input)) {
    throw new Error('外部授权来源标识无效。');
  }
  return input;
}

export function externalRecord(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('外部来源记录格式无效。');
  return input as Record<string, unknown>;
}

export function externalJsonDigest(value: Json): Promise<string> {
  return externalHash(canonicalJsonString(value));
}

export async function externalHash(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function verifyExternalBlockHashes(source: SourceEnvelope): Promise<void> {
  if (!isExternalSourceData(source)) throw new Error('原件不是外部来源快照。');
  await Promise.all(source.unit.blocks.map(async ({ id, body }) => {
    if (externalResourceId(id) !== id || body.status !== 'known' || !body.externalBody ||
        body.contentHash !== await externalJsonDigest({ text: body.text, body: body.externalBody })) {
      throw new Error('外部原件块内容与哈希不一致。');
    }
  }));
}

export async function externalSourceId(learner: LearnerId, selectionId: string, resourceId: string, selectionEpoch: string) {
  const digest = await externalHash(JSON.stringify(['capture.external.v2', learner, externalSelectionId(selectionId), selectionEpoch, externalResourceId(resourceId)]));
  return factId(digest.slice(0, 26).toUpperCase());
}

function externalText(value: unknown): string {
  if (typeof value !== 'string' || !value.isWellFormed() || value.includes('\0')) throw new Error('外部来源文本无效。');
  return value;
}

export async function externalSourceProjection(input: unknown) {
  const row = externalRecord(input);
  const rawResourceId = row.resourceId ?? row.pageId;
  const { lastEditedTime, title, blocks } = row;
  if (!Array.isArray(blocks)) throw new Error('外部来源块列表无效。');
  const externalId = externalResourceId(rawResourceId);
  const occurredAt = externalTimestamp(lastEditedTime);
  const unitTitle = externalText(title).trim() || '未命名外部笔记';
  const seen = new Set<string>();
  let ancestry: string[] = [];
  const parsed = blocks.map((entry: unknown) => {
    const block = externalRecord(entry);
    const id = externalResourceId(block.id);
    const parentId = block.parentId == null ? null : externalResourceId(block.parentId);
    if (parentId === null) ancestry = [];
    else {
      const index = ancestry.lastIndexOf(parentId);
      if (index === -1) throw new Error('外部块的父级不在当前位置。');
      ancestry.length = index + 1;
    }
    if (id === externalId || seen.has(id)) throw new Error('外部块标识重复。');
    seen.add(id);
    ancestry.push(id);
    const text = externalText(block.text);
    const body = externalRecord(block.body);
    if (!isJson(body)) throw new Error('外部块内容无效。');
    return { id, parentId, text, body: body as JsonObject };
  });
  const projected = await Promise.all(parsed.map(async ({ id, parentId, text, body }) => ({
    id, parentId, body: {
      kind: 'capture' as const, layer: 'source' as const, status: 'known' as const, text, externalBody: body,
      contentHash: await externalJsonDigest({ text, body }),
    },
  })));
  return { externalId, occurredAt, unit: { kind: 'capture' as const, title: unitTitle, blocks: projected } };
}
