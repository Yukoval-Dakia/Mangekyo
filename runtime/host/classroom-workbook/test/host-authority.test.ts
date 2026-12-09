import { describe, expect, it } from 'vitest';
import { type InteractiveArtifactV2 } from '../../../../surfaces/shared/presentation/index.ts';
import { verifyBridgeStatePatch, verifyBridgeSubmitPayload } from '../host-authority.ts';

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
