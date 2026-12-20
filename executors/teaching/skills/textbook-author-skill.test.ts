import { describe, expect, it, vi } from 'vitest';
import type { CompletionTransport } from '@mangekyo/executor-llm-transport';
import {
  authorTextbookWithModel, buildTextbookEvidenceCatalog, createTextbookEvidenceReader, sanitizeTextbookSections,
  TextbookAuthorSkill, type ConceptAuthoringContext, type TextbookEvidenceAuthority, type TextbookEvidenceSnapshot,
} from './textbook-author-skill.ts';

const provider = { baseUrl: 'http://127.0.0.1:11434/v1', model: 'test-model' } as const;

type MockReply =
  | { readonly content: string }
  | { readonly toolCall: { readonly id: string; readonly name: string; readonly args: Record<string, unknown> } };

function scriptedTransport(replies: readonly MockReply[]) {
  const sentBodies: string[] = [];
  let idx = 0;
  const transport: CompletionTransport = async (_ep, body) => {
    sentBodies.push(body);
    const reply = replies[idx++] ?? replies.at(-1)!;
    if ('toolCall' in reply) {
      return {
        model: provider.model, content: '', truncated: false,
        toolCalls: [{
          id: reply.toolCall.id, type: 'function',
          function: { name: reply.toolCall.name, arguments: JSON.stringify(reply.toolCall.args) },
        }],
        usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
      };
    }
    return {
      model: provider.model, content: reply.content, truncated: false,
      usage: { prompt_tokens: 120, completion_tokens: 80, total_tokens: 200 },
    };
  };
  return { transport, sentBodies, calls: () => idx };
}

describe('MAN-572 活教材按章取证与超长表格/列表保真', () => {
  it('按章展开获准目录、过滤无关/重复/跨版/越权来源，验证总输入与末行/跨节注释完整性', async () => {
    const lastRowCond = 'T <= 373 K 且 P = 101.3 kPa';
    const footnoteCond = '仅限理想气体准静态过程，单位 J/(mol·K)';
    const tableLines = Array.from({ length: 14 }, (_, i) =>
      `| 状态${i + 1} | ${250 + i * 5} K | ${i === 13 ? lastRowCond : '常规区间'} |`);
    const relevantText = [
      '# 气体状态方程实验表',
      '| 状态 | 温度 | 必要条件 |',
      '| --- | --- | --- |',
      ...tableLines,
      '填充说明：' + '热力学测量校准记录。'.repeat(28),
      `[^cond1]: ${footnoteCond}`,
    ].join('\n');
    const irrelevantText = '无关化学有机合成实验背景材料。'.repeat(70);
    const secretText = '仅存储私密笔记不得出现在任何输入中';
    const heldText = '暂缓复习材料不得出现在目录或展开中';

    const stages: string[] = [];
    const grant = ['storage', 'teaching'] as const;
    const liveStore = new Map<string, TextbookEvidenceSnapshot>([
      ['src-main', { id: 'src-main', rev: 2, accessEpoch: 'ep2', purposes: grant, text: relevantText }],
      ['src-dup', { id: 'src-dup', rev: 1, accessEpoch: 'ep1', purposes: grant, text: relevantText }],
      ['src-irrel-1', { id: 'src-irrel-1', rev: 1, accessEpoch: 'ep1', purposes: grant, text: irrelevantText }],
      ['src-irrel-2', { id: 'src-irrel-2', rev: 1, accessEpoch: 'ep1', purposes: grant, text: irrelevantText + 'B' }],
      ['src-storage', { id: 'src-storage', rev: 1, accessEpoch: 'ep1', purposes: ['storage'], text: secretText }],
      ['src-held', { id: 'src-held', rev: 1, accessEpoch: 'ep1', purposes: grant, held: true, text: heldText }],
      ['src-denied-rec', {
        id: 'src-denied-rec', rev: 1, accessEpoch: 'ep1', purposes: grant, recipientAllowed: false,
        text: '接收方拒收文本',
      }],
    ]);
    const authority: TextbookEvidenceAuthority = {
      purpose: 'teaching', recipient: 'cloud-model', expectedDeletionWatermark: 'wm-1',
      currentDeletionWatermark: () => 'wm-1',
      checkSource: req => {
        stages.push(`${req.stage}:${req.id}@${req.expectedRev}`);
        return liveStore.get(req.id) ?? null;
      },
      maxOpens: 4, maxTotalChars: 2400, maxCharsPerOpen: 420,
    };

    const context: ConceptAuthoringContext = {
      topic: '理想气体状态方程',
      concept: { id: 'c-gas', rev: 1, title: '理想气体状态方程' },
      sourceSnippets: [
        { id: 'src-main', rev: 1, title: '旧版实验表', excerpt: '已过时版本正文' },
        { id: 'src-main', rev: 2, title: '新版实验表', excerpt: relevantText },
        { id: 'src-dup', rev: 1, title: '重复导入表', excerpt: relevantText },
        { id: 'src-irrel-1', rev: 1, title: '无关材料一', excerpt: irrelevantText },
        { id: 'src-irrel-2', rev: 1, title: '无关材料二', excerpt: irrelevantText + 'B' },
        { id: 'src-storage', rev: 1, title: '私密记录', excerpt: secretText },
        { id: 'src-held', rev: 1, title: '暂缓资料', excerpt: heldText },
        { id: 'src-denied-rec', rev: 1, title: '禁外发资料', excerpt: '接收方拒收文本' },
      ],
      witnessFactIds: ['c-gas', 'src-main', 'src-dup', 'src-irrel-1', 'src-irrel-2'],
      requiredConditions: [
        { id: 'last-row', text: lastRowCond, sourceId: 'src-main', location: 'table-last-row' },
      ],
    };
    liveStore.set('c-gas', { id: 'c-gas', rev: 1, accessEpoch: 'ep0', purposes: ['storage', 'teaching'] });

    const finalJson = JSON.stringify({
      title: '理想气体状态方程边界', summary: '结合实验条件与末行限制推导适用边界。', tags: ['热力学'],
      sourceIds: ['src-main'],
      sections: [
        {
          heading: '实验表与适用条件', kind: 'explanation',
          body: `核对全部状态区间并明示跨节注释：${footnoteCond}。`,
          conditionNote: `${lastRowCond}；${footnoteCond}`,
          table: [
            ['状态', '温度', '必要条件'],
            ...Array.from({ length: 14 }, (_, i) => [
              `状态${i + 1}`, `${250 + i * 5} K`, i === 13 ? lastRowCond : '常规区间',
            ]),
          ],
          sourceIds: ['src-main'],
        },
        {
          heading: '核验结论', kind: 'summary', body: '核对温度压强上限后再应用方程。', sourceIds: ['src-main'],
        },
      ],
    });
    const mock = scriptedTransport([
      { toolCall: { id: 'tc-1', name: 'read_textbook_evidence', args: { chapter: '第一章', ref: 'src-main@2', rev: 2 } } },
      {
        toolCall: {
          id: 'tc-2', name: 'read_textbook_evidence',
          args: { chapter: '第一章', ref: 'src-main@2', rev: 2, query: '状态14' },
        },
      },
      { content: finalJson },
    ]);

    const result = await authorTextbookWithModel(context, { provider, transport: mock.transport, authority });
    // Initial prompt contains catalog only: never dumps full snippet bodies or excluded secrets.
    expect(mock.sentBodies[0]).not.toContain(irrelevantText);
    expect(mock.sentBodies[0]).not.toContain(secretText);
    expect(mock.sentBodies[0]).not.toContain(heldText);
    expect(mock.sentBodies[0]).not.toContain('接收方拒收文本');
    expect(mock.sentBodies[0]).not.toContain('已过时版本正文');
    expect(mock.sentBodies[0]).toContain('src-main@2');
    // Re-verification ran across all four stages.
    expect(stages.some(s => s.startsWith('catalog:src-main@2'))).toBe(true);
    expect(stages.some(s => s.startsWith('expand:src-main@2'))).toBe(true);
    expect(stages.some(s => s.startsWith('reopen:src-main@2'))).toBe(true);
    expect(stages.some(s => s.startsWith('pre_delivery:src-main@2'))).toBe(true);
    // Input stayed strictly bounded vs full raw snippets while keeping 100% condition completeness.
    const rawTotal = relevantText.length * 2 + irrelevantText.length * 2;
    expect(result.evidence!.totalExpandedChars).toBeLessThan(rawTotal / 3);
    expect(result.evidence!.deduplicatedCount).toBe(1);
    expect(result.evidence!.excludedRefs.map(e => e.reason)).toEqual(
      expect.arrayContaining(['version_mismatch', 'purpose_denied', 'memory_hold', 'recipient_denied']),
    );
    expect(result.evidence!.opened).toMatchObject([{
      ref: 'src-main@2', rev: 2, chapters: ['第一章'],
    }]);
    // 15-row table (header + 14 data rows) split in order with header & conditionNote preserved on continuation!
    const tableSections = result.draft.sections.filter(s => s.table);
    expect(tableSections).toHaveLength(2);
    expect(tableSections[0]!.table![0]).toEqual(['状态', '温度', '必要条件']);
    expect(tableSections[1]!.table![0]).toEqual(['状态', '温度', '必要条件']);
    expect(tableSections[1]!.table!.at(-1)).toEqual(['状态14', '315 K', lastRowCond]);
    expect(tableSections[1]!.conditionNote).toContain(footnoteCond);
    expect(result.draft.evidenceCoverage?.readRanges[0]?.omitted.length).toBeGreaterThan(0);
  });

  it('超长列表末项保真、宽表保键拆列、超限与缺口触发退修并保留原生 MKX 校验与后备路径', async () => {
    const lastBullet = '第 15 条必要条件：摩擦系数 mu = 0.25，g = 9.8 m/s^2';
    const bullets15 = Array.from({ length: 15 }, (_, i) => (i === 14 ? lastBullet : `常规核查项 ${i + 1}`));
    const wideTable = [
      ['工况', '列2', '列3', '列4', '列5', '列6', '列7', '单位边界'],
      ['A', '1', '2', '3', '4', '5', '6', 'kPa <= 200'],
    ];
    const parsed = sanitizeTextbookSections([
      {
        heading: '长列表核查', kind: 'checklist', body: '逐条核查以下条件。',
        conditionNote: '全部取国际单位制', bullets: bullets15, sourceIds: ['s1'],
      },
      {
        heading: '宽表核查', kind: 'explanation', body: '核对全部七项指标与单位边界。',
        conditionNote: '室温 298 K', table: wideTable, sourceIds: ['s1'],
      },
    ], new Set(['s1']), { minBody: 4, cellMax: 200, sourceMax: 4 });
    expect(parsed).not.toBeNull();
    const listParts = parsed!.filter(s => s.bullets);
    expect(listParts).toHaveLength(2);
    expect(listParts[0]!.bullets).toHaveLength(12);
    expect(listParts[1]!.bullets).toEqual(bullets15.slice(12));
    expect(listParts[1]!.bullets!.at(-1)).toBe(lastBullet);
    expect(listParts[1]!.conditionNote).toBe('全部取国际单位制');
    const wideParts = parsed!.filter(s => s.table);
    expect(wideParts).toHaveLength(2);
    expect(wideParts[0]!.table![0]![0]).toBe('工况');
    expect(wideParts[1]!.table![0]).toEqual(['工况', '列7', '单位边界']);
    expect(wideParts[1]!.table![1]).toEqual(['A', '6', 'kPa <= 200']);

    // Silent truncation is forbidden: missing last-item condition + broken MKX trigger auto-repair.
    const ctx: ConceptAuthoringContext = {
      topic: '斜面受力边界',
      sourceSnippets: [{ id: 's1', rev: 1, title: '斜面清单', excerpt: bullets15.join('\n') }],
      witnessFactIds: ['s1'],
      requiredConditions: [{ id: 'last-bullet', text: lastBullet, sourceId: 's1', location: 'list-last-item' }],
    };
    const badDraft = JSON.stringify({
      title: '斜面核查', summary: '核查受力边界。', tags: ['力学'], sourceIds: ['s1'],
      sections: [
        { heading: '遗漏末项', kind: 'explanation', body: '只列出前两项，漏掉最后一条。', sourceIds: ['s1'] },
        {
          heading: '互动演示', kind: 'interactive', body: '观察倾角变化。',
          mkx: { source: '<Stage viewBox="0 0 24 24"><Line points="bad"/></Stage>', fallback: '倾角增大时下滑分力增大。' },
        },
      ],
    });
    const repairedDraft = JSON.stringify({
      title: '斜面核查', summary: '核查受力边界。', tags: ['力学'], sourceIds: ['s1'],
      sections: [
        {
          heading: '完整清单', kind: 'checklist', body: '保留全部 15 条边界条件。',
          bullets: bullets15, sourceIds: ['s1'],
        },
        {
          heading: '互动演示', kind: 'interactive', body: '观察倾角变化。',
          mkx: { source: '<Stage viewBox="0 0 24 24"><Line points="bad"/></Stage>', fallback: '倾角增大时下滑分力增大。' },
        },
      ],
    });
    const repairMock = scriptedTransport([{ content: badDraft }, { content: repairedDraft }]);
    const repaired = await authorTextbookWithModel(ctx, { provider, transport: repairMock.transport });
    expect(repairMock.calls()).toBe(2);
    expect(repairMock.sentBodies[1]).toContain(lastBullet);
    expect(repaired.draft.sections.some(s => s.bullets?.includes(lastBullet))).toBe(true);
    // Native MKX invalid-diagram fallback still degrades cleanly on repair round!
    expect(repaired.draft.sections.find(s => s.heading === '互动演示')).toMatchObject({
      kind: 'explanation', body: '倾角增大时下滑分力增大。',
    });

    // Overflow (>64 rows or >12 pitfall bullets) fails validation rather than silently dropping items.
    const hugeTable = Array.from({ length: 66 }, (_, i) => [`行${i}`, `值${i}`]);
    const overflowMock = scriptedTransport([{
      content: JSON.stringify({
        title: '超限表', summary: '测试超限拦截。', tags: [], sourceIds: ['s1'],
        sections: [
          { heading: '超限表', kind: 'explanation', body: '超长数据表。', table: hugeTable, sourceIds: ['s1'] },
          {
            heading: '易错超限', kind: 'pitfall', body: '误区对照。',
            bullets: Array.from({ length: 14 }, (_, i) => `项 ${i + 1}`),
          },
        ],
      }),
    }]);
    await expect(authorTextbookWithModel(
      { topic: '超限测试', sourceSnippets: [{ id: 's1', rev: 1, title: '源', excerpt: '正文' }] },
      { provider, transport: overflowMock.transport },
    )).rejects.toThrow();
  });

  it('保护学生原文不被静默改写，并在重开、交付前及超预算时严格拦截撤权/暂缓/跨版/水印变更', async () => {
    const learnerRaw = '我觉得 F=ma 这里少减了 f=0.2N，方向写反了！';
    const ctx: ConceptAuthoringContext = {
      topic: '牛顿第二定律错因',
      mistakes: [{
        attemptId: 'att-1', itemId: 'q-1', paperTitle: '力学周测', summary: '漏算摩擦力',
        learnerAnswer: learnerRaw,
      }],
      witnessFactIds: ['att-1'],
    };

    // 1. Rewritten student quote is rejected and must be repaired to exact verbatim original.
    const altered = JSON.stringify({
      title: '牛顿定律复盘', summary: '依据原答复盘。', tags: ['力学'], sourceIds: ['att-1'],
      sections: [
        {
          heading: '原答复盘', kind: 'explanation', body: '回顾当时的受力列式。',
          learnerQuote: { ref: 'att-1@1', quote: '我觉得这里漏算了摩擦力并写反方向' },
          sourceIds: ['att-1'],
        },
        { heading: '核对方法', kind: 'summary', body: '先画隔离体再沿斜面正交分解。', sourceIds: ['att-1'] },
      ],
    });
    const verbatim = JSON.stringify({
      title: '牛顿定律复盘', summary: '依据原答复盘。', tags: ['力学'], sourceIds: ['att-1'],
      sections: [
        {
          heading: '原答复盘', kind: 'explanation', body: '回顾当时的受力列式。',
          learnerQuote: { ref: 'att-1@1', quote: learnerRaw },
          sourceIds: ['att-1'],
        },
        { heading: '核对方法', kind: 'summary', body: '先画隔离体再沿斜面正交分解。', sourceIds: ['att-1'] },
      ],
    });
    const quoteMock = scriptedTransport([
      { toolCall: { id: 'q1', name: 'read_textbook_evidence', args: { ref: 'att-1@1', rev: 1 } } },
      { content: altered },
      { content: verbatim },
    ]);
    const quoteRes = await authorTextbookWithModel(ctx, { provider, transport: quoteMock.transport });
    expect(quoteMock.calls()).toBe(3);
    expect(quoteRes.draft.sections[0]!.learnerQuote?.quote).toBe(learnerRaw);

    // 2. Revocation mid-run at pre_delivery (memoryHold or deletionWatermark change) aborts delivery!
    let heldNow = false;
    let wm = 'wm-10';
    const liveAuth: TextbookEvidenceAuthority = {
      purpose: 'teaching', expectedDeletionWatermark: 'wm-10',
      currentDeletionWatermark: () => wm,
      checkSource: req => {
        if (req.stage === 'pre_delivery') heldNow = true;
        return { id: req.id, rev: 1, accessEpoch: 'e1', purposes: ['storage', 'teaching'], held: heldNow };
      },
    };
    const holdMock = scriptedTransport([
      { toolCall: { id: 'h1', name: 'read_textbook_evidence', args: { ref: 'att-1@1', rev: 1 } } },
      { content: verbatim },
    ]);
    await expect(authorTextbookWithModel(ctx, { provider, transport: holdMock.transport, authority: liveAuth }))
      .rejects.toThrow();

    // 3. Reopen revocation & hard budget limit via reader tool.
    let revokedOnReopen = false;
    const reopenAuth: TextbookEvidenceAuthority = {
      purpose: 'teaching', expectedDeletionWatermark: 'wm-10',
      currentDeletionWatermark: () => wm,
      checkSource: req => {
        if (req.stage === 'reopen' && revokedOnReopen) {
          return { id: req.id, rev: 1, accessEpoch: 'e1', purposes: ['storage'] };
        }
        return {
          id: req.id, rev: 1, accessEpoch: 'e1', purposes: ['storage', 'teaching'],
          text: '段落甲：' + '详细推导。'.repeat(60) + '段落末：关键边界。',
        };
      },
      maxOpens: 2, maxTotalChars: 120, maxCharsPerOpen: 80,
    };
    const catalogOnly = buildTextbookEvidenceCatalog({
      topic: '重开测试',
      sourceSnippets: [{ id: 's-reopen', rev: 1, title: '长推导', excerpt: 'a'.repeat(500) }],
    });
    expect(catalogOnly.entries).toHaveLength(1);
    const reopenMock = scriptedTransport([
      { toolCall: { id: 'r1', name: 'read_textbook_evidence', args: { ref: 's-reopen@1', rev: 1 } } },
      {
        toolCall: {
          id: 'r2', name: 'read_textbook_evidence', args: { ref: 's-reopen@1', rev: 1, query: '关键边界' },
        },
      },
      {
        content: JSON.stringify({
          title: '长推导', summary: '测试重开撤权。', tags: [], sourceIds: ['s-reopen'],
          sections: [
            { heading: '甲', kind: 'explanation', body: '引用撤权源应被拦截。', sourceIds: ['s-reopen'] },
            { heading: '乙', kind: 'summary', body: '总结边界。' },
          ],
        }),
      },
    ]);
    revokedOnReopen = true;
    await expect(authorTextbookWithModel(
      { topic: '重开测试', sourceSnippets: [{ id: 's-reopen', rev: 1, title: '长推导', excerpt: 'a'.repeat(500) }] },
      { provider, transport: reopenMock.transport, authority: reopenAuth },
    )).rejects.toThrow();

    // Watermark bump before start fails closed with 0 model calls.
    wm = 'wm-11';
    const zeroCalls = vi.fn(scriptedTransport([{ content: verbatim }]).transport);
    await expect(authorTextbookWithModel(ctx, { provider, transport: zeroCalls, authority: liveAuth }))
      .rejects.toThrow();
    expect(zeroCalls).not.toHaveBeenCalled();

    // Direct buildPrompt never serializes full raw excerpts outside assembledContext.
    const promptMsgs = TextbookAuthorSkill.buildPrompt({
      context: {
        topic: '直调检查',
        sourceSnippets: [{ id: 's-raw', rev: 1, title: '原件标题', excerpt: 'UNIQUE_RAW_EXCERPT_SENTINEL_999' }],
      },
      mode: 'full',
    });
    expect(promptMsgs.map(m => m.content).join('\n')).not.toContain('UNIQUE_RAW_EXCERPT_SENTINEL_999');

    // Hard open/char budget limit returns structured limit_exceeded without silent truncation.
    const cappedBody = '甲'.repeat(400) + '末段条件：v < 0.1c';
    const cappedCtx: ConceptAuthoringContext = {
      topic: '预算上限',
      sourceSnippets: [{ id: 's-cap', rev: 1, title: '长材料', excerpt: cappedBody }],
    };
    const capMock = scriptedTransport([
      { toolCall: { id: 'c1', name: 'read_textbook_evidence', args: { ref: 's-cap@1', rev: 1 } } },
      { toolCall: { id: 'c2', name: 'read_textbook_evidence', args: { ref: 's-cap@1', rev: 1, start: 60 } } },
      {
        content: JSON.stringify({
          title: '预算上限', summary: '明示已读与省略范围。', tags: [], sourceIds: ['s-cap'],
          sections: [
            { heading: '已读部分', kind: 'explanation', body: '仅依据已读区间整理，标明省略区间。', sourceIds: ['s-cap'] },
            { heading: '总结', kind: 'summary', body: '超出预算后停止展开。', sourceIds: ['s-cap'] },
          ],
        }),
      },
    ]);
    const capRes = await authorTextbookWithModel(cappedCtx, {
      provider, transport: capMock.transport, maxEvidenceOpens: 1, maxEvidenceChars: 256, maxCharsPerOpen: 80,
    });
    expect(capMock.sentBodies[2]).toContain('limit_exceeded');
    expect(capRes.draft.evidenceCoverage?.readRanges[0]?.complete).toBe(false);
    expect(capRes.draft.evidenceCoverage?.readRanges[0]?.omitted.length).toBeGreaterThan(0);
    expect(capRes.evidence!.totalExpandedChars).toBeLessThanOrEqual(80);
    expect(createTextbookEvidenceReader).toBeTypeOf('function');
  });
});
