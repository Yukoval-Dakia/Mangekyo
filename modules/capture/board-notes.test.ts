import { describe, expect, it } from 'vitest';
import { completeMultiPageVisionExtraction, completeVisionExtraction, intakeDocument } from './views/intake-document.ts';
import { projectIntakeMetadata } from './views/intake-view.ts';
import {
  buildCaptureLearnabilityReceipt, classifyCaptureFragment,
} from './views/capture-receipt.ts';
import {
  boardText, inferSchoolPulseMetadataFromText, localBoardArtifact, parseStructuredPaperOcr,
  renderStructuredPaperMarkdown, structuredPaperToDrafts, validateStructuredPaperDrafts,
} from './views/vision-paper-ocr.ts';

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

  it('模型输出的手改空值、空串与噪点在首次解析时归一或过滤，不拖垮整页', () => {
    const question = {
      number: '1', questionType: 'short_answer', stem: '求 x',
      options: [], parts: [{ partId: 'p1', label: '(1)', prompt: '求 x' }],
      studentAnswer: { status: 'absent', text: null },
      redInk: { verdict: 'none', marks: [], correction: null, score: null },
      unclearSegments: [],
    };
    const parse = (corrections: unknown) => parseStructuredPaperOcr({
      version: 'vision-paper-ocr-v1', questions: [{ ...question, corrections }],
    }).questions[0]?.corrections;
    expect(parse(null)).toBeUndefined();
    expect(parse([])).toEqual([]);
    expect(parse([
      { before: 'x=1', after: 'x=2', partId: null },
      { before: '', after: 'x=3', partId: '' },
      { before: '', after: null },
      { before: 'a', after: 'b', partId: 'missing' },
      { before: 'y=1', after: 'y=2', partId: 'p1' },
    ])).toEqual([
      { before: 'x=1', after: 'x=2' },
      { before: null, after: 'x=3' },
      { before: 'y=1', after: 'y=2', partId: 'p1' },
    ]);
  });

  it('已存切题草案继续严格拒绝无效手改记录', () => {
    const base = parseStructuredPaperOcr({
      version: 'vision-paper-ocr-v1', questions: [{
        number: '1', questionType: 'short_answer', stem: '求 x', options: [],
        parts: [{ partId: 'p1', label: '(1)', prompt: '求 x' }],
        studentAnswer: { status: 'absent', text: null },
        redInk: { verdict: 'none', marks: [], correction: null, score: null },
        unclearSegments: [],
      }],
    });
    const valid = structuredPaperToDrafts(base);
    for (const corrections of [
      null, [{ before: 'a', after: 'b', partId: null }], [{ before: '', after: 'b' }], [{ before: null, after: null }],
    ]) {
      expect(() => validateStructuredPaperDrafts({
        ...valid, questions: [{ ...valid.questions[0], corrections }],
      })).toThrow();
    }
  });

  it.each([
    ['错题卷.txt', '我不懂为什么，见目录', 'text/plain', 'general_material'],
    ['报错日志.txt', 'Traceback Error 堆栈', 'text/plain', 'general_material'],
    ['link.url', 'https://example.org/a', 'text/uri-list', 'public_longform'],
  ] as const)('MAN-622 · 交入回执与校内场景不从文件名或散文推断 (%s)', (name, text, mediaType, expected) => {
    const ext = {
      status: 'ok' as const, method: 'utf8' as const, text,
      error: null, warnings: [], pages: 1, truncated: false, characterCount: text.length,
    };
    const orig = { ...original, name, mediaType: 'text/plain' as const };
    const base = { title: name, learnerNote: '我不懂', original: orig, extraction: ext };
    expect(classifyCaptureFragment({ text, learnerNote: '我不懂', title: name, mediaType })).toBe(expected);
    const rec = (learningUse: boolean, purposePreset: 'save_only' | 'learning') =>
      buildCaptureLearnabilityReceipt({ learningUse, document: { ...base, purposePreset } });
    expect([rec(false, 'save_only').state, rec(false, 'save_only').fragmentKind, rec(true, 'learning').fragmentKind])
      .toEqual(['saved_only', null, expected]);
    expect(localBoardArtifact('高一数学黑板板书', '★重要推导 A⇒B')).toEqual({});
    expect(inferSchoolPulseMetadataFromText('目录与黑板作业单', '见目录，P32: 第2-4题'))
      .toEqual({ paperPageRoute: [{ pageNumber: 32, items: ['2', '3', '4'] }] });
  });
});
