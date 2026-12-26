import {studyObjectBasisDigest} from '@mangekyo/module-activity/views/current-object';
import { defineCommand, type CommandContext, type FactWrite } from '@mangekyo/kernel';
import { originalHypothesisObject, matchesBeliefEvidence, saveBeliefCommand } from '../views/belief.ts';
import { claimRef, ClaimInputError } from '../views/claim.ts';
import { verifyTurnQuote } from '../views/claim-witness.ts';
import { matchesAssertionVersion, preservesEvidence } from './memory/assertion-update.ts';
import { beliefInput } from './memory/belief-input.ts';
import { writeTurnClaims } from './memory/claims.ts';
import { memoryAssertionType } from '../views/memory-assertion.ts';
import { extractedUnderstanding, sameUnderstanding } from '../views/understanding.ts';

type BeliefAssertion = ReturnType<typeof beliefInput>['assertions'][number];
type BeliefData = BeliefAssertion['data'];

async function verifyQuote(ctx: CommandContext, quote: BeliefAssertion['quote']) {
  if (!quote) return;
  if (!await verifyTurnQuote(ctx.read, quote))
    throw new ClaimInputError('撤回请求的原话已变更。');
}

async function verifyObjectBasis(ctx: CommandContext, data: BeliefData) {
  const basis = data.belief.objectBasis;
  if (data.scope.kind !== 'object') {
    if (basis) throw new ClaimInputError('通用假设不能携带对象范围。');
    return;
  }
  const objectId = data.scope.object;
  if (!basis?.some(w => w.id === objectId)) throw new ClaimInputError('对象假设缺少原始范围。');
  const bound = await originalHypothesisObject(ctx.read, data);
  if (!bound || !basis.some(w => w.id === objectId && w.rev === bound.rev) ||
      bound.basisDigest !== await studyObjectBasisDigest(basis))
    throw new ClaimInputError('假设范围与原始回合不符。');
  for (const w of basis) {
    const ref = claimRef({id:w.id, rev:w.rev, accessEpoch:w.epoch});
    const fact = await ctx.read.fact(ref.id, w.mode === 'pinned' ? {mode:'pinned',rev:ref.rev} : {mode:'following'});
    if (fact.ref.rev !== w.rev || fact.accessEpoch !== w.epoch || fact.type !== w.type)
      throw new ClaimInputError('对象假设依据已变化。');
  }
}

async function verifySupersedes(
  ctx: CommandContext,
  data: BeliefData,
  supersedes: BeliefData['belief']['supersedes'],
  forgotten: boolean,
) {
  if (!supersedes) {
    if (!data.evidence_refs.some(ref => ref.direction === 'support'))
      throw new ClaimInputError('新假设须有支持证据。');
    return;
  }
  const prior = await ctx.read.fact(supersedes.id, {mode: 'following'});
  if (!matchesAssertionVersion(prior, supersedes)) throw new ClaimInputError('假设版本已变更。');
  const previous = extractedUnderstanding(prior.value);
  if (!previous.belief || previous.belief.forgotten || previous.sticky || !sameUnderstanding(previous, data) ||
      (previous.belief.objectBasis && JSON.stringify(previous.belief.objectBasis) !== JSON.stringify(data.belief.objectBasis)) ||
      (forgotten ? data.evidence_refs.length !== previous.evidence_refs.length
        : data.evidence_refs.length <= previous.evidence_refs.length) ||
      !preservesEvidence(previous, data))
    throw new ClaimInputError('假设核验只能追加证据。');
}

async function verifyEvidence(ctx: CommandContext, data: BeliefData) {
  for (const citation of data.evidence_refs) {
    const fact = await ctx.read.fact(citation.id, {mode: 'following'});
    if (!matchesBeliefEvidence(fact, citation)) throw new ClaimInputError('原始作答或版本已变更。');
  }
}

export default defineCommand({
  type: saveBeliefCommand,
  destructive: false,
  schema: {parse: beliefInput},
  async write(ctx, {claims, assertions}): Promise<readonly FactWrite[]> {
    const writes = [...await writeTurnClaims(ctx, claims)];
    for (const {id, data, quote} of assertions) {
      const {supersedes, forgotten} = data.belief;
      await verifyQuote(ctx, quote);
      await verifyObjectBasis(ctx, data);
      await verifySupersedes(ctx, data, supersedes, forgotten);
      await verifyEvidence(ctx, data);
      const saved = quote ? { ...data, belief: { ...data.belief, quote } } : data;
      writes.push({kind: 'create', id, factType: memoryAssertionType, data: saved, purpose: ['storage', 'teaching']});
    }
    return writes;
  },
});
