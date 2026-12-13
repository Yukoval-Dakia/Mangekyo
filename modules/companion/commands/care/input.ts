import { factId } from '@mangekyo/kernel';
import { pauseInstant, pauseRecord } from '../../facts/care/pause.ts';
import { parseRevision } from '../../facts/shared/values.ts';

function pauseTarget(input: Record<string, unknown>, minimum: number) {
  const id = factId(String(input.id));
  const revision = parseRevision(input.revision, minimum, '暂停状态版本无效。');
  return { id, revision };
}

export function pauseCareInput(value: unknown) {
  const input = pauseRecord(value);
  return { ...pauseTarget(input, 0), now: pauseInstant(input.now) };
}

export function resumeCareInput(value: unknown) {
  return pauseTarget(pauseRecord(value), 1);
}
