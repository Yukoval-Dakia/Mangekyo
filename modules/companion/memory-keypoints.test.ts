import { expect, it } from 'vitest';
import { assembleKeypointBrief, type KeypointCandidate } from './views/memory-keypoints.ts';
import { recallPacket } from './views/recall-packet.ts';

it('MAN-674 先复核所有见证再裁剪引用，空组仅报告缺口，不把审计依据当成已发送内容', () => {
  const basis = Array.from({ length: 673 }, (_, index) => ({ id: 'ref-' + index, rev: 1 }));
  const point: KeypointCandidate = {
    text: '先列方程', topic: 'context', state: 'explicit', lane: 'soft', why: '本人记录',
    truncated: false, priority: 1, sourceRefs: basis,
  };
  const brief = (held: string[]) => assembleKeypointBrief({ candidates: [point], held: new Set(held) });
  expect(brief([]).keypoints[0]?.sourceRefs).toEqual(basis.slice(0, 3));
  const blocked = brief([basis.at(-1)!.id]);
  expect(blocked.keypoints).toHaveLength(0);
  const packet = recallPacket('tutoring', ['keypoints'], new Map([['keypoints', [{
    value: { keypoints: [], witnessFactIds: basis.map(ref => ref.id) }, basis, sent: [],
  }]]]), 16384, text => text, undefined, blocked.omissions, true);
  expect(packet.bundle.omitted).toContainEqual({
    region: 'keypoints', reason: 'unknown', cause: 'no_eligible_keypoints',
  });
  expect(packet.receipt.opened).toHaveLength(673);
  expect(packet.receipt.basis).toEqual([]);
  expect(packet.receipt.bytes).toBeLessThan(512);
  expect(packet.context).not.toContain(basis[0]!.id);
  const partial = recallPacket('tutoring', ['keypoints'], new Map([['keypoints', [{
    value: { keypoints: [{ text: point.text, sourceRefs: basis }], witnessFactIds: basis.map(ref => ref.id) },
    basis, sent: [basis[0]!],
  }]]]), 16384, text => text, undefined, undefined, true);
  expect(partial.bundle.data.keypoints).toEqual([{ keypoints: [{ text: point.text, sourceRefs: basis.slice(0, 3) }] }]);
  expect(partial.receipt.basis).toHaveLength(673);
});
