import { describe, expect, it, vi } from 'vitest';
import type { CompletionTransport, FunctionCall } from '@mangekyo/executor-llm-transport';
import { toolCall } from '../test/chat.ts';
import {
  authorTextbookWithModel, buildTextbookEvidenceCatalog, createTextbookEvidenceReader, sanitizeTextbookSections,
  TextbookAuthorSkill, type ConceptAuthoringContext, type TextbookEvidenceAuthority, type TextbookEvidenceSnapshot,
} from './textbook-author-skill.ts';

const provider = { baseUrl: 'http://127.0.0.1:11434/v1', model: 'test-model' } as const;
type MockReply = { content: string } | FunctionCall;
const readCall = (id: string, args: Parameters<typeof toolCall>[2]) => toolCall(id, 'read_textbook_evidence', args);
const draftJson = (
  title: string, summary: string, sections: readonly Record<string, unknown>[],
  sourceIds: readonly string[] = [], tags: readonly string[] = [],
) => JSON.stringify({ title, summary, tags, sourceIds, sections });
const okSnap = (id: string, extra: Partial<TextbookEvidenceSnapshot> = {}): TextbookEvidenceSnapshot => ({
  id, rev: 1, accessEpoch: 'e1', purposes: ['teaching'], recipientAllowed: true, deletionWatermark: 'w1', ...extra,
});
const cloud: TextbookEvidenceAuthority = {
  purpose: 'teaching', recipient: 'cloud', expectedDeletionWatermark: 'w1', checkSource: req => okSnap(req.id),
};
const denied = (...ids: string[]): TextbookEvidenceAuthority => ({
  ...cloud, checkSource: req => ids.includes(req.id) ? null : okSnap(req.id),
});
async function expectNoDispatch(context: ConceptAuthoringContext, authority: TextbookEvidenceAuthority) {
  const transport = vi.fn<CompletionTransport>();
  await expect(authorTextbookWithModel(context, { provider, transport, authority })).rejects.toThrow();
  expect(transport).not.toHaveBeenCalled();
}
const singleSource = (topic: string, id: string, title: string, excerpt: string) => ({
  topic, sourceSnippets: [{ id, rev: 1, title, excerpt }],
});
const sourcedDraft = (id: string, title: string, body: string, summary: string, quote?: string) =>
  draftJson(title, summary, [
    {
      heading: title, kind: 'explanation', body, sourceIds: [id],
      ...(quote && { learnerQuote: { ref: id + '@1', quote } }),
    },
    { heading: '总结', kind: 'summary', body: summary, sourceIds: [id] },
  ], [id]);

function scriptedTransport(replies: readonly MockReply[]) {
  const sentBodies: string[] = [];
  const transport: CompletionTransport = async (_ep, body) => {
    const reply = replies[sentBodies.length] ?? replies.at(-1)!;
    sentBodies.push(body);
    const result = 'content' in reply
      ? { content: reply.content, usage: { prompt_tokens: 120, completion_tokens: 80, total_tokens: 200 } }
      : { content: '', toolCalls: [reply], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } };
    return { model: provider.model, truncated: false, ...result };
  };
  return { transport, sentBodies };
}

describe('MAN-572 活教材按章取证与超长表格/列表保真', () => {
  it('按章展开获准目录、过滤无关/重复/跨版/越权来源，验证总输入与末行/跨节注释完整性', async () => {
    const lastRowCond = 'T <= 373 K 且 P = 101.3 kPa', footnoteCond = '仅限理想气体准静态过程，单位 J/(mol·K)';
    const rows = Array.from({ length: 14 }, (_, i) => [
      `状态${i + 1}`, `${250 + i * 5} K`, i === 13 ? lastRowCond : '常规区间',
    ]);
    const tableLines = rows.map(row => '| ' + row.join(' | ') + ' |');
    const relevantText = ['# 气体状态方程实验表', '| 状态 | 温度 | 必要条件 |', '| --- | --- | --- |', ...tableLines,
      '填充说明：' + '热力学测量校准记录。'.repeat(28), `[^cond1]: ${footnoteCond}`].join('\n');
    const irrelevantText = '无关化学有机合成实验背景材料。'.repeat(70);
    const secretText = '仅存储私密笔记不得出现在任何输入中', heldText = '暂缓复习材料不得出现在目录或展开中';
    const stages: string[] = [], grant = ['storage', 'teaching'] as const;
    const base = { purposes: grant, recipientAllowed: true, deletionWatermark: 'wm-1', accessEpoch: 'ep1', rev: 1 };
    const liveStore = new Map([['c-gas', okSnap('c-gas', { ...base, accessEpoch: 'ep0' })]]);
    function source(id: string, title: string, excerpt: string, extra: Partial<TextbookEvidenceSnapshot> = {}) {
      const snapshot = okSnap(id, { ...base, text: excerpt, ...extra });
      liveStore.set(id, snapshot);
      return { id, rev: snapshot.rev, title, excerpt };
    }
    const authority: TextbookEvidenceAuthority = {
      purpose: 'teaching', recipient: 'cloud-model', expectedDeletionWatermark: 'wm-1',
      currentDeletionWatermark: () => 'wm-1', maxOpens: 4, maxTotalChars: 2400, maxCharsPerOpen: 420,
      checkSource: req => (stages.push(`${req.stage}:${req.id}@${req.expectedRev}`), liveStore.get(req.id) ?? null),
    };
    const context: ConceptAuthoringContext = {
      topic: '理想气体状态方程', concept: { id: 'c-gas', rev: 1, title: '理想气体状态方程' },
      sourceSnippets: [
        { id: 'src-main', rev: 1, title: '旧版实验表', excerpt: '已过时版本正文' },
        source('src-main', '新版实验表', relevantText, { rev: 2, accessEpoch: 'ep2' }),
        source('src-dup', '重复导入表', relevantText),
        source('src-irrel-1', '无关材料一', irrelevantText),
        source('src-irrel-2', '无关材料二', irrelevantText + 'B'),
        source('src-storage', '私密记录', secretText, { purposes: ['storage'] }),
        source('src-held', '暂缓资料', heldText, { held: true }),
        source('src-denied-rec', '禁外发资料', '接收方拒收文本', { recipientAllowed: false }),
      ],
      witnessFactIds: ['c-gas', 'src-main', 'src-dup', 'src-irrel-1', 'src-irrel-2'],
      requiredConditions: [{ id: 'last-row', text: lastRowCond, sourceId: 'src-main', location: 'table-last-row' }],
    };
    const finalJson = draftJson('理想气体状态方程边界', '结合实验条件与末行限制推导适用边界。', [
      {
        heading: '实验表与适用条件', kind: 'explanation', conditionNote: `${lastRowCond}；${footnoteCond}`,
        body: `核对全部状态区间并明示跨节注释：${footnoteCond}。`, sourceIds: ['src-main'],
        table: [['状态', '温度', '必要条件'], ...rows],
      },
      { heading: '核验结论', kind: 'summary', body: '核对温度压强上限后再应用方程。', sourceIds: ['src-main'] },
    ], ['src-main'], ['热力学']);
    const mock = scriptedTransport([
      readCall('tc-1', { chapter: '第一章', ref: 'src-main@2', rev: 2 }),
      readCall('tc-2', { chapter: '第一章', ref: 'src-main@2', rev: 2, query: '状态14' }),
      { content: finalJson },
    ]);
    const result = await authorTextbookWithModel(context, { provider, transport: mock.transport, authority });
    for (const bad of [irrelevantText, secretText, heldText, '接收方拒收文本', '已过时版本正文']) {
      expect(mock.sentBodies[0]).not.toContain(bad);
    }
    expect(mock.sentBodies[0]).toContain('src-main@2');
    for (const s of ['catalog', 'expand', 'reopen', 'pre_delivery']) {
      expect(stages.some(x => x.startsWith(`${s}:src-main@2`))).toBe(true);
    }
    expect(result.evidence!.totalExpandedChars).toBeLessThan((relevantText.length + irrelevantText.length) * 2 / 3);
    expect(result.evidence!.deduplicatedCount).toBe(1);
    expect(result.evidence!.excludedRefs.map(e => e.reason)).toEqual(
      expect.arrayContaining(['version_mismatch', 'purpose_denied', 'memory_hold', 'recipient_denied']),
    );
    expect(result.evidence!.opened).toMatchObject([{ ref: 'src-main@2', rev: 2, chapters: ['第一章'] }]);
    const tableSections = result.draft.sections.filter(s => s.table);
    expect(tableSections).toHaveLength(2);
    expect([tableSections[0]!.table![0], tableSections[1]!.table![0], tableSections[1]!.table!.at(-1)])
      .toEqual([['状态', '温度', '必要条件'], ['状态', '温度', '必要条件'], ['状态14', '315 K', lastRowCond]]);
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
      { heading: '长列表核查', kind: 'checklist', body: '逐条核查以下条件。',
        conditionNote: '全部取国际单位制', bullets: bullets15, sourceIds: ['s1'] },
      { heading: '宽表核查', kind: 'explanation', body: '核对全部七项指标与单位边界。',
        conditionNote: '室温 298 K', table: wideTable, sourceIds: ['s1'] },
    ], new Set(['s1']), { minBody: 4, cellMax: 200, sourceMax: 4 });
    expect(parsed).not.toBeNull();
    const listParts = parsed!.filter(s => s.bullets), wideParts = parsed!.filter(s => s.table);
    expect([listParts.length, listParts[0]!.bullets!.length, listParts[1]!.bullets, listParts[1]!.bullets!.at(-1),
      listParts[1]!.conditionNote, wideParts.length, wideParts[0]!.table![0]![0], wideParts[1]!.table]).toEqual([
      2, 12, bullets15.slice(12), lastBullet, '全部取国际单位制', 2, '工况',
      [['工况', '列7', '单位边界'], ['A', '6', 'kPa <= 200']],
    ]);
    const mkxSec = {
      heading: '互动演示', kind: 'interactive', body: '观察倾角变化。',
      mkx: { source: '<Stage viewBox="0 0 24 24"><Line points="bad"/></Stage>', fallback: '倾角增大时下滑分力增大。' },
    };
    const sectionReply = (section: Record<string, unknown>) => ({
      content: draftJson('斜面核查', '核查受力边界。', [{ ...section, sourceIds: ['s1'] }, mkxSec], ['s1'], ['力学']),
    });
    const repairMock = scriptedTransport([
      sectionReply({ heading: '遗漏末项', kind: 'explanation', body: '只列出前两项，漏掉最后一条。' }),
      sectionReply({ heading: '完整清单', kind: 'checklist', body: '保留全部 15 条边界条件。', bullets: bullets15 }),
    ]);
    const repaired = await authorTextbookWithModel({
      ...singleSource('斜面受力边界', 's1', '斜面清单', bullets15.join('\n')),
      witnessFactIds: ['s1'],
      requiredConditions: [{ id: 'last-bullet', text: lastBullet, sourceId: 's1', location: 'list-last-item' }],
    }, { provider, transport: repairMock.transport });
    expect(repairMock.sentBodies).toHaveLength(2);
    expect(repairMock.sentBodies[1]).toContain('list-last-item');
    expect(repairMock.sentBodies[1]).not.toContain(lastBullet);
    expect(repaired.draft.sections.some(s => s.bullets?.includes(lastBullet))).toBe(true);
    expect(repaired.draft.sections.find(s => s.heading === '互动演示')).toMatchObject({
      kind: 'explanation', body: '倾角增大时下滑分力增大。',
    });
    const overflowMock = scriptedTransport([{ content: draftJson('超限表', '测试超限拦截。', [
      { heading: '超限表', kind: 'explanation', body: '超长数据表。',
        table: Array.from({ length: 66 }, (_, i) => [`行${i}`, `值${i}`]), sourceIds: ['s1'] },
      { heading: '易错超限', kind: 'pitfall', body: '误区对照。',
        bullets: Array.from({ length: 14 }, (_, i) => `项 ${i + 1}`) },
    ], ['s1']) }]);
    await expect(authorTextbookWithModel(
      singleSource('超限测试', 's1', '源', '正文'),
      { provider, transport: overflowMock.transport },
    )).rejects.toThrow();
  });

  it('保护学生原文不被静默改写，并在重开、交付前及超预算时严格拦截撤权/暂缓/跨版/水印变更', async () => {
    const learnerRaw = '我觉得 F=ma 这里少减了 f=0.2N，方向写反了！';
    const ctx: ConceptAuthoringContext = {
      topic: '牛顿第二定律错因', witnessFactIds: ['att-1'],
      mistakes: [{ attemptId: 'att-1', itemId: 'q-1', paperTitle: '力学周测', summary: '漏算摩擦力',
        learnerAnswer: learnerRaw }],
    };
    const quoteDraft = (quote: string) =>
      sourcedDraft('att-1', '牛顿定律复盘', '回顾当时的受力列式。', '先画隔离体再沿斜面正交分解。', quote);
    const verbatim = quoteDraft(learnerRaw);
    const quoteMock = scriptedTransport([
      readCall('q1', { ref: 'att-1@1', rev: 1 }), { content: quoteDraft('我觉得这里漏算了摩擦力并写反方向') },
      { content: verbatim },
    ]);
    const quoteRes = await authorTextbookWithModel(ctx, { provider, transport: quoteMock.transport });
    expect(quoteMock.sentBodies).toHaveLength(3);
    expect(quoteRes.draft.sections[0]!.learnerQuote?.quote).toBe(learnerRaw);

    let wm = 'wm-10';
    const current = (id: string, extra: Partial<TextbookEvidenceSnapshot>): TextbookEvidenceSnapshot => ({
      id, rev: 1, accessEpoch: 'e1', deletionWatermark: wm, purposes: ['storage', 'teaching'], ...extra,
    });
    const liveAuth: TextbookEvidenceAuthority = {
      purpose: 'teaching', expectedDeletionWatermark: wm, currentDeletionWatermark: () => wm,
      checkSource: req => current(req.id, { held: req.stage === 'pre_delivery' }),
    };
    const held = scriptedTransport([readCall('h1', { ref: 'att-1@1', rev: 1 }), { content: verbatim }]);
    await expect(authorTextbookWithModel(ctx, { provider, authority: liveAuth, transport: held.transport }))
      .rejects.toThrow();

    const reopenAuth: TextbookEvidenceAuthority = {
      ...liveAuth, maxOpens: 2, maxTotalChars: 120, maxCharsPerOpen: 80,
      checkSource: req => current(req.id, req.stage === 'reopen'
        ? { purposes: ['storage'] }
        : { text: '段落甲：' + '详细推导。'.repeat(60) + '段落末：关键边界。' }),
    };
    const reopenCtx = singleSource('重开测试', 's-reopen', '长推导', 'a'.repeat(500));
    expect(buildTextbookEvidenceCatalog(reopenCtx).entries).toHaveLength(1);
    const reopenMock = scriptedTransport([
      readCall('r1', { ref: 's-reopen@1', rev: 1 }),
      readCall('r2', { ref: 's-reopen@1', rev: 1, query: '关键边界' }),
      { content: draftJson('长推导', '测试重开撤权。', [
        { heading: '甲', kind: 'explanation', body: '引用撤权源应被拦截。', sourceIds: ['s-reopen'] },
        { heading: '乙', kind: 'summary', body: '总结边界。' },
      ], ['s-reopen']) },
    ]);
    const reopenOpts = { provider, transport: reopenMock.transport, authority: reopenAuth };
    await expect(authorTextbookWithModel(reopenCtx, reopenOpts)).rejects.toThrow();

    wm = 'wm-11';
    await expectNoDispatch(ctx, liveAuth);

    const promptMsgs = TextbookAuthorSkill.buildPrompt({
      context: singleSource('直调检查', 's-raw', '原件标题', 'UNIQUE_RAW_EXCERPT_SENTINEL_999'),
      mode: 'full',
    });
    expect(promptMsgs.map(m => m.content).join('\n')).not.toContain('UNIQUE_RAW_EXCERPT_SENTINEL_999');

    const capMock = scriptedTransport([
      readCall('c1', { ref: 's-cap@1', rev: 1 }), readCall('c2', { ref: 's-cap@1', rev: 1, start: 60 }),
      { content: sourcedDraft('s-cap', '预算上限', '仅依据已读区间整理，标明省略区间。', '超出预算后停止展开。') },
    ]);
    const capRes = await authorTextbookWithModel({
      topic: '预算上限',
      sourceSnippets: [{ id: 's-cap', rev: 1, title: '长材料', excerpt: '甲'.repeat(400) + '末段条件：v < 0.1c' }],
    }, { provider, transport: capMock.transport, maxEvidenceOpens: 1, maxEvidenceChars: 256, maxCharsPerOpen: 80 });
    expect(capMock.sentBodies[2]).toContain('limit_exceeded');
    expect(capRes.draft.evidenceCoverage?.readRanges[0]?.complete).toBe(false);
    expect(capRes.draft.evidenceCoverage?.readRanges[0]?.omitted.length).toBeGreaterThan(0);
    expect(capRes.evidence!.totalExpandedChars).toBeLessThanOrEqual(80);
    expect(createTextbookEvidenceReader).toBeTypeOf('function');
  });

  it('回归 S2/S3/S4/S6/S7/C3：未读脚注防泄、缺失元信息拒行、无 ID 拒入、原话防冒充、目录脱敏与原答限幅', async () => {
    const unreadFn = 'UNREAD_MIDDLE_FOOTNOTE_SECRET_9876', tailFn = 'READ_TAIL_CONDITION_OK';
    const docText = `${'甲'.repeat(240)}\n[^mid]: ${unreadFn}\n${'乙'.repeat(240)}\n[^tail]: ${tailFn}`;
    const s2Draft = (body: string) => sourcedDraft('s-fn', '脚注测试', body, '核对已读边界条件后再定稿。');
    const s2Mock = scriptedTransport([
      readCall('f1', { ref: 's-fn@1', rev: 1 }), { content: s2Draft('仅写普通推导，暂未写尾部条件。') },
      { content: s2Draft(`补齐已读尾部条件：${tailFn}。`) },
    ]);
    await authorTextbookWithModel(
      singleSource('脚注边界', 's-fn', '实验', docText),
      { provider, transport: s2Mock.transport, maxCharsPerOpen: 160, maxEvidenceChars: 400 },
    );
    expect(s2Mock.sentBodies.join('\n')).not.toContain(unreadFn);
    expect(s2Mock.sentBodies[2]).toContain(tailFn);

    const baseCtx = singleSource('元信息严格校验', 's-m', '源', '材料正文内容。');
    for (const field of ['recipientAllowed', 'deletionWatermark'] as const) {
      const snap = { ...okSnap('s-m') };
      delete snap[field];
      await expectNoDispatch(baseCtx, { ...cloud, checkSource: () => snap });
    }
    const epochMock = scriptedTransport([readCall('e1', { ref: 's-m@1', rev: 1 }), { content: s2Draft('材料正文内容。') }]);
    await expect(authorTextbookWithModel(baseCtx, {
      provider, transport: epochMock.transport,
      authority: {
        ...cloud, checkSource: req => {
          const snap = { ...okSnap(req.id) };
          if (req.stage !== 'catalog') delete snap.accessEpoch;
          return snap;
        },
      },
    })).rejects.toThrow();

    await expectNoDispatch({
      ...singleSource('无ID拦截', 's-denied', '被拒源', '被拒正文'),
      existingQuestionPrompts: ['LEAK_PROMPT'],
      stickingPoints: ['LEAK_STICKING'],
      mistakes: [{ summary: 'LEAK_MISTAKE' }],
    }, { purpose: 'teaching', recipient: 'cloud', checkSource: () => null });

    const s6Mock = scriptedTransport([
      readCall('l1', { ref: 's-teacher@1', rev: 1 }),
      { content: sourcedDraft(
        's-teacher', '冒充拦截', '引用非学生原文作为学生原话。', '核查原答来源并保持逐字引用。', '教师讲义标准推导',
      ) },
      { content: draftJson('失败', '仍无效', []) },
    ]);
    await expect(authorTextbookWithModel(
      singleSource('原答防冒充', 's-teacher', '讲义', '教师讲义标准推导'),
      { provider, transport: s6Mock.transport },
    )).rejects.toThrow();

    const publicSource = singleSource('公开概念', 's-ok', '公开源', '公开内容');
    await expectNoDispatch({
      ...publicSource, topic: '私密概念', concept: { id: 'c-priv', rev: 1, title: '私密主概念' },
    }, denied('c-priv'));

    const s7Mock = scriptedTransport([{
      content: sourcedDraft('s-ok', '公开概念', '基于公开材料说明核心边界。', '基于公开材料归纳总结要点。'),
    }]);
    await authorTextbookWithModel({
      ...publicSource, concept: { id: 'c-ok', rev: 1, title: '公开概念' },
      relatedConcepts: [{ id: 'rc-ok', rev: 1, title: '允许关联' }, { id: 'rc-priv', rev: 1, title: '私密关联标题' }],
      candidateQuestions: [
        { questionId: 'q-ok', rev: 1, prompt: '公开题', conceptIds: ['c-ok'] },
        { questionId: 'q-priv', rev: 1, prompt: '私密题', conceptIds: ['c-ok'] },
        { questionId: 'q-dep', rev: 1, prompt: '关联受阻题', conceptIds: ['c-ok', 'rc-priv'] },
      ],
    }, { provider, transport: s7Mock.transport, authority: denied('rc-priv', 'q-priv') });
    expect(s7Mock.sentBodies[0]).toContain('rc-ok');
    expect(s7Mock.sentBodies[0]).toContain('q-ok');
    for (const leaked of ['rc-priv', '私密关联标题', 'q-priv', 'q-dep']) expect(s7Mock.sentBodies[0]).not.toContain(leaked);

    const c3Mock = scriptedTransport([
      readCall('c3', { ref: 'att-big@1', rev: 1 }),
      { content: sourcedDraft('att-big', '超长原答', '已按限幅读取学生超长原答。', '已完成超长原答的限幅核对。') },
    ]);
    const c3Res = await authorTextbookWithModel({
      topic: '超长原答', mistakes: [{ attemptId: 'att-big', summary: '简短摘要', learnerAnswer: '答'.repeat(13_000) }],
    }, { provider, transport: c3Mock.transport, maxEvidenceChars: 12_000 });
    expect(c3Res.evidence!.totalExpandedChars).toBeLessThanOrEqual(8_100);
  });
});
