import { describe, expect, it } from 'vitest';
import { factId, learnerId, type FactSnapshot, type Revision, type Tick } from '@mangekyo/kernel';
import { projectSource } from '@mangekyo/module-activity/views/workspace';
import { traverseKnowledgeGraph, type OpenedGraphEdge } from '@mangekyo/module-plan/views/knowledge-traversal';
import { pythonPrerequisites } from '@mangekyo/teaching/python-sdk';
import { collectProposalFactIds } from '../context-b1-regions.ts';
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

  it('S1: step-based classroom projection omits pending step titles', () => {
    const turnId = '01ARZ3NDEKTSV4RRFFQ69G5001';
    const roomFact: FactSnapshot = {
      ref: { learner, id: factId('01ARZ3NDEKTSV4RRFFQ69G5002'), rev: 1 as Revision },
      type: 'activity.classroom',
      purpose: ['teaching'],
      accessEpoch: '0' as Tick,
      value: {
        topic: '勾股定理', minutes: 15, sessionId: turnId, lastTurnId: turnId, status: 'active', plans: [],
        steps: [
          { id: 's1', title: '已讲直觉', status: 'presented', turnId },
          { id: 's2', title: '未讲终极剧透步骤', status: 'pending' },
        ],
      },
    };
    const projected = projectSource(roomFact, { kind: 'whole' }, 'workspace');
    expect(projected?.content).toContain('已讲直觉');
    expect(projected?.content).not.toContain('未讲终极剧透步骤');
  });

  it('S3: collectProposalFactIds recursively gathers nested fact IDs and fails closed on caps/cycles', () => {
    const ids = [
      '01ARZ3NDEKTSV4RRFFQ69G5101', '01ARZ3NDEKTSV4RRFFQ69G5102', '01ARZ3NDEKTSV4RRFFQ69G5103',
      '01ARZ3NDEKTSV4RRFFQ69G5104', '01ARZ3NDEKTSV4RRFFQ69G5105', '01ARZ3NDEKTSV4RRFFQ69G5106',
    ] as const;
    const nested: Record<string, unknown> = {
      paperId: ids[0],
      attemptId: ids[1],
      nested: { materialId: ids[2], scope: { conceptId: ids[3], refs: [{ sourceId: ids[4], turnId: ids[5] }] } },
    };
    nested.self = nested;
    const collected = collectProposalFactIds(nested);
    expect(collected.truncated).toBe(false);
    expect(new Set(collected.ids)).toEqual(new Set(ids));

    let deep: Record<string, unknown> = { id: ids[0] };
    for (let i = 0; i < 16; i += 1) deep = { child: deep };
    expect(collectProposalFactIds(deep).truncated).toBe(true);
  });

  it('C4: pythonPrerequisites stops rescanning a scan-capped side on subsequent pages', async () => {
    const rootId = '01ARZ3NDEKTSV4RRFFQ69G5200';
    const mkEdge = (id: string, toId: string) => ({
      id, rev: 1, from: { fact: { id: rootId, rev: 1 } }, to: { fact: { id: toId, rev: 1 } },
      kind: 'prereq_of', scope: 's',
    });
    const calls: string[] = [];
    const read = async (direction: 'inbound' | 'outbound', _s: unknown, _f: unknown, skip: number) => {
      calls.push(`${direction}:${skip}`);
      if (direction === 'inbound') {
        return {
          conceptRef: { fact: { id: rootId, rev: 1 } },
          results: [{ id: '01ARZ3NDEKTSV4RRFFQ69G5201', rev: 1, title: 'in1', hop: 1 }],
          edges: [mkEdge('01ARZ3NDEKTSV4RRFFQ69E201', '01ARZ3NDEKTSV4RRFFQ69G5201')],
          truncated: true, incomplete: true,
        };
      }
      if (skip === 0) {
        return {
          conceptRef: { fact: { id: rootId, rev: 1 } },
          results: [{ id: '01ARZ3NDEKTSV4RRFFQ69G5202', rev: 1, title: 'out1', hop: 1 }],
          edges: [mkEdge('01ARZ3NDEKTSV4RRFFQ69E202', '01ARZ3NDEKTSV4RRFFQ69G5202')],
          truncated: true, incomplete: true, nextSkipEdges: 1,
        };
      }
      return {
        conceptRef: { fact: { id: rootId, rev: 1 } },
        results: [{ id: '01ARZ3NDEKTSV4RRFFQ69G5203', rev: 1, title: 'out2', hop: 1 }],
        edges: [mkEdge('01ARZ3NDEKTSV4RRFFQ69E203', '01ARZ3NDEKTSV4RRFFQ69G5203')],
        truncated: false, incomplete: false,
      };
    };
    const p1 = await pythonPrerequisites(rootId, 1, read);
    expect(p1.state).toBe('ready');
    if (p1.state !== 'ready') return;
    expect(p1.value.truncated).toBe(true);
    expect(p1.value.incomplete).toBe(true);
    expect(p1.nextPage).toEqual({ inboundSkip: -1, outboundSkip: 1 });

    const p2 = await pythonPrerequisites(rootId, 1, read, p1.nextPage);
    expect(p2.state).toBe('ready');
    if (p2.state !== 'ready') return;
    expect(calls).toEqual(['inbound:0', 'outbound:0', 'outbound:1']);
    expect(p2.value.prerequisites).toEqual([]);
    expect(p2.value.edges.map(e => e.id)).toEqual(['01ARZ3NDEKTSV4RRFFQ69E203']);
    expect(p2.nextPage).toBeUndefined();

    // When both sides hit scan cap, no nextPage is returned while truncated/incomplete stays true.
    const bothCapped = await pythonPrerequisites(rootId, 1, async () => ({
      conceptRef: { fact: { id: rootId, rev: 1 } },
      results: [], edges: [], truncated: true, incomplete: true,
    }));
    expect(bothCapped.state === 'ready' && bothCapped.nextPage).toBeUndefined();
    expect(bothCapped.state === 'ready' && bothCapped.value.truncated).toBe(true);
    expect(bothCapped.state === 'ready' && bothCapped.value.incomplete).toBe(true);
  });
});
