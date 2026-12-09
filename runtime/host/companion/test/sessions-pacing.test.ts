import { expect, it } from 'vitest';
import { deriveDialoguePacingMode } from '../../../../modules/learner/autonomy-fading.ts';
import { parseEphemeralScratchDraft } from '../sessions.ts';
import { resolveTurnPacingInput } from '../teach.ts';

it('accepts scalar-only pacing metadata without requiring a draft payload and rejects unbounded values', () => {
  const pacing = parseEphemeralScratchDraft({ draftRevisionCount: 4, thinkingPauseMs: 4000, isScratching: true });
  expect(pacing).toMatchObject({ route: 'companion', title: '对话草稿', strokeCount: 0, draftRevisionCount: 4, thinkingPauseMs: 4000, isScratching: true });
  expect(parseEphemeralScratchDraft({ draftRevisionCount: 0, thinkingPauseMs: 0, isScratching: false })).toBeUndefined();
  expect(parseEphemeralScratchDraft({ draftRevisionCount: 4, route: '/only/partial' })).toBeUndefined();
  const bounded = parseEphemeralScratchDraft({ draftRevisionCount: 99_999, thinkingPauseMs: 99_999_999, isScratching: true });
  expect(bounded).toMatchObject({ draftRevisionCount: 10_000, thinkingPauseMs: 3_600_000, isScratching: true });
  expect(JSON.stringify(pacing)).not.toContain('draftText');
  expect(JSON.stringify(pacing)).not.toContain('keystrokes');
});

it('host pacing resolution only carries scalar micro signals and gives stop-grilling priority', () => {
  const resolved = resolveTurnPacingInput({
    answer: '这题算了，太绕了', carePaused: false, temporaryFullSupport: false,
    scratch: { cropMode: 'ink', route: 'companion', title: '对话草稿', strokeCount: 0, draftRevisionCount: 7, thinkingPauseMs: 4000, isScratching: true, expiresAt: Date.now() },
  });
  expect(resolved.microSignals).toEqual({ draftRevisionCount: 7, thinkingPauseMs: 4000, isScratching: true, frustrationCue: '算了' });
  expect(deriveDialoguePacingMode(resolved.autonomyDecision, resolved.microSignals, resolved.isCuriosityBoundary).mode).toBe('stop_grilling_anchor');
  const tired = resolveTurnPacingInput({ answer: '请陪我看这个边界', carePaused: false, temporaryFullSupport: true, scratch: undefined });
  expect(tired.autonomyDecision.overriddenByLearner).toBe(true);
  expect(deriveDialoguePacingMode(tired.autonomyDecision, tired.microSignals, tired.isCuriosityBoundary).mode).toBe('stop_grilling_anchor');
  const curious = resolveTurnPacingInput({ answer: '如果把条件改掉还会成立吗？', carePaused: false, temporaryFullSupport: false, scratch: undefined });
  expect(curious.isCuriosityBoundary).toBe(true);
  expect(deriveDialoguePacingMode(curious.autonomyDecision, curious.microSignals, curious.isCuriosityBoundary).mode).toBe('free_coexplore');
});
