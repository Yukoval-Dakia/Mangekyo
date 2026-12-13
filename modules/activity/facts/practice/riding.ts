import { averageSpeed } from '../../views/starter.ts';
import { parseFinite, recordParser } from '../../views/validation.ts';

const firstRide = { distance: 12, moving: 40, stopped: 10 };
const secondRide = { distance: 9, moving: 30, target: 12 };
const firstElapsed = firstRide.moving + firstRide.stopped;
const secondElapsed = (secondRide.distance * 60) / secondRide.target;

export const practiceExercises = [
  {
    id: 'moving', prompt: `骑行 ${firstRide.distance} 公里，移动了 ${firstRide.moving} 分钟。只统计移动时间，平均速度是多少？`,
    unit: '公里/小时', expected: averageSpeed(firstRide.distance, firstRide.moving),
    explanation: `分母是 ${firstRide.moving} 分钟。把分钟换算成小时，再用 ${firstRide.distance} ÷ (${firstRide.moving} ÷ 60)。`,
  },
  {
    id: 'elapsed', prompt: `同一趟骑行，中途还停了 ${firstRide.stopped} 分钟。从出发到到达的平均速度是多少？`, unit: '公里/小时',
    expected: averageSpeed(firstRide.distance, firstElapsed),
    explanation: `从出发到到达经过 ${firstRide.moving} + ${firstRide.stopped} = ${firstElapsed} 分钟，路程仍是 ${firstRide.distance} 公里。算式是 ${firstRide.distance} ÷ (${firstElapsed} ÷ 60)。`,
  },
  {
    id: 'target', prompt: `另一趟骑行走了 ${secondRide.distance} 公里，移动了 ${secondRide.moving} 分钟。如果全程平均速度恰好是 ${secondRide.target} 公里/小时，停了多久？`,
    unit: '分钟', expected: secondElapsed - secondRide.moving,
    explanation: `先用路程除以目标均速，得到全程时间 ${secondRide.distance} ÷ ${secondRide.target} 小时，换算为 ${secondElapsed} 分钟。再减去 ${secondRide.moving} 分钟移动时间。`,
  },
] as const;

export const record = recordParser(() => new Error('请提交有效的练习记录。'));
export const quantity = (value: unknown): number => {
  const n = parseFinite(value, () => new Error('答案须为大于等于零的数字。'));
  if (n < 0) throw new Error('答案须为大于等于零的数字。');
  return n;
};
export const resultOf = (answer: number | null, expected: number): 'unanswered' | 'correct' | 'incorrect' =>
  answer === null ? 'unanswered' : answer === expected ? 'correct' : 'incorrect';
