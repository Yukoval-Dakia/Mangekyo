import { stripSpoilerFields } from '@mangekyo/kernel/host-api';
import { describe, expect, it, vi } from 'vitest';
import type { Db } from '@mangekyo/kernel/host-api';
import { workspaceEntry } from '@mangekyo/module-activity/views/workspace-entry-values';
import { parseAsset, parseTextbookPage } from '@mangekyo/module-content/views/asset-contract';
import { textMaterial } from '@mangekyo/module-content/views/text-material';
import { createStudioRouteKit } from '../../core/endpoint-kit.ts';
import {
  createBusSurfaceRoutePack, issueBusCitation, queryBusSurface, rankBusItems, resolveBusPassage, resolveBusPreview,
} from '../bus-surface.ts';

type StoredFact = {
  id: string; type: string; rev: number; retracted?: boolean; purpose?: string[]; data: Record<string, unknown>;
};
const FORBIDDEN = ['expected', 'gradingKey', 'rubric', 'solution', 'assessment_contract', 'masterFirst30s'] as const;
const Q_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const TB_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const REV_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const ARCH_TB_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAY';
const PHANTOM_TB_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAZ';
const LIVE_BASIS_ID = '01ARZ3NDEKTSV4RRFFQ69G5FB0';
const VALID_TB_ID = '01ARZ3NDEKTSV4RRFFQ69G5FB1';
const MERGED_CONCEPT_ID = '01ARZ3NDEKTSV4RRFFQ69G5FB2';
const CAPTURE_ID = '01ARZ3NDEKTSV4RRFFQ69G5FB3';
const ENTRY_ID = '01ARZ3NDEKTSV4RRFFQ69G5FB4';
const NOTE_ID = '01ARZ3NDEKTSV4RRFFQ69G5FB5';

function fakeDb(facts: readonly StoredFact[], observe?: (params: readonly unknown[]) => void): Db {
  const byId = new Map(facts.map(f => [f.id, f]));
  const row = (f: StoredFact) => ({
    id: f.id, type: f.type, current_rev: f.rev, access_epoch: '1', purpose: f.purpose ?? ['all'],
    retracted_rev: f.retracted ? f.rev : null, rev: f.rev, kind: 'value',
    revision_purpose: f.purpose ?? ['all'], data: f.data, equivalent_rev: f.rev,
  });
  const snapshot: Db['snapshot'] = async ({ learner }, run) => run({
    learner,
    query: async (sql: string, params: readonly unknown[] = []) => {
      observe?.(params);
      if (sql.includes('SELECT f.id FROM facts')) {
        const types = new Set(params[1] as string[]);
        const needle = sql.includes('jsonb_path_query') ? String(params[3]) : '';
        return { rows: facts.filter(f => !f.retracted && types.has(f.type) &&
          (!needle || JSON.stringify(f.data).toLowerCase().includes(needle))).map(f => ({ id: f.id })) };
      }
      if (sql.includes('f.id=ANY($2')) {
        return { rows: (params[1] as string[]).map(id => byId.get(id)).filter((f): f is StoredFact => Boolean(f)).map(row) };
      }
      const hit = byId.get(String(params[1] ?? ''));
      return { rows: hit ? [row(hit)] : [] };
    },
  } as unknown as Parameters<typeof run>[0]);
  return { snapshot } as unknown as Db;
}

describe('bus-surface spoiler stripping & query ranking', () => {
  it('MAN-91 同一快照内只打开一次固定引文，当前材料仍须通过教学授权', async () => {
    const material = { id: CAPTURE_ID, type: 'activity.textMaterial', rev: 1, data: { title: '材料', text: '固定段落' } };
    const reads: unknown[] = [];
    const db = fakeDb([material], params => {
      if (params[1] === CAPTURE_ID) reads.push(params[2]);
    });
    const { ref } = await issueBusCitation(db, { id: CAPTURE_ID, quote: '段落' });
    const issued = reads.splice(0);
    expect(await resolveBusPassage(db, ref)).toMatchObject({
      hidden: false, rev: 1, pinnedRev: 1, passage: { quote: '段落', staleRevision: false },
      witnesses: [{ id: CAPTURE_ID, rev: 1, type: material.type }],
    });
    const revoked = fakeDb([{ ...material, purpose: ['storage'] }]);
    expect(await resolveBusPassage(revoked, ref)).toEqual({ hidden: true, reason: 'revoked' });
    // 总线扩边和材料入口各自检验当前授权。
    expect({ issued, reads }).toEqual({ issued: [null], reads: [1, null, null] });
  });

  it('strips all spoiler fields recursively from payloads', () => {
    const clean = stripSpoilerFields({
      prompt: '求导数 f(x)=x^2', expected: '2x', gradingKey: 'power-rule', rubric: [{ step: '2x' }],
      solution: '2x', assessment_contract: { pass: true }, masterFirst30s: 'secret',
      nested: { answer: '42', hints: ['power'], title: 'safe' },
    });
    const wire = JSON.stringify(clean);
    for (const k of [...FORBIDDEN, 'answer', 'hints']) expect(wire).not.toContain(k);
    expect(clean.prompt).toBe('求导数 f(x)=x^2');
    expect((clean.nested as { title: string }).title).toBe('safe');
  });

  it('MAN-91 removes private blocks and nested answer variants without rewriting public text or the source', async () => {
    const text = '  原文  🧭\n  第二行  ';
    const publicBlock = { id: 'intro', body: { text } };
    const data = {
      title: '课堂笔记',
      blocks: [
        { ...publicBlock, body: { text, answer_key: '甲', equivalentAnswers: [{ value: '乙' }] } },
        { id: 'WoRkEd_ExAmPlE', body: { text: '例解' } },
        { id: 'next', details: [[null, 0, { correctAnswer: '丙', reference_answer: '丁', prompt: text }]] },
      ],
      related: { preview: { id: 'SOLUTION', body: { text: '解答' } } },
    };
    const original = structuredClone(data);
    const expected = {
      title: data.title,
      blocks: [publicBlock, { id: 'next', details: [[null, 0, { prompt: text }]] }],
      related: {},
    };
    expect(stripSpoilerFields(data)).toEqual(expected);
    expect(stripSpoilerFields(data.related.preview)).toEqual({});
    const capture = (view: unknown) => parseAsset({
      kind: 'capture', title: '课堂讲义',
      blocks: [{ id: 'slide', parentId: null, body: { kind: 'interaction', view } }],
    });
    const db = fakeDb([{ id: CAPTURE_ID, type: 'content.asset', rev: 1, data: capture(data) }]);
    const preview = await resolveBusPreview(db, CAPTURE_ID);
    expect(preview.hidden ? undefined : preview.payload).toEqual(capture(expected));
    expect(data).toEqual(original);
  });

  it('MAN-91 ignores a private promptBlockId in question previews and search results', async () => {
    const data = parseAsset({
      kind: 'question', title: '导数题', promptBlockId: 'solution',
      blocks: [
        { id: 'solution', parentId: null, body: { kind: 'text', text: '秘密答案' } },
        { id: 'prompt', parentId: 'solution', body: { kind: 'text', text: '秘密详解' } },
      ],
    });
    const db = fakeDb([{ id: Q_ID, type: 'content.asset', rev: 1, data }]);
    const preview = await resolveBusPreview(db, Q_ID);
    expect(preview.hidden ? undefined : preview.payload).toEqual({ kind: 'question', title: '导数题' });
    const { items } = await queryBusSurface(db, '导数', 1, { kinds: ['question'] });
    expect(items[0]?.subtitle).toBe('导数题');
  });

  it('MAN-91 only cites public question blocks, preserving whitespace and UTF-16 offsets', async () => {
    const quote = '  🧭\n  求导数  ';
    const data = parseAsset({
      kind: 'question', title: '导数题', promptBlockId: 'stem',
      blocks: [
        { id: 'stem', parentId: null, body: { kind: 'text', text: '题干' + quote + '。' } },
        { id: 'solution', parentId: 'stem', body: { kind: 'text', text: '秘密答案' } },
        { id: 'detail', parentId: 'solution', body: { kind: 'text', text: '秘密详解' } },
      ],
    });
    const db = fakeDb([{ id: Q_ID, type: 'content.asset', rev: 1, data }]);
    const { ref } = await issueBusCitation(db, { id: Q_ID, blockId: 'stem', quote });
    expect(await resolveBusPassage(db, ref)).toMatchObject({
      hidden: false, passage: { quote, start: 2, end: 2 + quote.length, prefix: '题干', suffix: '。' },
    });
    for (const hidden of ['秘密答案', '秘密详解']) {
      await expect(issueBusCitation(db, { id: Q_ID, quote: hidden }))
        .rejects.toMatchObject({ status: 422, responseCode: 'passage_unverified' });
    }
  });

  it('resolveBusPreview enforces spoiler-safe output and hides revoked facts', async () => {
    const db = fakeDb([
      { id: Q_ID, type: 'content.asset', rev: 2, data: { kind: 'question', title: '导数基础题', prompt: '求 x^2 导数', expected: '2x', gradingKey: 'k1', rubric: 'r1', solution: '2x', assessment_contract: {}, masterFirst30s: 'm1' } },
      { id: REV_ID, type: 'content.textbookPage', rev: 1, retracted: true, data: { title: '已撤回章节' } },
    ]);
    const preview = await resolveBusPreview(db, Q_ID);
    expect(preview.hidden).toBe(false);
    if (!preview.hidden) {
      expect(preview.spoilerProtected).toBe(true);
      for (const k of FORBIDDEN) expect(JSON.stringify(preview)).not.toContain(k);
    }
    expect(await resolveBusPreview(db, REV_ID)).toEqual({ hidden: true, reason: 'revoked' });
    expect(await resolveBusPreview(db, 'bad-id')).toEqual({ hidden: true, reason: 'not_found' });
  });

  it('queryBusSurface & rankBusItems prioritize exact and prefix matches', async () => {
    const db = fakeDb([
      { id: TB_ID, type: 'content.textbookPage', rev: 3, data: { title: '导数与微分', summary: '高数核心章节' } },
      { id: Q_ID, type: 'content.asset', rev: 1, data: { kind: 'concept', title: '链式法则与导数', summary: '复合函数求导' } },
    ]);
    const res = await queryBusSurface(db, '导数', 10);
    expect(res.items[0]?.title).toBe('导数与微分');
    expect(res.items.some(i => i.kind === 'concept')).toBe(true);
    const listenRes = await queryBusSurface(db, '只听', 10);
    expect(listenRes.items.find(i => i.id === 'action:listen-only')?.href).toBe('/today?mode=roam');
    const ranked = rankBusItems([
      { id: '1', kind: 'concept', title: '微积分导数', subtitle: '', href: '/a', score: 1 },
      { id: '2', kind: 'textbook', title: '导数', subtitle: '', href: '/b', score: 1 },
    ], '导数');
    expect(ranked[0]?.id).toBe('2');
  });

  it('MAN-91 finds capture assets under material while keeping textbook assets hidden', async () => {
    const capture = parseAsset({ kind: 'capture', title: '力学讲义', blocks: [] });
    const db = fakeDb([
      { id: CAPTURE_ID, type: 'content.asset', rev: 1, data: capture },
      { id: REV_ID, type: 'content.asset', rev: 1, data: capture, purpose: ['storage'] },
      { id: LIVE_BASIS_ID, type: 'activity.textMaterial', rev: 1, data: textMaterial({ title: '力学', text: '牛顿定律' }) },
      { id: TB_ID, type: 'content.asset', rev: 1, data: parseAsset({ kind: 'textbook', title: '力学旧书', blocks: [] }) },
      { id: VALID_TB_ID, type: 'content.textbookPage', rev: 1, data: parseTextbookPage({ title: '力学教材', blocks: [] }) },
    ]);
    const all = await queryBusSurface(db, '力学', 16, { includeActions: false });
    expect(all.items.map(item => item.id).sort()).toEqual([LIVE_BASIS_ID, VALID_TB_ID, CAPTURE_ID]);
    expect(await resolveBusPreview(db, CAPTURE_ID)).toMatchObject({ hidden: false, kind: 'material' });
    expect(await resolveBusPreview(db, REV_ID)).toEqual({ hidden: true, reason: 'revoked' });
    expect(await resolveBusPreview(db, TB_ID)).toEqual({ hidden: true, reason: 'not_found' });
    const textbooks = await queryBusSurface(db, '力学', 16, { kinds: ['textbook'] });
    expect(textbooks.items).toMatchObject([{ id: VALID_TB_ID, kind: 'textbook', recordKind: 'page' }]);
    const routes: Parameters<typeof createStudioRouteKit>[0] = [];
    createBusSurfaceRoutePack(db)(createStudioRouteKit(routes));
    const url = new URL('http://localhost/api/bus/query?q=力学&kinds=material');
    const end = vi.fn();
    const writeHead = vi.fn(() => ({ end }));
    const route = routes.find(r => r.method === 'GET' && r.match(url.pathname))!;
    await route.action({} as never, { writeHead } as never, [], url);
    expect(writeHead).toHaveBeenCalledWith(200, expect.objectContaining({ 'Cache-Control': 'no-store' }));
    expect(JSON.parse(end.mock.calls[0]![0]).items).toMatchObject([
      { id: LIVE_BASIS_ID, kind: 'material' }, { id: CAPTURE_ID, kind: 'material' },
    ]);
  });

  it('MAN-91 splits question and note entries from assets without exposing answers', async () => {
    const db = fakeDb([
      {
        id: Q_ID, type: 'content.asset', rev: 1,
        data: parseAsset({
          kind: 'question', title: '力学题', promptBlockId: 'stem',
          blocks: [{ id: 'stem', parentId: null, body: { kind: 'text', text: '计算重力' } }],
          assessment_contract: [{ answer: '秘密答案' }],
        }),
      },
      {
        id: ENTRY_ID, type: 'activity.workspaceEntry', rev: 1,
        data: workspaceEntry({ kind: 'question', title: '力学练习', body: '计算合力', answer: '秘密答案', basis: [] }),
      },
      {
        id: NOTE_ID, type: 'activity.workspaceEntry', rev: 1,
        data: workspaceEntry({ kind: 'page', title: '力学笔记', body: '合力', basis: [] }),
      },
      { id: CAPTURE_ID, type: 'content.asset', rev: 1, data: parseAsset({ kind: 'capture', title: '力学讲义', blocks: [] }) },
    ]);
    const questions = await queryBusSurface(db, '力学', 16, { kinds: ['question'] });
    expect(questions.items.map(item => item.id).sort()).toEqual([Q_ID, ENTRY_ID]);
    expect(questions.items.find(item => item.id === Q_ID)?.subtitle).toBe('计算重力');
    expect(JSON.stringify(questions)).not.toContain('秘密答案');
    const notes = await queryBusSurface(db, '力学', 16, { kinds: ['note'] });
    expect(notes.items).toMatchObject([{ id: NOTE_ID, kind: 'note', recordKind: 'page' }]);
    const mixed = await queryBusSurface(db, '力学', 16, { kinds: ['question', 'material'] });
    expect(mixed.items.map(item => item.id).sort()).toEqual([Q_ID, CAPTURE_ID, ENTRY_ID]);
  });

  it('MAN-91 filters variants before other assets exhaust the bus result limit', async () => {
    const capture = parseAsset({ kind: 'capture', title: '力学讲义', blocks: [] });
    const db = fakeDb([
      ...Array.from({ length: 48 }, (_, index) => ({
        id: String(index + 1).padStart(26, '0'), type: 'content.asset', rev: 1, data: capture,
      })),
      { id: Q_ID, type: 'content.asset', rev: 1, data: parseAsset({ kind: 'concept', title: '力学概念', blocks: [] }) },
    ]);
    for (const q of ['', '力学']) {
      const concepts = await queryBusSurface(db, q, 1, { kinds: ['concept'] });
      expect(concepts.items).toMatchObject([{ id: Q_ID, kind: 'concept' }]);
    }
  });

  it('filters archived textbooks, broken-basis phantom textbooks, and merged concepts from bus query & preview', async () => {
    const db = fakeDb([
      { id: LIVE_BASIS_ID, type: 'activity.textMaterial', rev: 1, data: { title: '力学原件' } },
      { id: REV_ID, type: 'activity.textMaterial', rev: 1, retracted: true, data: { title: '已撤回原件' } },
      {
        id: VALID_TB_ID,
        type: 'content.textbookPage',
        rev: 1,
        data: {
          title: '牛顿力学活教材',
          summary: '有效依据的教材',
          basis: [{ id: LIVE_BASIS_ID, rev: 1, epoch: '1', type: 'activity.textMaterial' }],
        },
      },
      {
        id: ARCH_TB_ID,
        type: 'content.textbookPage',
        rev: 2,
        data: { title: '牛顿力学归档旧章', summary: '已归档', archived: true },
      },
      {
        id: PHANTOM_TB_ID,
        type: 'content.textbookPage',
        rev: 1,
        data: {
          title: '牛顿力学幻影教材',
          summary: '依据已撤回',
          basis: [{ id: REV_ID, rev: 1, epoch: '1', type: 'activity.textMaterial' }],
        },
      },
      {
        id: MERGED_CONCEPT_ID,
        type: 'content.asset',
        rev: 1,
        data: { kind: 'concept', title: '牛顿力学旧概念', merged_into: Q_ID },
      },
    ]);

    const res = await queryBusSurface(db, '牛顿力学', 16);
    expect(res.items.map(i => i.id)).toEqual([VALID_TB_ID]);
    expect(await resolveBusPreview(db, ARCH_TB_ID)).toEqual({ hidden: true, reason: 'not_found' });
    expect(await resolveBusPreview(db, PHANTOM_TB_ID)).toEqual({ hidden: true, reason: 'not_found' });
    expect((await resolveBusPreview(db, VALID_TB_ID)).hidden).toBe(false);
  });
});
