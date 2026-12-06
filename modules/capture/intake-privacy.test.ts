import { expect, it } from 'vitest';
import { parseIntakePrivacy } from './intake-operations.ts';
import captureIntake from './commands/intake.ts';
import { intakePurposes, retainedWithoutExtraction } from './views/intake-document.ts';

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
