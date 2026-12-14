import assert from 'node:assert/strict';
import { estimateTokens } from '@mangekyo/executor-agent-platform';
import type { GoldenScenario } from '../../golden-regression.ts';
import {
  composeCompanionDynamicPrompt, composeCompanionStaticSystemPrompt, companionText,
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
      const active = composeCompanionDynamicPrompt({ signals: { epistemicCheckNeeded: true } });
      const quiet = composeCompanionDynamicPrompt({ signals: { epistemicCheckNeeded: true, carePaused: true } });
      assert.ok(active.includes(prompt));
      assert.ok(!quiet.includes(prompt));
      return tokens(this.name, prompt);
    },
  },
  {
    name: 'companion gates tool guidance', group: 'companion',
    run() {
      const constitution = composeCompanionStaticSystemPrompt({}, '');
      const guard = companionText('no-tools');
      assert.ok(constitution.includes(guard));
      assert.ok(!composeCompanionStaticSystemPrompt({ toolsOpen: true }, '').includes(guard));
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
