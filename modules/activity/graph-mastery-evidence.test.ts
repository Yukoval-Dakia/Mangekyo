import { describe, expect, it } from 'vitest';
import {
  learnerId, type BusWitness, type FactId, type FactSnapshot, type Revision, type Tick,
} from '@mangekyo/kernel';
import { projectGraphConceptMastery } from '@mangekyo/module-learner/views/graph-mastery';
import { conceptForecastSignals, type ConceptEvidenceRow } from './views/concept-evidence.ts';
import { buildGraphMasteryBatch } from './views/graph-mastery-evidence.ts';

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
      conceptId: id(conceptId),
      submission: { id: id(`${conceptId}-sub`), rev, type: 'activity.posttestSubmission' },
      questionId: id(`${conceptId}-q`),
      questionRev: rev,
      occurredAt: '2026-11-20T00:00:00.000Z',
      recordedTick: '2' as Tick,
      outcome: 'correct' as const,
      exposure: helpLevel === 'unknown' ? ('unknown' as const) : ('independent' as const),
      helpLevel,
      basisRefs: [],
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

it('conceptForecastSignals passes basisWitnesses through reopen authorization', async () => {
  const conceptId = id('c-forecast');
  const paperId = id('paper-forecast');
  const paperFact = {
    type: 'activity.workbookPaper', accessEpoch: '1' as Tick, purpose: ['teaching'],
    ref: { learner, id: paperId, rev: rev as Revision },
    value: {
      title: 'paper', materialId: null, savedAt: '2026-11-20T00:00:00.000Z',
      questions: [{ id: 'q1', kind: 'exact', prompt: '1+1', answers: ['2'], selfCheck: false }],
    },
  } as unknown as FactSnapshot;
  const forecast = {
    method: { id: 'cognition', version: '6.1' },
    estimate: {
      kind: 'probabilistic', probability: 0.66, interval: [0.5, 0.8], uncertainty: 0.1,
      effectiveEvidence: 1, stabilityDays: 7.5,
      bucket: { kcId: conceptId, representation: 'unscoped', context: 'unscoped', method: 'unscoped' },
      basis: null,
    },
    input: {
      target: { activity: 'frozen-workbook-item', paper: { id: paperId, rev: rev as Revision },
        itemId: 'q1', condition: 'same-item', gradingVersion: '1' },
      window: { requestedAt: '2026-11-20T00:00:00.000Z', through: '2026-11-22T00:00:00.000Z' },
      observedThrough: '10' as Tick, observations: [],
    },
  } as never;
  const signals = conceptForecastSignals([{
    view: { kind: 'forecast', effectiveTick: '10' as Tick }, forecast,
    facts: [{ fact: paperFact, input: { mode: 'following' } }],
  }], [], [conceptId]);
  expect(signals).toHaveLength(1);
  expect(signals[0]).toMatchObject({
    basisWitnesses: [{ ...paperFact.ref, type: 'activity.workbookPaper', accessEpoch: '1', mode: 'following' }],
    stabilityDays: 7.5,
  });
  const submission = {
    ...paperFact.ref, id: id('attempt-forecast'), type: 'activity.workbookAttempt', mode: 'following' as const,
  };
  const question = { ...paperFact.ref, id: id('question-forecast'), type: 'content.asset', mode: 'pinned' as const };
  const scope = {
    learner, purpose: 'teaching', recipientId: 'learner',
    asOf: '2026-11-21T00:00:00.000Z', clockWatermark: '10' as Tick,
  };
  const batch = {
    completeConceptIds: [conceptId],
    anchors: [{
      submission: { ...submission, accessEpoch: '1' as Tick },
      question: { ...question, accessEpoch: '1' as Tick },
      itemId: 'q1', href: '/q1', recordedAt: '10' as Tick, basis: [],
    }],
    slice: {
      clock_watermark: '10', as_of_at: scope.asOf,
      events: [{
        ref: submission.id, rev: 1, occurred_at: '2026-11-20T00:00:00.000Z', concept_ids: [conceptId],
        item_novelty: 'transfer', help_level: 'independent', outcome: 'correct', claim_ids: [],
      }],
      omissions: [], constraints: { budget_min: null, locks: [], deadlines: [] }, candidate_pool: [],
    },
  };
  let reopenedPaper = false;
  const denied = await projectGraphConceptMastery(
    { ...scope, concepts: [{ conceptId }], fallback: { forecasts: signals } },
    batch as never,
    {
      methodVersion: 'cognition@6.1',
      evaluate: async () => ({ kind: 'failed', reason: 'timeout' }),
      reopen: async refs => {
        if (refs.some(ref => ref.id === paperId)) reopenedPaper = true;
        return refs.filter(ref => ref.id !== paperId);
      },
    },
  );
  expect(reopenedPaper).toBe(true);
  expect(denied.concepts[0]?.retrievability).toBeNull();
  const allowed = await projectGraphConceptMastery(
    { ...scope, concepts: [{ conceptId }], fallback: { forecasts: signals } },
    batch as never,
    {
      methodVersion: 'cognition@6.1',
      evaluate: async () => ({ kind: 'failed', reason: 'timeout' }),
      reopen: async refs => refs,
    },
  );
  expect(allowed.concepts[0]).toMatchObject({ retrievability: 0.66, stabilityDays: 7.5 });
});
