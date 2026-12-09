import type { PlanCandidate } from './views/today.ts';

export function projectVocabRehearsal(source: { cueId: string; cueRev: number; word: string }): PlanCandidate {
  return {
    id: `vocab:${source.cueId}`,
    title: `回看 ${source.word}`,
    topic: '英文阅读',
    kind: 'review',
    minutes: 1,
    durationBasis: '只读一遍原句，约 1 分钟。',
    input: 'tap',
    open: { kind: 'vocab', id: source.cueId, rev: source.cueRev },
    reason: '你在阅读时把这个词标为卡住了。',
    evidence: [`${source.cueId}@${source.cueRev}`],
    delayImpact: '',
  };
}
