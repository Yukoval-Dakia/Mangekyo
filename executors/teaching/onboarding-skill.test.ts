import { describe, expect, it } from 'vitest';
import type { CompletionTransport, TeachingProvider } from '@mangekyo/executor-llm-transport';
import { buildManualOnboardingPlan, parseOnboardingInput, runOnboardingSkill } from './skills/onboarding-skill.ts';

const provider: TeachingProvider = {
  baseUrl: 'https://api.example.com/v1', apiKey: 'test-key', model: 'gpt-4o',
  protocol: 'openai', reasoningEffort: 'low',
};

describe('onboarding-skill', () => {
  it('parses input with clamped dailyMinutes and builds offline manual fallback', () => {
    expect(() => parseOnboardingInput({ profileText: 'a' }, '2026-12-01', 'Asia/Shanghai')).toThrow('至少 2 个字');
    const parsed = parseOnboardingInput({
      profileText: '高二冲刺物理和化学期中', mode: 'offline_manual',
      quickPrefs: { stage: '高二', dailyMinutes: 900, campaign: 'sprint', teachingStyle: '先例题' },
    }, '2026-12-01', 'Asia/Shanghai');
    expect(parsed.quickPrefs?.dailyMinutes).toBe(480);
    const manual = buildManualOnboardingPlan(parsed);
    expect(manual.source).toBe('offline_manual');
    expect(manual.disciplines.map(d => d.title)).toEqual(['物理', '化学']);
    expect(manual.starterQuestions).toHaveLength(2);
  });

  it('runs OnboardingSkill on AgentPlatform transport and rejects missing provider or bad JSON', async () => {
    await expect(runOnboardingSkill(parseOnboardingInput({ profileText: '数学冲刺' }, '2026-12-01', 'UTC'))).rejects.toThrow('尚未配置');
    const validPlan = {
      goalText: '高二物理期中前十', campaign: 'sprint', dailyMinutes: 60, companionMemo: '力学为主',
      disciplines: [{ key: 'd0', title: '物理', learningScope: '力学', mastery: '中档题稳定', assessment: ['限时测'], boundaries: ['不超纲'] }],
      concepts: [{ key: 'c0', subject: '物理', title: '牛顿第二定律', summary: 'F=ma', semesterTag: '高二上' }],
      edges: [],
      starterQuestions: [{ key: 'q0', subject: '物理', title: '斜面受力', prompt: '求加速度', answer: 'g*sin(theta)', rubric: '受力分析', conceptKeys: ['c0'], difficulty: 'core' }],
      honestyNote: '常规估算',
    };
    const okTransport: CompletionTransport = async () => ({
      model: 'gpt-4o', content: JSON.stringify(validPlan), usage: { prompt_tokens: 10, completion_tokens: 20 },
    });
    const res = await runOnboardingSkill(parseOnboardingInput({ profileText: '高二物理期中' }, '2026-12-01', 'Asia/Shanghai'), { provider, transport: okTransport });
    expect(res.plan).toMatchObject({ source: 'llm', goalText: '高二物理期中前十', campaign: 'sprint' });
    expect(res.usage?.inputTokens).toBe(10);

    const badTransport: CompletionTransport = async () => ({ model: 'gpt-4o', content: 'not json' });
    await expect(runOnboardingSkill(parseOnboardingInput({ profileText: '高二物理期中' }, '2026-12-01', 'Asia/Shanghai'), { provider, transport: badTransport })).rejects.toThrow('JSON');
  });
});