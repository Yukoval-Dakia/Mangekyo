import { expect, it, vi } from 'vitest';
import { commandId, factId, learnerId } from '@mangekyo/kernel';
import { archivedIntake, completeVisionExtraction, intakeDocument } from './views/intake-document.ts';
import { voiceTranscriptionRequest, voiceTranscriptionResult } from './views/extraction.ts';
import { buildWorkbookDraftFromIntakeSelection, projectIntakeQuestionCards } from './views/intake-question-cards.ts';
import { buildVisionPaperOcrPrompt, parseStructuredPaperOcr, renderStructuredPaperMarkdown } from './views/vision-paper-ocr.ts';
import { consumePublicLink, openPublicLink, publicLinkEffect, publicLinkVersion, type PublicLinkReadRequest } from './views/public-link.ts';

it('keeps the original private intake record readable after projecting its content blocks', () => {
  const id = factId('01KFS4AAA00000000000000001');
  const original = { blobRef: 'intake:fixture', name: 'note.txt', size: 200, sha256: 'a'.repeat(64) };
  const legacy = {
    materialId: id, title: '旧档', original: { ...original, mediaType: 'text/plain' },
    extraction: { status: 'corrected', method: 'learner', text: '文字', error: null, warnings: [],
      pages: null, truncated: false, characterCount: 2 },
  };
  expect(intakeDocument(archivedIntake(legacy))).toEqual(intakeDocument(legacy));
  expect(archivedIntake(legacy).envelope.unit.blocks[0]?.body).toMatchObject({ sticky: true, text: '文字' });
});

it('keeps vision paper OCR prompts constrained to faithful transcription', () => {
  const { systemPrompt, userPrompt } = buildVisionPaperOcrPrompt();
  expect(`${systemPrompt}\n${userPrompt}`).toContain('严禁解题、推导计算或判断学生选项对错');
  expect(`${systemPrompt}\n${userPrompt}`).toContain('保留题干开头的真题来源标注');
  expect(`${systemPrompt}\n${userPrompt}`).toContain('忽略OMR答题卡填涂泡与条码噪点');
});

it('binds editable voice transcription to the requested recording', () => {
  const voice = voiceTranscriptionRequest('ephemeral-audio');
  const receipt = { request: voice, state: 'done' as const, result: { version: voice.stepKey, transcript: '待我确认' } };
  expect(voiceTranscriptionResult(voiceTranscriptionRequest('other-recording'), [receipt]).kind).toBe('unknown');
  expect(voiceTranscriptionResult(voice, [receipt])).toEqual({
    kind: 'value', value: '待我确认',
  });
});

it('requires a current explicit grant before dispatching or reopening a link', async () => {
  const id = '01KFS4AAA00000000000000001';
  const basis = { learner: learnerId(id), requestId: commandId(id), target: { id: factId(id), rev: 1 },
    accessEpoch: '0', purpose: 'learning', recipient: 'public-reader', intent: 'read-link' } as PublicLinkReadRequest;
  const resolve = async () => null;
  const readPublicText = vi.fn();
  const read = { fact: vi.fn(), range: vi.fn(), slot: vi.fn() };
  expect(await consumePublicLink({ label: publicLinkEffect, stepKey: publicLinkVersion, input: basis }, resolve,
    { recipient: basis.recipient, readPublicText })).toEqual({ status: 'unauthorized' });
  await expect(openPublicLink(read, basis, resolve)).rejects.toThrow('当前授权');
  expect(readPublicText).not.toHaveBeenCalled();
  expect(read.slot).not.toHaveBeenCalled();
});

it('runs layered capture, paper return, external source, textbook and graph workflows through the command handler', { timeout: 45_000 }, async () => {
  await import(new URL('./samples/capture-acceptance.test.mjs', import.meta.url).href);
});

it('round-trips shared passages and part annotations, then expands selected cards with witnessed context', () => {
  const part = { partId: 'a', label: '(1)', prompt: '求速度', redInk: { verdict: 'wrong', marks: [], correction: '2', score: '0' } };
  const sharedMaterial = { id: 'passage', text: '列车沿直线行驶' };
  const question = { number: '1', questionType: 'calculation', stem: '已知初速', sharedMaterial, parts: [part] };
  const raw = { version: 'vision-paper-ocr-v1', questions: [question, { ...question, number: '2', parts: undefined }] };
  const ocr = parseStructuredPaperOcr(raw);
  expect(renderStructuredPaperMarkdown(ocr).match(/列车沿直线行驶/g)).toHaveLength(1);
  expect(() => parseStructuredPaperOcr({ ...raw, questions: [{ ...question, parts: [part, part] }] })).toThrow('小题标识不能重复');
  const materialId = factId('01KFS4AAA00000000000000001');
  const intake = { materialId, title: '卷', requestedExtraction: 'vision_llm', extraction: completeVisionExtraction(ocr),
    original: { name: '卷.png', mediaType: 'image/png', size: 4, sha256: 'a'.repeat(64) } };
  const cards = projectIntakeQuestionCards(intake);
  expect(cards[0]).toMatchObject({ sharedMaterial, parts: [part], defaultSelected: true });
  const draft = buildWorkbookDraftFromIntakeSelection(intake, { items: [cards[0]!.draftId] }, { rev: 2, accessEpoch: '0' });
  expect(draft.questions).toMatchObject([{ prompt: '(1) 求速度', sharedMaterials: [{
    source: { id: materialId, rev: 2 }, pieces: [{ text: '列车沿直线行驶\n\n已知初速' }],
  }] }]);
  const longStem = '长题干'.repeat(1_500);
  const long = buildWorkbookDraftFromIntakeSelection(intake,
    { items: [{ draftId: cards[0]!.draftId, stem: longStem }] }, { rev: 2, accessEpoch: '0' });
  expect(long.questions[0]?.sharedMaterials?.[0]).toMatchObject({ pieces: [{ text: `列车沿直线行驶\n\n${longStem}` }] });
});
