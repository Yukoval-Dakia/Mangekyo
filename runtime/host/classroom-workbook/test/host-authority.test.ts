import { describe, expect, it } from 'vitest';
import { type InteractiveArtifactV2 } from '../../../../surfaces/shared/presentation/index.ts';
import { learnerId } from '@mangekyo/kernel';
import { handleArtifactIntent, projectArtifactMountState, verifyBridgeStatePatch, verifyBridgeSubmitPayload } from '../host-authority.ts';

const view: InteractiveArtifactV2 = {
  version: 2,
  id: 'bridge-view',
  revision: 'r1',
  title: '桥接校验',
  fallback: '用于宿主侧桥接载荷校验。',
  sections: [
    {
      id: 's1',
      title: '节',
      layout: 'stack',
      nodes: [{ kind: 'text', id: 't1', text: '正文' }],
    },
  ],
  capture: { slots: [{ id: 'ans', label: '答案', kind: 'quantity', required: true }] },
};

describe('MangekyoBridge host validation', () => {
  it('accepts safe state patches and binds them to the authorized view', () => {
    const result = verifyBridgeStatePatch(view, { theta1: 41.8 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.state).toMatchObject({
      artifactId: 'bridge-view',
      revision: 'r1',
      stateJson: { theta1: 41.8 },
    });
    expect(Number.isNaN(Date.parse(result.state.updatedAt))).toBe(false);
  });

  it('enforces required capture slots on submit', () => {
    expect(verifyBridgeSubmitPayload(view, {}).ok).toBe(false);
    const result = verifyBridgeSubmitPayload(view, { ans: 41.8 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.submit).toEqual({
      artifactId: 'bridge-view',
      revision: 'r1',
      capturePayload: { ans: 41.8 },
    });
  });

  it('rejects prototype, circular, non-finite, and oversized payloads', () => {
    const protoObj = JSON.parse('{"__proto__":{"polluted":true}}');
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(verifyBridgeStatePatch(view, protoObj).ok).toBe(false);
    expect(verifyBridgeStatePatch(view, { nested: { prototype: 1 } }).ok).toBe(false);
    expect(verifyBridgeStatePatch(view, circular).ok).toBe(false);
    expect(verifyBridgeStatePatch(view, { x: Number.NaN }).ok).toBe(false);
    expect(verifyBridgeSubmitPayload(view, { x: Number.POSITIVE_INFINITY }).ok).toBe(false);
    // 6,000 CJK chars = 18,000 UTF-8 bytes (> 16,384) despite UTF-16 length ~6,010
    expect(verifyBridgeStatePatch(view, { note: '测'.repeat(6000) }).ok).toBe(false);
    expect(verifyBridgeSubmitPayload(view, { note: '测'.repeat(6000) }).ok).toBe(false);
  });
});

it('逐步核对步进来源、选项与终值，截断只放宽未知的初值', async () => {
  const { mount, grant } = projectArtifactMountState({
    version: 1, id: 'lab', revision: 'r1', title: '量筒', fallback: '记录体积',
    sections: [{ id: 'bench', title: '实验台', layout: 'stack', nodes: [
      { kind: 'range', id: 'v', label: '体积', values: [0, 5, 10], initial: 0, unit: 'ml' },
      { kind: 'scene', id: 'apparatus', label: '器材', description: '加水', width: 220, height: 180, objects: [
        { kind: 'stepTarget', id: 'tap', label: '加水', source: 'v', x: 80, y: 60 },
      ] },
      { kind: 'selection', id: 's', label: '选择', layout: 'beats', selected: ['a'], tail: '',
        items: [{ id: 'a', label: '甲' }, { id: 'b', label: '乙' }] },
      { kind: 'action', id: 'log', label: '记录', intent: 'explore', inputs: ['v', 's'] },
    ] }],
  }, null, [], { learnerId: learnerId('01KFS4AAA00000000000000000'), sessionId: 'session', turnId: 'turn', mountId: 'mount' });
  const replay = (steps: unknown[], omitted = 0) => handleArtifactIntent(mount, grant, {
    version: 1, requestId: 'request1', mountId: mount.mountId, baseStateRev: 0,
    action: {
      version: 1, artifactId: 'lab', revision: 'r1', nodeId: 'log', intent: 'explore', trace: { omitted, steps },
      answers: { v: { kind: 'quantity', value: 10, unit: 'ml' }, s: { kind: 'selection', ids: ['b'] } },
    },
  });
  const add = { kind: 'adjust', nodeId: 'v', objectId: 'tap', value: 5, unit: 'ml' };
  const full = { ...add, value: 10 };
  const off = { kind: 'toggle', nodeId: 's', objectId: 'a', selected: false };
  const on = { ...off, objectId: 'b', selected: true };
  const slide = { kind: 'adjust', nodeId: 'v', value: 10, unit: 'ml' };
  expect(await replay([slide, off, on])).toMatchObject({ ok: true });
  expect(await replay([], 1)).toMatchObject({ ok: true, request: { traceStatus: 'truncated' } });
  expect(await replay([add, full, off, on])).toMatchObject({ ok: true, request: { traceStatus: 'reported' } });
  expect(await replay([full, on], 2)).toMatchObject({ ok: true, request: { traceStatus: 'truncated' } });
  for (const steps of [[full, off, on], [add, full, on], [add, off, on], [add, full, off, off, on]]) {
    expect(await replay(steps)).toEqual({ ok: false, code: 'invalid-trace' });
  }
  for (const steps of [
    [{ ...full, objectId: 'fake' }], [add], [on, on], [{ ...off, selected: true }], [full, full],
    [{ ...add, value: 0 }, add, full], [{ ...slide, unit: 'cm' }], [{ ...slide, objectId: null }], [{ ...on, nodeId: 'v' }],
  ]) {
    expect(await replay(steps, 1)).toEqual({ ok: false, code: 'invalid-trace' });
  }
});
