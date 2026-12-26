import { expect, it } from 'vitest';
import { factId, stableId } from '@mangekyo/kernel';
import { parseIntakeErasureRequest, parseIntakePrivacy, planIntakeErasureTarget } from './views/intake-operations.ts';
import captureIntake from './commands/intake.ts';
import enableIntakeLearning from './commands/enable-intake-learning.ts';
import {
  intakeFactType, intakeLearningInput, IntakeLearningConflict, intakePurposes, materialType, retainedWithoutExtraction,
} from './views/intake-document.ts';

const root = factId('01ARZ3NDEKTSV4RRFFQ69G5FAV');
const intakeId = factId(stableId('intake-document', root));
const document = {
  materialId: root, title: '【考后封存】期中物理卷', extraction: retainedWithoutExtraction,
  original: { name: 'midterm.txt', mediaType: 'text/plain' as const, size: 12, sha256: 'b'.repeat(64) },
};
const rejected = (reason: string) => expect.objectContaining({ reason });

it('defaults to storage and gives retained turn-only input no teaching or research purpose', () => {
  const base = { ...document, intakeId };
  for (const [purposePreset, purpose] of [[undefined, ['storage']], ['turn_only', ['storage', 'turn-only']]] as const) {
    expect(intakePurposes(parseIntakePrivacy({purposePreset}).purposePreset)).toEqual(purpose);
    expect(captureIntake.schema.parse({...base, purposePreset}).data.document.purposePreset).toBe(purposePreset);
  }
  const ephemeral = { purposePreset: 'ephemeral_24h' };
  expect(() => captureIntake.schema.parse({ ...base, ...ephemeral })).toThrow('不能写入');
  const now = Date.UTC(2026, 10, 30);
  expect(parseIntakePrivacy(ephemeral, now).expiresAt).toBe('2026-12-01T00:00:00.000Z');
  expect(() => parseIntakePrivacy({ ...ephemeral, expiresAt: '2026-12-01T00:00:01Z' }, now)).toThrow('24');
});

it('封存件逐项授权，原件不能获得文档的教研用途', async () => {
  const fact = async (id: string) => {
    const row = { ref: { id, rev: 1 }, purpose: ['storage'] };
    if (id === root) return { ...row, type: materialType, value: { title: document.title, text: 'raw' } };
    if (id === intakeId) return { ...row, type: intakeFactType, value: { ...document, purposePreset: 'save_only' } };
    throw new Error('意外读取');
  };
  const ctx = { read: { fact } } as unknown as Parameters<typeof enableIntakeLearning.write>[0];
  const base = { materialId: root, intakeId, expectedRev: 1, expectedMaterialRev: 1, unsealConfirmed: true };
  const grant = { ...base, teachingConfirmed: true, backgroundResearch: false };
  const authorize = (data: unknown) => enableIntakeLearning.write(ctx, intakeLearningInput(data), undefined);
  for (const invalid of [base, { ...grant, teachingConfirmed: false }, { ...grant, backgroundResearch: 'false' },
    { ...grant, expectedMaterialRev: 2 }, { ...grant, unsealConfirmed: false }]) {
    await expect(authorize(invalid), JSON.stringify(invalid)).rejects.toThrow(IntakeLearningConflict);
  }
  const teaching = ['storage', 'teaching'];
  for (const backgroundResearch of [false, true]) {
    const purpose = backgroundResearch ? [...teaching, 'background-research'] : teaching;
    expect(await authorize({ ...grant, backgroundResearch })).toMatchObject([
      { kind: 'set_purpose', id: root, purpose: teaching },
      { kind: 'set_purpose', id: intakeId, purpose },
    ]);
  }
});

it('永久擦除须有明确确认，材料和原件须匹配当前修订', () => {
  const request = { confirmation: 'permanently-delete-original', expectedRev: 4, requestId: 'request-1' };
  expect(() => parseIntakeErasureRequest(root, { ...request, confirmation: 'delete' }))
    .toThrow(rejected('confirmation-required'));
  expect(() => parseIntakeErasureRequest(root, { ...request, expectedRev: 0 }))
    .toThrow(rejected('invalid'));
  const { rev } = parseIntakeErasureRequest(root, request);
  const material = { type: materialType, rev, value: { title: '试卷', text: '原文' } };
  const original = { name: 'p.png', mediaType: 'image/png', size: 3, sha256: 'a'.repeat(64) };
  const value = { ...document, title: '试卷', original };
  const target = { id: intakeId, type: intakeFactType, rev, value };
  expect(planIntakeErasureTarget(root, 4, material, target)).toMatchObject({ kind: 'ok' });
  expect(planIntakeErasureTarget(root, 3, material, target)).toMatchObject({ kind: 'conflict' });
  const mismatched = { ...target, value: { ...value, materialId: intakeId } };
  for (const other of [undefined, mismatched]) {
    expect(() => planIntakeErasureTarget(root, 4, material, other)).toThrow(rejected('missing'));
  }
});
