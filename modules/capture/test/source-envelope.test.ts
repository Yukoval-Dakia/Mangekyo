import { expect, it } from 'vitest';
import { isExternalSourceData, sourceEnvelope } from '../views/source.ts';
import confirmSource from '../commands/confirm-source.ts';
import ingest from '../commands/source.ts';

const id = '01J00000000000000000000001';
const now = '2026-12-01T09:00:00.000Z';
const hash = 'a'.repeat(64);
const original = { name: 'voice', blobRef: 'blob:1', size: 1, mediaType: 'audio/webm', sha256: hash };
const body = { kind: 'capture', layer: 'source', status: 'known', text: '转写' };
const block = { id: 'b', parentId: null, body };
const unit = { kind: 'capture', title: '材料', blocks: [block] };
const base = { unit, retentionPolicy: 'retained', originals: [], occurredAt: null, recordedAt: null };
const external = {
  ...base, kind: 'legacy', externalId: 'ref', sourceSelectionId: 'sel', occurredAt: now, recordedAt: now,
  unit: { ...unit, blocks: [{ ...block, body: { ...body, contentHash: hash, legacyBody: {} } }] },
  sourceSelectionEpoch: '0', sourceRoot: { kind: 'page', id }, legacyBlockRevisions: { b: 1 },
};

it('旧来源须有外部标识，选源代次和根成对保留，两项时间均不可缺', () => {
  expect(isExternalSourceData({ kind: 'legacy' })).toBe(true);
  expect(() => sourceEnvelope({ ...base, kind: 'legacy' })).toThrow('原件类型或留存策略无效。');
  expect(sourceEnvelope(external)).toMatchObject({
    kind: 'external', connectorId: 'legacy', sourceSelectionEpoch: '0', sourceRoot: external.sourceRoot,
    externalBlockRevisions: { b: 1 },
  });
  for (const key of ['sourceSelectionEpoch', 'sourceRoot']) {
    expect(() => sourceEnvelope({ ...external, [key]: undefined })).toThrow('原件选源见证无效。');
  }
  for (const key of ['occurredAt', 'recordedAt']) {
    expect(() => sourceEnvelope({ ...external, [key]: null })).toThrow('原件时间无效。');
  }
  for (const revisions of [{ b: 0 }, { b: 1.5 }, { a: 1 }, { b: 1, c: 2 }]) {
    expect(() => sourceEnvelope({ ...external, externalBlockRevisions: revisions })).toThrow('外部块版本见证无效。');
  }
});

it('保留本地来源分类，带外部标识时仍触发外部守卫，禁止携入外部见证或同意标记', () => {
  const local = { ...base, kind: 'text', connectorId: 'legacy' };
  expect(isExternalSourceData(local)).toBe(true);
  expect(sourceEnvelope({ ...local, retainAudio: true, transcriptConfirmed: true, urlReadConfirmed: true })).toStrictEqual(local);
  const withRoot = { ...local, sourceSelectionEpoch: '0', sourceRoot: external.sourceRoot };
  expect(() => sourceEnvelope(withRoot)).toThrow('原件选源见证无效。');
});

it('转写确认、保留录音、读取链接与允许学习分别核验', () => {
  const voice = { ...base, kind: 'voice', transcriptConfirmed: true };
  const link = { ...base, kind: 'url', url: 'https://example.org/' };
  expect(confirmSource.schema.parse({ id, envelope: voice }).data).toStrictEqual(voice);
  expect(() => sourceEnvelope({ ...voice, transcriptConfirmed: false, retainAudio: true })).toThrow('请先确认口述转写。');
  expect(() => sourceEnvelope({ ...voice, originals: [original], retainAudio: 1 })).toThrow('保存录音须单独同意。');
  expect(() => sourceEnvelope({ ...link, urlReadConfirmed: 'true' })).toThrow('读取链接须单独同意。');
  const envelope = { ...link, urlReadConfirmed: true };
  expect(() => confirmSource.schema.parse({ id, envelope })).toThrow('仅保存的链接不能抓取正文。');
  expect(confirmSource.schema.parse({ id, envelope, purpose: ['storage', 'learning'] }).data).toStrictEqual(envelope);
});

it('本人修订要求作者与标记配对，初次交入不得自报手改', () => {
  const local = (fields: object) => ({
    ...base, kind: 'text', unit: { ...unit, blocks: [{ ...block, body: { ...body, ...fields } }] },
  });
  for (const fields of [{ sticky: true }, { author: 'learner' }, { sticky: false, author: 'learner' }]) {
    expect(() => sourceEnvelope(local(fields))).toThrow('内容块状态或作者无效。');
  }
  const envelope = local({ sticky: true, author: 'learner' });
  expect(sourceEnvelope(envelope)).toStrictEqual(envelope);
  expect(() => ingest.schema.parse({ id, envelope })).toThrow('创建原件不能声明已澄清或手改。');
});
