import { isRecord } from '@mangekyo/kernel';

type Leg = { speed: number; duration: number };

export type TwoLegVariant = readonly [Leg, Leg];
export type TwoLegAverageSpeedDiagnostic = { kind: 'two_leg_average_speed'; originalLegs: TwoLegVariant };

const reasonText = {
  ambiguous_original: '原题用两种不同的方法都可能得到同一个数，换一个条件可以分清你用的是哪种。',
  assisted_only: '这份旧作是在有帮助的情况下完成的，我想看看你独立作答时会怎么想。',
  missing_method: '想看清你的关键步骤，再判断接下来该讲哪一步。',
  response_unclear: '想通过一道具体的题，确认你刚才表达的意思。',
} as const;

export type DiagnosticReason = keyof typeof reasonText;

export const twoLegDiagnosticFormat =
  '选择 diagnostic_question 时基于 originalLegs 仅改一个正数条件输出 diagnosticLegs（两项含 speed/duration），' +
  '并用 diagnosticReasons 选 1-2 项依据（ambiguous_original/assisted_only/missing_method/response_unclear；选 assisted_only 须引用 evidenceIds），省略 rationale 与 nextStep。';

export function readDiagnosticReasons(value: unknown, evidenceIds: readonly string[]): DiagnosticReason[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > 2) return undefined;
  if (!value.every((r): r is DiagnosticReason => typeof r === 'string' && Object.hasOwn(reasonText, r))) return undefined;
  if (value.includes('assisted_only') && evidenceIds.length === 0) return undefined;
  return [...new Set(value)];
}

export function renderDiagnosticReasons(reasons: readonly DiagnosticReason[]): string {
  return reasons.map(reason => reasonText[reason]).join('');
}

function readLeg(value: unknown): Leg | undefined {
  if (!isRecord(value)) return undefined;
  const { speed, duration } = value;
  if (typeof speed !== 'number' || !Number.isFinite(speed) || speed <= 0) return undefined;
  if (typeof duration !== 'number' || !Number.isFinite(duration) || duration <= 0) return undefined;
  return { speed, duration };
}

export function readTwoLegVariant(value: unknown): TwoLegVariant | undefined {
  if (!Array.isArray(value) || value.length !== 2) return undefined;
  const first = readLeg(value[0]);
  const second = readLeg(value[1]);
  return first && second ? [first, second] : undefined;
}

export function twoLegProblem([first, second]: TwoLegVariant): string {
  return `一名骑车人先以每小时 ${first.speed} 公里的速度骑了 ${first.duration} 小时，再以每小时 ${second.speed} 公里的速度骑了 ${second.duration} 小时。全程平均速度是多少？`;
}

export function checkTwoLegVariant(original: TwoLegVariant, candidate: TwoLegVariant | undefined): string | undefined {
  if (!candidate) return undefined;
  const [first, second] = candidate;
  const orig = original.flatMap(({ speed, duration }) => [speed, duration]);
  const vals = [first.speed, first.duration, second.speed, second.duration];
  if (vals.filter((v, i) => v !== orig[i]).length !== 1) return undefined;
  const combined = (first.speed * first.duration + second.speed * second.duration) / (first.duration + second.duration);
  const unweighted = (first.speed + second.speed) / 2;
  if (!Number.isFinite(combined) || !Number.isFinite(unweighted)) return undefined;
  if (Math.abs(combined - unweighted) <= Math.max(combined, unweighted) * Number.EPSILON * 16) return undefined;
  return twoLegProblem(candidate) + '请写出关键算式或说明理由。';
}
