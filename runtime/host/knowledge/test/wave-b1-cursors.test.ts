import { describe, expect, it } from 'vitest';
import { factId, learnerId, type FactSnapshot, type Revision, type Tick } from '@mangekyo/kernel';
import { projectSource } from '@mangekyo/module-activity/views/workspace';
import { traverseKnowledgeGraph, type OpenedGraphEdge } from '@mangekyo/module-plan/views/knowledge-traversal';
import { pythonPrerequisites } from '@mangekyo/teaching/python-sdk';
import { collectProposalFactIds } from '../context-b1-regions.ts';
import { decodeReadCursor, encodeReadCursor, isReadCursorSyntax, READ_CURSOR_MAX_LENGTH } from '../read-cursor.ts';

const learner = learnerId('01ARZ3NDEKTSV4RRFFQ69G5FA0');
const idOf = (suffix: string) => `01ARZ3NDEKTSV4RRFFQ69G${suffix}`;
const snap = (id: string, rev = 1): FactSnapshot => ({
  ref: { learner, id: factId(id), rev: rev as Revision }, type: 'content.asset',
  value: { kind: 'concept', title: id }, purpose: ['teaching'], accessEpoch: '1' as Tick,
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
    const parts = cursor.split('.');
    const flippedMac = (parts[2]![0] === 'A' ? 'B' : 'A') + parts[2]!.slice(1);
    const forgedPayload = Buffer.from(JSON.stringify({ o: 999 })).toString('base64url');
    for (const [raw, auth, code] of [
      [cursor, authB, 'basis_stale'],
      [`${parts[0]}.${parts[1]}.${flippedMac}`, authA, 'basis_stale'],
      [`rc1.${forgedPayload}.${parts[2]}`, authA, 'basis_stale'],
      ['not-a-cursor', authA, 'invalid_args'],
      ['x'.repeat(READ_CURSOR_MAX_LENGTH + 1), authA, 'invalid_args'],
    ] as const) expect(decodeReadCursor(raw, auth, parse)).toMatchObject({ ok: false, code });
  });

  it('paginates past 64 edges to edge #65+ with exact deduplication and byte/scan caps', async () => {
    const rootId = idOf('5000');
    const rootFact = snap(rootId);
    const rootNode = node(rootId);
    type NodeVal = ReturnType<typeof node>;
    type Ref = { fact: { id: string; rev: number } };
    const allEdges: OpenedGraphEdge<NodeVal, { id: string; from: Ref; to: Ref }, readonly [FactSnapshot]>[] =
      Array.from({ length: 70 }, (_, i) => {
        const n = String(i + 1).padStart(3, '0');
        const targetId = idOf('5' + n);
        const edgeId = `01ARZ3NDEKTSV4RRFFQ69E5${n}`;
        return {
          value: { id: edgeId, from: rootNode.sourceRef, to: { fact: { id: targetId, rev: 1 } } },
          from: rootNode, to: node(targetId), opened: [[rootFact], [snap(targetId)]] as const,
        };
      });
    const nextEdges = async function* (_eps: readonly { id: string; rev: number }[], seen: ReadonlySet<string>) {
      for (const edge of allEdges) if (!seen.has(edge.value.id)) yield edge;
    };
    const matchNode = (source: NodeVal, _fact: FactSnapshot, hop: number) =>
      ({ kind: 'accept' as const, value: { id: source.sourceRef.fact.id, hop } });
    const run = (opts: Parameters<typeof traverseKnowledgeGraph>[5]) =>
      traverseKnowledgeGraph({ hops: 1, direction: 'outbound' }, rootNode, rootFact, nextEdges, matchNode, opts);

    const page1 = await run({ skipEdges: 0, pageLimit: 64 });
    expect([page1.edges.length, page1.truncated, page1.incomplete, page1.nextSkipEdges]).toEqual([64, true, true, 64]);
    const page2 = await run({ skipEdges: page1.nextSkipEdges!, pageLimit: 64 });
    expect([page2.edges.length, page2.truncated, page2.incomplete, page2.nextSkipEdges])
      .toEqual([6, false, false, undefined]);
    const edgeIds = [...page1.edges, ...page2.edges].map(e => e.id);
    expect([new Set(edgeIds).size, edgeIds[64], new Set([...page1.results, ...page2.results].map(r => r.id)).size])
      .toEqual([70, allEdges[64]!.value.id, 71]);

    const small1 = await run({ skipEdges: 0, pageLimit: 64, maxBytes: 1200 });
    expect([small1.truncated, small1.edges.length > 0, small1.edges.length < 64, small1.nextSkipEdges])
      .toEqual([true, true, true, small1.edges.length]);
    const capped = await run({ skipEdges: 0, pageLimit: 64, maxScanEdges: 65 });
    expect([capped.truncated, capped.incomplete]).toEqual([true, true]);
  });

  it('S1: step-based classroom projection omits pending step titles', () => {
    const turnId = idOf('5001');
    const projected = projectSource({
      ref: { learner, id: factId(idOf('5002')), rev: 1 as Revision },
      type: 'activity.classroom', purpose: ['teaching'], accessEpoch: '0' as Tick,
      value: {
        topic: '勾股定理', minutes: 15, sessionId: turnId, lastTurnId: turnId, status: 'active', plans: [],
        steps: [
          { id: 's1', title: '已讲直觉', status: 'presented', turnId },
          { id: 's2', title: '未讲终极剧透步骤', status: 'pending' },
        ],
      },
    }, { kind: 'whole' }, 'workspace');
    expect(projected?.content).toContain('已讲直觉');
    expect(projected?.content).not.toContain('未讲终极剧透步骤');
  });

  it('S3: collectProposalFactIds recursively gathers nested fact IDs and fails closed on caps/cycles', () => {
    const ids = [1, 2, 3, 4, 5, 6].map(n => idOf(`510${n}`));
    const nested: Record<string, unknown> = {
      paperId: ids[0], attemptId: ids[1],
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
    const rootId = idOf('5200');
    const conceptRef = { fact: { id: rootId, rev: 1 } };
    const mkPage = (
      resId: string, title: string, edgeId: string, truncated: boolean, nextSkipEdges?: number,
    ) => ({
      conceptRef, results: [{ id: resId, rev: 1, title, hop: 1 }],
      edges: [{ id: edgeId, rev: 1, from: conceptRef, to: { fact: { id: resId, rev: 1 } },
        kind: 'prereq_of', scope: 's' }],
      truncated, incomplete: truncated, ...(nextSkipEdges === undefined ? {} : { nextSkipEdges }),
    });
    const calls: string[] = [];
    const read = async (direction: 'inbound' | 'outbound', _s: unknown, _f: unknown, skip: number) => {
      calls.push(`${direction}:${skip}`);
      if (direction === 'inbound') return mkPage(idOf('5201'), 'in1', '01ARZ3NDEKTSV4RRFFQ69E201', true);
      if (skip === 0) return mkPage(idOf('5202'), 'out1', '01ARZ3NDEKTSV4RRFFQ69E202', true, 1);
      return mkPage(idOf('5203'), 'out2', '01ARZ3NDEKTSV4RRFFQ69E203', false);
    };
    const p1 = await pythonPrerequisites(rootId, 1, read);
    expect(p1).toMatchObject({
      state: 'ready', value: { truncated: true, incomplete: true }, nextPage: { inboundSkip: -1, outboundSkip: 1 },
    });
    if (p1.state !== 'ready') return;
    const p2 = await pythonPrerequisites(rootId, 1, read, p1.nextPage);
    expect(p2).toMatchObject({
      state: 'ready', value: { prerequisites: [], edges: [{ id: '01ARZ3NDEKTSV4RRFFQ69E203' }] },
    });
    expect(p2.state === 'ready' && p2.nextPage).toBeUndefined();
    expect(calls).toEqual(['inbound:0', 'outbound:0', 'outbound:1']);

    const bothCapped = await pythonPrerequisites(rootId, 1, async () => ({
      conceptRef, results: [], edges: [], truncated: true, incomplete: true,
    }));
    expect(bothCapped).toMatchObject({ state: 'ready', value: { truncated: true, incomplete: true } });
    expect(bothCapped.state === 'ready' && bothCapped.nextPage).toBeUndefined();
  });
});
