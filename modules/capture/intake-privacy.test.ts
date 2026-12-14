import { expect, it } from 'vitest';
import { factId, stableId } from '@mangekyo/kernel';
import { parseIntakeErasureRequest, parseIntakePrivacy, planIntakeErasureTarget } from './views/intake-operations.ts';
import captureIntake from './commands/intake.ts';
import enableIntakeLearning from './commands/enable-intake-learning.ts';
import {
  intakeLearningInput,
  intakePurposes,
  IntakeLearningConflict,
  materialType,
  intakeFactType,
  retainedWithoutExtraction,
} from './views/intake-document.ts';

it('defaults to storage and gives retained turn-only input no teaching or research purpose', () => {
  const base = {
    materialId: 'A'.repeat(26), intakeId: 'B'.repeat(26), title: 'input',
    original: {name: 'file.txt', mediaType: 'text/plain', size: 7, sha256: 'a'.repeat(64)},
    extraction: retainedWithoutExtraction,
  };
  for (const [purposePreset, purpose] of [[undefined, ['storage']], ['turn_only', ['storage', 'turn-only']]] as const) {
    expect(intakePurposes(parseIntakePrivacy({purposePreset}).purposePreset)).toEqual(purpose);
    expect(captureIntake.schema.parse({...base, purposePreset}).data.document.purposePreset).toBe(purposePreset);
  }
  expect(() => captureIntake.schema.parse({...base, purposePreset:'ephemeral_24h'})).toThrow('不能写入');
  const now = Date.UTC(2026, 10, 30);
  expect(parseIntakePrivacy({purposePreset:'ephemeral_24h'}, now).expiresAt).toBe('2026-12-01T00:00:00.000Z');
  expect(() => parseIntakePrivacy({purposePreset:'ephemeral_24h', expiresAt:'2026-12-01T00:00:01Z'}, now)).toThrow('24');
});

it('封存件逐项授权，原件不能获得文档的教研用途', async () => {
  const matId = factId('01ARZ3NDEKTSV4RRFFQ69G5FAV');
  const intakeId = factId(stableId('intake-document', matId));
  const sealedDoc = {
    materialId: matId,
    title: '【考后封存】期中物理卷',
    purposePreset: 'save_only' as const,
    original: { name: 'midterm.txt', mediaType: 'text/plain' as const, size: 12, sha256: 'b'.repeat(64) },
    extraction: retainedWithoutExtraction,
  };
  const makeCtx = (purposes: readonly string[]) =>
    ({
      read: {
        fact: async (id: string) =>
          id === matId
            ? { type: materialType, ref: { id: matId, rev: 1 }, purpose: [...purposes], value: { title: sealedDoc.title, text: 'raw' } }
            : { type: intakeFactType, ref: { id: intakeId, rev: 1 }, purpose: [...purposes], value: sealedDoc },
      },
    }) as unknown as Parameters<typeof enableIntakeLearning.write>[0];

  const base = { materialId: matId, intakeId, expectedRev: 1, expectedMaterialRev: 1, unsealConfirmed: true };
  const grant = { ...base, teachingConfirmed: true, backgroundResearch: false };
  const authorize = (data: unknown) => enableIntakeLearning.write(makeCtx(['storage']), intakeLearningInput(data), undefined);
  for (const invalid of [base, { ...grant, teachingConfirmed: false }, { ...grant, backgroundResearch: 'false' },
    { ...grant, expectedMaterialRev: 2 }, { ...grant, unsealConfirmed: false }]) {
    await expect(authorize(invalid)).rejects.toThrow(IntakeLearningConflict);
  }
  const teaching = ['storage', 'teaching'];
  for (const backgroundResearch of [false, true]) {
    expect(await authorize({ ...grant, backgroundResearch })).toMatchObject([
      { kind: 'set_purpose', id: matId, purpose: teaching },
      { kind: 'set_purpose', id: intakeId, purpose: backgroundResearch ? [...teaching, 'background-research'] : teaching },
    ]);
  }
});

it('永久擦除须有明确确认，材料和原件须匹配当前修订', () => {
  const root = factId('01ARZ3NDEKTSV4RRFFQ69G5FAV');
  const request = { confirmation: 'permanently-delete-original', expectedRev: 4, requestId: 'request-1' };
  expect(() => parseIntakeErasureRequest(root, { ...request, confirmation: 'delete' }))
    .toThrow(expect.objectContaining({ reason: 'confirmation-required' }));
  expect(() => parseIntakeErasureRequest(root, { ...request, expectedRev: 0 }))
    .toThrow(expect.objectContaining({ reason: 'invalid' }));
  const { rev } = parseIntakeErasureRequest(root, request);
  const material = { type: materialType, rev, value: { title: '试卷', text: '原文' } };
  const document = {
    id: factId(stableId('intake-document', root)), type: intakeFactType, rev,
    value: {
      materialId: root, title: '试卷', extraction: retainedWithoutExtraction,
      original: { name: 'p.png', mediaType: 'image/png', size: 3, sha256: 'a'.repeat(64) },
    },
  };
  expect(planIntakeErasureTarget(root, 4, material, document)).toMatchObject({ kind: 'ok' });
  expect(planIntakeErasureTarget(root, 3, material, document)).toMatchObject({ kind: 'conflict' });
  const mismatched = { ...document, value: { ...document.value, materialId: document.id } };
  for (const other of [undefined, mismatched]) {
    expect(() => planIntakeErasureTarget(root, 4, material, other)).toThrow(expect.objectContaining({ reason: 'missing' }));
  }
});
