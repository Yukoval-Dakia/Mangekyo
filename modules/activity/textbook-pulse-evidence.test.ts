import { describe, expect, it } from 'vitest';
import { factId, learnerId, type FactId, type FactSnapshot, type Revision, type Tick } from '@mangekyo/kernel';
import { projectElasticTextbook, type ElasticMasteryConceptInput } from '../content/textbook-elastic.ts';
import { projectTextbookPulse } from './textbook-pulse-evidence.ts';

describe('MAN-55 projectTextbookPulse elastic field passthrough', () => {
  it('preserves envPolicy, crossingAt, retrievability (including 0), and canonicalOrigin for 48h auto-rethickening', async () => {
    const learner = learnerId('01ARZ3NDEKTSV4RRFFQ69G5FAV');
    const pageId = factId('01ARZ3NDEKTSV4RRFFQ69G5F01');
    const edgeId = factId('01ARZ3NDEKTSV4RRFFQ69G5F02');
    const c1 = factId('01ARZ3NDEKTSV4RRFFQ69G5F03');
    const c2 = factId('01ARZ3NDEKTSV4RRFFQ69G5F04');

    const pageFact: FactSnapshot = {
      ref: { learner, id: pageId, rev: 1 as Revision },
      type: 'content.textbookPage',
      accessEpoch: '1' as Tick,
      purpose: ['storage', 'teaching'],
      value: {
        title: '动量守恒',
        blocks: [
          { id: 'b1', parentId: null, body: { kind: 'text', text: '动量守恒推导步骤' } },
          { id: 'b2', parentId: null, body: { kind: 'text', text: '完全非弹性碰撞动能损失' } },
        ],
      },
    };
    const conceptFact = (id: FactId, title: string): FactSnapshot => ({
      ref: { learner, id, rev: 1 as Revision },
      type: 'content.asset',
      accessEpoch: '1' as Tick,
      purpose: ['storage', 'teaching'],
      value: { kind: 'concept', title, blocks: [], aliases: [] },
    });
    const edgeFact = (blockId: string, toConcept: FactId, id: FactId): FactSnapshot => ({
      ref: { learner, id, rev: 1 as Revision },
      type: 'content.knowledgeEdge',
      accessEpoch: '1' as Tick,
      purpose: ['storage', 'teaching'],
      value: {
        kind: 'explains',
        scope: 'workspace',
        from: { kind: 'chapter', blockId, sourceUse: { id: pageId, rev: 1, accessEpoch: '1' } },
        to: { kind: 'concept', sourceUse: { id: toConcept, rev: 1, accessEpoch: '1' } },
        sourceUses: [{ id: pageId, rev: 1, accessEpoch: '1' }, { id: toConcept, rev: 1, accessEpoch: '1' }],
      },
    });
    const edge2Id = factId('01ARZ3NDEKTSV4RRFFQ69G5F05');
    const facts = new Map<FactId, FactSnapshot>([
      [pageId, pageFact],
      [c1, conceptFact(c1, '动量守恒')],
      [c2, conceptFact(c2, '动能损失')],
      [edgeId, edgeFact('b1', c1, edgeId)],
      [edge2Id, edgeFact('b2', c2, edge2Id)],
    ]);

    const tx = {
      learner,
      async query(sql: string) {
        if (sql.includes('learner_clock')) return { rows: [{ clock: '5' }] };
        if (sql.includes('FROM facts') && sql.includes('ORDER BY id')) {
          return { rows: [{ id: edgeId }, { id: edge2Id }] };
        }
        if (sql.includes('FROM fact_revs')) {
          return {
            rows: [
              { id: edgeId, value: facts.get(edgeId)!.value },
              { id: edge2Id, value: facts.get(edge2Id)!.value },
            ],
          };
        }
        return { rows: [] };
      },
    };
    const read = {
      async fact(id: FactId) {
        const found = facts.get(id);
        if (!found) throw new Error(`missing fact ${id}`);
        return found;
      },
    };
    const envPolicy = {
      knowledge_form: 'canonical_principle',
      local_scale: 'rethickening' as const,
      uncertainty_tier: 'narrow' as const,
      recommended_action: 'review',
    };
    const crossingAt = new Date(Date.now() + 12 * 3_600_000).toISOString();

    const pulseOut = await projectTextbookPulse({
      tx: tx as unknown as Parameters<typeof projectTextbookPulse>[0]['tx'],
      page: {
        id: pageId,
        rev: 1,
        accessEpoch: '1',
        purpose: ['storage', 'teaching'],
        blocks: [{ id: 'b1' }, { id: 'b2' }],
      },
      access: {
        learner,
        purpose: 'teaching',
        recipient: learner,
        read,
        isUnavailable: () => false,
      } as unknown as Parameters<typeof projectTextbookPulse>[0]['access'],
      read: read as unknown as Parameters<typeof projectTextbookPulse>[0]['read'],
      reopen: async (_scope, refs) => refs,
      resolveLegacyQuestion: async () => false,
      slot: (async () => ({ kind: 'missing' as const })) as unknown as Parameters<typeof projectTextbookPulse>[0]['slot'],
      evidence: {} as Parameters<typeof projectTextbookPulse>[0]['evidence'],
      backtrace: async () => null,
      derive: async () => null,
      limit: 50,
      project: async request => ({
        asOf: request.asOf,
        blocks: [
          {
            page: { id: pageId, rev: 1 as Revision, accessEpoch: '1' as Tick },
            blockId: 'b1',
            concepts: [
              {
                conceptId: c1,
                state: 'steady',
                envPolicy: envPolicy as never,
                crossingAt,
                retrievability: 0.62,
                canonicalOrigin: 'canonical_root',
              },
            ],
          },
          {
            page: { id: pageId, rev: 1 as Revision, accessEpoch: '1' as Tick },
            blockId: 'b2',
            concepts: [
              {
                conceptId: c2,
                state: 'decaying',
                crossingAt,
                retrievability: 0,
                canonicalOrigin: 'derived_on_fly',
              },
            ],
          },
        ],
      }),
    });

    const pulse = (pulseOut as {
      masteryPulse: { blocks: readonly { blockId: string; concepts: readonly ElasticMasteryConceptInput[] }[] };
    }).masteryPulse;
    expect(pulse.blocks).toHaveLength(2);
    expect(pulse.blocks[0]?.concepts[0]).toMatchObject({
      conceptId: c1,
      state: 'steady',
      envPolicy,
      crossingAt,
      retrievability: 0.62,
      canonicalOrigin: 'canonical_root',
    });
    expect(pulse.blocks[1]?.concepts[0]).toMatchObject({
      conceptId: c2,
      state: 'decaying',
      crossingAt,
      retrievability: 0,
      canonicalOrigin: 'derived_on_fly',
    });

    const masteryByBlock = Object.fromEntries(pulse.blocks.map(b => [b.blockId, b.concepts]));
    const elastic = projectElasticTextbook({
      page: {
        title: '动量守恒',
        blocks: [
          { id: 'b1', parentId: null, body: { kind: 'text', text: '动量守恒推导步骤' } },
          { id: 'b2', parentId: null, body: { kind: 'text', text: '完全非弹性碰撞动能损失' } },
        ],
      },
      asOf: new Date().toISOString(),
      masteryByBlock,
    });
    expect(elastic.rethickenedBlockIds).toEqual(['b1', 'b2']);
    expect(elastic.blocks.find(b => b.blockId === 'b1')?.derivationOrigin).toBe('canonical_root');
    expect(elastic.blocks.find(b => b.blockId === 'b2')?.derivationOrigin).toBe('derived_on_fly');
  });
});
