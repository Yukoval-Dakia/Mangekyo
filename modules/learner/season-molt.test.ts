import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  buildDualLayerMindCapsule, canonicalCapsuleDigestPayload, MIND_CAPSULE_SCHEMA_VERSION,
  planSeasonMolt, verifyMindCapsuleReplay, type DualLayerMindCapsule,
} from './views/season-molt.ts';

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

describe('planSeasonMolt', () => {
  it('retires stale grade/expired assumptions while protecting sticky pins and cross-year verified playbooks', () => {
    const plan = planSeasonMolt({
      seasonLabel: '2026-秋',
      retiredGradePrefix: '高一',
      nowIso: '2026-09-01T00:00:00.000Z',
      beliefs: [
        { id: 'b-grade', kind: 'assumption', text: '高一期中前需要每天刷基础题', scope: '高一数学' },
        { id: 'b-expired', kind: 'directive', text: '临时冲刺规则', validUntil: '2026-08-01T00:00:00.000Z' },
        { id: 'b-old-hyp', kind: 'hypothesis', text: '受力图容易漏摩擦力', recordedAt: '2026-01-10T00:00:00.000Z' },
        { id: 'b-fresh', kind: 'hypothesis', text: '近期导数极值分类讨论清晰', recordedAt: '2026-08-25T00:00:00.000Z' },
        { id: 'b-sticky', kind: 'directive', text: '高一立下的长期原则：先问思路再给答案', scope: '高一', sticky: true },
        { id: 'pb-verified', kind: 'playbook', text: '画图先行', scope: '高一物理' },
      ],
      playbooks: [
        { id: 'pb-verified', strategyId: 'draw-first', verifiedStatus: 'verified', actionHow: ['先画示意图再列式'] },
        { id: 'pb-lift', strategyId: 'reverse-check', liftMuHat: 0.14, liftProbPositive: 0.88, actionHow: ['提交前反向代入验算'] },
        { id: 'pb-sticky', strategyId: 'learner-pin', sticky: true, actionHow: ['错题用红笔写触发条件'] },
        { id: 'pb-demoted', strategyId: 'bad-habit', status: 'demoted', liftMuHat: -0.1, actionHow: ['直接看答案'] },
      ],
    });

    expect(plan.retireIds).toEqual(['b-grade', 'b-expired', 'b-old-hyp']);
    expect(plan.retireIds).not.toContain('b-sticky');
    expect(plan.retireIds).not.toContain('b-fresh');
    expect(plan.retireIds).not.toContain('pb-verified');
    expect(plan.preservedPlaybooks.map(p => p.id)).toEqual(['pb-verified', 'pb-lift', 'pb-sticky']);
    expect(plan.summary).toContain('2026-秋');
  });
});

describe('buildDualLayerMindCapsule & verifyMindCapsuleReplay', () => {
  const makeCapsule = (): DualLayerMindCapsule => {
    const raw = buildDualLayerMindCapsule({
      learnerLabel: '林同学 <script>alert(1)</script>',
      seasonLabel: '2026-秋',
      exportedAt: '2026-09-01T10:00:00.000Z',
      deletionWatermark: '12',
      archive: {
        facts: [
          {
            id: '01J00000000000000000000002',
            type: 'learner.preference',
            currentRev: 2,
            purpose: ['storage', 'teaching'],
            sticky: true,
            value: { text: '讲解前先让我复述题意' },
            revisions: [
              { rev: 1, kind: 'value', purpose: ['storage'], tick: '10', data: { text: '先让我试做' } },
              { rev: 2, kind: 'value', purpose: ['storage', 'teaching'], tick: '20', data: { text: '讲解前先让我复述题意' } },
            ],
          },
          {
            id: '01J00000000000000000000001',
            type: 'learner.playbook',
            currentRev: 1,
            purpose: ['storage', 'teaching'],
            value: { strategyId: 'draw-first', status: 'verified', action_how: ['先画受力图'] },
            createdTick: '5',
          },
          {
            id: '01J00000000000000000000009',
            type: 'activity.studyTurn',
            currentRev: 1,
            purpose: ['storage', 'ephemeral_24h'],
            value: { text: '24小时临时隐私照片草稿', purposePreset: 'ephemeral_24h' },
          },
        ],
      },
      preservedPlaybooks: [{ id: '01J00000000000000000000001', title: '先画受力图', verifiedStatus: 'verified', actionHow: ['先画受力图'] }],
      milestones: [
        { label: '高一力学', date: '2025-11-01', mastery: 0.62 },
        { label: '高二电磁', date: '2026-06-15', mastery: 0.85 },
      ],
    });
    return { ...raw, sha256: sha256(raw.canonicalDigestPayload) };
  };

  it('builds sanitized Markdown + pure vector SVG + monotonic Layer 2 event stream excluding ephemeral_24h', () => {
    const capsule = makeCapsule();
    expect(capsule.markdown).toContain('先画受力图');
    expect(capsule.markdown).toContain('讲解前先让我复述题意');
    expect(capsule.markdown).not.toContain('24小时临时隐私照片草稿');
    expect(capsule.svg.startsWith('<svg ')).toBe(true);
    expect(capsule.svg).not.toMatch(/<script\b/i);
    expect(capsule.svg).toContain('&lt;script&gt;');
    expect(capsule.replayStream.schemaVersion).toBe(MIND_CAPSULE_SCHEMA_VERSION);
    expect(capsule.replayStream.events.map(e => [e.seq, e.rev, e.factId])).toEqual([
      [1, 1, '01J00000000000000000000001'],
      [2, 1, '01J00000000000000000000002'],
      [3, 2, '01J00000000000000000000002'],
    ]);
    const verified = verifyMindCapsuleReplay(capsule, sha256(canonicalCapsuleDigestPayload(capsule)));
    expect(verified.ok).toBe(true);
    expect(verified.digestValid).toBe(true);
    expect(verified.replayedFactCount).toBe(2);
    expect(verified.preservedPlaybookCount).toBe(1);
    expect(verified.errors).toEqual([]);
  });

  it('rejects tampered event payloads, injected ephemeral_24h leaks, non-monotonic order, and tombstoned resurrection', () => {
    const capsule = makeCapsule();
    const tampered: DualLayerMindCapsule = {
      ...capsule,
      replayStream: {
        ...capsule.replayStream,
        events: capsule.replayStream.events.map((e, i) => (i === 0 ? { ...e, value: { hacked: true } } : e)),
      },
    };
    const tamperedCheck = verifyMindCapsuleReplay(tampered, sha256(canonicalCapsuleDigestPayload(tampered)));
    expect(tamperedCheck.ok).toBe(false);
    expect(tamperedCheck.digestValid).toBe(false);

    const leakedEvents = [
      ...capsule.replayStream.events,
      {
        seq: 4, factId: '01J00000000000000000000099', type: 'capture.source', rev: 3, status: 'active' as const,
        value: { text: 'temp', purposePreset: 'ephemeral_24h' }, purpose: ['ephemeral_24h'], recordedAt: '30',
      },
      {
        seq: 5, factId: '01J00000000000000000000098', type: 'learner.preference', rev: 2, status: 'active' as const,
        value: { text: 'ghost', tombstoned: true }, purpose: ['storage'], recordedAt: '31',
      },
    ];
    const leakedBase = { ...capsule, replayStream: { ...capsule.replayStream, events: leakedEvents } };
    const leakedPayload = canonicalCapsuleDigestPayload(leakedBase);
    const leaked = { ...leakedBase, canonicalDigestPayload: leakedPayload, sha256: sha256(leakedPayload) };
    const leakedCheck = verifyMindCapsuleReplay(leaked, leaked.sha256);
    expect(leakedCheck.ok).toBe(false);
    expect(leakedCheck.errors.some(e => e.includes('ephemeral_24h'))).toBe(true);
    expect(leakedCheck.errors.some(e => e.includes('复活'))).toBe(true);
    expect(leakedCheck.errors.some(e => e.includes('非单调'))).toBe(true);
  });
});
