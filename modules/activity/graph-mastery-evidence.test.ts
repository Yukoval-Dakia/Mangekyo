import { describe, expect, it } from 'vitest';
import { learnerId, type BusWitness, type FactId, type Tick } from '@mangekyo/kernel';
import { buildGraphMasteryBatch, projectGraphMastery } from './views/graph-mastery-evidence.ts';
import type { ConceptEvidenceRow } from './views/concept-evidence.ts';

const id = (text: string) => text as FactId;
const rev = 1 as BusWitness['rev'];
const learner = learnerId('01ARZ3NDEKTSV4RRFFQ69G5FAV');

function batchInput(rows: readonly ConceptEvidenceRow[], missing?: string) {
  const isUnavailable = (error: unknown) => error instanceof Error && error.name === 'FactReadDeniedError';
  const counts = { fact: 0 };
  const read = {
    async fact(value: FactId, _options: unknown) {
      counts.fact++;
      if (value === missing) throw Object.assign(new Error('denied'), { name: 'FactReadDeniedError' });
      return { ref: { learner, id: value, rev }, type: 'x', accessEpoch: '1' as Tick, value: {}, purpose: [] };
    },
  };
  return {
    counts,
    input: {
      tx: { learner, query: async () => ({ rows: [] }) },
      links: [], read, isUnavailable,
      evidence: { attempts: rows, incompleteConceptIds: new Set<FactId>() },
    },
  };
}

describe('buildGraphMasteryBatch', () => {
  it('keeps true help levels and fail-closes only affected concepts when an anchor is unavailable', async () => {
    const attempt = (conceptId: string, helpLevel: ConceptEvidenceRow['helpLevel']) => ({
      conceptId: id(conceptId), submission: { id: id(`${conceptId}-sub`), rev, type: 'activity.posttestSubmission' },
      questionId: id(`${conceptId}-q`), questionRev: rev, occurredAt: '2026-11-20T00:00:00.000Z', recordedTick: '2' as Tick,
      outcome: 'correct' as const, exposure: helpLevel === 'unknown' ? 'unknown' as const : 'independent' as const, helpLevel, basisRefs: [],
    });
    const { input, counts } = batchInput([attempt('healthy', 'hinted'), attempt('broken', 'independent')], 'broken-q');
    const batch = await buildGraphMasteryBatch(
      input,
      { learner, purpose: 'teaching', recipientId: 'learner', asOf: '2026-11-21T00:00:00.000Z', clockWatermark: '4' as Tick },
      ['healthy', 'broken', 'empty'],
    );
    expect(batch).not.toBeNull();
    expect(batch.slice.events).toEqual([expect.objectContaining({ ref: 'healthy-sub', help_level: 'hinted' })]);
    expect(batch.anchors).toHaveLength(1);
    expect(batch.completeConceptIds).toEqual(['healthy', 'empty']);
    expect(counts.fact).toBeGreaterThan(0);
  });
});

describe('projectGraphMastery', () => {
  it('projects from injected evidence without rescanning concept attempts', async () => {
    const rescan = new Error('concept attempt evidence was rescanned');
    const outcome = await projectGraphMastery({
      tx: { learner, query: async () => { throw rescan; } },
      links: [], read: { async fact() { throw rescan; } }, isUnavailable: () => false,
      evidence: { attempts: [], incompleteConceptIds: new Set<FactId>() },
      scope: { learner, purpose: 'teaching', recipientId: learner, asOf: '2026-11-21T00:00:00.000Z', clockWatermark: '4' as Tick },
      concepts: [],
    }, {
      methodVersion: 'cognition@6.1',
      async evaluate() { throw rescan; },
      reopen: async refs => refs,
    });
    expect(outcome.view).toEqual({ asOf: '2026-11-21T00:00:00.000Z', concepts: [] });
    expect(outcome.mastery.size).toBe(0);
  });
});
