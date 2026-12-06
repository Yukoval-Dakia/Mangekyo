import { describe, expect, it } from 'vitest';
import { deriveLapseStreaks, mergeMistakeMicrocardRows, projectMemorizeEvidenceForCognition } from './memorize-read.ts';
import type { VocabEncounter } from './views/vocab-encounter.ts';

const enc = (key: string, outcome: 'correct' | 'incorrect' | 'revealed', extra: Partial<VocabEncounter['signal']> = {}, createdAt = '2026-01-01T10:00:00.000Z'): VocabEncounter => ({
  key, lang: 'en', day: createdAt.slice(0, 10), createdAt,
  signal: { outcome, hintUsed: false, latencyMs: 1200, taskMode: 'recognize', sourceOrigin: 'personal', ...extra },
});

describe('projectMemorizeEvidenceForCognition & mistake microcard merge', () => {
  it('规范投影 memory_discrimination 证据，受助与揭晓严格标 hinted/solution_seen 零污染', () => {
    const projected = projectMemorizeEvidenceForCognition([
      { ref: { id: 'e2', rev: 1 }, value: enc('mitigate', 'correct', { hintUsed: true, taskMode: 'cloze' }, '2026-01-02T09:00:00.000Z'), conceptId: 'kc-1' },
      { ref: { id: 'e1', rev: 1 }, value: enc('mitigate', 'correct', { taskMode: 'transfer' }, '2026-01-01T09:00:00.000Z'), conceptId: 'kc-1' },
      { ref: { id: 'e3', rev: 1 }, value: enc('mitigate', 'revealed', { hintUsed: true }, '2026-01-03T09:00:00.000Z'), conceptId: 'kc-1' },
      { ref: { id: 'e1', rev: 1 }, value: enc('mitigate', 'correct', { taskMode: 'transfer' }, '2026-01-01T09:00:00.000Z'), conceptId: 'kc-1' },
    ]);
    expect(projected.nodes).toEqual([{ kc_id: 'kc-1', kli_profile: 'memory_discrimination' }]);
    expect(projected.events.map(e => [e.ref, e.help_level, e.outcome, e.item_novelty, e.context])).toEqual([
      ['e1', 'independent', 'correct', 'transfer', 'memory_discrimination'],
      ['e2', 'hinted', 'correct', 'isomorphic', 'memory_discrimination'],
      ['e3', 'solution_seen', 'incorrect', 'same', 'memory_discrimination'],
    ]);
  });

  it('推导末尾连续遗忘计数，并合并未撤回错题微卡（过滤 revokedIds）', () => {
    const streaks = deriveLapseStreaks([
      enc('a', 'correct', {}, '2026-01-01T08:00:00.000Z'),
      enc('a', 'incorrect', {}, '2026-01-02T08:00:00.000Z'),
      enc('a', 'revealed', {}, '2026-01-03T08:00:00.000Z'),
      enc('b', 'incorrect', {}, '2026-01-01T08:00:00.000Z'),
      enc('b', 'correct', {}, '2026-01-02T08:00:00.000Z'),
    ]);
    expect([streaks.get('a'), streaks.get('b')]).toEqual([2, undefined]);
    const merged = mergeMistakeMicrocardRows([], {
      drips: [
        { dripId: 'drip:att1:kc-m', attemptId: 'att1', questionId: 'q1', conceptId: 'kc-m', conceptTitle: '动量守恒', errorStage: 'modeling' },
        { dripId: 'drip:att2:kc-x', attemptId: 'att2', questionId: 'q2', conceptId: 'kc-x', conceptTitle: '已撤回概念', errorStage: 'reading' },
      ],
      crystals: [{ id: 'cry1', conceptId: 'kc-m', patternKey: 'momentum', rule: '先判合外力是否为零，再列 $p_1=p_2$。', sourceIds: ['att1', 'att3', 'att4'] }],
      revokedIds: new Set(['drip:att2:kc-x']),
      attemptPaperIds: new Map([['att1', 'PAPER1']]),
    });
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({
      head: '动量守恒', kind: 'formula', conceptId: 'kc-m',
      backtrace: ['att1', 'att3', 'att4'],
      sourceContext: { label: '来自近期错题 · 建模错位', href: '/papers/PAPER1' },
    });
  });
});
