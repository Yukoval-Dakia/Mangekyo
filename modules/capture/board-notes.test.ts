import { describe, expect, it } from 'vitest';
import { bindBlindDropDiagramCrops, parseBlindDropOcr } from './views/blind-drop.ts';
import { completeMultiPageVisionExtraction, completeVisionExtraction, intakeDocument } from './views/intake-document.ts';
import { cardsFromDocument } from './views/intake-question-cards.ts';
import { projectIntakeMetadata } from './views/intake-view.ts';
import { boardText, localBoardArtifact, parseStructuredPaperOcr, renderStructuredPaperMarkdown } from './views/vision-paper-ocr.ts';

const original = { name: '课堂.jpg', mediaType: 'image/jpeg', sha256: 'b'.repeat(64), size: 1024 };
const doc = (extraction: unknown) => intakeDocument({
  title: '课堂', materialId: '01KFS4AAA00000000000000009', requestedExtraction: 'vision_llm', purposePreset: 'learning', original, extraction,
});
const spatialAnchors = [{ summary: '等差数列首项与公差', bbox: [100, 200, 300, 500], emphasis: '星号' }];

describe('MAN-346 · 板书不展示模型的字段解释', () => {
  const note = '本页为课堂板书（含投影/板书框），无题号与作答痕迹';
  const leaked = note + '，故 questions、items 为空';
  const formula = '安培力 F = BIL，动量 p = mv';
  const raw = {
    artifactKind: 'board_or_notes', freeformText: leaked, pageNote: 'artifactKind 为 board_or_notes',
    warnings: [leaked, '未生成 spatialAnchors 数组', '数组为空', '右上角反光。redInk、studentAnswer 均为 null。'],
  };
  it('保留友好说明与公式，过滤空锚点，单页和合并结果都不泄露字段', () => {
    const parsed = parseStructuredPaperOcr({
      ...raw, spatialAnchors: [
        { ...spatialAnchors[0], summary: formula + '；bbox 已标注', emphasis: 'drafts 为空' },
        { ...spatialAnchors[0], summary: 'freeformText 和 pageNote 留空' },
      ],
    });
    expect(parsed.warnings).toEqual([note, '右上角反光。']);
    expect(parsed.spatialAnchors).toEqual([{ id: 'board-1-0', page: 1, bbox: spatialAnchors[0]!.bbox, summary: formula }]);
    expect(parsed.freeformText).toBe(formula);
    const saved = doc(completeVisionExtraction(parsed, 1)).extraction;
    const merged = completeMultiPageVisionExtraction([1, 2].map(page => ({ page, kind: 'vision_llm', ocr: parsed })));
    for (const extraction of [saved, merged]) {
      expect(extraction.text).toContain(formula);
      expect(extraction.text).toContain(note);
      expect([extraction.text, ...extraction.warnings].join('')).not.toMatch(/questions|items|spatialAnchors|redInk|bbox|数组为空/);
    }
  });

  it('整页兜底摘要与直接渲染都清洗，保留正常英文和公式', () => {
    const parsed = parseStructuredPaperOcr(raw);
    expect(parsed.freeformText).toBe(note);
    expect(parsed.spatialAnchors?.[0]?.summary).toBe(note);
    const english = 'Answer the questions about these items. Electric field E = F/q';
    const legacy = {
      ...parsed, warnings: raw.warnings, pageNote: raw.pageNote, freeformText: english + '\n' + leaked,
      spatialAnchors: parsed.spatialAnchors!.map(anchor => ({ ...anchor, summary: leaked })),
    };
    const markdown = renderStructuredPaperMarkdown(legacy);
    expect(markdown).toContain(english);
    expect(markdown).toContain(note);
    expect(markdown.replace(english, '')).not.toMatch(/questions|items|spatialAnchors|artifactKind|数组为空/);
    const merged = completeMultiPageVisionExtraction([1, 2].map(page => ({ page, kind: 'vision_llm', ocr: legacy })));
    expect(merged.warnings).toContain('第 2 页：' + note);
    expect(merged.spatialAnchors?.map(anchor => anchor.summary)).toEqual([note, note]);
    expect(merged.pageExtractions?.[0]?.warnings).toEqual(parsed.warnings);
  });

  it('历史板书的详情只清洗展示副本，不改写原文或学习者更正', () => {
    const text = '# 课堂笔记\n\n' + formula + '（bbox 已标注）\n\n---\n\n> ' + leaked;
    const extraction = {
      ...completeVisionExtraction(parseStructuredPaperOcr(raw), 1), text, characterCount: text.length, warnings: [leaked],
      spatialAnchors: [{ ...spatialAnchors[0], id: 'board-1-0', page: 1, summary: leaked }],
    };
    const saved = doc(extraction);
    const material = { title: saved.title, text };
    const view = projectIntakeMetadata(saved, material, 1, ['storage']);
    expect(view.fullText).toContain(formula);
    expect(view.fullText).toContain(note);
    expect(view.characterCount).toBe(view.fullText?.length);
    expect(JSON.stringify(view)).not.toMatch(/questions、items|bbox 已标注/);
    expect(saved.extraction.text).toBe(text);
    const corrected = doc({ ...extraction, method: 'learner', status: 'corrected' });
    expect(projectIntakeMetadata(corrected, material, 2, ['storage']).fullText).toBe(text);
  });

  it('保留编程板书中的条件句与方法调用，不误删正常教学正文', () => {
    expect(boardText('当数组为空时，循环不会执行')).toBe('当数组为空时，循环不会执行');
    expect(boardText('字典 items() 返回所有键值对')).toBe('字典 items() 返回所有键值对');
    expect(boardText('for item in items: 输出列表长度')).toBe('for item in items: 输出列表长度');
  });
});

describe('MAN-109 · 板书与答卷分流', () => {
  it('忽略误切的答卷和红笔扣分，按 EXIF 方向绑定真实页码', () => {
    const raw = parseBlindDropOcr({
      artifactKind: 'board_or_notes', spatialAnchors, freeformText: '不要转写的整页字符',
      questions: [{ number: '1', redInk: { verdict: 'wrong', score: '0' } }],
    });
    const parsed = bindBlindDropDiagramCrops(raw, { page: 1, sha256: original.sha256 }, 6);
    const saved = doc(completeVisionExtraction(parsed, 1));
    expect(saved.extraction).toMatchObject({
      artifactKind: 'board_or_notes', drafts: { questions: [] },
      spatialAnchors: [{ id: 'board-1-0', page: 1, bbox: [200, 700, 500, 900], emphasis: '星号' }],
    });
    expect(saved.extraction.text).not.toContain('不要转写');
    expect(cardsFromDocument(saved)).toEqual([]);
    expect(saved.original).toEqual(original);
    expect(() => doc({ ...saved.extraction, spatialAnchors: [{ ...spatialAnchors[0], id: 'a', page: 2 }] })).toThrow();
  });

  it('兼容旧版 blackboard，保留无模型板演的整页锚点和页码', () => {
    const first = parseStructuredPaperOcr({ schoolScene: 'blackboard', freeformText: '数列', questions: [{ stem: '错切' }] });
    const merged = completeMultiPageVisionExtraction([
      { page: 1, kind: 'vision_llm', ocr: first },
      { page: 2, kind: 'vision_llm', ocr: first },
      { page: 3, kind: 'vision_fallback', fallbackReason: '离线', local: {
        text: '★ 首项是 a\n∴ 公差为 d', status: 'ok', warnings: [], error: null, truncated: false, pages: 1,
      } },
    ]);
    expect(merged.artifactKind).toBe('board_or_notes');
    expect(merged.spatialAnchors?.map(a => a.page)).toEqual([1, 2, 3]);
    expect(merged.spatialAnchors?.map(a => a.id)).toEqual(['board-1-0', 'board-2-0', 'board-3-0']);
    expect(merged.drafts?.questions).toEqual([]);
    expect(localBoardArtifact('课堂笔记', '三角函数')).toMatchObject({
      artifactKind: 'board_or_notes', spatialAnchors: [{ bbox: [0, 0, 1000, 1000] }],
    });
  });

  it('多页合并与续拍保留每页 chapterTitle 与 chapterId 供章节匹配', () => {
    const p1 = parseStructuredPaperOcr({
      artifactKind: 'board_or_notes', chapterTitle: '等差数列',
      spatialAnchors: [{ summary: 'a_n = a_1 + (n-1)d', bbox: [100, 100, 400, 300] }],
    });
    const p2 = parseStructuredPaperOcr({
      artifactKind: 'board_or_notes',
      spatialAnchors: [{ summary: 'S_n 推导', bbox: [100, 400, 400, 600] }],
    });
    const merged = completeMultiPageVisionExtraction([
      { page: 1, kind: 'vision_llm', ocr: p1 },
      { page: 2, kind: 'vision_llm', ocr: p2 },
    ]);
    expect(merged.drafts?.chapterTitle).toBe('等差数列');
    expect(merged.drafts?.chapterId).toBe(p1.chapterId);
    expect(merged.pageExtractions?.[0]).toMatchObject({ chapterTitle: '等差数列', chapterId: p1.chapterId });
  });

  it('保留带题号答卷并拒绝向板书写入题卡', () => {
    expect(localBoardArtifact('课堂笔记', '1. 求 x\n∴ x=3')).toEqual({});
    const exam = completeVisionExtraction(parseStructuredPaperOcr({
      questions: [{ number: '7', questionType: 'calculation', stem: '求 x', redInk: { verdict: 'wrong' } }],
    }), 1);
    expect(exam.artifactKind).toBe('exam_sheet');
    expect(cardsFromDocument(doc(exam))).toMatchObject([{ number: '7', isRedPenError: true }]);
    expect(() => doc({ ...exam, artifactKind: 'board_or_notes', spatialAnchors })).toThrow('课堂板书不能附带答卷');
  });
});
