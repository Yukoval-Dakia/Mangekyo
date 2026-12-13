import { describe, expect, it } from 'vitest';
import {
  buildSteadyStateNote,
  projectTransferBridge,
  selectTransitionPrimer,
  type TransferBridgeInput,
} from './transfer-bridge.ts';

const baseBridge = (outcome: 'correct' | 'partial' | 'incorrect', submitted = true): TransferBridgeInput => ({
  submitted,
  context: 'workbook_review',
  outcome,
  now: '2026-12-09T12:00:00.000Z',
  currentChapterId: 'chapter-new',
  currentMaterialId: 'paper-new',
  backtrace: {
    similarMistakes: [{
      evidence: {
        attemptId: 'attempt-old', questionId: 'question-old', paperId: 'paper-old', materialId: 'material-old',
        chapterId: 'chapter-old', chapterTitle: '第二章 力与运动', submittedAt: '2026-11-29T11:59:59.000Z',
      },
      inference: { crossChapter: true, matchBasis: ['error_stage', 'archetype'], mechanismSummary: '建模时漏掉系统边界' },
    }],
    independentSuccesses: [{
      evidence: {
        attemptId: 'attempt-good', questionId: 'question-good', paperId: 'paper-good',
        chapterId: 'chapter-old', chapterTitle: '第四章 能量', ageDays: 21,
      },
      inference: { crossChapter: true, matchBasis: ['concept'], transferBridge: '曾独立解出守恒关系' },
    }],
  },
});

describe('MAN-110 transfer bridge', () => {
  it('strictly hides active and sealed pre-submission spoilers', () => {
    expect(projectTransferBridge(baseBridge('incorrect', false))).toBeNull();
    expect(projectTransferBridge({ ...baseBridge('incorrect', false), outcome: 'correct' })).toBeNull();
  });

  it('matches an isomorphic cross-chapter mistake only after 10 full days', () => {
    const atBoundary = baseBridge('incorrect');
    expect(projectTransferBridge(atBoundary)).toMatchObject({
      traceLabel: '看当年那步原迹',
      traceTarget: { attemptId: 'attempt-old', questionId: 'question-old', paperId: 'paper-old' },
    });
    const bridge = projectTransferBridge(atBoundary)!;
    expect(bridge.lines).toHaveLength(2);
    expect(bridge.lines.join('')).toContain('同一母题骨架');
    expect(projectTransferBridge({ ...atBoundary, now: '2026-12-09T11:59:58.000Z' })).toBeNull();
  });

  it('offers positive schema abstraction for independent success and cross-material matches', () => {
    const bridge = projectTransferBridge(baseBridge('correct'))!;
    expect(bridge.lines.join('')).toContain('独立走通过');
    expect(bridge.lines.join('')).toContain('同一核心概念关系');
    expect(bridge.traceTarget.questionId).toBe('question-good');
    const sameContext = baseBridge('correct');
    expect(projectTransferBridge({
      ...sameContext,
      currentChapterId: 'chapter-old',
      currentMaterialId: 'paper-good',
      backtrace: {
        ...sameContext.backtrace,
        independentSuccesses: sameContext.backtrace.independentSuccesses.map(match => ({
          ...match,
          inference: { ...match.inference, crossChapter: false },
        })),
      },
    })).toBeNull();
  });

  it('rejects the same mounted item even if chapter or material metadata differs', () => {
    const input = baseBridge('incorrect');
    const [match] = input.backtrace.similarMistakes;
    expect(projectTransferBridge({
      ...input, currentPaperId: 'paper-old', currentItemId: 'q1',
      backtrace: { ...input.backtrace, similarMistakes: [{ ...match!, evidence: { ...match!.evidence, itemId: 'q1' } }] },
    })).toBeNull();
  });

  it('allows new-lesson cuts but rejects non-isomorphic error-stage-only clues', () => {
    const input = { ...baseBridge('partial', false), context: 'new_lesson_cut' as const };
    expect(projectTransferBridge(input)).not.toBeNull();
    const onlyStage = {
      ...input,
      backtrace: {
        ...input.backtrace,
        similarMistakes: input.backtrace.similarMistakes.map(match => ({
          ...match,
          inference: { ...match.inference, matchBasis: ['error_stage'] },
        })),
      },
    };
    expect(projectTransferBridge(onlyStage)).toBeNull();
  });
});

describe('MAN-110 60-second transition primer', () => {
  const input = {
    campaignPhase: 'integrate',
    openingTitle: '电磁感应定律',
    concepts: [
      {
        conceptId: 'c-prereq', title: '磁通量变化', state: 'observed' as const, retrievability: 0.55,
        daysSinceLastTouch: 8, relation: 'prerequisite' as const, summary: '穿过闭合面的磁通量发生变化，是产生感应电动势的条件。',
      },
      {
        conceptId: 'c-too-fresh', title: '过新', state: 'observed' as const, retrievability: 0.55,
        daysSinceLastTouch: 6, relation: 'cross_chapter_interleaving' as const,
      },
      {
        conceptId: 'c-too-solid', title: '过稳', state: 'observed' as const, retrievability: 0.66,
        daysSinceLastTouch: 20, relation: 'prerequisite' as const,
      },
      {
        conceptId: 'c-unknown', title: '未知', state: 'unknown' as const, retrievability: 0.5,
        daysSinceLastTouch: 20, relation: 'prerequisite' as const,
      },
      {
        conceptId: 'c-unlinked', title: '无连接', state: 'observed' as const, retrievability: 0.5,
        daysSinceLastTouch: 20,
      },
    ],
  };

  it('selects at most one linked observed concept at R(t) 0.45–0.65 and at least seven days old', () => {
    const primer = selectTransitionPrimer(input)!;
    expect(primer.conceptId).toBe('c-prereq');
    expect(primer.promptLine).toContain('60 秒先想一句');
    expect(primer.threeLineEssence).toHaveLength(3);
    expect(primer).toMatchObject({ skippable: true, writesMastery: false });
    expect(selectTransitionPrimer({
      ...input,
      concepts: [{ ...input.concepts[0]!, retrievability: 0.45 }, { ...input.concepts[0]!, conceptId: 'upper', retrievability: 0.65 }],
    })).not.toBeNull();
    expect(selectTransitionPrimer({ ...input, concepts: [{ ...input.concepts[0]!, retrievability: 0.44 }] })).toBeNull();
    expect(selectTransitionPrimer({ ...input, concepts: [{ ...input.concepts[0]!, retrievability: 0.651 }] })).toBeNull();
  });

  it('mutes shield and reentry without inventing a warmup', () => {
    expect(selectTransitionPrimer({ ...input, campaignPhase: 'shield' })).toBeNull();
    expect(selectTransitionPrimer({ ...input, reentry: true })).toBeNull();
  });
});

describe('MAN-110 steady-state note', () => {
  const concepts = [
    { conceptId: 'steady', title: '动量守恒', state: 'observed' as const, condition: 'steady' as const },
    { conceptId: 'shaky', title: '楞次定律', state: 'observed' as const, condition: 'shaky' as const },
    { conceptId: 'unknown', title: '未测内容', state: 'unknown' as const },
    { conceptId: 'prior', title: '图谱推测内容', state: 'prior_belief' as const },
  ];

  it('projects honest three-state language only for shield or reentry', () => {
    const note = buildSteadyStateNote({ campaignPhase: 'shield', concepts })!;
    expect(note.lines).toHaveLength(3);
    expect(note.lines[0]).toContain('稳拿盘：动量守恒');
    expect(note.lines[1]).toContain('留神盘：楞次定律');
    expect(note.lines[2]).toContain('未摸底暂不瞎猜：未测内容、图谱推测内容');
    expect(note.lines.join('')).not.toMatch(/\d+%|倒计时|预测分/);
    expect(buildSteadyStateNote({ campaignPhase: 'integrate', concepts })).toBeNull();
    expect(buildSteadyStateNote({ reentry: true, concepts })?.lines[2]).toContain('图谱推测内容');
  });

  it('keeps observed-but-unclassified concepts out of both steady and shaky buckets', () => {
    const note = buildSteadyStateNote({
      campaignPhase: 'shield',
      concepts: [{ conceptId: 'dev', title: '发展中概念', state: 'observed' }],
    })!;
    expect(note.lines[0]).not.toContain('发展中概念');
    expect(note.lines[1]).not.toContain('发展中概念');
    expect(note.lines[2]).toContain('未摸底暂不瞎猜：发展中概念');
  });
});
