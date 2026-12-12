import { expect, it, vi } from 'vitest';
import { factId, learnerId, type FactSnapshot, type Revision, type Tick } from '@mangekyo/kernel';
import { claimRecallValue, managedUnderstanding, workbookRecallValue } from './belief.ts';
import { recallPacket, type RecallRegions } from './recall-packet.ts';
import { claimValue } from './claim.ts';
import { memoryAssertion } from './memory-assertion.ts';
import { extractedUnderstanding, reviewMemoryEvidence, understandingProjection } from './understanding.ts';

const id = factId('01ARZ3NDEKTSV4RRFFQ69G5FB3');
const source = { id: factId('01ARZ3NDEKTSV4RRFFQ69G5FB4'), rev: 1, accessEpoch: '0' };
const fact = (type: string, value: unknown): FactSnapshot => ({
  ref: { learner: learnerId(id), id, rev: 1 as Revision }, type, purpose: ['teaching'],
  accessEpoch: '0' as Tick, value: value as FactSnapshot['value'],
});

it('retains legacy quote evidence and directive fields without exposing object basis', () => {
  const quote = '先不要提示';
  const legacy = fact('companion.claim', { quote, source });
  expect(claimRecallValue(legacy, claimValue(legacy.value), '10', quote, true)).toMatchObject({
    kind: 'legacy', text: null, ttl: null, sticky: true, evidence_refs: [{ ...source, excerpt: quote }],
  });
  const refusal = { goal: '练习', intent_key: 'hint', reopen_condition: { kind: 'at', at: '2026-12-14T00:00:00.000Z' } };
  const current = fact('companion.claim', {
    version: 1, category: 'refusal', authority: 'directive', text: quote, refusal,
    action: 'remember', origin: 'turn', supersedes: null, scope: { kind: 'object', object: source.id, basis: [source] },
    evidence_refs: [{ ...source, excerpt: quote, start: 1 }],
  });
  const recalled = claimRecallValue(current, claimValue(current.value), '11', quote, true);
  expect(recalled).toMatchObject({ kind: 'refusal', category: 'directive', refusal, ttl: null, valid_until: null });
  expect(recalled.scope).toEqual({ kind: 'object', id: source.id });
  expect(recalled.evidence_refs).toEqual(understandingProjection(current)?.evidence_refs);
});

it('retains author, scope and access witnesses for a reviewed workbook answer', () => {
  const scope = { subject: '代数', validUntil: '2026-12-14T00:00:00.000Z' };
  const evidence = [{ ...source, itemId: 'q1', direction: 'support' }];
  const memory = fact('companion.memoryAssertion', { text: '观察', scope, evidence, links: [{ kind: 'source', id: source.id }] });
  const original = fact('activity.workbookAttempt', {});
  const item = {
    fact: { ...original, ref: { ...original.ref, id: source.id } }, ref: source.id,
    content: '1', submittedAt: '2026-12-11T00:00:00.000Z', gradingVersion: 'v1',
  };
  const recall = (author: string) => workbookRecallValue(memory, memoryAssertion(memory.value), [item], [
    { fact_id: source.id, author, tick: '7' },
  ]);
  expect(recall('companion')).toBeUndefined();
  expect(recall('learner')).toMatchObject({
    kind: 'observation', ttl: scope.validUntil, sticky: true, evidence_refs: evidence,
    sources: [{ recordedTick: '7', content: '1', sourceRef: source.id }],
  });
});

it('redacts text, scope and citations without the complete source set', () => {
  const data = extractedUnderstanding({
    version: 2, text: '先估算', kind: 'observation', sticky: false, undo_token: id, ttl: null, scope: { kind: 'general' },
    evidence_refs: [{ ...source, anchor: 'answer', span: { start: 1, end: 4 }, direction: 'support' }],
  });
  expect(managedUnderstanding(id, data, [])).toMatchObject({
    evidenceState: 'unavailable', understanding: { text: null, scope: null, evidence_refs: [] },
  });
  const input = { ref: data.evidence_refs[0]!, kind: 'conversation', quoteOnly: true as const,
    fragments: [{ anchor: 'answer', text: '我先估算。' }] };
  expect(managedUnderstanding(id, data, [input])).toMatchObject({
    evidenceState: 'current', understanding: { text: '先估算', evidence_refs: [{ excerpt: '先估算' }], review: { kind: 'value' } },
  });
});

it('binds pagination to every candidate witness while receipts cover only the selected page', () => {
  const results: RecallRegions<{ id: string; rev: number }> = new Map([['claims', [
    { value: '甲', sent: [{ id: 'a', rev: 1 }] },
    { value: '乙', sent: [{ id: 'b', rev: 2 }] },
    { value: '丙'.repeat(400), sent: [{ id: 'c', rev: 3 }], basis: [{ id: 's', rev: 1 }] },
  ]]]);
  const digest = vi.fn((s: string) => s.includes('"rev":4') ? 'b'.repeat(64) : 'a'.repeat(64));
  const first = recallPacket('management', ['claims'], results, 1024, digest);
  expect(digest).toHaveBeenCalledTimes(2); // One region digest and the final packet digest.
  expect(first.bundle.data.claims).toEqual(['甲', '乙']);
  expect(first.receipt.sent.map(w => w.id)).toEqual(['a', 'b']);
  const page = { region: 'claims' as const, start: 2, basisDigest: 'a'.repeat(64) };
  expect(first.bundle.omitted).toEqual([{ region: 'claims', reason: 'budget', expand: page }]);
  expect(recallPacket('management', ['claims'], results, 2048, digest, page).receipt.sent).toEqual([{ id: 'c', rev: 3 }]);
  results.get('claims')![2]!.basis = [{ id: 's', rev: 4 }];
  const stale = recallPacket('management', ['claims'], results, 2048, digest, page);
  expect(stale.receipt.sent).toEqual([]);
  expect(stale.bundle.omitted).toEqual([{ region: 'claims', reason: 'basis_stale' }]);
});

it('keeps both sides of same-scope conflicts and orders unresolved, broader and missing originals separately', () => {
  const scope = { subject: '数学', activity: '练习' };
  const event = (eventId: string, direction: 'support' | 'contradict' | 'unresolved') => ({
    eventId, direction, scope, assertionId: id, occurredAt: 'unknown', recordedAt: 'unknown', help: { exposed: false as const },
    witness: { factId: eventId, revision: 1, accessEpoch: '0', authorRole: 'learner' as const, sourceVersion: '1' },
  });
  const result = reviewMemoryEvidence({
    requestId: id, assertion: { id, text: '观察', scope },
    evidence: [
      event('z', 'support'), event('c', 'contradict'), event('d', 'unresolved'), event('e', 'support'), event('z', 'support'),
      { ...event('b', 'support'), scope: { subject: '数学' } }, { ...event('a', 'support'), originGroupId: 'lost' },
    ],
  });
  expect(result).toMatchObject({
    kind: 'value', value: {
      outcome: { kind: 'unresolved' },
      findings: {
        supporting: [{ kind: 'support', eventIds: ['e', 'z'] }],
        contradicting: [{ kind: 'contradict', eventIds: ['c'] }],
        unresolved: [{ eventIds: ['d'] }, { eventIds: ['b'] }, { eventIds: ['a'] }],
      },
    },
  });
});
