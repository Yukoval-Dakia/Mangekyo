import type { FactSnapshot } from '@mangekyo/kernel';
import { hasPurpose } from '../../views/parse.ts';

export function edgePurposes(purpose: 'storage' | 'teaching', sources: readonly FactSnapshot[]): string[] {
  if (purpose === 'storage') return ['storage'];
  if (!sources.every(s => hasPurpose(s.purpose, 'teaching'))) throw new Error('知识边的来源未授权教学用途。');
  return ['storage', 'teaching'];
}
