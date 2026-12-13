import { expect, it, vi } from 'vitest';
import { commandId, factId, learnerId, type FactSnapshot, type Tick } from '@mangekyo/kernel';
import publicLink from './derivers/public-link.ts';
import publicLinkSlot from './slots/public-link.ts';
import { adaptPublicLinkSource } from './views/extraction-pipeline.ts';
import { captureSourceType } from './views/source.ts';
import { archivedIntake, completeVisionExtraction, intakeDocument } from './views/intake-document.ts';
import { voiceTranscriptionRequest, voiceTranscriptionResult } from './views/extraction.ts';
import { buildWorkbookDraftFromIntakeSelection, projectIntakeQuestionCards } from './views/intake-question-cards.ts';
import { buildVisionPaperOcrPrompt, parseStructuredPaperOcr, renderStructuredPaperMarkdown } from './views/vision-paper-ocr.ts';
import { openPublicLink, openPublicLinkTarget, verifyPublicLinkResult, type PublicLinkReadRequest } from './views/public-link.ts';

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
  const url = 'https://example.edu/calc#lesson';
  const fact: FactSnapshot = {
    ref: { learner: basis.learner, ...basis.target }, type: captureSourceType, accessEpoch: '0' as Tick, purpose: [basis.purpose],
    value: adaptPublicLinkSource({ title: '讲义', url, confirmed: true, recordedAt: '2026-12-01T09:00:00.000Z' }),
  };
  const read = { fact: vi.fn().mockResolvedValue(fact), range: vi.fn(), slot: vi.fn() };
  const granted = async () => fact;
  const revoked = async () => null;
  const ctx = { learner: basis.learner, snapshotTick: '0' as Tick, read };
  expect(publicLink.slot).toBe(publicLinkSlot.type);
  expect(publicLinkSlot.key(basis)).toBe(basis.requestId);
  const plan = await publicLink.gather(ctx, basis);
  if (plan.kind !== 'input' || !plan.effects[0]) throw new Error('missing public link plan');
  const request = plan.effects[0];
  expect(request).toEqual({ stepKey: 'public-link-v1', label: 'capture.readPublicLink', input: basis });
  expect(await openPublicLinkTarget(request, revoked, basis.recipient)).toEqual({ status: 'unauthorized' });
  expect(await openPublicLinkTarget(request, granted, 'other')).toEqual({ status: 'unauthorized' });
  expect(await openPublicLinkTarget(request, granted)).toEqual({ status: 'unavailable' });
  const target = await openPublicLinkTarget(request, granted, basis.recipient);
  if (target.status !== 'authorized') throw new Error('expected authorized public link');
  expect(target.href).toBe('https://example.edu/calc');
  const result = { status: 'readable', text: '内容' };
  expect(await verifyPublicLinkResult(target, granted, result)).toEqual(result);
  expect(await verifyPublicLinkResult(target, revoked, result)).toEqual({ status: 'unauthorized' });
  const receipt = { request, state: 'done' as const, result };
  const outcome = await publicLink.derive({ ...plan.data, receipts: [receipt] });
  expect(outcome).toEqual({ kind: 'value', value: { basis, result } });
  const stale = { ...receipt, request: { ...request, input: { ...basis, accessEpoch: '1' } } };
  expect(await publicLink.derive({ ...plan.data, receipts: [stale] })).toMatchObject({ kind: 'unknown' });
  await expect(openPublicLink(read, basis, revoked)).rejects.toThrow('当前授权');
  expect(read.slot).not.toHaveBeenCalled();
  read.slot.mockResolvedValue({ outcome });
  expect(await openPublicLink(read, basis, granted)).toEqual({ kind: 'value', source: fact.ref, url, result });
  await expect(publicLink.gather(ctx, { ...basis, accessEpoch: '1' })).rejects.toThrow('读取用途');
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
