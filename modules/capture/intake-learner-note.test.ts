import { expect, it } from 'vitest';
import { factId } from '@mangekyo/kernel';
import { matchesCaptureReplay, matchesMultiPageCaptureReplay, parseMultipartIntakeForm, prepareIntakeCapture, prepareIntakeMultiPageCapture } from './intake-operations.ts';
import { archivedIntake, intakeDocument, learnerNoteText, retainedWithoutExtraction } from './views/intake-document.ts';

const sha = 'a'.repeat(64);
const photo = (name: string, size: number) => ({ name, mediaType: 'image/png' as const, size, sha256: sha });
const baseDoc = { materialId: factId('A'.repeat(26)), title: '卷', original: photo('p1.png', 10), extraction: retainedWithoutExtraction };
const deps = {
  isBuffer: (v: unknown): boolean => v instanceof Uint8Array, parseWatermark: () => '0',
  materialIdFor: () => factId('A'.repeat(26)), identify: () => ({ kind: 'photo', mediaType: 'image/png' }), sha256: () => sha,
};

it('keeps the learner verbatim note as an explicit field, never mashed into the title', () => {
  for (const [input, expected] of [
    ['红笔是老师的，明早只看第 7 题', '红笔是老师的，明早只看第 7 题'],
    ['  带空白的原话  ', '  带空白的原话  '],
  ] as const) expect(learnerNoteText(input)).toBe(expected);
  for (const bad of ['', '   ', 42, null]) expect(() => learnerNoteText(bad)).toThrow();
  expect(() => learnerNoteText('长'.repeat(241))).toThrow(/超过 240/);
  const doc = intakeDocument({ ...baseDoc, learnerNote: '明早只看第 7 题' });
  expect([doc.learnerNote, doc.title, intakeDocument(baseDoc).learnerNote]).toEqual(['明早只看第 7 题', '卷', undefined]);  expect(() => intakeDocument({ ...baseDoc, learnerNote: 7 })).toThrow();
});

it('parses learnerNote through single and multi-page prepare without altering neutral titles', () => {
  const single = prepareIntakeCapture({ requestId: 'request-r1', learnerNote: '原话', bytes: new Uint8Array(4), filename: '第三章 哪题错了?|*.png' }, deps);
  expect([single.learnerNote, single.original.name]).toEqual(['原话', '第三章 哪题错了?|*.png']);
  expect(archivedIntake({ ...baseDoc, original: single.original }).envelope.originals[0]?.name).toBe(single.original.name);
  const pages = [1, 2].map(i => ({ bytes: new Uint8Array(4), filename: `p${i}?.png` }));
  const multi = prepareIntakeMultiPageCapture({ requestId: 'request-r2', learnerNote: '原话', pages }, deps);
  expect([multi.learnerNote, multi.title]).toEqual(['原话', 'p1?（共 2 页）']);
  expect(prepareIntakeMultiPageCapture({ requestId: 'request-r3', pages }, deps).learnerNote).toBeUndefined();
  expect(() => prepareIntakeCapture({ requestId: 'request-r4', learnerNote: '', bytes: new Uint8Array(4) }, deps)).toThrow();
});

it('treats a changed note as a different batch and an identical note as a replay', () => {
  const prior = {
    id: 'A'.repeat(26), title: '卷', learnerNote: '原话', text: '', characterCount: 0, truncated: false, fullText: null,
    extraction: retainedWithoutExtraction, intakeStatus: 'failed' as const, original: photo('p1.png', 10), pageCount: 1,
    retryableVisionPages: [], corrected: false, canRetryVision: false, revision: 1,
  };
  const original = { ...photo('p1.png', 10), size: 10 };
  expect([matchesCaptureReplay(prior, original, '卷', 'image/png', 'local', '原话'),
    matchesCaptureReplay(prior, original, '卷', 'image/png', 'local', '改了'),
    matchesCaptureReplay(prior, original, '卷', 'image/png', 'local')]).toEqual([true, false, false]);
  const paged = [{ ...original, page: 1 }, { ...original, page: 2 }];
  const priorPages = { ...prior, originals: paged };
  const { learnerNote: _omit, ...notelessPrior } = priorPages;
  expect([matchesMultiPageCaptureReplay(priorPages, paged, '卷', 'local', '原话'),
    matchesMultiPageCaptureReplay(priorPages, paged, '卷', 'local'),
    matchesMultiPageCaptureReplay(notelessPrior, paged, '卷', 'local')]).toEqual([true, false, true]);
});

it('reads the learnerNote multipart field exactly once and rejects duplicates', () => {
  const file = new File([new Uint8Array(4)], 'p1.png', { type: 'image/png' });
  const formWith = (note?: string) => {
    const form = new FormData();
    form.set('requestId', 'r1');
    form.set('deletionWatermark', '0');
    if (note !== undefined) form.set('learnerNote', note);
    form.set('file', file);
    return form;
  };  expect(parseMultipartIntakeForm(formWith('原话'), false, () => '0').fields.learnerNote).toBe('原话');
  expect(parseMultipartIntakeForm(formWith(), false, () => '0').fields.learnerNote).toBeUndefined();
  const dup = formWith();
  dup.append('learnerNote', '一');
  dup.append('learnerNote', '二');
  expect(() => parseMultipartIntakeForm(dup, false, () => '0')).toThrow('learnerNote');
});
