import { text, type Witness } from '../../views/memory-evidence.ts';
import { protectedPlaybook, statusFromLift, type Playbook, type PlaybookLiftSummary } from '../../views/playbook.ts';

export type PlaybookGovernanceAction =
  | { readonly action: 'pin' | 'unpin' | 'lock' | 'unlock' | 'clear_ttl' }
  | { readonly action: 'set_ttl'; readonly ttlUntil: string }
  | {
      readonly action: 'edit'; readonly action_how: readonly string[];
      readonly trigger_when?: readonly string[]; readonly counterexamples?: readonly string[];
    };

function uniqueText(items: readonly string[], limit: number) {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const key = item.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
    if (out.length >= limit) break;
  }
  return out;
}

function uniqueWitnesses(items: readonly Witness[]) {
  const seen = new Set<string>();
  return items.filter(item => {
    const key = `${item.id}/${item.rev}/${item.accessEpoch}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function mergePlaybooks(existing: Playbook, incoming: Playbook): Playbook {
  if (existing.polarity !== incoming.polarity) throw new Error('异极经验不能原地合并。');
  if (incoming.version !== 1) throw new Error('合入的新经验须为初版。');
  if (protectedPlaybook(existing) || protectedPlaybook(incoming)) throw new Error('合并需保留学习者本人治理的经验。');
  const { lift: _staleLift, ...content } = existing;
  const action_how = uniqueText([...existing.action_how, ...incoming.action_how], 32);
  return {
    ...content,
    status: 'candidate',
    version: existing.version + 1,
    scope: { ...existing.scope, triggerConcepts: uniqueText([...existing.scope.triggerConcepts, ...incoming.scope.triggerConcepts], 16) },
    action_how,
    strategy_steps: action_how,
    trigger_when: uniqueText([...existing.trigger_when, ...incoming.trigger_when], 32),
    counterexamples: uniqueText([...existing.counterexamples, ...incoming.counterexamples], 32),
    evidence_refs: uniqueWitnesses([...existing.evidence_refs, ...incoming.evidence_refs]),
    dedup_meta: { ...existing.dedup_meta, origin: 'merged', mergeCount: existing.dedup_meta.mergeCount + 1 },
    reflection: {
      ...existing.reflection,
      evidence_refs: uniqueWitnesses([...existing.reflection.evidence_refs, ...incoming.reflection.evidence_refs]),
    },
  };
}

export function applyGovernance(current: Playbook, action: PlaybookGovernanceAction): Playbook {
  const governance = { ...current.governance };
  if (action.action === 'pin') governance.learnerPin = true;
  if (action.action === 'unpin') delete governance.learnerPin;
  if (action.action === 'lock') governance.sticky = true;
  if (action.action === 'unlock') delete governance.sticky;
  if (action.action === 'set_ttl') governance.ttlUntil = action.ttlUntil;
  if (action.action === 'clear_ttl') delete governance.ttlUntil;
  if (action.action !== 'edit') return { ...current, governance };
  const action_how = action.action_how.map(item => text(item));
  if (!action_how.length) throw new Error('修订需要至少一条做法。');
  const { lift: _staleLift, ...withoutLift } = current;
  return {
    ...withoutLift,
    version: current.version + 1,
    action_how,
    strategy_steps: action_how,
    trigger_when: action.trigger_when === undefined ? current.trigger_when : action.trigger_when.map(item => text(item)),
    counterexamples: action.counterexamples === undefined ? current.counterexamples : action.counterexamples.map(item => text(item)),
    dedup_meta: { ...current.dedup_meta, origin: 'learner_explicit', learnerAuthored: true },
    governance,
    status: 'candidate',
  };
}

export function applyLiftTransition(current: Playbook, lift: PlaybookLiftSummary): Playbook {
  return { ...current, status: current.status === 'disputed' ? 'disputed' : statusFromLift(current.polarity, lift.verdict), lift: { ...lift } };
}
