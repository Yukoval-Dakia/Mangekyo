import { describe, expect, it } from 'vitest';
import type { FactId, LearnerId, Revision, Tick } from '@mangekyo/kernel';
import {
  addCraftPlaybookEntry,
  buildCraftPocketSheet,
  CraftPlaybookCapError,
  CraftPlaybookValidationError,
  evaluateCraftGraduations,
  MAX_ACTIVE_CRAFT_ENTRIES,
  partitionCraftPlaybook,
  type CraftPlaybookEntry,
} from './craft-playbook.ts';
import { projectQuietMasteryMirror, sanitizeQuietMirrorText } from './mastery-mirror.ts';
import { deriveCanonicalOrigin, readConceptMastery, type TextbookMasteryEvidenceAnchor, type TextbookMasteryScope } from './textbook-mastery.ts';

function makeDraft(index: number) {
  return {
    id: `craft-${index}`,
    slangTitle: `黑话手艺 #${index}`,
    triggerCue: `看到条件 ${index}`,
    actionRule: `先核对边界 ${index}`,
    scarWitnesses: [
      { workRefId: `work-${index}-a`, excerpt: `月考第${index}题漏边界`, occurredAt: '2026-10-01T00:00:00.000Z' },
      { workRefId: `work-${index}-b`, excerpt: `周测第${index}题符号反了`, occurredAt: '2026-10-10T00:00:00.000Z' },
    ],
  };
}

describe('MAN-10 Craft Playbook (<=12 + scars + graduation)', () => {
  it('enforces >=2 scar witnesses, hard cap <=12 (merge or retire required), 4-6w graduation, and 1-page pocket sheet', () => {
    expect(() =>
      addCraftPlaybookEntry([], { ...makeDraft(0), scarWitnesses: [makeDraft(0).scarWitnesses[0]!] }, { nowIso: '2026-10-12T00:00:00.000Z' }),
    ).toThrow(CraftPlaybookValidationError);

    let entries: readonly CraftPlaybookEntry[] = [];
    for (let i = 1; i <= MAX_ACTIVE_CRAFT_ENTRIES; i += 1) {
      entries = addCraftPlaybookEntry(entries, makeDraft(i), { nowIso: '2026-10-12T00:00:00.000Z' });
    }
    expect(partitionCraftPlaybook(entries).capReached).toBe(true);

    expect(() => addCraftPlaybookEntry(entries, makeDraft(13), { nowIso: '2026-10-15T00:00:00.000Z' })).toThrow(CraftPlaybookCapError);

    const retiredFlow = addCraftPlaybookEntry(entries, makeDraft(13), { nowIso: '2026-10-15T00:00:00.000Z', retireId: 'craft-1' });
    expect(partitionCraftPlaybook(retiredFlow).active).toHaveLength(12);
    expect(partitionCraftPlaybook(retiredFlow).retired).toHaveLength(1);

    const mergedFlow = addCraftPlaybookEntry(entries, makeDraft(13), { nowIso: '2026-10-15T00:00:00.000Z', mergeIntoId: 'craft-2' });
    expect(partitionCraftPlaybook(mergedFlow).active).toHaveLength(12);
    expect(mergedFlow.find(e => e.id === 'craft-2')?.scarWitnessIds.length).toBe(4);

    const graduated = evaluateCraftGraduations(
      entries,
      [{ entryId: 'craft-3', occurredAt: '2026-11-10T00:00:00.000Z', outcome: 'error' }],
      '2026-11-20T00:00:00.000Z',
      28,
    );
    expect(graduated.newlyGraduatedIds).not.toContain('craft-3');
    expect(graduated.newlyGraduatedIds).toContain('craft-1');
    expect(partitionCraftPlaybook(graduated.entries).graduated.length).toBe(11);

    const sheet = buildCraftPocketSheet(entries, '2026-11-20T00:00:00.000Z');
    expect(sheet.pageBudget).toBe(1);
    expect(sheet.items).toHaveLength(12);
  });
});

describe('MAN-10 Quiet Mastery Mirror', () => {
  it('enforces 2-4w cooldown, pairs earliest stuck with unprompted independent step, strips hype/! and badges=[]', () => {
    const pastWitnesses = [
      { workRefId: 'w-old', conceptId: 'kc-1', conceptTitle: '牛顿第二定律！', occurredAt: '2026-10-01T00:00:00.000Z', stuckExcerpt: '正交分解把重力分反了！' },
    ];
    const presentWitnesses = [
      { workRefId: 'w-now', conceptId: 'kc-1', occurredAt: '2026-11-05T00:00:00.000Z', independentStepExcerpt: '太棒了！🎉 独立沿斜面建系并列对 mg sinθ！', unprompted: true },
    ];

    const cooled = projectQuietMasteryMirror({
      pastWitnesses,
      presentWitnesses,
      lastShownAt: '2026-10-25T00:00:00.000Z',
      nowIso: '2026-11-05T00:00:00.000Z',
      cooldownDays: 21,
    });
    expect(cooled.status).toBe('cooldown');

    const ready = projectQuietMasteryMirror({
      pastWitnesses,
      presentWitnesses,
      lastShownAt: '2026-10-10T00:00:00.000Z',
      nowIso: '2026-11-05T00:00:00.000Z',
      cooldownDays: 21,
    });
    expect(ready.status).toBe('ready');
    if (ready.status === 'ready') {
      expect(ready.card.badges).toEqual([]);
      expect(ready.card.weeksAgo).toBe(5);
      expect(ready.card.present.independentStepExcerpt).not.toMatch(/[!！🎉太棒了]/u);
      expect(ready.card.conceptTitle).not.toMatch(/[!！]/u);
    }
    expect(sanitizeQuietMirrorText('恭喜！太棒了🎉 你做对了！')).toBe('你做对了。');
  });
});

describe('MAN-10 textbook-mastery cognition@6.1 enrichment', () => {
  it('exposes envPolicy, crossingAt, retrievability, and canonicalOrigin from beliefs_v2', async () => {
    const scope: TextbookMasteryScope = {
      learner: 'lr1' as LearnerId,
      purpose: 'teaching',
      recipientId: 'lr1',
      asOf: '2026-12-05T00:00:00.000Z',
      clockWatermark: '9' as Tick,
    };
    const anchor: TextbookMasteryEvidenceAnchor = {
      submission: { id: 'sub1' as FactId, rev: 1 as Revision, learner: scope.learner, type: 'activity.workbookAttempt', mode: 'following', accessEpoch: '9' as Tick },
      question: { id: 'q1' as FactId, rev: 1 as Revision, learner: scope.learner, type: 'content.asset', mode: 'following', accessEpoch: '9' as Tick },
      itemId: 'i1',
      href: '/work/sub1',
      recordedAt: '9' as Tick,
      basis: [],
    };
    const ev = { ref: 'sub1#i1', rev: 1, occurred_at: '2026-12-01T00:00:00.000Z', concept_ids: ['kc1'], item_novelty: 'same' as const, help_level: 'independent' as const, outcome: 'correct' as const, claim_ids: [] };
    const result = await readConceptMastery(scope, new Set(['kc1']), [], {
      readEvidence: async () => ({
        completeConceptIds: ['kc1'],
        anchors: [anchor],
        slice: { clock_watermark: scope.clockWatermark, as_of_at: scope.asOf, events: [ev], constraints: { budget_min: null, locks: [], deadlines: [] }, candidate_pool: [] },
      }),
      derive: async (_s, method, slice) => ({
        method_version: `${method.id}@${method.version}`,
        state_vector: [{ state: 'known', concept_id: 'kc1', item_novelty: 'same', representation: null, context: null, method: null, uncertainty: { kind: 'interval', low: 0.7, high: 0.95 }, evidence_refs: slice.events.map(e => ({ ref: e.ref, rev: e.rev })), r_now: 0.88 }],
        beliefs_v2: [{
          kc_id: 'kc1',
          state: 'observed',
          r_now: 0.88,
          env_policy: { knowledge_form: 'principle_invariant', local_scale: 'collapsed', micro_response: 'silent', explanation_depth: 'retrieval_cue' },
          control_state: { mu: 1.5, var: 0.1, sigma2: 0.1, mu_dot: 0, s_long: 20, s_short: 5, r_long: 0.88, r_short: 0.9, r_mrr: 0.88, i_enc: 0.8, i_ret: 0.9, n_indep: 3, max_interval_days: 14, cramming_risk: false, exam_urgency: 0.2, crossing_at: '2026-12-12T00:00:00.000Z' },
        }],
      }),
      reopen: async (_s, witnesses) => witnesses,
    });
    const concept = result.concept('kc1');
    expect(concept.state).toBe('steady');
    if (concept.state !== 'unknown') {
      expect(concept.envPolicy?.local_scale).toBe('collapsed');
      expect(concept.crossingAt).toBe('2026-12-12T00:00:00.000Z');
      expect(concept.retrievability).toBe(0.88);
      expect(concept.canonicalOrigin).toBe('canonical_root');
    }
    expect(deriveCanonicalOrigin({ knowledge_form: 'procedural_derived', local_scale: 'expanded', micro_response: 'hint' })).toBe('derived_on_fly');
  });
});
