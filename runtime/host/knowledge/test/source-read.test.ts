import { beforeEach, expect, it, vi } from 'vitest';
import {
  factId, FactNotFoundError, FactReadDeniedError, learnerId,
  type FactId, type FactReadOptions, type FactSnapshot, type Json, type ReadTransaction, type Revision, type Tick,
} from '@mangekyo/kernel/host-api';
import { materialType } from '@mangekyo/module-activity/views/library-values';
import { sourceReference } from '@mangekyo/module-activity/views/source-values';
import { workspaceEntryType } from '@mangekyo/module-activity/views/workspace-entry-values';
import { intakeFactType } from '@mangekyo/module-capture/views/intake-document';
import { assetType, textbookPageType } from '@mangekyo/module-content/views/asset-contract';
import { relatedIntakeId, materialIntakeReference } from '../../core/reading.ts';
import { resolveSource, type SourceTrack } from '../source-read.ts';

const learner = learnerId('01KFS4AAA00000000000000000');
const tx = { learner } as ReadTransaction;
const material = factId('01KFS4AAA00000000000000001');
const intake = relatedIntakeId(material);
const note = factId('01KFS4AAA00000000000000002');
const item = factId('01KFS4AAA00000000000000003');
const snapshot = (id: FactId, type: string, value: Json, rev = 1): FactSnapshot => ({
  ref: { learner, id, rev: rev as Revision }, accessEpoch: '0' as Tick, purpose: ['storage', 'teaching'], type, value,
});
const doc = (text: string, rev: number, materialId = material) => snapshot(intake, intakeFactType, {
  title: '原件', materialId, original: { name: 'a.txt', size: 6, mediaType: 'text/plain', sha256: '0'.repeat(64) },
  extraction: {
    status: 'ok', method: 'utf8', text, characterCount: text.length, pages: null, truncated: false, warnings: [], error: null,
  },
}, rev);
const old = doc('前旧版本', 1);
const current = doc('前新', 2);
const preview = snapshot(material, materialType, { title: '预览', text: '摘要' });
const ref = materialIntakeReference(preview, old, { kind: 'text', field: 'text', start: 1, end: 4 });
const facts = new Map<FactId, FactSnapshot>();
const track = vi.fn<SourceTrack>();
const access = { recipient: 'workspace' as const, maySend: () => true, track };
const read = vi.fn(async (id: FactId, opts: FactReadOptions, purpose: string, permits: (f: FactSnapshot) => boolean) => {
  const fact = id === intake && opts.mode === 'pinned' && opts.rev === 1 ? old : facts.get(id);
  if (!fact || (opts.mode === 'pinned' && fact.ref.rev !== opts.rev)) throw new FactNotFoundError();
  if (!fact.purpose.includes(purpose) || !permits(fact)) throw new FactReadDeniedError('recipient', '撤权');
  return fact;
});
vi.mock('@mangekyo/kernel/host-api', async original => {
  const reader = (purpose: string, permits: (f: FactSnapshot) => boolean) => ({
    fact: (id: FactId, opts: FactReadOptions) => read(id, opts, purpose, permits),
  });
  return {
    ...await original<typeof import('@mangekyo/kernel/host-api')>(),
    createAuthorizedFactReader: (_tx: unknown, ...args: Parameters<typeof reader>) => reader(...args),
    snapshotFactReaders: () => reader,
  };
});
beforeEach(() => {
  track.mockClear();
  read.mockClear();
  facts.clear();
  facts.set(material, preview);
  facts.set(intake, current);
});

it('固定引文保留原件修订和区间，跟随引文先验原文，再按较短的新正文截断', async () => {
  expect(await resolveSource(tx, ref, access)).toMatchObject({ content: '旧版本', sourceRef: ref });
  expect(track.mock.calls).toEqual([[preview, 'pinned'], [old, 'pinned']]);
  track.mockClear();
  read.mockClear();
  expect(await resolveSource(tx, ref, access, 'following')).toMatchObject({
    content: '新', sourceRef: materialIntakeReference(preview, current, { kind: 'text', field: 'text', start: 1, end: 2 }),
  });
  expect(track.mock.calls).toEqual([[preview, 'following'], [current, 'following']]);
  expect(read.mock.calls.some(([id, options]) => id === intake && options.mode === 'pinned')).toBe(true);
});

it('只有缺少原件且无固定原文时才能回退到预览，撤权、错配与类型不符均不回退', async () => {
  facts.delete(intake);
  expect(await resolveSource(tx, material, access)).toMatchObject({ content: '预览\n\n摘要' });
  track.mockClear();
  expect(await resolveSource(tx, ref, access)).toBeUndefined();
  for (const fact of [doc('其他', 2, note), { ...current, type: assetType }, { ...current, purpose: ['storage'] }]) {
    facts.set(intake, fact);
    expect(await resolveSource(tx, ref, access)).toBeUndefined();
  }
  expect(track).not.toHaveBeenCalled();
});

it('直接读取原件保留自身引用，精确固定模式仍核验当前归属并固定材料见证', async () => {
  const sourceRef = sourceReference(old, { kind: 'whole' });
  expect(await resolveSource(tx, sourceRef, { ...access, exactReadModes: true })).toMatchObject({ content: '前旧版本', sourceRef });
  expect(track.mock.calls).toEqual([[old, 'pinned'], [preview, 'pinned']]);
  track.mockClear();
  read.mockClear();
  expect(await resolveSource(tx, intake, access)).toMatchObject({ content: '前新', id: intake });
  expect(read.mock.calls.map(([id, opts]) => [id, opts.mode])).toEqual([[intake, 'following'], [material, 'following']]);
  expect(track.mock.calls).toEqual([[current, 'following'], [preview, 'following']]);
});

it('拒绝伪造原件、根类型或旧锚点，非权限异常继续向上传播', async () => {
  expect(await resolveSource(tx, { ...ref, textFact: { ...ref.textFact, id: note } }, access)).toBeUndefined();
  expect(await resolveSource(tx, ref, { ...access, rootType: intakeFactType })).toBeUndefined();
  expect(await resolveSource(tx, { ...ref, anchor: { ...ref.anchor, field: 'wrong' } }, access, 'following')).toBeUndefined();
  const failure = new Error('读取失败');
  read.mockRejectedValueOnce(failure);
  await expect(resolveSource(tx, ref, access)).rejects.toBe(failure);
  expect(track).not.toHaveBeenCalled();
});

it('条目依赖按后序上报，教材总是固定，撤权、访问代次不符、循环和无依据链接均无回执', async () => {
  const page = snapshot(item, textbookPageType, {
    title: '课本', blocks: [{ id: 'a', parentId: null, body: { kind: 'text', text: '段落' } }],
  });
  const entry = (id: FactId, epoch = '0') => snapshot(note, workspaceEntryType, {
    kind: 'page', title: '笔记', body: '正文', basis: [{ id, rev: 1, epoch }], links: [item],
  });
  facts.set(item, page);
  facts.set(note, entry(item));
  expect(await resolveSource(tx, note, access)).toBeDefined();
  expect(track.mock.calls).toEqual([[page, 'pinned'], [entry(item), 'following']]);
  track.mockClear();
  expect(await resolveSource(tx, note, { ...access, maySend: f => f.ref.id !== item })).toBeUndefined();
  for (const invalid of [entry(item, '1'), entry(note), entry(material)]) {
    facts.set(note, invalid);
    expect(await resolveSource(tx, note, access)).toBeUndefined();
  }
  expect(track).not.toHaveBeenCalled();
});

it('学习者固定题目使用教学授权，只返回题面并保留固定依据，整题锚点不可替代题干', async () => {
  const question = snapshot(item, assetType, {
    kind: 'question', title: '题', promptBlockId: 'prompt',
    blocks: ['prompt', 'answer'].map(id => ({ id, parentId: null, body: { kind: 'text', text: id } })),
    basis: [{ id: material, rev: 1, epoch: '0', type: materialType }],
  });
  facts.set(item, question);
  const learnerAccess = { recipient: 'learner' as const, track };
  const sourceRef = sourceReference(question, { kind: 'question', itemId: 'question' });
  expect(await resolveSource(tx, sourceRef, learnerAccess)).toEqual({
    id: item, rev: 1, sourceRef, title: '题', content: 'prompt', kind: 'question',
  });
  expect(track.mock.calls).toEqual([[preview, 'pinned'], [question, 'pinned']]);
  track.mockClear();
  expect(await resolveSource(tx, sourceReference(question, { kind: 'whole' }), learnerAccess)).toBeUndefined();
  facts.set(material, { ...preview, purpose: ['storage'] });
  expect(await resolveSource(tx, sourceRef, learnerAccess)).toBeUndefined();
  expect(track).not.toHaveBeenCalled();
});

it('概念正文按块拼接，校验其固定依据但只跟踪根，未授权或依据类型错误时不返回正文', async () => {
  const concept = (type: string) => snapshot(item, assetType, {
    kind: 'concept', title: '代入', aliases: [], merged_into: null,
    blocks: [
      { id: 'a', parentId: null, body: { kind: 'text', text: '取值' } },
      { id: 'b', parentId: null, body: { kind: 'formula', latex: 'x=1' } },
    ],
    basis: [{ id: material, rev: 1, epoch: '0', type }],
  });
  const fact = concept(materialType);
  facts.set(item, fact);
  const sourceRef = sourceReference(fact, { kind: 'whole' });
  expect(await resolveSource(tx, sourceRef, access, 'following')).toEqual({
    id: item, rev: 1, sourceRef, title: '代入', kind: 'concept', content: '取值\n\nx=1',
  });
  expect(track.mock.calls).toEqual([[fact, 'following']]);
  track.mockClear();
  expect(await resolveSource(tx, sourceRef, { ...access, maySend: f => f.ref.id !== material })).toBeUndefined();
  facts.set(item, concept(intakeFactType));
  expect(await resolveSource(tx, sourceRef, access)).toBeUndefined();
  expect(track).not.toHaveBeenCalled();
});

it('同一个依据出现在两条路径时每次重验接收人，第二次撤权后不得上报局部见证', async () => {
  const entry = (id: FactId, ids: FactId[]) => snapshot(id, workspaceEntryType, {
    kind: 'page', title: '笔记', body: '正文', basis: ids.map(id => ({ id, rev: 1, epoch: '0' })), links: ids,
  });
  facts.set(item, entry(item, [material]));
  facts.set(note, entry(note, [material, item]));
  let checked = 0;
  const maySend = (f: FactSnapshot) => f.ref.id !== material || ++checked === 1;
  expect(await resolveSource(tx, note, { ...access, maySend })).toBeUndefined();
  expect(checked).toBe(2);
  expect(track).not.toHaveBeenCalled();
});
