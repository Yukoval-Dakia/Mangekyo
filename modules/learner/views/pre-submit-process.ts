import type { FactSnapshot } from '@mangekyo/kernel';
import { allows } from './memory-evidence.ts';

// 只采信提交命令核验后的过程。旧卷仅保留整卷布尔证据，不能反推题位。
export function preSubmitRevisionWitness(fact: FactSnapshot, purpose: string) {
  const {value} = fact;
  if (fact.type !== 'activity.workbookAttempt' || !allows(fact.purpose, purpose) || !value ||
      typeof value !== 'object' || Array.isArray(value)) return;
  const revised = 'process' in value && Array.isArray(value.process) &&
    value.process.some(event => event?.kind === 'revision' && typeof event.itemId === 'string');
  if (!revised && !('preSubmitRevised' in value && value.preSubmitRevised === true)) return;
  return {id: fact.ref.id, rev: fact.ref.rev, accessEpoch: fact.accessEpoch};
}
