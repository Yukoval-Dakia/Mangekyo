import { expect, it } from 'vitest';
import { factId, stableId } from '@mangekyo/kernel';
import { parseIntakePrivacy } from './views/intake-operations.ts';
import captureIntake from './commands/intake.ts';
import enableIntakeLearning from './commands/enable-intake-learning.ts';
import { intakeLearningInput, intakePurposes, IntakeLearningConflict, materialType, intakeFactType, retainedWithoutExtraction } from './views/intake-document.ts';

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

it('blocks sealed exam enable-learning by default and unseals only with explicit unsealConfirmed=true', async () => {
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

  const defaultInput = intakeLearningInput({ materialId: matId, intakeId, expectedRev: 1, phase: 'authorize' });
  expect(defaultInput.unsealConfirmed).toBeUndefined();
  await expect(enableIntakeLearning.write(makeCtx(['storage']), defaultInput, undefined)).rejects.toThrow(IntakeLearningConflict);

  const confirmedAuthorize = intakeLearningInput({
    materialId: matId,
    intakeId,
    expectedRev: 1,
    phase: 'authorize',
    unsealConfirmed: true,
  });
  expect(confirmedAuthorize.unsealConfirmed).toBe(true);
  const authWrites = await enableIntakeLearning.write(makeCtx(['storage']), confirmedAuthorize, undefined);
  expect(authWrites).toHaveLength(2);
  expect(authWrites.every(w => w.kind === 'set_purpose' && w.purpose.includes('teaching'))).toBe(true);

  const confirmedActivate = intakeLearningInput({
    materialId: matId,
    intakeId,
    expectedRev: 1,
    phase: 'activate',
    unsealConfirmed: true,
  });
  const activateWrites = await enableIntakeLearning.write(makeCtx(['storage', 'teaching']), confirmedActivate, undefined);
  expect(activateWrites).toHaveLength(1);
  expect(activateWrites[0]).toMatchObject({ kind: 'correct', id: intakeId, data: { purposePreset: 'learning' } });
});
