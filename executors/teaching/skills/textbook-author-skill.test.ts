import { describe, expect, it } from 'vitest';
import type { CompletionTransport } from '@mangekyo/executor-llm-transport';
import { toolCall } from '../test/chat.ts';
import { createEvidenceSession } from './textbook-evidence.ts';
import {
  authorTextbookWithModel, buildTextbookEvidenceCatalog, createTextbookEvidenceReader, sanitizeTextbookSections,
  TextbookAuthorSkill, type ConceptAuthoringContext, type TextbookAuthorOptions,
  type TextbookEvidenceAuthority, type TextbookEvidenceSnapshot,
} from './textbook-author-skill.ts';

const provider = { baseUrl: 'http://127.0.0.1:11434/v1', model: 'test-model' } as const;
const read = (id: string, extra = {}, rev = 1) => ({ ref: id + '@' + rev, rev, ...extra });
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

type Reply = string | ReturnType<typeof read>;
async function author(
  context: ConceptAuthoringContext, replies: Reply[], options: TextbookAuthorOptions = {}, sent: string[] = [],
) {
  const transport: CompletionTransport = async (_, body) => {
    const reply = replies[sent.length];
    sent.push(body);
    if (!reply) throw Error('Unexpected textbook dispatch');
    const response = typeof reply === 'string'
      ? { content: reply, usage: { prompt_tokens: 120, completion_tokens: 80, total_tokens: 200 } }
      : { toolCalls: [toolCall(String(sent.length), 'read_textbook_evidence', reply)],
          usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } };
    return { model: provider.model, ...response };
  };
  const result = await authorTextbookWithModel(context, { provider, transport, ...options })
    .finally(() => expect(sent, context.topic).toHaveLength(replies.length));
  return { ...result, sent };
}
const blockedDraft = (marker: string) => ({
  code: 'model_failed', cause: { code: 'model_failed', message: expect.stringContaining(marker) },
});
const deniedWith = (cause: string) => ({ code: 'model_failed', cause: { cause } });
const expectNoDispatch = (
  context: ConceptAuthoringContext, authority: TextbookEvidenceAuthority, why = 'access_revoked',
) =>
  expect(author(context, [], { authority })).rejects.toMatchObject(deniedWith(why));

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
    const main = (extra = {}) => read('src-main', { chapter: '第一章', ...extra }, 2);
    const result = await author(context, [main(), main({ query: '状态14' }), finalJson], { authority });
    const outbound = result.sent.join('\n');
    for (const bad of [irrelevantText, secretText, heldText, '接收方拒收文本', '已过时版本正文']) {
      expect(outbound).not.toContain(bad);
    }
    expect(result.sent[0]).toContain('src-main@2');
    for (const s of ['catalog', 'expand', 'reopen', 'pre_delivery']) {
      expect(stages).toContain(`${s}:src-main@2`);
    }
    expect(result.evidence!.totalExpandedChars).toBeLessThan((relevantText.length + irrelevantText.length) * 2 / 3);
    expect(result.evidence).toMatchObject({
      deduplicatedCount: 1, opened: [{ ref: 'src-main@2', rev: 2, chapters: ['第一章'] }],
    });
    expect(result.evidence!.excludedRefs.map(e => e.reason)).toEqual(
      expect.arrayContaining(['version_mismatch', 'purpose_denied', 'memory_hold', 'recipient_denied']),
    );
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
    expect(listParts).toMatchObject([
      { bullets: bullets15.slice(0, 12) },
      { bullets: bullets15.slice(12), conditionNote: '全部取国际单位制' },
    ]);
    expect(wideParts).toHaveLength(2);
    expect(wideParts[0]!.table![0]![0]).toBe('工况');
    expect(wideParts[1]!.table).toEqual([['工况', '列7', '单位边界'], ['A', '6', 'kPa <= 200']]);
    const mkxSec = {
      heading: '互动演示', kind: 'interactive', body: '观察倾角变化。',
      mkx: { source: '<Stage viewBox="0 0 24 24"><Line points="bad"/></Stage>', fallback: '倾角增大时下滑分力增大。' },
    };
    const sectionReply = (section: Record<string, unknown>) =>
      draftJson('斜面核查', '核查受力边界。', [{ ...section, sourceIds: ['s1'] }, mkxSec], ['s1'], ['力学']);
    const repaired = await author({
      ...singleSource('斜面受力边界', 's1', '斜面清单', bullets15.join('\n')),
      witnessFactIds: ['s1'],
      requiredConditions: [{ id: 'last-bullet', text: lastBullet, sourceId: 's1', location: 'list-last-item' }],
    }, [
      sectionReply({ heading: '遗漏末项', kind: 'explanation', body: '只列出前两项，漏掉最后一条。' }),
      sectionReply({ heading: '完整清单', kind: 'checklist', body: '保留全部 15 条边界条件。', bullets: bullets15 }),
    ]);
    expect(repaired.sent[1]).toContain('list-last-item');
    expect(repaired.sent[1]).not.toContain(lastBullet);
    expect(repaired.draft.sections.some(s => s.bullets?.includes(lastBullet))).toBe(true);
    expect(repaired.draft.sections.find(s => s.heading === '互动演示')).toMatchObject({
      kind: 'explanation', body: '倾角增大时下滑分力增大。',
    });
  });

  it.each([
    ['超限表', 'explanation', { table: Array.from({ length: 66 }, (_, i) => [`行${i}`, `值${i}`]) }],
    ['易错超限', 'pitfall', { bullets: Array.from({ length: 14 }, (_, i) => `项 ${i + 1}`) }],
  ] as const)('退修后仍然有%s就拒绝交付', async (heading, kind, extra) => {
    const overflow = draftJson('边界检查', '逐项核对超限数据。', [
      { heading, kind, body: '保留原始数据供逐项核对。', sourceIds: ['s1'], ...extra },
      { heading: '总结', kind: 'summary', body: '核验每行数据的适用范围。', sourceIds: ['s1'] },
    ], ['s1']);
    await expect(author(singleSource('超限测试', 's1', '源', '正文'), [overflow, overflow]))
      .rejects.toMatchObject(blockedDraft(heading));
  });

  it('学生原文需逐字引用，交付前暂缓或删除水位变更均拦截', async () => {
    const learnerRaw = '我觉得 F=ma 这里少减了 f=0.2N，方向写反了！';
    const ctx: ConceptAuthoringContext = {
      topic: '牛顿第二定律错因', witnessFactIds: ['att-1'],
      mistakes: [{ attemptId: 'att-1', itemId: 'q-1', paperTitle: '力学周测', summary: '漏算摩擦力',
        learnerAnswer: learnerRaw }],
    };
    const quoteDraft = (quote: string) =>
      sourcedDraft('att-1', '牛顿定律复盘', '回顾当时的受力列式。', '先画隔离体再沿斜面正交分解。', quote);
    const verbatim = quoteDraft(learnerRaw);
    const wrongQuote = quoteDraft('我觉得这里漏算了摩擦力并写反方向');
    const { draft } = await author(ctx, [read('att-1'), wrongQuote, verbatim]);
    expect(draft.sections[0]!.learnerQuote?.quote).toBe(learnerRaw);
    const liveAuth: TextbookEvidenceAuthority = {
      ...cloud, currentDeletionWatermark: () => 'w1',
      checkSource: req => okSnap(req.id, { held: req.stage === 'pre_delivery' }),
    };
    await expect(author(ctx, [read('att-1'), verbatim], { authority: liveAuth }))
      .rejects.toMatchObject(deniedWith('memory_hold'));
    await expectNoDispatch(ctx, { ...liveAuth, currentDeletionWatermark: () => 'w2' }, 'watermark_changed');
  });

  it.each([
    ['expand', 'basis_stale'], ['reopen', 'access_revoked'],
  ])('来源在 %s 失效，拒绝读入与引用 (%s)', async (stage, code) => {
    const id = 's-reopen';
    const context = singleSource('重开测试', id, '长推导', 'a'.repeat(500));
    expect(buildTextbookEvidenceCatalog(context).entries).toHaveLength(1);
    const authority: TextbookEvidenceAuthority = {
      ...cloud, maxOpens: 2, maxTotalChars: 120, maxCharsPerOpen: 80,
      checkSource: req => {
        const snap = { ...okSnap(req.id, { text: '段落甲：' + '详细推导。'.repeat(60) + '段落末：关键边界。' }) };
        if (stage === 'expand' && req.stage !== 'catalog') delete snap.accessEpoch;
        if (stage === 'reopen' && req.stage === 'reopen') snap.purposes = ['storage'];
        return snap;
      },
    };
    const draft = sourcedDraft(id, '长推导', '引用撤权源应被拦截。', '测试重开撤权的交付边界。');
    const second = stage === 'expand' ? draft : read(id, { query: '关键边界' });
    const sent: string[] = [];
    await expect(author(context, [read(id), second, draft], { authority }, sent))
      .rejects.toMatchObject(blockedDraft(id));
    const { messages } = JSON.parse(sent[stage === 'expand' ? 1 : 2]!);
    const receipt = messages.findLast((m: { role: string }) => m.role === 'tool');
    expect(JSON.parse(receipt.content)).toMatchObject({ ok: false, code });
  });

  it('目录隐藏正文，展开预算耗尽后保留未读范围', async () => {
    const promptMsgs = TextbookAuthorSkill.buildPrompt({
      context: singleSource('直调检查', 's-raw', '原件标题', 'UNIQUE_RAW_EXCERPT_SENTINEL_999'),
      mode: 'full',
    });
    expect(promptMsgs.map(m => m.content).join('\n')).not.toContain('UNIQUE_RAW_EXCERPT_SENTINEL_999');

    const source = singleSource('预算上限', 's-cap', '长材料', '甲'.repeat(400) + '末段条件：v < 0.1c');
    const capRes = await author(source, [
      read('s-cap'), read('s-cap', { start: 60 }),
      sourcedDraft('s-cap', '预算上限', '仅依据已读区间整理，标明省略区间。', '超出预算后停止展开。'),
    ], { maxEvidenceOpens: 1, maxEvidenceChars: 256, maxCharsPerOpen: 80 });
    expect(capRes.sent[2]).toContain('limit_exceeded');
    expect(capRes.draft.evidenceCoverage?.readRanges[0]?.complete).toBe(false);
    expect(capRes.draft.evidenceCoverage?.readRanges[0]?.omitted.length).toBeGreaterThan(0);
    expect(capRes.evidence!.totalExpandedChars).toBeLessThanOrEqual(80);
    expect(createTextbookEvidenceReader(await createEvidenceSession(source)))
      .toMatchObject({ name: 'read_textbook_evidence', access: 'read', discoverable: false, journaled: false });
  });

  it('退修只能引用已读脚注，不泄漏未读脚注', async () => {
    const unreadFn = 'UNREAD_MIDDLE_FOOTNOTE_SECRET_9876', tailFn = 'READ_TAIL_CONDITION_OK';
    const docText = `${'甲'.repeat(240)}\n[^mid]: ${unreadFn}\n${'乙'.repeat(240)}\n[^tail]: ${tailFn}`;
    const s2Draft = (body: string) => sourcedDraft('s-fn', '脚注测试', body, '核对已读边界条件后再定稿。');
    const { sent } = await author(singleSource('脚注边界', 's-fn', '实验', docText), [
      read('s-fn'), s2Draft('仅写普通推导，暂未写尾部条件。'), s2Draft(`补齐已读尾部条件：${tailFn}。`),
    ], { maxCharsPerOpen: 160, maxEvidenceChars: 400 });
    expect(sent.join('\n')).not.toContain(unreadFn);
    expect(sent[2]).toContain(tailFn);
  });

  it.each(['recipientAllowed', 'deletionWatermark'] as const)('缺少 %s 不得外发', async field => {
    const snap = { ...okSnap('s-m') };
    delete snap[field];
    await expectNoDispatch(singleSource('元信息严格校验', 's-m', '源', '材料正文内容。'), {
      ...cloud, checkSource: () => snap,
    });
  });

  it('无 ID 的材料无法绕开授权，教师讲义不能冒充学生原答', async () => {
    await expectNoDispatch({
      ...singleSource('无ID拦截', 's-denied', '被拒源', '被拒正文'),
      existingQuestionPrompts: ['LEAK_PROMPT'],
      stickingPoints: ['LEAK_STICKING'],
      mistakes: [{ summary: 'LEAK_MISTAKE' }],
    }, { purpose: 'teaching', recipient: 'cloud', checkSource: () => null });

    const context = singleSource('原答防冒充', 's-teacher', '讲义', '教师讲义标准推导');
    const forged = sourcedDraft('s-teacher', '冒充拦截', '引用非学生原文作为学生原话。', '核查原答来源并保持逐字引用。', '教师讲义标准推导');
    await expect(author(context, [read('s-teacher'), forged, forged]))
      .rejects.toMatchObject(blockedDraft('s-teacher@1'));
  });

  it('目录只包含获准概念和相关题目', async () => {
    const publicSource = singleSource('公开概念', 's-ok', '公开源', '公开内容');
    await expectNoDispatch({
      ...publicSource, topic: '私密概念', concept: { id: 'c-priv', rev: 1, title: '私密主概念' },
    }, denied('c-priv'), 'source_unavailable');

    const draft = sourcedDraft('s-ok', '公开概念', '基于公开材料说明核心边界。', '基于公开材料归纳总结要点。');
    const { sent } = await author({
      ...publicSource, concept: { id: 'c-ok', rev: 1, title: '公开概念' },
      relatedConcepts: [{ id: 'rc-ok', rev: 1, title: '允许关联' }, { id: 'rc-priv', rev: 1, title: '私密关联标题' }],
      candidateQuestions: [
        { questionId: 'q-ok', rev: 1, prompt: '公开题', conceptIds: ['c-ok'] },
        { questionId: 'q-priv', rev: 1, prompt: '私密题', conceptIds: ['c-ok'] },
        { questionId: 'q-dep', rev: 1, prompt: '关联受阻题', conceptIds: ['c-ok', 'rc-priv'] },
      ],
    }, [draft], { authority: denied('rc-priv', 'q-priv') });
    for (const allowed of ['rc-ok', 'q-ok']) expect(sent[0]).toContain(allowed);
    for (const leaked of ['rc-priv', '私密关联标题', 'q-priv', 'q-dep']) expect(sent[0]).not.toContain(leaked);
  });

  it('超长原答只允许限幅展开', async () => {
    const draft = sourcedDraft('att-big', '超长原答', '已按限幅读取学生超长原答。', '已完成超长原答的限幅核对。');
    const c3Res = await author({
      topic: '超长原答', mistakes: [{ attemptId: 'att-big', summary: '简短摘要', learnerAnswer: '答'.repeat(13_000) }],
    }, [read('att-big'), draft], { maxEvidenceChars: 12_000 });
    expect(c3Res.evidence!.totalExpandedChars).toBeGreaterThanOrEqual(8_000);
    expect(c3Res.evidence!.totalExpandedChars).toBeLessThanOrEqual(8_100);
  });
});
