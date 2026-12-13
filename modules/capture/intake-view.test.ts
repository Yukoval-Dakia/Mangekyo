import { expect, it } from 'vitest';
import { failedVisionExtraction, intakeDocument, retainedWithoutExtraction } from './views/intake-document.ts';
import { projectIntakeMetadata } from './views/intake-view.ts';

const photo = {
  materialId: 'A'.repeat(26), title: '物理草图',
  original: { name: 'sketch.png', mediaType: 'image/png', size: 100, sha256: 'a'.repeat(64) },
};
const material = { title: photo.title, text: '' };

it('projects a saved original as ready without text, retry or research access', () => {
  const document = intakeDocument({ ...photo, purposePreset: 'save_only', extraction: retainedWithoutExtraction });
  const metadata = projectIntakeMetadata(document, material, 1, ['storage']);
  expect(metadata).toMatchObject({
    intakeStatus: 'ready', fullText: null, extraction: retainedWithoutExtraction,
    canRetryVision: false, retryableVisionPages: [],
  });
  expect(metadata.backgroundResearch).toBeUndefined();
});

it.each(['vision', 'vision_llm'] as const)('keeps a real %s failure retryable', method => {
  const document = intakeDocument({
    ...photo, purposePreset: 'learning',
    requestedExtraction: method === 'vision_llm' ? method : undefined,
    extraction: { ...failedVisionExtraction('无法读取图片'), method },
  });
  expect(projectIntakeMetadata(document, material, 1, ['storage', 'teaching'])).toMatchObject({
    intakeStatus: 'failed', fullText: null, canRetryVision: true, retryableVisionPages: [1],
  });
});
