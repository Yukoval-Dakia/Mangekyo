import { describe, expect, it } from 'vitest';
import {
  isProcessTracePurposeAllowed, normalizeProcessTraceAsset, processTraceRef, projectProcessTracePreSubmitChecks,
} from './views/process-trace-asset.ts';

const id = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const purpose = ['storage', 'teaching'];
const code = { kind: 'code_trace_frame', id, rev: 2, itemId: 'q1', caseId: 'public', line: 7, index: 1 } as const;
const stroke = { kind: 'stroke_hotspot', id, rev: 1, runId: id, issuanceId: id, index: 0 } as const;
const critique = { kind: 'critique_revision_pair', id, rev: 2, noteId: 'macro-1' } as const;

describe('MAN-159 证据归一化', () => {
  it.each(['save_only', 'turn_only', 'ephemeral_24h', 'turn-only', 'save-only', 'ephemeral-24h'])('拒绝混入 %s 的来源', flag => {
    const restricted = [...purpose, flag];
    expect(isProcessTracePurposeAllowed(restricted)).toBe(false);
    expect(normalizeProcessTraceAsset({ ref: code, minimalInput: '5', changedVars: {} }, restricted)).toBeUndefined();
    expect(normalizeProcessTraceAsset({ ref: critique, weakQuote: '弱', revisedExcerpt: '强' }, restricted)).toBeUndefined();
    expect(normalizeProcessTraceAsset({
      ref: stroke, page: 1, slotId: 's1', action: 'erase', durationMs: 2000, count: 3, bbox: [0, 0, 1, 1],
    }, restricted)).toBeUndefined();
  });

  it('只接受明确教学授权和准确定位', () => {
    for (const flags of [undefined, [], ['storage'], ['learning'], ['background-research'], ['workbook-assessment']])
      expect(isProcessTracePurposeAllowed(flags)).toBe(false);
    expect(isProcessTracePurposeAllowed(purpose)).toBe(true);
    for (const ref of [code, stroke, critique]) {
      expect(Object.isFrozen(processTraceRef(ref))).toBe(true);
      for (const bad of [{ text: '伪造' }, { rev: 0 }, { id: '' }, { conceptId: id }, { purpose }])
        expect(processTraceRef({ ...ref, ...bad })).toBeUndefined();
    }
    expect(processTraceRef({ ...code, id: 'bad' })).toBeUndefined();
    expect(processTraceRef({ ...code, index: -1 })).toBeUndefined();
    expect(processTraceRef({ ...stroke, index: 0.1 })).toBeUndefined();
    expect(processTraceRef({ ...critique, noteId: '' })).toBeUndefined();
  });

  it('冻结裁剪区域、最小反例和稿次，原始输入变化不影响指针', () => {
    const bbox = [0.1, 0.2, 0.4, 0.5], changedVars = { lo: '2' };
    const ink = { ref: stroke, page: 1, slotId: 's1', durationMs: 2400, count: 3, bbox };
    const erased = normalizeProcessTraceAsset({ ...ink, action: 'erase' }, purpose)!;
    expect(erased.summary).toContain('擦除 3 次');
    expect(normalizeProcessTraceAsset({ ...ink, action: 'pause' }, purpose)?.summary).toContain('停顿 2.4 秒');
    const frame = normalizeProcessTraceAsset({ ref: code, minimalInput: '0 -1', changedVars }, purpose)!;
    const pair = normalizeProcessTraceAsset({ ref: critique, weakQuote: '很重要', revisedExcerpt: '决定收敛性' }, purpose)!;
    bbox[0] = 0.8;
    changedVars.lo = '5';
    for (const { pointer } of [erased, frame, pair]) expect(Object.isFrozen(pointer)).toBe(true);
    expect(erased.pointer).toMatchObject({ bbox: [0.1, 0.2, 0.4, 0.5] });
    expect(frame.pointer).toMatchObject({ changedVars: { lo: '2' }, minimalInput: '0 -1' });
    expect(pair.summary).toBe('原句「很重要」→ 改后「决定收敛性」');
    expect(normalizeProcessTraceAsset({ ...ink, action: 'erase' }, purpose)).toBeUndefined();
    expect(normalizeProcessTraceAsset({ ref: critique, weakQuote: '相同', revisedExcerpt: '相同' }, purpose)).toBeUndefined();
  });

  it('同概念仅输出一行固定自检提示，不包含历史变量或反例', () => {
    const items = [{ itemId: 'item', number: 2, conceptIds: [id] }, { itemId: 'other', number: 3, conceptIds: [] }];
    expect(projectProcessTracePreSubmitChecks(items, new Set(['other']))).toEqual([]);
    expect(projectProcessTracePreSubmitChecks(items, new Set([id]))).toEqual([{
      text: expect.stringContaining('代码自检'), showBeforeAnswer: true, anchors: [{ itemId: 'item', number: 2 }],
    }]);
  });
});
