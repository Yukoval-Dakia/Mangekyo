import { describe, expect, it } from 'vitest';
import { evaluateSensoryAnchor } from './sensory-anchor-evaluators.ts';

describe('Wave D-1 A7 2D sensory anchor 0-LLM deterministic evaluators', () => {
  it('grades precipitate timeline, reagent protocol, and 2D vector dial with explore vs formal isolation', () => {
    const precipSpec = {
      kind: 'precipitate_timeline' as const,
      itemId: 'chem-feoh2',
      expectedFrames: ['white', 'gray_green', 'red_brown'],
      confusableMap: { yellow: 'AgI_precipitate' },
    };
    const exploreRes = evaluateSensoryAnchor(precipSpec, { kind: 'precipitate_timeline', frames: ['white', 'gray_green', 'red_brown'] }, 'explore');
    expect(exploreRes).toMatchObject({ matched: true, scoreNorm: 1, evidenceTarget: 'draft_only', writesObserved: false });

    const formalMiss = evaluateSensoryAnchor(precipSpec, { kind: 'precipitate_timeline', frames: ['white', 'yellow', 'red_brown'] }, 'formal');
    expect(formalMiss).toMatchObject({ matched: false, confusionSignal: 'AgI_precipitate', evidenceTarget: 'memory_discrimination', writesObserved: true });

    const bioRes = evaluateSensoryAnchor(
      { kind: 'reagent_protocol', itemId: 'bio-fehling', expectedOrder: ['NaOH+CuSO4_mixed'], requiresHeating: true, orderMatters: true },
      { kind: 'reagent_protocol', order: ['NaOH+CuSO4_mixed'], heated: false },
      'formal',
    );
    expect(bioRes).toMatchObject({ matched: false, scoreNorm: 0.5, confusionSignal: 'heating_condition_inversion' });

    const vecHit = evaluateSensoryAnchor(
      { kind: 'vector_dial_2d', itemId: 'phys-lorentz', expectedAngleDeg: 355, toleranceDeg: 10 },
      { kind: 'vector_dial_2d', angleDeg: 3 },
      'formal',
    );
    expect(vecHit.matched).toBe(true);
    const vecOpp = evaluateSensoryAnchor(
      { kind: 'vector_dial_2d', itemId: 'phys-lorentz', expectedAngleDeg: 90, toleranceDeg: 10 },
      { kind: 'vector_dial_2d', angleDeg: 270 },
      'formal',
    );
    expect(vecOpp).toMatchObject({ matched: false, confusionSignal: 'vector_sign_inversion' });
  });
});
