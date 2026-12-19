import { factId, type FactId, type FactSnapshot } from '@mangekyo/kernel';
import { AssetBasisError, assetType, checkTextbookBasis, parseAsset, type AssetReadContext } from './asset-contract.ts';
import { choice, compact, fields, findFact, list, opt, pageId, record, text } from './parse.ts';

export const knowledgeNameType = 'content.knowledgeName';
export const knowledgeEntityKinds = ['concept', 'method', 'archetype'] as const;
export type KnowledgeEntityKind = (typeof knowledgeEntityKinds)[number];
export const kliProfiles = ['memory_discrimination', 'procedural_fluency', 'principle_intuition', 'open_construction'] as const;
export type KliProfile = (typeof kliProfiles)[number];

export const parseKliProfile = (value: unknown): KliProfile => choice(value, kliProfiles, '知识点 KLI 形态');
export const knowledgeEntityKind = (value: unknown): KnowledgeEntityKind => choice(value, knowledgeEntityKinds, '规范实体类别');
export const normalizeKnowledgeName = (name: string) => name.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu, ' ');

// 与持久化名称索引分离，保留算符、小数点和其他可能改变含义的标点。
export const conceptNameKey = (name: string) =>
  normalizeKnowledgeName(name).replace(/[\s·•,、:;「」【】]+/gu, '') || normalizeKnowledgeName(name);

export function knowledgeName(value: unknown) {
  const name = text(value, '实体名称').trim();
  if (!normalizeKnowledgeName(name) || name.length > 240) throw new Error('实体名称无效。');
  return name;
}

export function parseKnowledgeEntity(input: unknown) {
  const value = record(input);
  fields(value, 'kind', 'canonicalName', 'aliases', 'embedding', 'merged_into', 'mergedInto', 'kliProfile');
  if (value.merged_into !== undefined && value.mergedInto !== undefined && value.merged_into !== value.mergedInto) {
    throw new Error('规范实体的合并目标不一致。');
  }
  const redirect = value.merged_into !== undefined ? value.merged_into : value.mergedInto;
  const canonicalName = knowledgeName(value.canonicalName);
  const aliases = list(value.aliases).map(knowledgeName);
  if (aliases.length > 32 || new Set([canonicalName, ...aliases].map(normalizeKnowledgeName)).size !== aliases.length + 1) {
    throw new Error('别名重复或过多。');
  }
  const embedding = opt(value.embedding, raw => {
    const data = record(raw);
    fields(data, 'model', 'vector');
    const vector = list(data.vector).map(c => {
      if (typeof c !== 'number' || !Number.isFinite(c)) throw new Error('语义向量无效。');
      return c;
    });
    if (!vector.length || vector.length > 4096 || vector.every(c => c === 0)) throw new Error('语义向量维度或数值无效。');
    return { model: text(data.model, '语义模型版本'), vector };
  });
  return {
    kind: knowledgeEntityKind(value.kind), canonicalName, aliases,
    ...compact({ embedding, kliProfile: opt(value.kliProfile, parseKliProfile) }),
    merged_into: redirect == null ? null : pageId(redirect),
  };
}

export function parseKnowledgeName(input: unknown) {
  const value = record(input);
  fields(value, 'kind', 'normalized', 'entityId');
  return { kind: knowledgeEntityKind(value.kind), normalized: normalizeKnowledgeName(knowledgeName(value.normalized)), entityId: pageId(value.entityId) };
}

// Stable fact keys let the kernel's atomic creation constraint serialize alias claims.
export async function contentStableId(namespace: string, ...parts: string[]): Promise<FactId> {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([namespace, ...parts]))));
  let value = 0n;
  for (const byte of hash.subarray(0, 16)) value = (value << 8n) | BigInt(byte);
  const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  let encoded = '';
  while (encoded.length < 26) {
    encoded = alphabet.charAt(Number(value & 31n)) + encoded;
    value >>= 5n;
  }
  return factId(encoded);
}

export const knowledgeNameId = (kind: KnowledgeEntityKind, name: string) =>
  contentStableId(knowledgeNameType, kind, normalizeKnowledgeName(name));

export async function openKnowledgeEntity(read: AssetReadContext['read'], id: FactId, pinned?: FactSnapshot['ref']['rev']) {
  const redirects: FactSnapshot['ref'][] = [];
  let snapshot = await read.fact(id, pinned === undefined ? { mode: 'following' } : { mode: 'pinned', rev: pinned });
  let kind: KnowledgeEntityKind | undefined;
  const visited = new Set<FactId>();
  for (;;) {
    if (snapshot.type !== assetType) throw new AssetBasisError('规范实体类型不符。');
    const asset = parseAsset(snapshot.value);
    if (asset.kind !== 'concept' && asset.kind !== 'method' && asset.kind !== 'archetype') throw new AssetBasisError('规范实体类型不符。');
    await checkTextbookBasis(read, asset.basis ?? []);
    const { kind: entityKind, title, aliases, embedding, merged_into, kliProfile } = asset;
    const entity = { kind: entityKind, canonicalName: title, aliases, ...compact({ embedding, kliProfile }), merged_into };
    if (kind !== undefined && entity.kind !== kind) throw new AssetBasisError('规范实体重定向类型不符。');
    if (pinned !== undefined || entity.merged_into === null) return { snapshot, entity, redirects };
    if (visited.has(snapshot.ref.id)) throw new AssetBasisError('规范实体重定向成环。');
    visited.add(snapshot.ref.id);
    kind = entity.kind;
    redirects.push(snapshot.ref);
    snapshot = await read.fact(entity.merged_into, { mode: 'following' });
  }
}

export type ConceptNameMatches = { readonly conceptMatches?: ReadonlyMap<string, FactId> };

export async function openKnowledgeName(
  read: AssetReadContext['read'] & ConceptNameMatches, kind: KnowledgeEntityKind, name: string,
) {
  const match = kind === 'concept' && read.conceptMatches?.get(conceptNameKey(name));
  if (match) return openKnowledgeEntity(read, match);
  const fact = await findFact(read, await knowledgeNameId(kind, name));
  if (!fact) return undefined;
  if (fact.type !== knowledgeNameType) throw new Error('规范名称索引类型不符。');
  const binding = parseKnowledgeName(fact.value);
  if (binding.kind !== kind || binding.normalized !== normalizeKnowledgeName(name)) throw new Error('规范名称索引与请求不符。');
  return openKnowledgeEntity(read, binding.entityId);
}
