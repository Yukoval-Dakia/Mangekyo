import type { FactSnapshot } from '@mangekyo/kernel';
import { contentDenied, hasPurpose } from '../../views/parse.ts';

export function edgePurposes(purpose: 'storage' | 'teaching', sources: readonly FactSnapshot[]): string[] {
  if (purpose === 'storage') return ['storage'];
  if (!sources.every(s => hasPurpose(s.purpose, 'teaching'))) {
    throw contentDenied('知识边的来源未授权教学用途。', 'source_teaching_denied');
  }
  return ['storage', 'teaching'];
}
