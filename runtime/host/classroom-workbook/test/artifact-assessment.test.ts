import { afterEach, expect, it, vi } from 'vitest';
import { factId, type Revision } from '../../../../kernel/src/host-api.ts';
import { validateArtifact } from '../../../../surfaces/shared/presentation/index.ts';
import { defaultReadArtifactAssessmentWitness, qualifyArtifactAssessment, sentenceBreakGoldKey } from '../artifact-assessment.ts';

afterEach(() => vi.unstubAllEnvs());

it('publishes single and multiple solutions only against separate gold rules and scores', () => {
  const prompt = '哪里停顿？';
  const checked = validateArtifact({
    version: 1, id: 'work-passage', revision: 'passage-r1', title: '断句', fallback: prompt,
    sections: [{ id: 'passage', layout: 'stack', title: '原文', nodes: [
      { kind: 'selection', id: 'breaks', label: '断点', layout: 'passage', selected: [], tail: '而笑',
        items: ['有客', '至门', '主人', '问之'].map((label, i) => ({ id: `gap-${i}`, label })) },
      { kind: 'action', id: 'submit', label: '交卷', intent: 'submit', inputs: ['breaks'] },
    ] }],
  });
  if (!checked.ok) throw new Error(checked.error);
  const ref = { id: factId('EB6C56C66EEF6233C9F1C989E5'), rev: 1 as Revision };
  const key = sentenceBreakGoldKey(checked.view, prompt);
  const publish = (rules: unknown) => qualifyArtifactAssessment(ref, checked.view, prompt, rules, defaultReadArtifactAssessmentWitness);
  const solutions = [['gap-0', 'gap-1'], ['gap-1', 'gap-2'], ['gap-2', 'gap-3']];
  for (const count of [1, 3]) {
    const rules = { alternatives: solutions.slice(0, count), maxBreaks: 3 };
    const gold = (earned: number) => JSON.stringify({ [key]: { rules, partial: { ids: ['gap-1'], earned } } });
    vi.stubEnv('MANGEKYO_SENTENCE_BREAK_GOLD', gold(50));
    expect(publish(rules).runs.map(run => run.actual.outcomes[0])).toMatchObject([
      ...rules.alternatives.map(() => ({ earned: 100 })), { earned: 0 }, { earned: 50 }, { earned: 0 },
    ]);
    expect(() => publish(rules.alternatives)).toThrow(/独立核验/);
    vi.stubEnv('MANGEKYO_SENTENCE_BREAK_GOLD', gold(99));
    expect(() => publish(rules)).toThrow(/独立核验/);
  }
});
