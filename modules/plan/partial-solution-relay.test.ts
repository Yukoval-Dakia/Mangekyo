import { describe, expect, it } from 'vitest';
import { evaluatePartialSolutionRelay, type PartialSolutionRelaySpec } from './partial-solution-relay.ts';

describe('Wave D-4 A3 partial-solution relay', () => {
  const baseSpec: PartialSolutionRelaySpec = {
    taskId: 'relay-1',
    targetConceptId: 'c-chem-conservation',
    targetFacet: 'charge_balance',
    prompt: '已完成离子列举，请承接补全电荷守恒方程。',
    givenSteps: [
      { stepId: 'g1', label: '已给步骤 1', body: '溶液中含 Na+、H+、OH-、HCO3-、CO3^2-' },
    ],
    targetSlotPrompt: '写出该溶液的电荷守恒式',
    options: [
      { id: 'ok', label: 'c(Na+)+c(H+)=c(OH-)+c(HCO3-)+2c(CO3^2-)', status: 'valid', explanation: '系数 2 正确反映二价阴离子。' },
      { id: 'bad', label: 'c(Na+)+c(H+)=c(OH-)+c(HCO3-)+c(CO3^2-)', status: 'distractor', explanation: '漏掉 CO3^2- 的 2 倍系数。' },
      { id: 'amb', label: '按总正电荷等于总负电荷改写', status: 'ambiguous', explanation: '仅给原则未展开，记 unknown。' },
    ],
  };

  it('never credits given steps and triggers fade_scaffold_reverify on clean target hit', () => {
    expect(evaluatePartialSolutionRelay(baseSpec, { selectedOptionId: 'ok' })).toMatchObject({
      verdict: 'correct',
      givenStepsCredited: false,
      helpExposure: false,
      evidenceEligibility: 'scaffolded_local_observed',
      nextAction: 'fade_scaffold_reverify',
    });
    expect(evaluatePartialSolutionRelay(baseSpec, { selectedOptionId: 'bad' })).toMatchObject({
      verdict: 'incorrect',
      givenStepsCredited: false,
      nextAction: 'retry_target_step',
    });
    expect(evaluatePartialSolutionRelay(baseSpec, { selectedOptionId: 'amb' })).toMatchObject({
      verdict: 'unknown',
      evidenceEligibility: 'unknown_ambiguous',
    });
  });

  it('records help_exposure and blocks independent evidence when scaffold hints target', () => {
    expect(
      evaluatePartialSolutionRelay({ ...baseSpec, scaffoldHintsTarget: true }, { selectedOptionId: 'ok' }),
    ).toMatchObject({
      verdict: 'correct',
      givenStepsCredited: false,
      helpExposure: true,
      evidenceEligibility: 'assisted_help_exposure',
      nextAction: 'retry_target_step',
    });
  });
});
