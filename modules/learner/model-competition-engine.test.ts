import {
  createPropagationHooks, derivationId, factId, learnerId, parseManifest, readEffectiveDerivation, revalidateManifest,
  storeSettledValue, type FactId, type Revision,
} from '@mangekyo/kernel';
import { describe, expect, it } from 'vitest';
import { gatherSnapshot } from '../../kernel/src/derivations/gather.ts';
import { withLearnerDatabase } from '../../kernel/test/learner-database.ts';
import { isModelCompetitionOutput, modelCompetitionDeriver as method, modelCompetitionType } from './views/model-competition.ts';
import modelCompetitionDeriver from './derivers/model-competition.ts';
import { computeModelCompetition, extractModelCompetitionSamples, MODEL_COMPETITION_LN3 } from './derivers/model-competition/scoring.ts';
import { projectModelCompetitionView, type ModelCompetitionAttemptSample, type ModelCompetitionGatherData } from './views/model-competition-engine.ts';

const id = (n: number): FactId => factId(String(n).padStart(26, '0'));
const sample = (n: number, verdict: 'correct' | 'incorrect', extra: Partial<ModelCompetitionAttemptSample> = {}): ModelCompetitionAttemptSample => ({
  attemptId: id(n), attemptRev: 1 as Revision, itemId: 'q1', submittedAt: `2026-12-0${n}T00:00:00.000Z`, verdict, independent: true, ...extra,
});

it('MAN-243 竞争模型的阶段标签采用权威短名，未知阶段不生成签名', () => {
  const extract = (errorStage: string) => extractModelCompetitionSamples(id(1), 1 as Revision, {
    feedback: [{ questionId: 'q1', result: 'incorrect', helpLevel: 'independent', errorStage }],
  }, { id: id(1) })[0];
  expect(extract('execution')).toMatchObject({ signature: 'stage:execution', signatureLabel: '常见计算与执行误区' });
  expect(extract('comprehension')).toMatchObject({ signature: 'stage:reading', signatureLabel: '常见审题漏条件误区' });
  const unknown = extract('unknown_slug');
  expect(unknown?.signature).toBeUndefined();
  expect(unknown?.signatureLabel).toBeUndefined();
});

describe('MAN-9 quiet learner/model-competition@1', () => {
  it('stays unknown on single error and opens K<=2 models only at >=2 independent same-signature errors', () => {
    const single = computeModelCompetition([sample(1, 'incorrect', { signature: 'force_maintains_motion' })]);
    expect(single.state).toBe('unknown');
    expect(single.competing_models).toEqual([]);
    expect(isModelCompetitionOutput(single)).toBe(true);

    const multi=computeModelCompetition([sample(1,'incorrect',{signature:'sig_a',signatureLabel:'亚里士多德运动观'}),sample(2,'incorrect',{signature:'sig_a'}),sample(3,'incorrect',{signature:'sig_b',signatureLabel:'惯性参考系混淆'}),sample(4,'incorrect',{signature:'sig_b'}),sample(5,'incorrect',{signature:'sig_c'}),sample(6,'incorrect',{signature:'sig_c'}),sample(7,'incorrect',{signature:'sig_a'}),]);
    expect(multi.state).toBe('observed');
    expect(multi.competing_models).toHaveLength(2);
    expect(multi.competing_models[0]).toMatchObject({ model_id: 'sig_a', sprt_state: 'dominant', evidence_count: 3 });
    expect(multi.competing_models[0]!.log_likelihood_ratio).toBeCloseTo(3 * MODEL_COMPETITION_LN3, 4);
    expect(isModelCompetitionOutput(multi)).toBe(true);
  });

  it('causes 0 false extinction in camouflage zone and ignores assisted completions for inhibition passes', () => {
    const out=computeModelCompetition([sample(1,'incorrect',{signature:'force_maintains_motion'}),sample(2,'incorrect',{signature:'force_maintains_motion'}),sample(3,'correct',{zone:'camouflage'}),sample(4,'correct'),sample(5,'correct',{zone:'camouflage',loadTier:'high_load'}),sample(6,'correct',{zone:'bifurcation',loadTier:'high_load',independent:false}),]);
    expect(out.camouflage_zone).toBe(true);
    expect([out.low_load_passes, out.high_load_passes, out.relapse_state]).toEqual([0, 0, 'unknown']);
    expect(out.competing_models[0]!.sprt_state).toBe('dominant');
    expect(out.competing_models[0]!.log_likelihood_ratio).toBeCloseTo(2 * MODEL_COMPETITION_LN3, 4);
  });

  it('tracks suppressed_low_load -> relapsed_under_load (frozen-valid) -> inhibited_under_load', () => {
    const base=[sample(1,'incorrect',{signature:'force_maintains_motion'}),sample(2,'incorrect',{signature:'force_maintains_motion'}),sample(3,'correct',{zone:'bifurcation',loadTier:'low_load'}),];
    expect(projectModelCompetitionView(computeModelCompetition(base)).loadStatus).toBe('suppressed_low_load');

    const relapsed = computeModelCompetition([...base, sample(4, 'incorrect', { signature: 'force_maintains_motion', loadTier: 'high_load', isExam: true })]);
    expect(isModelCompetitionOutput(relapsed)).toBe(true);
    expect([relapsed.relapse_state, relapsed.reason, projectModelCompetitionView(relapsed).loadStatus]).toEqual(['suppressed_low_load', 'relapsed_under_load', 'relapsed_under_load']);

    const inhibited = computeModelCompetition([...base, sample(4, 'incorrect', { signature: 'force_maintains_motion', loadTier: 'high_load' }), sample(5, 'correct', { zone: 'bifurcation', loadTier: 'high_load', timed: true })]);
    expect([inhibited.relapse_state, inhibited.high_load_passes, projectModelCompetitionView(inhibited).loadStatus]).toEqual(['inhibited_under_load', 1, 'inhibited_under_load']);
  });

  it('inherits attempt help only for omitted levels and treats an item map as authoritative', () => {
    const attempt = {
      helpLevel: 'independent',
      feedback: [
        { questionId: 'q1', result: 'correct', helpLevel: null },
        { questionId: 'q2', result: 'correct' },
        { questionId: 'q3', result: 'correct', helpLevel: 'hint' },
      ],
    };
    const extract = (ref: Parameters<typeof extractModelCompetitionSamples>[3]) =>
      extractModelCompetitionSamples(ref.id, 1 as Revision, attempt, ref).map(item => item.independent);
    expect(extract({ id: id(1) })).toEqual([false, true, false]);
    expect(extract({ id: id(1), independentByItem: { q1: true } })).toEqual([true, false, false]);
  });

  it('deriver passively gathers natural attempts with zero proactive effects', async () => {
    const [a1, a2, l] = [id(11), id(12), learnerId(id(99))];
    const facts=new Map<string,unknown>([[a1,{ref:{learner:l,id:a1,rev:1},type:'activity.workbookAttempt',value:{submittedAt:'2026-12-01T00:00:00Z',paper:{questions:[{id:'q1'}]},feedback:[{questionId:'q1',result:'incorrect',errorStage:'modeling'}]}}],[a2,{ref:{learner:l,id:a2,rev:1},type:'activity.workbookAttempt',value:{submittedAt:'2026-12-02T00:00:00Z',paper:{questions:[{id:'q1'}]},feedback:[{questionId:'q1',result:'incorrect',errorStage:'modeling'}]}}],]);
    const gathered = await modelCompetitionDeriver.gather(
      { learner: l, read: { fact: async (fid: FactId) => facts.get(fid) as never } } as never,
      { conceptId: 'c1', attemptRefs: [{ id: a1, independentByItem: { q1: true } }, { id: a2, independentByItem: { q1: true } }] },
    );
    expect(gathered.kind === 'input' ? gathered.effects : null).toEqual([]);
    if (gathered.kind === 'input') {
      const derived = await modelCompetitionDeriver.derive(gathered.data);
      expect(derived.kind === 'value' && derived.value.state === 'observed' && isModelCompetitionOutput(derived.value)).toBe(true);
    }
  });

  it('registered deriver persists effective slot with valid manifest and deriver file has only default export', async () => {
    const deriverMod = await import('./derivers/model-competition.ts');
    expect(Object.keys(deriverMod)).toEqual(['default']);
    const l = learnerId(id(98));
    const [a1, a2, a3] = [id(21), id(22), id(23)];
    await withLearnerDatabase(l, async db => {
      await db.tx({ learner: l }, async tx => {
        await tx.withLearnerWrite(async tick => {
          const seedAttempt = async (fid: FactId, payload: Record<string, unknown>) => {
            await tx.insert('facts', {
              learner_id: l, id: fid, type: 'activity.workbookAttempt', current_rev: 1,
              created_tick: tick, changed_tick: tick, access_epoch: 0, purpose: ['storage'],
            });
            await tx.insert('fact_revs', {
              learner_id: l, fact_id: fid, rev: 1, kind: 'value', data: JSON.stringify(payload),
              purpose: ['storage'], sticky: false, author: 'learner', command_id: fid, tick,
            });
          };
          await seedAttempt(a1, {
            submittedAt: '2026-12-01T00:00:00Z', helpLevel: 'independent', paper: { questions: [{ id: 'q1' }, { id: 'q2' }] },
            feedback: [
              { questionId: 'q1', result: 'incorrect', errorStage: 'modeling' },
              { questionId: 'q2', result: 'correct', errorStage: 'execution' },
            ],
          });
          await seedAttempt(a2, {
            submittedAt: '2026-12-02T00:00:00Z', helpLevel: 'independent', paper: { questions: [{ id: 'q1' }] },
            feedback: [{ questionId: 'q1', result: 'incorrect', errorStage: 'modeling' }],
          });
          await seedAttempt(a3, {
            submittedAt: '2026-12-03T00:00:00Z', paper: { questions: [{ id: 'q1' }] },
            feedback: [{ questionId: 'q1', result: 'correct' }],
          });
        });
      });
      const conceptId = 'concept-newton';
      const { manifest, plan } = await gatherSnapshot(db, { learner: l, purpose: 'storage' }, ctx =>
        modelCompetitionDeriver.gather(ctx, {
          conceptId,
          attemptRefs: [
            { id: a1, itemIds: ['q1'] },
            { id: a2, itemIds: ['q1'] },
            { id: a3, itemIds: ['q1'], zoneByItem: { q1: 'bifurcation' }, loadTier: 'high' },
          ],
        }));
      if (plan.kind !== 'input') throw new Error('Expected model evidence');
      const outcome = await modelCompetitionDeriver.derive(plan.data as ModelCompetitionGatherData);
      if (outcome.kind !== 'value') throw new Error('Expected model competition result');
      expect(outcome.value.state).toBe('observed');
      expect(outcome.value.high_load_passes).toBe(0);
      await db.tx({ learner: l }, tx => tx.withLearnerWrite(tick => storeSettledValue(tx, tick, {
        kind: 'publish', previous: null, slotType: modelCompetitionType, key: conceptId,
        id: derivationId(id(24)), deriver: method, scope: { conceptId }, value: outcome.value, manifest,
      }, createPropagationHooks([]))));
      await db.snapshot({ learner: l }, async tx => {
        const stored = await readEffectiveDerivation(tx, {
          slotType: modelCompetitionType, slotKey: 'concept-newton', requireCurrent: true,
        });
        expect(stored).toBeDefined();
        expect(isModelCompetitionOutput(stored!.value)).toBe(true);
        expect(await revalidateManifest(tx, parseManifest(stored!.manifest), 'storage')).toEqual({
          kind: 'valid', freshness: 'current',
        });
      });
    }, { postgres: false });
  });
});

it('MAN-303 只采纳命中签名的竞争模型输出，区分低负荷抑制、高负荷化解与复发', async () => {
  const { misconceptionStatus } = await import('./views/misconception.ts');
  const signature = 'force_maintains_motion';
  const base = [sample(1, 'incorrect', { signature }), sample(2, 'incorrect', { signature })];
  const low = [...base, sample(3, 'correct', { zone: 'bifurcation', loadTier: 'low_load' })];
  const relapse = [...low, sample(4, 'incorrect', { signature, loadTier: 'high_load', isExam: true })];
  const resolved = [...relapse, sample(5, 'correct', { zone: 'bifurcation', loadTier: 'high_load' })];
  expect(misconceptionStatus(false, signature)).toBe('suspected');
  expect(misconceptionStatus(true, signature)).toBe('active');
  expect(misconceptionStatus(false, 'unrelated', computeModelCompetition(low))).toBe('suspected');
  expect(misconceptionStatus(true, signature, computeModelCompetition(low))).toBe('suppressed_low_load');
  expect(misconceptionStatus(true, signature, computeModelCompetition(relapse))).toBe('relapsed');
  expect(misconceptionStatus(true, signature, computeModelCompetition(resolved))).toBe('resolved');
});
