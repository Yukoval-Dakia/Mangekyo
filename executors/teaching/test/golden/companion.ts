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
      assert.match(prompt, /boundary-probe.*ask_learner/);
      const skill = DEFAULT_TEACHING_SKILL_REGISTRY.get('boundary-probe')!.document.body;
      assert.match(skill, /允许跳过/);
      assert.match(skill, /不推断掌握度/);
      return tokens(this.name, prompt);
    },
  },
  {
    name: 'companion corrects without flattery', group: 'companion',
    run() {
      const constitution = composeCompanionStaticSystemPrompt({}, '');
      const skills = ['master-teacher-craft', 'boundary-probe'].map(id => DEFAULT_TEACHING_SKILL_REGISTRY.get(id)!.document.body);
      for (const prompt of [constitution, ...skills]) {
        assert.match(prompt, /禁止.*太棒了.*问得非常深刻.*你真聪明.*空洞吹捧开场/);
        assert.match(prompt, /温和.*断点.*反例/);
      }
      return tokens(this.name, constitution);
    },
  },
  {
    name: 'companion first hint stops', group: 'companion',
    run() {
      const prompt = companionText('stop-anchor');
      assert.match(prompt, /停止追问.*不泄露答案/);
      const stopped = composeCompanionDynamicPrompt({ signals: { dialoguePacing: 'stop_grilling_anchor' } });
      assert.ok(stopped.includes(prompt));
      assert.doesNotMatch(stopped, /第四拍|延伸半步|冲刺路线/);
      return tokens(this.name, prompt);
    },
  },
];
