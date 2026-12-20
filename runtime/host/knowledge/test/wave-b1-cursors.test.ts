import { describe, expect, it } from 'vitest';
import { factId, learnerId, type FactSnapshot, type Revision, type Tick } from '@mangekyo/kernel';
import { traverseKnowledgeGraph, type OpenedGraphEdge } from '@mangekyo/module-plan/views/knowledge-traversal';
import { decodeReadCursor, encodeReadCursor, isReadCursorSyntax, READ_CURSOR_MAX_LENGTH } from '../read-cursor.ts';

const learner = learnerId('01ARZ3NDEKTSV4RRFFQ69G5FA0');

const snap = (id: string, rev = 1): FactSnapshot => ({
  ref: { learner, id: factId(id), rev: rev as Revision },
  type: 'content.asset',
  value: { kind: 'concept', title: id },
  purpose: ['teaching'],
  accessEpoch: '1' as Tick,
});

const node = (id: string, rev = 1) => ({ sourceRef: { fact: { id, rev } } });

describe('MAN-633 B1 read-cursor & knowledge-traversal unit contracts', () => {
  it('enforces HMAC binding, syntax caps, and fail-closed rejection on tampering', () => {
    const parse = (raw: unknown) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
      const o = (raw as Record<string, unknown>).o;
      return typeof o === 'number' && Number.isSafeInteger(o) && o >= 0 ? { o } : undefined;
    };
    const authA = 'a'.repeat(64);
    const authB = 'b'.repeat(64);
    const cursor = encodeReadCursor(authA, { o: 256 });
    expect(isReadCursorSyntax(cursor)).toBe(true);
    expect(decodeReadCursor(cursor, authA, parse)).toEqual({ ok: true, payload: { o: 256 } });
    // Cross-authority / changed epoch / revoked purpose / altered query digest -> basis_stale.
    expect(decodeReadCursor(cursor, authB, parse)).toMatchObject({ ok: false, code: 'basis_stale' });
    // Tampered MAC -> basis_stale.
    const parts = cursor.split('.');
    const flippedMac = (parts[2]![0] === 'A' ? 'B' : 'A') + parts[2]!.slice(1);
    expect(decodeReadCursor(`${parts[0]}.${parts[1]}.${flippedMac}`, authA, parse)).toMatchObject({
      ok: false, code: 'basis_stale',
    });
    // Tampered payload -> basis_stale (MAC mismatch).
    const forgedPayload = Buffer.from(JSON.stringify({ o: 999 })).toString('base64url');
    expect(decodeReadCursor(`rc1.${forgedPayload}.${parts[2]}`, authA, parse)).toMatchObject({
      ok: false, code: 'basis_stale',
    });
    // Oversized or malformed -> invalid_args.
    expect(decodeReadCursor('not-a-cursor', authA, parse)).toMatchObject({ ok: false, code: 'invalid_args' });
    expect(decodeReadCursor('x'.repeat(READ_CURSOR_MAX_LENGTH + 1), authA, parse)).toMatchObject({
      ok: false, code: 'invalid_args',
    });
  });

  it('paginates past 64 edges to edge #65+ with exact deduplication and byte/scan caps', async () => {
    const rootId = '01ARZ3NDEKTSV4RRFFQ69G5000';
    const rootFact = snap(rootId);
    const rootNode = node(rootId);
    type NodeVal = ReturnType<typeof node>;
    type Ref = { fact: { id: string; rev: number } };
    type EdgeVal = { id: string; from: Ref; to: Ref };
    const allEdges: OpenedGraphEdge<NodeVal, EdgeVal, readonly [FactSnapshot]>[] = Array.from(
      { length: 70 },
      (_, i) => {
      const targetId = `01ARZ3NDEKTSV4RRFFQ69G5${String(i + 1).padStart(3, '0')}`;
      const edgeId = `01ARZ3NDEKTSV4RRFFQ69E5${String(i + 1).padStart(3, '0')}`;
      const targetFact = snap(targetId);
      return {
        value: { id: edgeId, from: rootNode.sourceRef, to: { fact: { id: targetId, rev: 1 } } },
        from: rootNode,
        to: node(targetId),
        opened: [[rootFact], [targetFact]] as const,
      };
    });
    const nextEdges = async function* (_endpoints: readonly { id: string; rev: number }[], seen: ReadonlySet<string>) {
      for (const edge of allEdges) if (!seen.has(edge.value.id)) yield edge;
    };
    const matchNode = (source: NodeVal, _fact: FactSnapshot, hop: number) =>
      ({ kind: 'accept' as const, value: { id: source.sourceRef.fact.id, hop } });

    const page1 = await traverseKnowledgeGraph(
      { hops: 1, direction: 'outbound' }, rootNode, rootFact, nextEdges, matchNode, { skipEdges: 0, pageLimit: 64 },
    );
    expect(page1.edges).toHaveLength(64);
    expect(page1.truncated).toBe(true);
    expect(page1.incomplete).toBe(true);
    expect(page1.nextSkipEdges).toBe(64);

    const page2 = await traverseKnowledgeGraph(
      { hops: 1, direction: 'outbound' }, rootNode, rootFact, nextEdges, matchNode,
      { skipEdges: page1.nextSkipEdges!, pageLimit: 64 },
    );
    expect(page2.edges).toHaveLength(6);
    expect(page2.truncated).toBe(false);
    expect(page2.incomplete).toBe(false);
    expect(page2.nextSkipEdges).toBeUndefined();

    const edgeIds = [...page1.edges, ...page2.edges].map(e => e.id);
    expect(new Set(edgeIds).size).toBe(70);
    expect(edgeIds[64]).toBe(allEdges[64]!.value.id);
    const nodeIds = [...page1.results, ...page2.results].map(r => r.id);
    expect(new Set(nodeIds).size).toBe(71);

    // Byte cap stops early and continues cleanly without duplicates.
    const small1 = await traverseKnowledgeGraph(
      { hops: 1, direction: 'outbound' }, rootNode, rootFact, nextEdges, matchNode,
      { skipEdges: 0, pageLimit: 64, maxBytes: 1200 },
    );
    expect(small1.truncated).toBe(true);
    expect(small1.edges.length).toBeGreaterThan(0);
    expect(small1.edges.length).toBeLessThan(64);
    expect(small1.nextSkipEdges).toBe(small1.edges.length);

    // Scan cap flags incomplete without infinite continuation.
    const capped = await traverseKnowledgeGraph(
      { hops: 1, direction: 'outbound' }, rootNode, rootFact, nextEdges, matchNode,
      { skipEdges: 0, pageLimit: 64, maxScanEdges: 65 },
    );
    expect(capped.truncated).toBe(true);
    expect(capped.incomplete).toBe(true);
  });
});
