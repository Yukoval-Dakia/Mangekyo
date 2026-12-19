import { describe, expect, it } from 'vitest';
import {
  learnerId, type BusWitness, type FactId, type FactSnapshot, type Revision, type Tick,
} from '@mangekyo/kernel';
import { projectGraphConceptMastery } from '@mangekyo/module-learner/views/graph-mastery';
import { conceptForecastSignals, visibleConceptEvidence, type ConceptEvidenceRow } from './views/concept-evidence.ts';
import { createPythonDeriverHost } from '../../executors/python-deriver/host.ts';
import { defaultRetentionMethod, type CognitionOutput } from '@mangekyo/module-learner/views/retention';
import { buildGraphMasteryBatch, projectGraphMastery } from './views/graph-mastery-evidence.ts';

const id = (text: string) => text as FactId;
const rev = 1 as BusWitness['rev'];
const learner = learnerId('01ARZ3NDEKTSV4RRFFQ69G5FAV');

function batchInput(rows: readonly ConceptEvidenceRow[], missing?: string, guess?: string) {
  const isUnavailable = (error: unknown) => error instanceof Error && error.name === 'FactReadDeniedError';
  const counts = { fact: 0 };
  const read = {
    async fact(value: FactId, _options: unknown) {
      counts.fact++;
      if (value === missing) throw Object.assign(new Error('denied'), { name: 'FactReadDeniedError' });
      const base = { ref: { learner, id: value, rev }, accessEpoch: '1' as Tick, purpose: [] };
      if (guess && value === 'guess') return {
        ...base, type: 'learner.cognitiveRebuttal',
        value: { kind: 'lucky_guess', conceptId: guess, declaredAt: rows.at(-1)!.occurredAt },
      };
      const type = rows.find(r => r.submission.id === value)?.submission.type ?? 'content.asset';
      return { ...base, type, value: {} };
    },
  };
  return {
    counts,
    input: {
      tx: { learner, query: async <Row>() => ({ rows: (guess ? [{ id: id('guess') }] : []) as Row[] }) },
      links: [], read, isUnavailable,
      evidence: { attempts: rows, incompleteConceptIds: new Set<FactId>() },
    },
  };
}

describe('buildGraphMasteryBatch', () => {
  const at = (i: number) => new Date(Date.UTC(2026, 0, i * 2 + 1)).toISOString();
  const series = (concepts: FactId[], n: number) => Array.from({ length: n }, (_, i) =>
    concepts.map((conceptId): ConceptEvidenceRow => ({
      conceptId, questionId: id('q' + i), questionRev: rev, promptKey: 'stem-' + i, itemId: 'slot',
      submission: { id: id('s' + i), rev, type: 'activity.workbookAttempt' },
      occurredAt: at(i), recordedTick: String(i + 1) as Tick, outcome: 'correct',
      exposure: 'independent', helpLevel: 'independent', basisRefs: [],
    }))).flat();
  const scope = (asOf: string) => ({
    learner, purpose: 'teaching', recipientId: 'learner', asOf, clockWatermark: '100' as Tick,
  });

  it('uses earlier visible stems and sources, without projecting private prompt keys', async () => {
    const rows = series([id('a')], 4);
    const attempts = [
      rows[0]!, { ...rows[1]!, questionId: rows[0]!.questionId }, { ...rows[2]!, promptKey: 'stem-0' },
      rows[3]!, { ...rows[3]!, conceptId: id('b') },
    ];
    const { input } = batchInput(attempts.reverse());
    const { slice } = await buildGraphMasteryBatch(input, scope(at(3)), ['a', 'b']);
    expect(slice.events.map(e => e.item_novelty)).toEqual(['isomorphic', 'same', 'same', 'transfer']);
    expect(JSON.stringify(slice)).not.toContain('stem-0');
  });

  it('limits a hidden predecessor to its own concept and never sends its identity', async () => {
    const [prior, retry, other] = series([id('a')], 3);
    const rows = [prior!, { ...retry!, promptKey: prior!.promptKey! }, { ...other!, conceptId: id('b') }];
    const held = new Set([prior!.submission.id]);
    for (const selected of [undefined, rows.slice(1)]) {
      const visible = visibleConceptEvidence(rows, held, undefined, selected);
      const batch = await buildGraphMasteryBatch(batchInput(visible).input, scope(at(2)), ['a', 'b']);
      expect(batch.slice.events.map(e => e.item_novelty)).toEqual(['same', 'isomorphic']);
      for (const key of [prior!.submission.id, prior!.questionId, prior!.promptKey!]) {
        expect(JSON.stringify(batch)).not.toContain(key);
      }
    }
  });

  it('preserves a hidden predecessor across equal timestamps and clock rollback', () => {
    const [prior, retry] = series([id('a')], 2);
    for (const occurredAt of [at(0), at(-1)]) {
      const rows = [prior!, { ...retry!, occurredAt }];
      const visible = visibleConceptEvidence(rows, new Set([prior!.submission.id]));
      expect(visible).toEqual([{ ...rows[1], uncertainNovelty: true }]);
    }
  });

  it('passes spaced recall through the Python worker and the real graph classifier', async () => {
    const python = createPythonDeriverHost();
    const project = async (attempts: ConceptEvidenceRow[], guess?: string) => {
      const concepts = [...new Set(attempts.map(a => a.conceptId))];
      const { input } = batchInput(attempts, undefined, guess);
      const request = { ...input, scope: scope(attempts.at(-1)!.occurredAt), concepts };
      const { mastery } = await projectGraphMastery(request, {
        methodVersion: defaultRetentionMethod, reopen: async refs => refs,
        evaluate: async slice => {
          const result = await python.derive('learner/cognition@6.1', slice);
          if (result.kind !== 'ok' || result.outcome.kind !== 'value') throw new Error(JSON.stringify(result));
          return result.outcome.value as CognitionOutput;
        },
      });
      return [...mastery.values()];
    };
    try {
      const single = [id('a')];
      for (const rows of [series(single, 4), series([...single, id('b'), id('c')], 12)]) {
        const nodes = await project(rows);
        expect(nodes).toHaveLength(new Set(rows.map(r => r.conceptId)).size);
        for (const node of nodes) {
          expect(node.status).toBe('steady');
          const [lo, hi] = node.masteryInterval!;
          expect(hi - lo).toBeLessThanOrEqual(0.50);
          expect(node.masteryProbability).toBeGreaterThanOrEqual(lo);
          expect(node.masteryProbability).toBeLessThanOrEqual(hi);
        }
      }
      const rows = series(single, 12);
      expect((await project(rows.slice(0, 1)))[0]?.status).toBe('fragile');
      expect((await project(rows.map(r => ({ ...r, occurredAt: at(0) }))))[0]?.status).toBe('fragile');
      const burst = rows.slice(0, 5).map((row, i) => i === 0 ? row : {
        ...row, occurredAt: new Date(Date.parse(at(1)) + i * 600_000).toISOString(),
      });
      expect((await project(burst))[0]?.status).toBe('fragile');
      for (const repeat of [{ questionId: id('q0') }, { promptKey: 'stem-0' }]) {
        expect((await project(rows.map(r => ({ ...r, ...repeat }))))[0]?.status).toBe('fragile');
      }
      for (const period of [2, 3]) {
        const alternating = rows.slice(0, 5).map((row, i) => ({ ...row, questionId: id('q' + i % period) }));
        expect.soft((await project(alternating))[0]?.status).toBe('fragile');
      }
      const recycled = [...rows.slice(0, -1), { ...rows.at(-1)!, promptKey: 'stem-0' }];
      expect.soft((await project(recycled))[0]?.status).toBe('fragile');
      const drills = rows.slice(0, 5).map((r, i) => ({
        ...r, promptKey: 'stem-0', occurredAt: new Date(Date.parse(at(0)) + i * 60_000).toISOString(),
      }));
      for (const hours of [25, 48]) {
        const occurredAt = new Date(Date.parse(at(0)) + hours * 3_600_000).toISOString();
        const afterDrills = await project([...drills, { ...rows[5]!, occurredAt }]);
        expect(afterDrills[0]?.status).toBe('fading');
      }
      const reversed = rows.map((r, i) => ({ ...r, recordedTick: String(rows.length - i) as Tick }));
      expect.soft((await project(reversed))[0]?.status).toBe('fragile');
      const rollback = [{ ...rows[0]!, recordedTick: '99' as Tick, outcome: 'incorrect' as const }, ...rows.slice(1)];
      expect.soft((await project(rollback))[0]?.status).toBe('fragile');
      for (const confidence of [0, 0.35]) {
        const guessed = [...rows.slice(0, -1), { ...rows.at(-1)!, confidence }];
        const batch = await buildGraphMasteryBatch(batchInput(guessed).input, scope(at(11)), single);
        expect(batch.slice.events.at(-1)?.confidence).toBe(confidence);
        expect((await project(guessed))[0]?.status).toBe('fragile');
      }
      const rebutted = await project(series([id('a'), id('b')], 20), 'a');
      expect(rebutted.map(node => node.status)).toEqual(['fragile', 'steady']);
      const mistakes = rows.map((r, i) => i % 2 ? r : { ...r, outcome: 'incorrect' as const });
      expect((await project(mistakes))[0]?.status).toBe('fragile');
      const pairs = series(single, 68).map((r, i) => i >= 60 || i % 4 >= 2 ? r : {
        ...r, outcome: 'incorrect' as const,
      });
      for (const n of [60, 62]) expect((await project(pairs.slice(0, n)))[0]?.status).toBe('fragile');
      expect((await project(pairs))[0]?.status).toBe('steady');
      const helped = rows.map(r => ({ ...r, exposure: 'exposed' as const, helpLevel: 'solution_seen' as const }));
      expect((await project(helped))[0]?.status).toBe('unknown');
    } finally { await python.close(); }
  });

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
      kind: 'probabilistic', probability: 0.77, interval: [0.5, 0.8], uncertainty: 0.1,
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
  expect(allowed.concepts[0]).toMatchObject({ status: 'weak', retrievability: 0.77, stabilityDays: 7.5 });
});
