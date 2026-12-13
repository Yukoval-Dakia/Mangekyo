import { describe, expect, it } from 'vitest';
import { learnerId, type BusWitness, type FactId, type Tick } from '@mangekyo/kernel';
import { projectBatchConceptMastery } from '@mangekyo/module-learner/views/knowledge-mastery';
import { buildGraphMasteryBatch, mapGraphConceptMastery, projectGraphMastery } from './views/graph-mastery-evidence.ts';
import { conceptForecastSignals, type ConceptEvidenceRow } from './views/concept-evidence.ts';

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
  it.each([true, false])('MAN-330 图谱回退仅从覆盖最新独立作答的预测读取标记 %s', cramming_risk => {
    const asOf = '2026-11-21T00:00:00.000Z';
    const conceptId = id('recent');
    const forecasts = conceptForecastSignals([{
      view: { kind: 'forecast', effectiveTick: '5' as Tick }, facts: [],
      forecast: {
        method: { id: 'cognition', version: '6.1' },
        input: {
          target: {
            activity: 'frozen-workbook-item', paper: { id: id('paper'), rev }, itemId: 'q', condition: 'same-item', gradingVersion: 'v1',
          },
          window: { requestedAt: asOf, through: asOf }, observedThrough: '4' as Tick, observations: [],
        },
        estimate: {
          kind: 'probabilistic', probability: 0.8, interval: [0.6, 0.9], uncertainty: 0.1, effectiveEvidence: 3, basis: null,
          bucket: { kcId: conceptId, representation: 'symbolic', context: 'practice', method: 'direct' },
          controlState: {
            mu: 1, var: 1, sigma2: 1, mu_dot: 0, s_long: 1.2, s_short: 2, r_long: 0.8, r_short: 0.9,
            r_mrr: 0.6, i_enc: 1, i_ret: 1, n_indep: 3, max_interval_days: 0.2, cramming_risk, exam_urgency: 0,
          },
        },
      },
    }], [], [conceptId]);
    const mastery = (tick: string) => projectBatchConceptMastery({
      asOf, conceptIds: [conceptId], forecasts,
      attempts: [{
        conceptId, questionId: id('q'), recordedTick: tick as Tick, occurredAt: asOf,
        submission: { id: id('attempt'), rev, type: 'activity.workbookAttempt' },
        outcome: 'correct', exposure: 'independent', basisRefs: [],
      }],
    }).get(conceptId);
    expect(mastery('4')?.crammingRisk).toBe(cramming_risk ? true : undefined);
    expect(mastery('6')).not.toHaveProperty('crammingRisk');
  });

  it('MAN-330 图谱响应保留实测集中练习标记，复测或证据不足时省略', () => {
    const node = {
      status: 'fading', retrievability: 0.8, independentAttempts: 3, lastEvidenceAt: null, recentEvidenceRefs: [],
    } as const;
    const mastery = mapGraphConceptMastery({
      asOf: '2026-11-21T00:00:00.000Z',
      concepts: [
        { ...node, conceptId: 'recent', crammingRisk: true },
        { ...node, conceptId: 'spaced', crammingRisk: false },
        { ...node, conceptId: 'unseen', status: 'unknown', crammingRisk: true },
      ],
    }, []);
    expect(mastery.get(id('recent'))?.crammingRisk).toBe(true);
    expect(mastery.get(id('spaced'))).not.toHaveProperty('crammingRisk');
    expect(mastery.get(id('unseen'))).not.toHaveProperty('crammingRisk');
  });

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
