import { describe, expect, it } from 'vitest';
import { countStabilizedMicrocardsByDrip, parseMicroDrillStudyRecord } from './views/micro-drill.ts';

describe('Micro-drill historical studyRecord parser & drip stabilization', () => {
  it('parses persisted micro-drill markers and counts stabilized fault microcards', () => {
    const parsed = parseMicroDrillStudyRecord(
      '结果：通过 · 题目：drip:att1:kc-dom\n[micro-drill:v1] {"kind":"fault_microcard","taskId":"drip:att1:kc-dom","day":"2026-11-29","recordedAt":"2026-11-29T08:00:00.000Z","outcome":"correct","conceptId":"kc-dom"}',
    )!;
    expect(parsed).toMatchObject({ kind: 'fault_microcard', taskId: 'drip:att1:kc-dom', outcome: 'correct' });
    expect(parseMicroDrillStudyRecord('普通学习记录')).toBeNull();
    const stabilized = countStabilizedMicrocardsByDrip([parsed]);
    expect([stabilized.get('drip:att1:kc-dom'), stabilized.get('drip:att2:kc-dom')]).toEqual([1, undefined]);
    expect(countStabilizedMicrocardsByDrip([{ ...parsed, outcome: 'unknown', recordedAt: '2026-11-29T09:00:00.000Z' }, parsed]).get('drip:att1:kc-dom')).toBeUndefined();
  });
});
