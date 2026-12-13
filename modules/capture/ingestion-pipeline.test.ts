import { describe, expect, it, vi } from 'vitest';
import { factId, learnerId, type FactSnapshot, type GatherContext, type Revision, type Tick } from '@mangekyo/kernel';
import layered from './derivers/layered-extraction.ts';
import external from './derivers/external-block.ts';
import layeredSlot from './slots/layered-extraction.ts';
import externalSlot from './slots/external-block.ts';
import { mergeLayeredSource } from './views/extraction.ts';
import {
  adaptAnkiSource, adaptLocalSource, adaptPublicLinkSource, adaptVisualSource, extractionModes,
} from './views/extraction-pipeline.ts';
import { sourceEnvelope, captureSourceType } from './views/source.ts';
import { projectMaterialFromSource } from './views/material-projection.ts';
import { projectVocabDeckFromSource } from './views/vocab-deck-projection.ts';

const NOW = '2026-12-01T09:00:00.000Z';
const SHA = 'a'.repeat(64);
const PDF_ORIG = [{ blobRef: 'blob://orig/1', name: 'exam.pdf', mediaType: 'application/pdf', size: 1024, sha256: SHA }];
const id = factId('01J00000000000000000000004');
const learner = learnerId('01J00000000000000000000000');
const target = { id, rev: 1 as Revision };

function snapshot(value: FactSnapshot['value'], purpose = ['storage', 'learning']) {
  const fact: FactSnapshot = {
    ref: { learner, ...target }, type: captureSourceType, value, purpose, accessEpoch: '0' as Tick,
  };
  const ctx: GatherContext = {
    learner, snapshotTick: '0' as Tick,
    read: { fact: vi.fn().mockResolvedValue(fact), slot: vi.fn(), range: vi.fn() },
  };
  return { ctx, fact };
}

describe('capture source projections and extraction witnesses', () => {
  it('adapts local, visual, anki, and public link inputs into canonical capture.source + projections', () => {
    expect(extractionModes).toEqual(['local', 'vision_llm', 'mineru', 'anki', 'layered', 'public_link', 'external_block']);

    const local = adaptLocalSource({ kind: 'text', title: '热力学第一定律', text: 'ΔU = Q + W', recordedAt: NOW });
    const mat = projectMaterialFromSource(factId('01J00000000000000000000001'), local);
    expect(mat).toMatchObject({ title: '热力学第一定律', kind: 'text', text: 'ΔU = Q + W', extractionState: 'ready', blockCount: 1 });

    const visual = adaptVisualSource({ kind: 'pdf', title: '物理月考卷', originals: PDF_ORIG, recordedAt: NOW });
    expect(projectMaterialFromSource(factId('01J00000000000000000000002'),visual,null,'mineru')).toMatchObject({kind:'pdf',extractionMode:'mineru',extractionState:'pending',originalsCount:1,});

    const anki=adaptAnkiSource({title:'CET-6 高频词',lang:'en',entries:[{key:'k1',term:'ephemeral',meaning:'短暂的'}],recordedAt:NOW,});
    const deck = projectVocabDeckFromSource(factId('01J00000000000000000000003'), anki);
    expect(deck).toMatchObject({ title: 'CET-6 高频词', lang: 'en', entryCount: 1 });
    expect(deck.entries[0]).toMatchObject({ term: 'ephemeral', meaning: '短暂的' });

    const link = adaptPublicLinkSource({ title: '微积分讲义', url: 'https://example.edu/calc', confirmed: true, recordedAt: NOW });
    expect(link.kind).toBe('url');
    expect(link.urlReadConfirmed).toBe(true);
  });

  it('projects existing extracted material and keeps the original text if no usable blocks are available', () => {
    const local = adaptLocalSource({ kind: 'text', title: '光学笔记', text: '折射定律', recordedAt: NOW });
    const key = { sourceId: id, sourceRev: target.rev, accessEpoch: '0', mode: 'vision_llm' as const };
    const body = { kind: 'capture', layer: 'source', status: 'known', text: 'n1 sinθ1 = n2 sinθ2' } as const;
    const value = { key, blocks: [{ id: 'ocr-1', parentId: null, body }] };
    expect(projectMaterialFromSource(id, local, { kind: 'value', value })).toMatchObject({
      extractionMode: 'vision_llm', extractionState: 'ready', text: body.text,
    });
    expect(projectMaterialFromSource(id, local, { kind: 'value', value: { key, blocks: [] } })).toMatchObject({
      extractionMode: 'vision_llm', extractionState: 'ready', text: '折射定律',
    });
    expect(projectMaterialFromSource(id, local, { kind: 'unknown', reason: '未确认' })).toMatchObject({
      extractionState: 'unknown', text: '折射定律',
    });
  });

  it('checks visual receipts against the frozen request and respects learner corrections', async () => {
    const visual = adaptVisualSource({ kind: 'pdf', title: '月考', originals: PDF_ORIG, recordedAt: NOW });
    const { ctx, fact } = snapshot(visual);
    const key = { target, accessEpoch: '0', modelMethod: 'fixture-v1', redInkMeaning: '批注' };
    expect(layered.slot).toBe(layeredSlot.type);
    expect(layeredSlot.key({ sourceId: id })).toBe(id);
    await expect(layered.gather(snapshot(visual, ['storage']).ctx, key)).rejects.toThrow('识别用途');
    await expect(layered.gather(ctx, { ...key, accessEpoch: '1' })).rejects.toThrow('原件版本');
    const plan = await layered.gather(ctx, key);
    if (plan.kind !== 'input' || !('effect' in plan.data)) throw new Error('missing visual extraction plan');
    expect(ctx.read.fact).toHaveBeenLastCalledWith(id, { mode: 'pinned', rev: target.rev });
    expect(plan.data.source).toEqual({ kind: 'pdf', originals: PDF_ORIG });
    const request = plan.data.effect;
    expect(plan.effects).toEqual([request]);
    expect(request.input).toMatchObject({ version: layered.version, modelMethod: key.modelMethod, redInkMeaning: key.redInkMeaning });
    const crop_ref = { original: 0, page: 1, bbox: [0.1, 0.1, 0.3, 0.3] };
    const body = { kind: 'capture', layer: 'prompt', itemId: 'q1', status: 'known', text: '题干', crop_ref };
    const block = { id: 'prompt', parentId: null, body };
    const result = { version: layered.version, blocks: [block] };
    const receipt = { request, state: 'done' as const, result };
    const wrong = { ...receipt, request: { ...request, input: {} } };
    expect(await layered.derive({ ...plan.data, receipts: [wrong] })).toMatchObject({ kind: 'unknown' });
    const corrected = { ...block, body: { ...body, text: '本人更正', sticky: true, author: 'learner' } };
    const forged = { ...receipt, result: { ...result, blocks: [corrected] } };
    expect(await layered.derive({ ...plan.data, receipts: [forged] })).toMatchObject({ kind: 'unknown' });
    const outcome = await layered.derive({ ...plan.data, receipts: [receipt] });
    expect(outcome).toMatchObject({ kind: 'value', value: { blocks: [block] } });
    const value = { ...visual, unit: { ...visual.unit, blocks: [corrected] } };
    const merged = mergeLayeredSource({ ...fact, value }, outcome);
    expect(merged.source.unit.blocks[0]?.body).toMatchObject(corrected.body);
    expect(merged.differences).toEqual([{ blockId: block.id, candidate: body }]);
  });

  it('normalizes legacy external envelopes, rechecks purpose and binds links to their block', async () => {
    const blockId = '22222222-2222-2222-2222-222222222222';
    const externalId = '11111111-1111-1111-1111-111111111111';
    const body = {
      kind: 'capture', layer: 'source', status: 'known', text: '正文', contentHash: SHA, legacyBody: { type: 'paragraph' },
    };
    const legacy = sourceEnvelope({
      kind: 'legacy_notes', externalId, sourceSelectionId: 'sel-legacy', sourceSelectionEpoch: '1',
      sourceRoot: { kind: 'page', id: externalId }, legacyBlockRevisions: { [blockId]: 1 },
      occurredAt: NOW, recordedAt: NOW, retentionPolicy: 'retained', originals: [],
      unit: { kind: 'capture', title: '旧版外部笔记', blocks: [{ id: blockId, parentId: null, body }] },
    });
    expect(legacy.kind).toBe('external');
    expect(legacy.connectorId).toBe('legacy_notes');
    expect(legacy.externalBlockRevisions?.[blockId]).toBe(1);
    const basis = { ...target, accessEpoch: '0', blockId };
    expect(external.slot).toBe(externalSlot.type);
    const key = externalSlot.key(basis);
    await expect(external.gather(snapshot(legacy, ['storage']).ctx, key)).rejects.toThrow('抽取用途');
    const plan = await external.gather(snapshot(legacy).ctx, key);
    if (plan.kind !== 'input' || !plan.effects[0]) throw new Error('missing external block plan');
    const request = plan.effects[0];
    expect(request.input).toEqual(basis);
    expect(plan.data).toEqual({ basis, contentHash: SHA, parentId: null });
    const result = [{ target: { ...target, accessEpoch: '0' }, confidence: 0.78 }];
    const receipt = { request, state: 'done' as const, result };
    const settled = await external.derive({ ...plan.data, receipts: [receipt] });
    expect(settled).toEqual({ kind: 'value', value: { slice: plan.data, links: result } });
    const wrong = { ...receipt, request: { ...request, input: { ...basis, accessEpoch: '1' } } };
    expect(() => external.derive({ ...plan.data, receipts: [wrong] })).toThrow('块见证不匹配');
  });
});
