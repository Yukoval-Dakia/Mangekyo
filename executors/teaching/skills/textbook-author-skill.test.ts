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
    const okMeta = { purposes: grant, recipientAllowed: true, deletionWatermark: 'wm-1' } as const;
    const liveStore = new Map<string, TextbookEvidenceSnapshot>([
      ['src-main', { id: 'src-main', rev: 2, accessEpoch: 'ep2', ...okMeta, text: relevantText }],
      ['src-dup', { id: 'src-dup', rev: 1, accessEpoch: 'ep1', ...okMeta, text: relevantText }],
      ['src-irrel-1', { id: 'src-irrel-1', rev: 1, accessEpoch: 'ep1', ...okMeta, text: irrelevantText }],
      ['src-irrel-2', { id: 'src-irrel-2', rev: 1, accessEpoch: 'ep1', ...okMeta, text: irrelevantText + 'B' }],
      ['src-storage', {
        id: 'src-storage', rev: 1, accessEpoch: 'ep1', purposes: ['storage'],
        recipientAllowed: true, deletionWatermark: 'wm-1', text: secretText,
      }],
      ['src-held', { id: 'src-held', rev: 1, accessEpoch: 'ep1', ...okMeta, held: true, text: heldText }],
      ['src-denied-rec', {
        id: 'src-denied-rec', rev: 1, accessEpoch: 'ep1', purposes: grant,
        recipientAllowed: false, deletionWatermark: 'wm-1', text: '接收方拒收文本',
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
    liveStore.set('c-gas', { id: 'c-gas', rev: 1, accessEpoch: 'ep0', ...okMeta });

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
    expect(repairMock.sentBodies[1]).toContain('list-last-item');
    expect(repairMock.sentBodies[1]).not.toContain(lastBullet);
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
        return {
          id: req.id, rev: 1, accessEpoch: 'e1', purposes: ['storage', 'teaching'],
          held: heldNow, deletionWatermark: wm,
        };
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
          return { id: req.id, rev: 1, accessEpoch: 'e1', purposes: ['storage'], deletionWatermark: wm };
        }
        return {
          id: req.id, rev: 1, accessEpoch: 'e1', purposes: ['storage', 'teaching'], deletionWatermark: wm,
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

  it('回归 S2/S3/S4/S6/S7/C3：未读脚注防泄、缺失元信息拒行、无 ID 拒入、原话防冒充、目录脱敏与原答限幅', async () => {
    // S2: Unread middle footnote never enters requiredPool or repair prompt; read tail footnote does.
    const unreadFn = 'UNREAD_MIDDLE_FOOTNOTE_SECRET_9876';
    const tailFn = 'READ_TAIL_CONDITION_OK';
    const docText = `${'甲'.repeat(240)}\n[^mid]: ${unreadFn}\n${'乙'.repeat(240)}\n[^tail]: ${tailFn}`;
    const s2Draft = (body: string) => JSON.stringify({
      title: '脚注测试', summary: '验证未读不泄。', tags: [], sourceIds: ['s-fn'],
      sections: [{ heading: '正文', kind: 'explanation', body, sourceIds: ['s-fn'] },
        { heading: '总结', kind: 'summary', body: '核对已读边界条件后再定稿。', sourceIds: ['s-fn'] }],
    });
    const s2Mock = scriptedTransport([
      { toolCall: { id: 'f1', name: 'read_textbook_evidence', args: { ref: 's-fn@1', rev: 1 } } },
      { content: s2Draft('仅写普通推导，暂未写尾部条件。') },
      { content: s2Draft(`补齐已读尾部条件：${tailFn}。`) },
    ]);
    await authorTextbookWithModel(
      { topic: '脚注边界', sourceSnippets: [{ id: 's-fn', rev: 1, title: '实验', excerpt: docText }] },
      { provider, transport: s2Mock.transport, maxCharsPerOpen: 160, maxEvidenceChars: 400 },
    );
    expect(s2Mock.sentBodies.join('\n')).not.toContain(unreadFn);
    expect(s2Mock.sentBodies[2]).toContain(tailFn);

    // S3: Missing recipientAllowed / deletionWatermark / accessEpoch fail closed.
    const baseCtx: ConceptAuthoringContext = {
      topic: '元信息严格校验', sourceSnippets: [{ id: 's-m', rev: 1, title: '源', excerpt: '材料正文内容。' }],
    };
    for (const snap of [
      { id: 's-m', rev: 1, accessEpoch: 'e1', purposes: ['teaching'], deletionWatermark: 'w1' },
      { id: 's-m', rev: 1, accessEpoch: 'e1', purposes: ['teaching'], recipientAllowed: true },
    ] as TextbookEvidenceSnapshot[]) {
      const zero = vi.fn(scriptedTransport([{ content: s2Draft('x') }]).transport);
      await expect(authorTextbookWithModel(baseCtx, {
        provider, transport: zero,
        authority: {
          purpose: 'teaching', recipient: 'cloud', expectedDeletionWatermark: 'w1',
          checkSource: () => snap,
        },
      })).rejects.toThrow();
      expect(zero).not.toHaveBeenCalled();
    }
    const missingEpochMock = scriptedTransport([
      { toolCall: { id: 'e1', name: 'read_textbook_evidence', args: { ref: 's-m@1', rev: 1 } } },
      { content: s2Draft('材料正文内容。') },
    ]);
    await expect(authorTextbookWithModel(baseCtx, {
      provider, transport: missingEpochMock.transport,
      authority: {
        purpose: 'teaching', recipient: 'cloud', expectedDeletionWatermark: 'w1',
        checkSource: req => ({
          id: req.id, rev: 1, purposes: ['teaching'], recipientAllowed: true, deletionWatermark: 'w1',
          ...(req.stage === 'catalog' ? { accessEpoch: 'e1' } : {}),
        }),
      },
    })).rejects.toThrow();

    // S4: Source-less items excluded under authority and cannot prevent fail-closed when sourced items fail.
    const s4Zero = vi.fn(scriptedTransport([{ content: s2Draft('x') }]).transport);
    await expect(authorTextbookWithModel({
      topic: '无ID拦截',
      sourceSnippets: [{ id: 's-denied', rev: 1, title: '被拒源', excerpt: '被拒正文' }],
      existingQuestionPrompts: ['LEAK_PROMPT'],
      stickingPoints: ['LEAK_STICKING'],
      mistakes: [{ summary: 'LEAK_MISTAKE' }],
    }, {
      provider, transport: s4Zero,
      authority: { purpose: 'teaching', recipient: 'cloud', checkSource: () => null },
    })).rejects.toThrow();
    expect(s4Zero).not.toHaveBeenCalled();

    // S6: learnerQuote rejects non-learner snippet opened in session.windows (no fallback).
    const s6Mock = scriptedTransport([
      { toolCall: { id: 'l1', name: 'read_textbook_evidence', args: { ref: 's-teacher@1', rev: 1 } } },
      {
        content: JSON.stringify({
          title: '冒充拦截', summary: '测试非原答拦截。', tags: [], sourceIds: ['s-teacher'],
          sections: [
            {
              heading: '讲解', kind: 'explanation', body: '引用非学生原文作为学生原话。',
              learnerQuote: { ref: 's-teacher@1', quote: '教师讲义标准推导' }, sourceIds: ['s-teacher'],
            },
            { heading: '总结', kind: 'summary', body: '核查原答来源并保持逐字引用。', sourceIds: ['s-teacher'] },
          ],
        }),
      },
      { content: JSON.stringify({ title: '失败', summary: '仍无效', tags: [], sections: [] }) },
    ]);
    await expect(authorTextbookWithModel(
      { topic: '原答防冒充', sourceSnippets: [{ id: 's-teacher', rev: 1, title: '讲义', excerpt: '教师讲义标准推导' }] },
      { provider, transport: s6Mock.transport },
    )).rejects.toThrow();

    // S7: Rejected primary concept fails closed; rejected relatedConcepts/candidateQuestions omitted from prompt.
    const s7Zero = vi.fn(scriptedTransport([{ content: s2Draft('x') }]).transport);
    await expect(authorTextbookWithModel({
      topic: '私密概念', concept: { id: 'c-priv', rev: 1, title: '私密主概念' },
      sourceSnippets: [{ id: 's-ok', rev: 1, title: '公开源', excerpt: '公开内容' }],
    }, {
      provider, transport: s7Zero,
      authority: {
        purpose: 'teaching', recipient: 'cloud', expectedDeletionWatermark: 'w1',
        checkSource: req => req.id === 'c-priv' ? null : {
          id: req.id, rev: 1, accessEpoch: 'e1', purposes: ['teaching'],
          recipientAllowed: true, deletionWatermark: 'w1',
        },
      },
    })).rejects.toThrow();
    expect(s7Zero).not.toHaveBeenCalled();
    const s7Mock = scriptedTransport([{
      content: JSON.stringify({
        title: '公开概念', summary: '脱敏首轮提示。', tags: [], sourceIds: ['s-ok'],
        sections: [{ heading: '甲', kind: 'explanation', body: '基于公开材料说明核心边界。', sourceIds: ['s-ok'] },
          { heading: '乙', kind: 'summary', body: '基于公开材料归纳总结要点。', sourceIds: ['s-ok'] }],
      }),
    }]);
    await authorTextbookWithModel({
      topic: '公开概念', concept: { id: 'c-ok', rev: 1, title: '公开概念' },
      relatedConcepts: [
        { id: 'rc-ok', rev: 1, title: '允许关联' }, { id: 'rc-priv', rev: 1, title: '私密关联标题' },
      ],
      candidateQuestions: [
        { questionId: 'q-ok', rev: 1, prompt: '公开题', conceptIds: ['c-ok'] },
        { questionId: 'q-priv', rev: 1, prompt: '私密题', conceptIds: ['c-ok'] },
        { questionId: 'q-dep', rev: 1, prompt: '关联受阻题', conceptIds: ['c-ok', 'rc-priv'] },
      ],
      sourceSnippets: [{ id: 's-ok', rev: 1, title: '公开源', excerpt: '公开内容' }],
    }, {
      provider, transport: s7Mock.transport,
      authority: {
        purpose: 'teaching', recipient: 'cloud', expectedDeletionWatermark: 'w1',
        checkSource: req => req.id === 'rc-priv' || req.id === 'q-priv' ? null : {
          id: req.id, rev: 1, accessEpoch: 'e1', purposes: ['teaching'],
          recipientAllowed: true, deletionWatermark: 'w1',
        },
      },
    });
    expect(s7Mock.sentBodies[0]).toContain('rc-ok');
    expect(s7Mock.sentBodies[0]).toContain('q-ok');
    for (const leaked of ['rc-priv', '私密关联标题', 'q-priv', 'q-dep']) {
      expect(s7Mock.sentBodies[0]).not.toContain(leaked);
    }

    // C3: openLearnerOriginal clamps previewEvidence budget to <= 8000 when left > 8000 (no RangeError).
    const longLearnerAns = '答'.repeat(13_000);
    const c3Mock = scriptedTransport([
      { toolCall: { id: 'c3', name: 'read_textbook_evidence', args: { ref: 'att-big@1', rev: 1 } } },
      {
        content: JSON.stringify({
          title: '超长原答', summary: '限幅不抛 RangeError。', tags: [], sourceIds: ['att-big'],
          sections: [{ heading: '复盘', kind: 'explanation', body: '已按限幅读取学生超长原答。', sourceIds: ['att-big'] },
            { heading: '总结', kind: 'summary', body: '已完成超长原答的限幅核对。', sourceIds: ['att-big'] }],
        }),
      },
    ]);
    const c3Res = await authorTextbookWithModel({
      topic: '超长原答',
      mistakes: [{ attemptId: 'att-big', summary: '简短摘要', learnerAnswer: longLearnerAns }],
    }, { provider, transport: c3Mock.transport, maxEvidenceChars: 12_000 });
    expect(c3Res.evidence!.totalExpandedChars).toBeLessThanOrEqual(8_100);
  });
});
