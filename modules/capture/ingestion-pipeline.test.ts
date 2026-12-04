import { describe, expect, it } from 'vitest';
import { factId, learnerId, type FactSnapshot, type Revision, type Tick } from '@mangekyo/kernel';
import {
  adaptAnkiSource, adaptLocalSource, adaptPublicLinkSource, adaptVisualSource,
  extractionEffectRequest, extractionModes, extractionWorkKey, gatherExtraction, parseExtractionWorkKey,
  settleExtraction,
} from './extraction-pipeline.ts';
import { sourceEnvelope, captureSourceType } from './source.ts';
import { projectMaterialFromSource } from './views/material-projection.ts';
import { projectVocabDeckFromSource } from './views/vocab-deck-projection.ts';

const NOW = '2026-12-01T09:00:00.000Z';
const SHA = 'a'.repeat(64);
const PDF_ORIG = [{ blobRef: 'blob://orig/1', name: 'exam.pdf', mediaType: 'application/pdf', size: 1024, sha256: SHA }];

describe('Unified IngestionPipeline (capture.source + capture.extraction + projections)', () => {
  it('adapts local, visual, anki, and public link inputs into canonical capture.source + projections', () => {
    expect(extractionModes).toEqual(['local', 'vision_llm', 'mineru', 'anki', 'layered', 'public_link', 'external_block']);

    const local = adaptLocalSource({ kind: 'text', title: '热力学第一定律', text: 'ΔU = Q + W', recordedAt: NOW });
    const mat = projectMaterialFromSource(factId('01J00000000000000000000001'), local);
    expect(mat).toMatchObject({ title: '热力学第一定律', kind: 'text', text: 'ΔU = Q + W', extractionState: 'ready', blockCount: 1 });

    const visual = adaptVisualSource({ kind: 'pdf', title: '物理月考卷', originals: PDF_ORIG, recordedAt: NOW });
    expect(projectMaterialFromSource(factId('01J00000000000000000000002'), visual, null, 'mineru')).toMatchObject({
      kind: 'pdf', extractionMode: 'mineru', extractionState: 'pending', originalsCount: 1,
    });

    const anki = adaptAnkiSource({
      title: 'CET-6 高频词',
      lang: 'en',
      entries: [{ key: 'k1', term: 'ephemeral', meaning: '短暂的' }],
      recordedAt: NOW,
    });
    const deck = projectVocabDeckFromSource(factId('01J00000000000000000000003'), anki);
    expect(deck).toMatchObject({ title: 'CET-6 高频词', lang: 'en', entryCount: 1 });
    expect(deck.entries[0]).toMatchObject({ term: 'ephemeral', meaning: '短暂的' });

    const link = adaptPublicLinkSource({ title: '微积分讲义', url: 'https://example.edu/calc', confirmed: true, recordedAt: NOW });
    expect(link.kind).toBe('url');
    expect(link.urlReadConfirmed).toBe(true);
  });

  it('gathers and settles parameterized capture.extraction slot and normalizes legacy external envelopes', async () => {
    const id = factId('01J00000000000000000000004');
    const learner = learnerId('01J00000000000000000000000');
    const local = adaptLocalSource({ kind: 'text', title: '光学笔记', text: '折射定律', recordedAt: NOW });
    const snap: FactSnapshot = {
      ref: { learner, id, rev: 1 as Revision },
      type: captureSourceType,
      value: local,
      purpose: ['storage', 'learning'],
      accessEpoch: '0' as Tick,
    };
    const key = { sourceId: id, sourceRev: 1 as Revision, accessEpoch: '0', mode: 'vision_llm' as const };
    const workKey = extractionWorkKey(key);
    expect(parseExtractionWorkKey(workKey)).toEqual(key);

    const gathered = await gatherExtraction({
      learner,
      snapshotTick: '0' as Tick,
      read: { fact: async () => snap, list: async () => [] } as unknown as Parameters<typeof gatherExtraction>[0]['read'],
    }, workKey);
    expect(gathered.kind).toBe('input');
    const effect = extractionEffectRequest(key, local);
    const settled = settleExtraction(gathered.data, [{
      request: effect,
      state: 'done',
      result: { blocks: [{ id: 'ocr-1', parentId: null, body: { kind: 'capture', layer: 'source', status: 'known', text: 'n1 sinθ1 = n2 sinθ2' } }] },
    }]);
    expect(settled.kind).toBe('value');
    const projected = projectMaterialFromSource(id, local, settled);
    expect(projected).toMatchObject({ extractionMode: 'vision_llm', extractionState: 'ready', text: 'n1 sinθ1 = n2 sinθ2' });

    // Legacy non-local external row normalizes cleanly without hardcoded connector names.
    const legacy = sourceEnvelope({
      kind: 'legacy_notes',
      externalId: '11111111-1111-1111-1111-111111111111',
      sourceSelectionId: 'sel-legacy',
      sourceSelectionEpoch: '1',
      sourceRoot: { kind: 'page', id: '11111111-1111-1111-1111-111111111111' },
      legacyBlockRevisions: { '22222222-2222-2222-2222-222222222222': 1 },
      occurredAt: NOW,
      recordedAt: NOW,
      retentionPolicy: 'retained',
      originals: [],
      unit: {
        kind: 'capture',
        title: '旧版外部笔记',
        blocks: [{
          id: '22222222-2222-2222-2222-222222222222',
          parentId: null,
          body: { kind: 'capture', layer: 'source', status: 'known', text: '正文', contentHash: SHA, legacyBody: { type: 'paragraph' } },
        }],
      },
    });
    expect(legacy.kind).toBe('external');
    expect(legacy.connectorId).toBe('legacy_notes');
    expect(legacy.externalBlockRevisions?.['22222222-2222-2222-2222-222222222222']).toBe(1);
  });
});
