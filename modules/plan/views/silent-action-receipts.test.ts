import { describe, expect, it } from 'vitest';
import { factId, type Tick } from '@mangekyo/kernel';
import {
  projectSilentActionReceipt, silentActionCandidates, silentCompletionLabels, silentMaintenanceLabel,
  summarizeSilentActionReceipts, type SilentCompletion, type SilentMaintenanceKind,
} from './silent-action-receipts.ts';

const now = Date.parse('2026-12-13T04:00:00Z');
const day = 86_400_000;
const basis = [{ id: factId('01J00000000000000000000001'), rev: 1, accessEpoch: '1' }];

function maintenance(
  kind: SilentMaintenanceKind, key = 'key', tick = 2, at = now - day, count = 1,
) {
  return {
    ownerKind: 'session', ownerId: `maintenance:${tick}`, stepKey: silentMaintenanceLabel, label: silentMaintenanceLabel,
    state: 'done', endedTick: String(tick) as Tick,
    input: { force: false, silentCompletedAtMs: at, silentActions: [{ kind, key, basis }] },
    result: { [kind]: count, ranAtMs: at, prepNoteId: 'old-note' },
  };
}

function completion(kind: SilentCompletion, result: Record<string, unknown>) {
  const label = silentCompletionLabels[kind];
  return {
    ownerKind: kind === 'intake' ? 'session' : 'derivation', ownerId: 'owner', stepKey: label, label,
    state: 'done', endedTick: '3' as Tick, input: { key: 'key', basis },
    result: { ...result, completedAtMs: now - day },
  };
}

describe('MAN-168 静默回执投影', () => {
  it.each([
    [maintenance('compressedEmergencyCards'), '错因笔记'],
    [maintenance('reinterpretedAttempts'), '错因解释'],
    [maintenance('gardenedQuestionMeta'), '题目资料建议'],
    [maintenance('proposedEdges'), '关联建议'],
    [maintenance('authoredQuestions'), '验过的新题'],
    [maintenance('proposedTextbookUpdates'), '活教材'],
    [completion('verification', { status: 'ready' }), '独立验收'],
    [completion('retentionForecast', { estimate: 'probabilistic' }), '预测'],
    [completion('retentionReconciliation', { status: 'matched' }), '独立作答'],
    [completion('intake', { status: 'ok', characters: 32 }), '提取了文字'],
  ] as const)('根据白名单产出写出三句人话 %#', (effect, what) => {
    const [candidate] = silentActionCandidates(effect);
    expect(candidate).toBeDefined();
    const receipt = projectSilentActionReceipt(candidate!, ['导数练习记录']);
    expect(receipt).toEqual({
      id: candidate?.id, dedupKey: candidate?.dedupKey, occurredAt: new Date(now - day).toISOString(),
      what: expect.stringContaining(what), basis: '依据你保存的「导数练习记录」。', impact: expect.stringMatching(/。$/),
    });
    expect(receipt).not.toHaveProperty('undo');
    expect(receipt).not.toHaveProperty('undoToken');
  });

  it('丢弃空产出、仅有计数、未知来源、轻札和手动运行', () => {
    const valid = maintenance('gardenedQuestionMeta');
    const invalid = [
      maintenance('gardenedQuestionMeta', 'empty', 2, now - day, 0),
      { ...valid, input: { force: false, currentDate: '2026-12-12' } },
      { ...valid, label: 'unknown' },
      { ...valid, input: { ...valid.input, silentActions: [{ kind: 'fabricated', key: 'x', basis }] } },
      { ...valid, input: { ...valid.input, force: true } },
      { ...valid, input: { ...valid.input, silentActions: [{ kind: 'gardenedQuestionMeta', key: 'x', basis: [] }] } },
      { ...valid, result: { prepNoteId: basis[0]!.id, authoredTextbookPages: 1 } },
      completion('intake', { status: 'ok', characters: 0 }),
      completion('retentionForecast', { estimate: 'unknown' }),
      completion('retentionReconciliation', { status: 'contaminated' }),
      completion('verification', { status: 'queued' }),
    ];
    for (const effect of invalid) expect(silentActionCandidates(effect)).toEqual([]);
  });

  it('依据不可读或任一句缺失时丢弃整条回执', () => {
    const [candidate] = silentActionCandidates(maintenance('gardenedQuestionMeta'));
    expect(projectSilentActionReceipt(candidate!, [])).toBeNull();
    expect(projectSilentActionReceipt(candidate!, [null])).toBeNull();
    expect(projectSilentActionReceipt({ ...candidate!, copy: ['', '影响。'] }, ['题目'])).toBeNull();
    expect(projectSilentActionReceipt({ ...candidate!, copy: ['做了什么。', ''] }, ['题目'])).toBeNull();
  });

  it('按 tick 倒序取去重后的五条，单独统计周内总数和上次时间', () => {
    const effects = Array.from({ length: 7 }, (_, i) =>
      maintenance('gardenedQuestionMeta', String(i), i + 1, now - (7 - i) * day));
    effects.push(maintenance('gardenedQuestionMeta', '6', 8, now - day / 2));
    effects.push(maintenance('gardenedQuestionMeta', 'old', 1, now - 8 * day));
    const entries = effects.flatMap(silentActionCandidates).map(candidate =>
      ({ candidate, receipt: projectSilentActionReceipt(candidate, ['目录题'])! }));
    const current = summarizeSilentActionReceipts(entries, now, false);
    expect(current).toMatchObject({ totalCount: 7, lastSilentDaysAgo: 0, paused: false });
    expect(current.receipts.map(row => row.dedupKey)).toEqual(
      ['6', '5', '4', '3', '2'].map(key => JSON.stringify(['gardenedQuestionMeta', key])),
    );
    expect(current.receipts[0]?.occurredAt).toBe(new Date(now - day / 2).toISOString());
    const paused = summarizeSilentActionReceipts(entries, now, true, now - 2 * day);
    expect(paused).toMatchObject({ paused: true, totalCount: 5, lastSilentDaysAgo: 3 });
    expect(summarizeSilentActionReceipts(entries.slice(-1), now, true)).toEqual(
      { paused: true, receipts: [], totalCount: 0, lastSilentDaysAgo: 8 },
    );
    expect(summarizeSilentActionReceipts([], now, true).lastSilentDaysAgo).toBeNull();
  });
});
