import type { Directive } from '@mangekyo/kernel';
import { blocksRefusal, effectiveDirective } from '@mangekyo/module-learner/facts/cognition';

export type ScoutWork = {
  readonly ref: string;
  readonly goal: string;
  readonly intent_key: string;
  readonly priority: 'P0' | 'P1';
  readonly family: 'reactive' | 'prep' | 'maintenance' | 'deep_analyst';
  readonly autonomyTier: 1 | 2 | 3 | 4;
  readonly gardening?: boolean;
};

export type ScoutDecision =
  | { kind: 'noop'; reason: 'quiet' | 'foreground_active' | 'budget' | 'care_paused' }
  | { kind: 'cancel_work'; ref: string }
  | { kind: 'upsert_work'; work: ScoutWork; autonomy: 'green' | 'yellow' | 'red' };

export function decideScoutWork(input: {
  now: string;
  carePaused: boolean;
  foregroundActive: boolean;
  maintenanceBudget: number;
  obsolete: readonly string[];
  candidates: readonly ScoutWork[];
  directives: readonly Directive<unknown, unknown>[];
  learnerRequestedIntent?: string;
}): ScoutDecision {
  if (input.carePaused) return { kind: 'noop', reason: 'care_paused' };
  const obsolete = input.obsolete[0];
  if (obsolete) return { kind: 'cancel_work', ref: obsolete };

  const eligible = input.candidates.filter(work => !input.directives.some(directive =>
    directive.kind === 'refusal' && effectiveDirective(directive, { validAt: input.now, knownAt: input.now }) &&
    blocksRefusal(directive.refusal, {
      goal: work.goal,
      intent_key: work.intent_key,
      at: input.now,
      learnerRequested: input.learnerRequestedIntent === work.intent_key,
    })));
  const work = eligible.find(candidate => candidate.priority === 'P0') ?? eligible[0];
  if (!work) return { kind: 'noop', reason: 'quiet' };
  if (work.priority === 'P1' && input.foregroundActive) return { kind: 'noop', reason: 'foreground_active' };
  if (work.priority === 'P1' && !(input.maintenanceBudget >= 1)) return { kind: 'noop', reason: 'budget' };
  const autonomy = work.autonomyTier >= 3 ? 'red' : work.gardening ? 'yellow' : 'green';
  return { kind: 'upsert_work', work, autonomy };
}
