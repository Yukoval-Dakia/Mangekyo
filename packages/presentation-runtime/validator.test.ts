import { describe, expect, it } from 'vitest';
import { artifactLimits } from '@mangekyo/contracts/presentation';
import { checkBudget } from './validator.ts';

describe('checkBudget', () => {
  it('enforces nesting, nodes, objects, points, assets, textUnits, and values limits', () => {
    expect(checkBudget({ ok: true })).toBeUndefined();

    // Nesting > 24
    let deep: unknown = 'leaf';
    for (let i = 0; i < 26; i++) deep = { next: deep };
    expect(checkBudget(deep)).toContain('nesting budget');

    // Nodes budget
    expect(checkBudget({ nodes: Array.from({ length: artifactLimits.nodes + 1 }, () => 1) })).toContain('nodes budget');

    // Objects budget
    expect(checkBudget({ objects: Array.from({ length: artifactLimits.objects + 1 }, () => 1) })).toContain('objects budget');

    // Points via curve.values and compare curves
    expect(checkBudget({ kind: 'curve', values: Array.from({ length: artifactLimits.points + 1 }, () => 0) })).toContain('points budget');
    expect(
      checkBudget({
        kind: 'compare',
        learnerCurve: { values: Array.from({ length: 2050 }, () => 0) },
        verifiedCurve: { values: Array.from({ length: 2050 }, () => 1) },
      }),
    ).toContain('points budget');

    // Assets budget (>4)
    expect(
      checkBudget(Array.from({ length: artifactLimits.assets + 1 }, () => ({ kind: 'asset' }))),
    ).toContain('assets budget');

    // Text units budget
    expect(checkBudget('x'.repeat(artifactLimits.textUnits + 1))).toContain('textUnits budget');

    // Values budget
    expect(checkBudget(Array.from({ length: artifactLimits.values + 1 }, () => 0))).toContain('values budget');
  });
});
