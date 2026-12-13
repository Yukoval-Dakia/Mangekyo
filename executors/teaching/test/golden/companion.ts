import assert from 'node:assert/strict';
import { estimateTokens } from '@mangekyo/executor-agent-platform';
import { HYPE_RE } from '../../../../modules/learner/views/mastery-mirror.ts';
import type { GoldenScenario } from '../../golden-regression.ts';
import { counterfactualReply, evaluateProbeReply, restrainReply } from '../../skills/companion-restraint.ts';
import {
  composeCompanionDynamicPrompt, composeCompanionStaticSystemPrompt, DEFAULT_TEACHING_SKILL_REGISTRY, resolveHintRung,
} from '../../teaching-skills.ts';
import { tokenBaseline } from './token-baseline.ts';

function tokens(name: string, text: string) {
  return { tokens: { prompt: { actual: estimateTokens(text), baseline: tokenBaseline(name) } } };
}

export const companionScenarios: GoldenScenario[] = [
  {
    name: 'companion checks premature closure gently', group: 'companion',
    run() {
      const signals = { question: '懂了', epistemicCheckNeeded: true };
      const prompt = composeCompanionDynamicPrompt({ signals });
      assert.match(prompt, /1 句.*50 字.*反事实微验/);
      const question = '只改摩擦系数，受力方向会变吗？';
      assert.equal(counterfactualReply(question), question);
      const evaluation = composeCompanionDynamicPrompt({ signals: { probeResponse: 'evaluate' } });
      for (const [outcome, message] of [['confirmed', '没错，方向不变。'], ['stuck', '我们先回到条件看看。']]) {
        const header = `[[probe:${outcome}]]`;
        assert.ok(evaluation.includes(header));
        assert.deepEqual(evaluateProbeReply(header + '\n' + message), { message, outcome });
      }
      for (const raw of ['太棒了！如果 x 为零，还能约分吗？再试三道题。', '如果 mild_overconfidence 呢？', '如果' + '很长'.repeat(30) + '？']) {
        const reply = counterfactualReply(raw);
        assert.match(reply, /^[^。！？]+？$/u);
        assert.ok([...reply].length <= 50);
        assert.doesNotMatch(reply, /欢呼|太棒|完全掌握|overconfidence|illusion|错觉/i);
      }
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
      const correction = '两边除以 x 时漏了 x 等于零的情况。';
      for (const praise of ['太棒了', '真厉害', '你真棒', '加油', 'Awesome', 'Great job', '问得非常深刻', '你真聪明']) {
        const reply = restrainReply(`**${praise}！**${correction}`, undefined);
        assert.doesNotMatch(reply, HYPE_RE);
        assert.equal(reply, correction);
      }
      assert.equal(restrainReply('加油站的速度单位是什么？', undefined), '加油站的速度单位是什么？');
      return tokens(this.name, constitution);
    },
  },
  {
    name: 'companion first hint stops', group: 'companion',
    run() {
      const signals = { question: '这道题没思路，怎么做？', coldStartEmpty: true };
      const budget = resolveHintRung(signals);
      const prompt = composeCompanionDynamicPrompt({ signals });
      assert.match(prompt, /hintRung=1.*最多 2 句、80 字.*说完即停/);
      assert.doesNotMatch(prompt, /第四拍|延伸半步|冲刺路线/);
      const one = '两段的路程相同。';
      const two = '哪一段用时更长？';
      assert.equal(restrainReply(one + two + '再列出三个方程。', budget), one + two);
      assert.equal(restrainReply(one + '很长的推导'.repeat(20), budget), one);
      assert.ok([...restrainReply('很长的推导'.repeat(20), budget)].length <= 80);
      return tokens(this.name, prompt);
    },
  },
];
