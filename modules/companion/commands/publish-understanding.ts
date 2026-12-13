import { defineCommand, type FactSnapshot, type FactWrite } from '@mangekyo/kernel';
import { activityEvidence, hasLinkedAttempt, reopenLinkedCitation } from '../views/activity-evidence.ts';
import { claimId, claimRecord, claimRef, ClaimInputError } from '../views/claim.ts';
import { memoryAssertionType } from '../views/memory-assertion.ts';
import { researchPurpose } from '../views/research.ts';
import {
  questionObservation, extractedUnderstanding, opensCitation, publishUnderstandingCommand, sameUnderstanding, type ActivityCitation,
} from '../views/understanding.ts';
import { matchesAssertionVersion, preservesEvidence } from './memory/assertion-update.ts';
import { allowsTeaching } from './memory/claims.ts';

function verifiedSource(fact: FactSnapshot, citation: ActivityCitation, linked: boolean) {
  const evidence = activityEvidence(fact, linked ? citation.anchor : undefined);
  const source = evidence && { ...evidence, ref: { ...fact.ref, accessEpoch: fact.accessEpoch } };
  if (!source || !opensCitation(source, citation)) throw new ClaimInputError('活动证据已变更。');
  return source;
}

export default defineCommand({
  type: publishUnderstandingCommand,
  destructive: false,
  schema: { parse(value: unknown) {
    const {entries} = claimRecord(value);
    if (!Array.isArray(entries) || !entries.length || entries.length > 4) throw new ClaimInputError('抽取批次无效。');
    return entries.map(entry => {
      const {id, data, prior} = claimRecord(entry);
      return {id: claimId(id), data: extractedUnderstanding(data), prior: prior === null ? null : claimRef(prior)};
    });
  } },
  async write(ctx, entries): Promise<readonly FactWrite[]> {
    const writes: FactWrite[] = [];
    for (const {id, data, prior} of entries) {
      if (data.kind === 'misconception') throw new ClaimInputError('错因请随作答或订正记录。');
      if (data.sticky || (data.ttl && data.ttl <= new Date().toISOString()))
        throw new ClaimInputError('抽取结果已失效或由本人管理。');
      let teaching = true;
      let quoteOnly = false;
      for (const citation of data.evidence_refs) {
        const fact = await ctx.read.fact(citation.id, {mode: 'following'});
        const linked = hasLinkedAttempt(fact) && citation.basis_digest !== undefined;
        if (citation.question_evidence && !linked) throw new ClaimInputError('题项见证与活动不匹配。');
        if (linked) {
          const proof = await reopenLinkedCitation(ctx.read, citation);
          if (!proof) throw new ClaimInputError('来源题依据已变更。');
          teaching &&= proof.teaching;
        }
        const source = verifiedSource(fact, citation, linked);
        if (source.quoteOnly) {
          if (!citation.span || data.kind !== 'observation' || prior || data.evidence_refs.length !== 1)
            throw new ClaimInputError('本轮原话只支持带精确范围的观察。');
          quoteOnly = true;
        }
        if (citation.question_evidence && questionObservation(source, citation, data) !== data.text)
          throw new ClaimInputError('题项观察须与实际作答和客观评阅一致。');
        teaching &&= allowsTeaching(fact);
      }
      if (prior) {
        const current = await ctx.read.fact(id, {mode: 'following'});
        const original = extractedUnderstanding(current.value);
        if (prior.id !== id || !matchesAssertionVersion(current, prior) || original.sticky ||
            current.purpose.includes('teaching') !== teaching ||
            !sameUnderstanding(original, data) || original.undo_token !== data.undo_token ||
            data.evidence_refs.length !== original.evidence_refs.length + 1 || !preservesEvidence(original, data))
          throw new ClaimInputError('被核验的理解或用途已变更。');
        writes.push({kind: 'revise', id, expectedRev: prior.rev, data});
      } else {
        writes.push({kind: 'create', id, factType: memoryAssertionType, data,
          purpose: quoteOnly ? ['storage'] : ['storage', researchPurpose, ...(teaching ? ['teaching'] : [])]});
      }
    }
    return writes;
  },
});
