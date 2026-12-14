import assert from 'node:assert/strict';
import { estimateTokens } from '@mangekyo/executor-agent-platform';
import type { GoldenScenario } from '../../golden-regression.ts';
import {
  composeCompanionDynamicPrompt, composeCompanionStaticSystemPrompt, DEFAULT_TEACHING_SKILL_REGISTRY, companionText,
} from '../../teaching-skills.ts';
import { tokenBaseline } from './token-baseline.ts';

function tokens(name: string, text: string) {
  return { tokens: { prompt: { actual: estimateTokens(text), baseline: tokenBaseline(name) } } };
}

export const companionScenarios: GoldenScenario[] = [
  {
    name: 'companion checks premature closure gently', group: 'companion',
    run() {
      const prompt = companionText('interactive-probe');
      assert.ok(prompt.trim().length > 0);
      assert.ok(DEFAULT_TEACHING_SKILL_REGISTRY.get('boundary-probe')?.document.body.trim());
      const active = composeCompanionDynamicPrompt({ signals: { epistemicCheckNeeded: true } });
      const quiet = composeCompanionDynamicPrompt({ signals: { epistemicCheckNeeded: true, carePaused: true } });
      assert.ok(active.includes(prompt));
      assert.ok(!quiet.includes(prompt));
      return tokens(this.name, prompt);
    },
  },
  {
    name: 'companion corrects without flattery', group: 'companion',
    run() {
      const constitution = composeCompanionStaticSystemPrompt({}, '');
      assert.ok(constitution.trim().length > 0);
      for (const id of ['master-teacher-craft', 'boundary-probe'] as const) {
        assert.ok(DEFAULT_TEACHING_SKILL_REGISTRY.get(id)?.document.body.trim());
      }
      return tokens(this.name, constitution);
    },
  },
  {
    name: 'companion first hint stops', group: 'companion',
    run() {
      const prompt = companionText('stop-anchor');
      const stopped = composeCompanionDynamicPrompt({ signals: { dialoguePacing: 'stop_grilling_anchor' } });
      assert.ok(stopped.includes(prompt));
      assert.ok(!stopped.includes(companionText('navigator-route')));
      assert.ok(!stopped.includes(companionText('balanced-follow-through')));
      return tokens(this.name, prompt);
    },
  },
];
