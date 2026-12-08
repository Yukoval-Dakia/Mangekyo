import { describe, expect, it } from 'vitest';
import {
  collectAllowedCitationIds,
  extractCitedIds,
  sanitizeInlineCitations,
  stripCitationsText,
  stripIncompleteCiteSuffix,
  stripPendingCiteTail,
  transformCitationsToMarkdown,
} from './inline-citations.ts';

const ULID_A = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const ULID_B = '01BX5ZZKBKACTAV9WEVGEMMVRY';
const FAKE_ID = '01HZYX1234567890ABCDEFGHJK';

describe('presentation-runtime/inline-citations', () => {
  it('collects standalone ULIDs and sanitizes allowed vs disallowed citations', () => {
    const ids = new Set<string>();
    collectAllowedCitationIds(`{"id":"${ULID_A}","ref":"${ULID_B}@2","sha":"${'A'.repeat(64)}"}`, ids);
    expect([...ids]).toEqual([ULID_A, ULID_B]);

    const allowed = new Set([ULID_A, ULID_B]);
    expect(sanitizeInlineCitations(`判别式须满足 [[cite: ${ULID_A} ]] 并结合图像[[cite:${ULID_B}]]。`, allowed)).toBe(
      `判别式须满足 [[cite:${ULID_A}]] 并结合图像[[cite:${ULID_B}]]。`,
    );
    expect(sanitizeInlineCitations(`你漏掉了边界 [[cite:${FAKE_ID}]] [[cite:not-a-ulid]]。`, allowed)).toBe(
      '你漏掉了边界。',
    );
    expect(sanitizeInlineCitations(`word1 [[cite:${FAKE_ID}]] word2\n[[cite:${FAKE_ID}]] 下一行`, allowed)).toBe(
      'word1 word2\n下一行',
    );
    expect(sanitizeInlineCitations(`空脚注[^]也清除[[cite:${ULID_A}]]。`, new Set())).toBe('空脚注也清除。');
  });

  it('strips incomplete streaming cite suffixes without harming valid markdown or code spans', () => {
    for (const suffix of ['[', '[[', '[[c', '[[cite', '[[cite:', `[[cite: ${ULID_A.slice(0, 8)}`, `[[cite:${ULID_A}]`]) {
      expect(stripIncompleteCiteSuffix(`结论成立${suffix}`)).toBe('结论成立');
      expect(stripPendingCiteTail(`结论成立${suffix}`)).toBe('结论成立');
    }
    expect(stripIncompleteCiteSuffix(`结论成立[[cite:${ULID_A}]]`)).toBe(`结论成立[[cite:${ULID_A}]]`);
    expect(stripIncompleteCiteSuffix('区间 [0, 1] 与 [[note]]')).toBe('区间 [0, 1] 与 [[note]]');
    expect(stripPendingCiteTail('代码 `[[cite:01ARZ` 原样保留')).toBe('代码 `[[cite:01ARZ` 原样保留');
  });

  it('extracts cited IDs, strips citations, and transforms to markdown outside code spans', () => {
    const text = `先看结论[[cite:${ULID_A}]]，示例 \`[[cite:${ULID_B}]]\` 不应替换，再来[[cite:${ULID_A}]]。`;
    expect(extractCitedIds(text)).toEqual([ULID_A, ULID_A]);

    const citations = new Map([[ULID_A, { index: 1 }]]);
    const md = transformCitationsToMarkdown(
      `先看结论[[cite:${ULID_A}]]，示例 \`[[cite:${ULID_B}]]\` 与[[cite:bad]][^]结束。`,
      citations,
    );
    expect(md).toBe(`先看结论[1](#mk-cite-${ULID_A})，示例 \`[[cite:${ULID_B}]]\` 与结束。`);

    expect(stripCitationsText(`结论[[cite:${ULID_A}]] \`[[cite:${ULID_B}]]\` [^]尾[[cite:01ARZ`)).toBe(
      `结论 \`[[cite:${ULID_B}]]\` 尾`,
    );
  });
});
