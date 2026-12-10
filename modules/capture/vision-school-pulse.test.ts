import { describe, expect, it } from 'vitest';
import { factId } from '@mangekyo/kernel';
import { completeVisionExtraction, intakeDocument } from './views/intake-document.ts';
import {
  buildVisionPaperOcrPrompt,
  inferSchoolPulseMetadataFromText,
  parseStructuredPaperOcr,
  renderStructuredPaperMarkdown,
  structuredPaperToDrafts,
  validateStructuredPaperDrafts,
} from './views/vision-paper-ocr.ts';

describe('MAN-59: Photo-as-SchoolPulse OCR & paper page route extraction', () => {
  it('parses blackboard Vision JSON and preserves schoolScene/chapter metadata through drafts & intakeDocument', () => {
    const raw = {
      version: 'vision-paper-ocr-v1',
      paperTitle: '今日黑板板书',
      subject: '数学',
      pageNote: null,
      schoolScene: 'blackboard',
      chapterId: '数列',
      chapterTitle: '第2章 数列',
      questions: [],
      freeformText: '等差数列通项公式 $a_n = a_1 + (n-1)d$，前 n 项和 $S_n = \\frac{n(a_1+a_n)}{2}$。',
      warnings: [],
    };
    const ocr = parseStructuredPaperOcr(raw);
    expect(ocr.schoolScene).toBe('blackboard');
    expect(ocr.chapterId).toBe('数列');
    expect(ocr.chapterTitle).toBe('第2章 数列');
    expect(renderStructuredPaperMarkdown(ocr)).toContain('章节：第2章 数列');

    const drafts = validateStructuredPaperDrafts(structuredPaperToDrafts(ocr));
    expect(drafts.schoolScene).toBe('blackboard');
    expect(drafts.chapterId).toBe('数列');
    expect(drafts.chapterTitle).toBe('第2章 数列');

    const doc = intakeDocument({
      materialId: factId('01KFS4AAA00000000000000009'),
      title: '今日黑板板书',
      requestedExtraction: 'vision_llm',
      original: { name: 'board.jpg', mediaType: 'image/jpeg', size: 1024, sha256: 'b'.repeat(64) },
      extraction: completeVisionExtraction(ocr, 1),
    });
    expect(doc.extraction.drafts?.schoolScene).toBe('blackboard');
    expect(doc.extraction.drafts?.chapterId).toBe('数列');
  });

  it('parses homework_sheet Vision JSON and offline text fallback for P32 第 2、4、7 题 & ranges', () => {
    const inferred = inferSchoolPulseMetadataFromText(
      '数学作业单 · 数列',
      '今日作业：练习册 P32 第 2、4、7 题（必做）；P35 第 1-3 题（选做），预计 20 分钟完成。',
    );
    expect(inferred.schoolScene).toBe('homework_sheet');
    expect(inferred.chapterId).toBe('数列');
    expect(inferred.paperPageRoute).toEqual([
      { pageNumber: 32, items: ['2', '4', '7'], note: '必做' },
      { pageNumber: 35, items: ['1', '2', '3'], note: '选做' },
    ]);

    const fromJson = parseStructuredPaperOcr({
      version: 'vision-paper-ocr-v1',
      paperTitle: '数列晚自习作业单',
      subject: '数学',
      schoolScene: 'homework_sheet',
      chapterTitle: '第2章 数列',
      paperPageRoute: [{ pageNumber: 32, items: ['2', '4', '7'], note: '必做' }],
      questions: [],
      freeformText: null,
      warnings: [],
    });
    expect(fromJson.schoolScene).toBe('homework_sheet');
    expect(fromJson.chapterId).toBe('数列');
    expect(fromJson.paperPageRoute).toEqual([{ pageNumber: 32, items: ['2', '4', '7'], note: '必做' }]);
    expect(renderStructuredPaperMarkdown(fromJson)).toContain('P32：第 2、4、7 题（必做）');
    expect(validateStructuredPaperDrafts(structuredPaperToDrafts(fromJson)).paperPageRoute).toEqual(fromJson.paperPageRoute);
  });

  it('extracts syllabus_toc chapterSequence from both Vision JSON and textbook TOC text', () => {
    const inferred = inferSchoolPulseMetadataFromText(
      '高二数学教材目录',
      '目录\n第1章 函数基础 ...... 1\n第2章 数列 ...... 24\n第3章 导数及其应用 ...... 58',
    );
    expect(inferred.schoolScene).toBe('syllabus_toc');
    expect(inferred.chapterSequence).toEqual([
      { id: '函数基础', title: '第1章 函数基础' },
      { id: '数列', title: '第2章 数列' },
      { id: '导数及其应用', title: '第3章 导数及其应用' },
    ]);

    const fromJson = parseStructuredPaperOcr({
      version: 'vision-paper-ocr-v1',
      paperTitle: '教学进度目录',
      schoolScene: 'syllabus_toc',
      chapterSequence: [
        { id: 'func', title: '第1章 函数基础' },
        { id: 'seq', title: '第2章 数列' },
      ],
      questions: [],
      freeformText: null,
      warnings: [],
    });
    expect(fromJson.schoolScene).toBe('syllabus_toc');
    expect(fromJson.chapterSequence).toEqual([
      { id: 'func', title: '第1章 函数基础' },
      { id: 'seq', title: '第2章 数列' },
    ]);
    expect(validateStructuredPaperDrafts(structuredPaperToDrafts(fromJson)).chapterSequence).toHaveLength(2);
  });

  it('does not hallucinate school scene or page routes on plain unrelated notes and keeps OCR prompt guardrails', () => {
    expect(inferSchoolPulseMetadataFromText('随手记', '今天状态不错，记得早睡。')).toEqual({});
    const { systemPrompt, userPrompt } = buildVisionPaperOcrPrompt({ titleHint: '作业单' });
    const full = `${systemPrompt}\n${userPrompt}`;
    expect(full).toContain('严禁解题、推导计算或判断学生选项对错');
    expect(full).toContain('schoolScene');
    expect(full).toContain('chapterSequence');
    expect(full).toContain('paperPageRoute');
  });
});
