import { claimEvidence, claimId, ClaimInputError, claimRecord, structuredClaim } from '../../views/claim.ts';
import { extractedUnderstanding } from '../../views/understanding.ts';

function turnDirectives(entries: unknown[]) {
  const parsed = entries.map(entry => {
    const { id, data } = claimRecord(entry);
    const value = structuredClaim(data);
    if (value.origin !== 'turn') throw new ClaimInputError('仅接受对话证据。');
    return { id: claimId(id), data: value };
  });
  if (new Set(parsed.map(e => e.data.evidence_refs[0]!.id)).size !== 1) throw new ClaimInputError('一次记忆命令只能引用一个回合。');
  const predecessors = parsed.flatMap(e => e.data.supersedes ? [e.data.supersedes.id] : []);
  if (new Set(predecessors).size !== predecessors.length) throw new ClaimInputError('同轮只能变更该记忆一次。');
  return parsed;
}

export function beliefInput(input: unknown) {
  const { turn, directives, hypotheses } = claimRecord(input);
  const turnId = claimId(turn);
  if (!Array.isArray(directives) || !Array.isArray(hypotheses) ||
      (!directives.length && !hypotheses.length) || directives.length + hypotheses.length > 12) {
    throw new ClaimInputError('每轮可保存 1–12 项 Belief。');
  }
  const claims = directives.length ? turnDirectives(directives) : [];
  for (const { data } of claims) {
    const ev = data.evidence_refs[0]!;
    if (data.authority !== 'directive' || ev.id !== turnId || (data.action !== 'forget' && data.text !== ev.excerpt)) {
      throw new ClaimInputError('主权规则须保存本轮逐字原话。');
    }
  }
  const assertions = hypotheses.map(value => {
    const entry = claimRecord(value);
    const data = extractedUnderstanding(entry.data);
    if (data.kind === 'misconception') throw new ClaimInputError('错因请随作答或订正记录。');
    const quote = entry.quote === null ? null : claimEvidence(entry.quote);
    if (data.belief?.turn !== turnId || data.sticky || (data.belief.forgotten ? quote?.id !== turnId : quote !== null)) {
      throw new ClaimInputError('假设变更缺少当前回合依据。');
    }
    return { id: claimId(entry.id), data: { ...data, belief: data.belief }, quote };
  });
  const targets = [...claims.map(e => e.data.supersedes?.id), ...assertions.map(e => e.data.belief.supersedes?.id)].filter(Boolean);
  if (new Set(targets).size !== targets.length) throw new ClaimInputError('同轮只能变更该记忆一次。');
  return { claims, assertions };
}
