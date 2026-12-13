import { describe, expect, it } from 'vitest';
import {
  assembleLane2Pairs,
  liftV2Policy,
  reopenLiftPairs,
  reopenRetentionPairs,
  resolveLiftAttemptPriors,
  selectCognitionPrior as hostSelectCognitionPrior,
  type LiftEvidenceReader,
  type LiftForecastRow,
  type LiftPairAssembly,
} from '../playbook-lift-runner.ts';
import liftSlot from '@mangekyo/module-learner/slots/intervention-lift';
import { liftAttemptWindow, selectCognitionPrior, type ExplicitPairInput } from '@mangekyo/module-learner/views/intervention-lift';
import type { RetentionForecast } from '@mangekyo/module-learner/views/retention';
import { derivationId, learnerId, type Outcome } from '@mangekyo/kernel';
import { factId, stableId, type FactId, type FactSnapshot, type Revision, type Tick } from '@mangekyo/kernel/host-api';

let seq = 0;
function ref(): { id: FactId; rev: Revision; accessEpoch: Tick } {
  seq += 1;
  return { id: `01J000000000000000000000${String(seq).padStart(2, '0')}`.slice(0, 26) as FactId, rev: 1 as unknown as Revision, accessEpoch: 1 as unknown as Tick };
}
function pair(overrides: Partial<LiftPairAssembly> & { deliveredAt: string }): LiftPairAssembly {
  const plannedAt = new Date(Date.parse(overrides.deliveredAt) - 86_400_000).toISOString();
  return {
    intervention: ref(), plannedAt, plannedBaselineItem: 'b', plannedPosttestItem: 'p', comparisonKey: 'k',
    baseline: { submission: ref(), occurredAt: overrides.deliveredAt.slice(0, 10) + 'T00:00:00.000Z', score: 0, independent: true },
    posttest: null, ...overrides,
  };
}
const AS_OF = '2026-02-01T00:00:00.000Z';

describe('MAN-91 Lift candidate acceptance', () => {
  const ctx = { learner: learnerId('01J00000000000000000000000') };
  const policy = liftV2Policy();
  const accepted = { ok: true };
  const invalidV2 = { ok: false, reason: '实证结论不是 v2 判定摘要。' };
  const missing = { ok: false, reason: '实证结论缺少判定摘要。' };
  const decisions = (candidate: Outcome<unknown>) => [
    policy.slot.accept?.(ctx, candidate, null),
    liftSlot.accept?.(ctx, candidate, null),
  ];

  it('accepts unknown and every v2 verdict in both paths', () => {
    expect(policy.deriver).toBe('learner/intervention-lift@2');
    expect(policy.slot.type).toBe('learner.interventionLift');
    expect(liftSlot.key({ playbookId: 'book', version: 2 })).toBe('["book",2]');
    expect(decisions({ kind: 'unknown', reason: 'insufficient evidence' })).toEqual([accepted, accepted]);
    for (const verdict of ['verified', 'anti_verified', 'demoted', 'stale_review', 'inconclusive']) {
      expect(decisions({ kind: 'value', value: { summary: { verdict } } }), verdict).toEqual([accepted, accepted]);
    }
  });

  it('admits v1 and unrecognised summary verdicts only for sealed history', () => {
    const v1 = { verdict: 'positive', pairedMean: 0.8, interval: [0.1, 1] };
    for (const value of [v1, { ...v1, summary: null }, { summary: { verdict: 'positive' } }, { summary: { verdict: null } }]) {
      expect(decisions({ kind: 'value', value }), JSON.stringify(value)).toEqual([invalidV2, accepted]);
    }
  });

  it('rejects malformed or incomplete outcomes with the original reason for each path', () => {
    const invalid = [
      null, 'verified', [], {}, { summary: null }, { summary: {} }, { summary: Object.assign([], { verdict: 'verified' }) },
      { verdict: 'positive', pairedMean: 0 }, { pairedMean: 0, interval: [] }, { verdict: 'positive', interval: [] },
    ];
    for (const value of invalid) {
      expect(decisions({ kind: 'value', value }), JSON.stringify(value)).toEqual([invalidV2, missing]);
    }
  });
});

describe('assembleLane2Pairs rolling frozen window', () => {
  it('keeps independent transfer scores inside 3-14d and degrades leaked or assisted arms to null in the denominator', () => {
    const delivered = '2026-01-10T00:00:00.000Z';
    const rows = [
      pair({ deliveredAt: delivered,
        baseline: { submission: ref(), occurredAt: '2026-01-09T00:00:00.000Z', score: 0, independent: true },
        posttest: { submission: ref(), occurredAt: '2026-01-18T00:00:00.000Z', score: 1, independent: true, novelty: 'transfer' } }),
      pair({ deliveredAt: delivered,
        baseline: { submission: ref(), occurredAt: '2026-01-09T00:00:00.000Z', score: 0, independent: true },
        posttest: { submission: ref(), occurredAt: '2026-01-25T00:00:00.000Z', score: 1, independent: true, novelty: 'transfer' } }),
      pair({ deliveredAt: delivered,
        baseline: { submission: ref(), occurredAt: '2026-01-11T00:00:00.000Z', score: 0, independent: true },
        posttest: { submission: ref(), occurredAt: '2026-01-18T00:00:00.000Z', score: 1, independent: true, novelty: 'same' } }),
      pair({ deliveredAt: delivered,
        baseline: { submission: ref(), occurredAt: '2026-01-09T00:00:00.000Z', score: 0, independent: true },
        posttest: { submission: ref(), occurredAt: '2026-01-18T00:00:00.000Z', score: 1, independent: false, novelty: 'isomorphic' } }),
      pair({ deliveredAt: delivered, baseline: null, posttest: null }),
    ];
    const out = assembleLane2Pairs(rows, AS_OF);
    expect(out).toHaveLength(5);
    const [inWindow, lateWindow, leaked, assisted, missing] = out as [ExplicitPairInput, ExplicitPairInput, ExplicitPairInput, ExplicitPairInput, ExplicitPairInput];
    expect(inWindow.posttest?.score).toBe(1);         // in-window transfer counts
    expect(inWindow.baseline?.score).toBe(0);         // pre-delivery baseline counts
    expect(lateWindow.posttest?.score).toBeNull();    // day 15 posttest outside window degrades
    expect(leaked.baseline?.score).toBeNull();        // post-delivery baseline leaks
    expect(leaked.posttest?.score).toBeNull();        // same-novelty posttest leaks
    expect(assisted.posttest?.score).toBeNull();      // assisted arm leaks
    expect(missing.baseline).toBeNull();              // missing arms stay missing, never dropped
    expect(missing.posttest).toBeNull();
  });

  it('uses a rolling asOf with no week-boundary reset: pairs delivered any weekday close identically', () => {
    const deliveredSunday = pair({ deliveredAt: '2026-01-11T00:00:00.000Z',
      posttest: { submission: ref(), occurredAt: '2026-01-18T00:00:00.000Z', score: 1, independent: true, novelty: 'isomorphic' } });
    const deliveredMonday = pair({ deliveredAt: '2026-01-12T00:00:00.000Z',
      posttest: { submission: ref(), occurredAt: '2026-01-19T00:00:00.000Z', score: 1, independent: true, novelty: 'isomorphic' } });
    const out = assembleLane2Pairs([deliveredSunday, deliveredMonday], AS_OF);
    const [sunday, monday] = out as [ExplicitPairInput, ExplicitPairInput];
    expect(sunday.posttest?.score).toBe(1);
    expect(monday.posttest?.score).toBe(1);
    // a pair delivered after asOf is excluded entirely (prospective freeze)
    const future = pair({ deliveredAt: '2026-02-02T00:00:00.000Z' });
    expect(assembleLane2Pairs([future], AS_OF)).toHaveLength(0);
  });

  it('drops pairs without a prospectively frozen explicit arm linkage instead of counting them', () => {
    const delivered = '2026-01-10T00:00:00.000Z';
    const { plannedAt: _dropped, ...noPlan } = pair({ deliveredAt: delivered });
    const latePlan = pair({ deliveredAt: delivered, plannedAt: delivered });
    const mismatchedItem = pair({
      deliveredAt: delivered,
      baseline: { submission: ref(), occurredAt: '2026-01-09T00:00:00.000Z', score: 0, independent: true, item: 'other' },
    });
    expect(assembleLane2Pairs([noPlan, latePlan, mismatchedItem], AS_OF)).toEqual([]);
  });
});

describe('resolveLiftAttemptPriors', () => {
  const episode = (pPrior: number) => ({
    exposure: ref(), exposedAt: '2026-01-01T00:00:00.000Z', feedback: 'used' as const, coExposureCount: 1,
    attempts: [{ submission: ref(), occurredAt: '2026-01-05T00:00:00.000Z', score: 1, pPrior }],
  });

  it('keeps the adapter prior when no host lookup is wired', async () => {
    expect(await resolveLiftAttemptPriors([episode(0.4)])).toMatchObject([{ attempts: [{ pPrior: 0.4 }] }]);
  });

  it('drops attempts whose host prior is null or out of range', async () => {
    const lookup = async () => null;
    expect(await resolveLiftAttemptPriors([episode(0.4)], lookup)).toEqual([]);
    expect(await resolveLiftAttemptPriors([episode(1.4)])).toEqual([]);
  });

  it('uses an authoritative host prior and rejects malformed episodes', async () => {
    const lookup = async () => 0.25;
    expect(await resolveLiftAttemptPriors([episode(0.4)], lookup)).toMatchObject([{ attempts: [{ pPrior: 0.25 }] }]);
    expect(await resolveLiftAttemptPriors([{ ...episode(0.4), coExposureCount: 0 }])).toEqual([]);
  });
});

describe('selectCognitionPrior', () => {
  it('keeps the host entry point wired to the learner selector', () => {
    expect(hostSelectCognitionPrior).toBe(selectCognitionPrior);
  });

  const forecast = (key: string, requestedAt: string, observedThrough: string, probability: number): LiftForecastRow => ({
    key,
    id: '01J00000000000000000000001' as never,
    forecast: {
      method: { id: 'cognition', version: '6.1' },
      estimate: { kind: 'probabilistic', probability, interval: [0, 1], uncertainty: 0.1, effectiveEvidence: 1,
        bucket: { kcId: 'c1', representation: 'text', context: 'class', method: 'cognition@6.1' }, basis: null },
      input: {
        target: { activity: 'frozen-workbook-item', paper: { id: '01J00000000000000000000002', rev: 1 as Revision },
          itemId: 'q1', condition: 'same-item', gradingVersion: 'workbook-v1' },
        window: { requestedAt, through: '2026-02-01T00:00:00.000Z' },
        observedThrough: observedThrough as Tick,
        observations: [],
      },
    } as unknown as RetentionForecast,
  });
  const observation = {
    paperId: '01J00000000000000000000002' as FactId,
    paperRev: 1 as Revision,
    itemId: 'q1',
    submittedAt: '2026-01-10T00:00:00.000Z',
    admittedAt: '20' as Tick,
  };

  it('uses only a cognition@6.1 forecast frozen before the submission', () => {
    const before = forecast('before', '2026-01-01T00:00:00.000Z', '10', 0.6);
    const after = forecast('after', '2026-01-11T00:00:00.000Z', '10', 0.9);
    const lateEvidence = forecast('late', '2026-01-01T00:00:00.000Z', '20', 0.8);
    expect(selectCognitionPrior([after, lateEvidence, before], observation, [])).toBe(before);
  });

  it('excludes damaged ticks and resolves ties by numeric tick then stable key', () => {
    const at = '2026-01-01T00:00:00.000Z';
    const older = forecast('a', at, '2', 0.1);
    const first = forecast('b', at, '10', 0.2);
    const second = forecast('c', at, '10', 0.3);
    const corrupt = forecast('a', at, 'bad', 0.4);
    expect(selectCognitionPrior([second, older, corrupt, first], observation, [])).toBe(first);
  });

  it('never infers a prior from another item', () => {
    const otherItem = forecast('other', '2026-01-01T00:00:00.000Z', '10', 0.6);
    otherItem.forecast.input.target.itemId = 'q2';
    expect(selectCognitionPrior([otherItem], observation, [])).toBeNull();
  });

  it('uses the request instant inclusively, rejecting invalid requests and throwing on an invalid submission', () => {
    const latest = forecast('latest', '2026-01-10T09:00:00+09:00', '0', 0);
    const earlier = forecast('earlier', '2026-01-09T23:59:59.999Z', '19', 1);
    const invalid = forecast('invalid', 'invalid', '19', 0.9);
    const rows = [earlier, invalid, latest];
    expect(selectCognitionPrior(rows, observation, [])).toBe(latest);
    expect(rows).toEqual([earlier, invalid, latest]);
    expect(() => selectCognitionPrior([], { ...observation, submittedAt: 'invalid' }, [])).toThrow('Lift 证据时刻无效。');
  });

  it('breaks equal-key ties by derivation id after exact decimal tick ordering', () => {
    const at = observation.submittedAt;
    const obs = { ...observation, admittedAt: '9007199254740994' as Tick };
    const first = forecast('b', at, '9007199254740993', 0.5);
    const second = { ...first, id: '01J00000000000000000000002' as LiftForecastRow['id'] };
    const older = forecast('a', at, '9007199254740992', 0.6);
    const malformed = forecast('a', at, '09007199254740993', 0.4);
    expect(selectCognitionPrior([older, second, malformed, first], obs, [])).toBe(first);
  });

  it('requires the frozen paper revision, same-item condition, trigger concept and a valid cognition probability', () => {
    const row = forecast('a', observation.submittedAt, '1', 0.25);
    const target = row.forecast.input.target;
    target.dimensions = { kcId: 'k1' };
    expect(selectCognitionPrior([row], observation, ['k2'])).toBeNull();
    const select = () => selectCognitionPrior([row], observation, ['k1']);
    expect(select()).toBe(row);
    target.paper.rev = 2 as Revision;
    expect(select()).toBeNull();
    target.paper.rev = observation.paperRev;
    target.condition = 'variant';
    expect(select()).toBeNull();
    target.condition = 'same-item';
    row.forecast.method.version = '6';
    expect(select()).toBeNull();
    for (const probability of [NaN, -0.1, 1.1]) {
      const invalid = forecast('a', observation.submittedAt, '1', probability);
      expect(selectCognitionPrior([invalid], observation, [])).toBeNull();
    }
  });
});

it('matches only trigger concepts in the inclusive 1–21 day window through the observation cutoff', () => {
  const exposed = Date.parse('2026-01-01T00:00:00Z');
  const window = liftAttemptWindow(exposed, Date.parse(AS_OF), ['k1']);
  expect(window.from).toBe('2026-01-02T00:00:00.000Z');
  expect(window.through).toBe('2026-01-22T00:00:00.000Z');
  expect(window.matches({ submittedAt: window.from, concepts: ['k1'] })).toBe(true);
  expect(window.matches({ submittedAt: window.through, concepts: ['k2', 'k1'] })).toBe(true);
  expect(window.matches({ submittedAt: window.from, concepts: ['k2'] })).toBe(false);
  expect(window.matches({ submittedAt: '2026-01-01T23:59:59.999Z', concepts: ['k1'] })).toBe(false);
  expect(window.matches({ submittedAt: '2026-01-22T00:00:00.001Z', concepts: ['k1'] })).toBe(false);
  const earlier = liftAttemptWindow(exposed, Date.parse(window.from), ['k1']);
  expect(earlier.matches({ submittedAt: window.through, concepts: ['k1'] })).toBe(false);
  expect(() => window.matches({ submittedAt: 'invalid', concepts: [] })).toThrow('Lift 证据时刻无效。');
});

describe('reopenLiftPairs prospective linkage', () => {
  it('returns null when no explicit arm linkage exists, rather than an empty known cohort', async () => {
    const reader = {} as LiftEvidenceReader;
    expect(await reopenLiftPairs(reader, [])).toBeNull();
  });

  it('复验发放与两次作答代次，只保留首个有效配对，基线严格早于发放而后测可同时提交', async () => {
    const learner = learnerId(ref().id);
    const cutoff = '2' as Tick;
    const witness = () => ({ ...ref(), accessEpoch: cutoff });
    const intervention = witness(), baseline = witness(), posttest = witness();
    const { id, rev } = ref();
    const plannedAt = '2026-01-09T00:00:00.000Z', deliveredAt = '2026-01-10T00:00:00.000Z';
    const itemId = 'q1', condition = 'same-item', gradingVersion = 'workbook-v1';
    const forecastKey = ref().id, forecastId = derivationId(ref().id);
    const link = {
      intervention, baseline, posttest, plannedAt, deliveredAt, forecastKey,
      plannedBaselineItem: itemId, plannedPosttestItem: itemId,
      comparisonKey: JSON.stringify([id, rev, itemId, condition, gradingVersion]),
    };
    const issuance: unknown = {
      condition: 'studio-closed-workbook-v1', gradingVersion, forecastKey, forecastId, effectiveTick: cutoff,
      paper: { id, rev }, paperEpoch: cutoff, itemId, startedAt: deliveredAt, through: AS_OF,
    };
    const observation = {
      submission: baseline, paperId: id, paperRev: rev, itemId, submittedAt: plannedAt, admittedAt: cutoff,
      result: 'incorrect', novelty: 'same', score: 0, concepts: [], exposure: { kind: 'independent' },
    } as const;
    let submittedAt = deliveredAt;
    const reader: LiftEvidenceReader = {
      learner, cutoff, exposures: async () => [], attemptIds: async () => [], forecasts: async () => [],
      fact: async <Value>() => ({
        ref: { learner, ...intervention }, type: 'activity.retentionPosttest', purpose: ['background-research'],
        value: issuance as Value, accessEpoch: cutoff,
      }),
      forecast: async () => ({
        id: forecastId, key: forecastKey,
        forecast: {
          method: { id: 'cognition', version: '6.1' }, estimate: { kind: 'unknown', reason: 'insufficient' },
          input: {
            target: { activity: 'frozen-workbook-item', paper: { id, rev }, itemId, condition, gradingVersion },
            observedThrough: cutoff, window: { requestedAt: deliveredAt, through: AS_OF },
            observations: [{ ...observation, novelty: 'same-item' }],
          },
        },
      }),
      observeAttempt: async () => ({ ...observation, submittedAt }),
      observePosttest: async () => ({ ...observation, submission: posttest, submittedAt: deliveredAt, novelty: 'transfer' }),
    };
    expect(await reopenLiftPairs(reader, [link])).toBeNull();
    submittedAt = plannedAt;
    const stale = (['intervention', 'baseline', 'posttest'] as const).map(key =>
      ({ ...link, [key]: { ...link[key], accessEpoch: '1' as Tick } }));
    expect(await reopenLiftPairs(reader, stale)).toBeNull();
    expect(await reopenLiftPairs(reader, [...stale, link, link])).toMatchObject([{
      intervention, baseline: { submission: baseline, occurredAt: plannedAt }, posttest: { submission: posttest, occurredAt: deliveredAt },
    }]);
  });
});

it('keeps the first valid linkage, sorts identities, and scores closed boundaries independently', () => {
  const deliveredAt = '2026-01-10T00:00:00Z';
  const baseline = { submission: ref(), occurredAt: deliveredAt, score: .5, independent: true };
  const posttest = { ...baseline, submission: ref(), occurredAt: '2026-01-13T00:00:00Z', novelty: 'isomorphic' as const };
  const first = pair({ deliveredAt, baseline, posttest });
  const second = pair({ deliveredAt, baseline: null, posttest: { ...posttest, occurredAt: '2026-01-24T00:00:00Z' } });
  const wrong = { ...first, posttest: { ...posttest, comparisonKey: 'other' } };
  const duplicate = { ...first, posttest: null };
  const result = assembleLane2Pairs([second, wrong, first, duplicate], AS_OF);
  expect(result).toEqual([
    { intervention: first.intervention, deliveredAt, baseline: { ...baseline, score: null }, posttest },
    { intervention: second.intervention, deliveredAt, baseline: null, posttest: second.posttest },
  ]);
  for (const occurredAt of ['2026-01-12T23:59:59.999Z', '2026-01-24T00:00:00.001Z', 'bad']) {
    const [out] = assembleLane2Pairs([{ ...first, posttest: { ...posttest, occurredAt } }], AS_OF);
    expect(out?.posttest?.score).toBeNull();
  }
  expect(() => assembleLane2Pairs([], 'bad')).toThrow('实证时刻无效。');
});

it('passes frozen target when reopening ordinary workbook pretests in reopenRetentionPairs', async () => {
  const learner = learnerId(ref().id);
  const playbookId = factId(stableId('reopen-ordinary', 'book'));
  const paperId = factId(stableId('reopen-ordinary', 'post-paper'));
  const prePaperId = factId(stableId('reopen-ordinary', 'pre-paper'));
  const preAttemptId = factId(stableId('reopen-ordinary', 'pre-attempt'));
  const forecastId = derivationId(stableId('reopen-ordinary', 'forecast'));
  const forecastKey = factId(stableId('reopen-ordinary', 'forecast-key'));
  const issueId = factId(stableId('retention-posttest', forecastId));
  const postAttemptId = factId(stableId('retention-posttest-attempt', issueId));
  const eventSource = factId(stableId('reopen-ordinary', 'turn'));
  const snap = <Value>(id: FactId, type: string, value: Value): FactSnapshot<Value> => ({
    ref: { learner, id, rev: 1 as Revision }, type, purpose: ['teaching', 'background-research'], value, accessEpoch: '0' as Tick,
  });
  const target = {
    activity: 'frozen-workbook-item' as const,
    paper: { id: paperId, rev: 1 as Revision },
    itemId: 'post-q1',
    condition: 'variant' as const,
    gradingVersion: 'workbook-v1' as const,
    dimensions: { kcId: 'bounds' },
  };
  const forecast: LiftForecastRow = {
    id: forecastId, key: forecastKey, effectiveTick: '5' as Tick,
    forecast: {
      method: { id: 'cognition' as const, version: '6.1' as const },
      estimate: { kind: 'unknown' as const, reason: 'insufficient' },
      input: {
        target, observedThrough: '10' as Tick,
        window: { requestedAt: '2026-01-05T00:00:00.000Z', through: '2026-01-29T00:00:00.000Z' },
        observations: [],
        canonicalEvidence: {
          clock_watermark: '10', as_of_at: '2026-01-05T00:00:00.000Z',
          constraints: { budget_min: null, locks: [], deadlines: [] }, candidate_pool: [],
          events: [{
            ref: preAttemptId, rev: 1, occurred_at: '2026-01-02T00:00:00.000Z', concept_ids: ['bounds'],
            item_novelty: 'isomorphic' as const, help_level: 'independent' as const,
            outcome: 'incorrect' as const, score_norm: 0, claim_ids: [],
          }],
        },
      },
    },
  };
  const seenTargets: unknown[] = [];
  const pairs = await reopenRetentionPairs(playbookId, 1, AS_OF, {
    learner, cutoff: '20' as Tick,
    exposures: async () => [{
      factId: playbookId, rev: 1 as Revision, eventSource,
      recordedAt: '2026-01-06T00:00:00.000Z', coExposureCount: 1,
    }],
    fact: async <Value>(id: FactId): Promise<FactSnapshot<Value>> => {
      if (id === eventSource) return snap(eventSource, 'activity.studyTurn', {} as Value);
      if (id === playbookId) {
        return snap(playbookId, 'learner.playbook', {
          version: 1, strategyId: 'bounds', polarity: 'effective', scope: { triggerConcepts: ['bounds'] },
          preconditions: ['区间题'], action_how: ['先画图'], counterexamples: [], exit_conditions: ['验算'],
          reflection: { rationale: '区间边界', metric: '变式', evidence_refs: [{ id: eventSource, rev: 1, accessEpoch: '0' }] },
        } as Value);
      }
      if (id === issueId) {
        return snap(issueId, 'activity.retentionPosttest', {
          forecastId, forecastKey, effectiveTick: '5', paper: target.paper, paperEpoch: '0',
          itemId: target.itemId, gradingVersion: target.gradingVersion,
          through: '2026-01-29T00:00:00.000Z', startedAt: '2026-01-07T00:00:00.000Z',
          condition: 'studio-closed-workbook-v1',
        } as Value);
      }
      throw new Error(`unexpected fact ${id}`);
    },
    attemptIds: async () => [],
    forecasts: async () => [forecast],
    forecast: async () => forecast,
    observeAttempt: async (attemptId, itemId, frozenTarget) => {
      seenTargets.push({ attemptId, itemId, frozenTarget });
      if (!frozenTarget) return null;
      return {
        submission: { id: preAttemptId, rev: 1 as Revision, accessEpoch: '0' as Tick },
        paperId: prePaperId, paperRev: 1 as Revision, itemId: 'pre-q1',
        submittedAt: '2026-01-02T00:00:00.000Z', admittedAt: '4' as Tick,
        result: 'incorrect', score: 0, novelty: 'same', concepts: ['bounds'],
      };
    },
    observePosttest: async () => ({
      submission: { id: postAttemptId, rev: 1 as Revision, accessEpoch: '0' as Tick },
      paperId, paperRev: 1 as Revision, itemId: 'post-q1',
      submittedAt: '2026-01-10T00:00:00.000Z', admittedAt: '12' as Tick,
      result: 'correct', score: 1, novelty: 'isomorphic', concepts: ['bounds'],
    }),
  }, {
    version: 1, strategyId: 'bounds', polarity: 'effective', scope: { triggerConcepts: ['bounds'] },
  } as unknown as Parameters<typeof reopenRetentionPairs>[4]);
  expect(seenTargets).toEqual([{ attemptId: preAttemptId, itemId: undefined, frozenTarget: target }]);
  expect(pairs).toMatchObject([{
    plannedBaselineItem: 'pre-q1',
    baseline: { submission: { id: preAttemptId }, score: 0, independent: true },
    posttest: { submission: { id: postAttemptId }, score: 1, independent: true, novelty: 'isomorphic' },
  }]);
});
