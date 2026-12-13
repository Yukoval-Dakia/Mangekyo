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
    await expect(runOnboardingSkill(parseOnboardingInput({ profileText: '数学冲刺' }, '2026-12-01', 'UTC')))
      .rejects.toThrow('请先在设置里连接 AI 模型，或离线手动制定计划。');
    const validPlan = {
      goalText: '高二物理期中前十', campaign: 'sprint', dailyMinutes: 60, companionMemo: '力学为主',
      disciplines: [{ key: 'd0', title: '物理', learningScope: '力学', mastery: '中档题稳定', assessment: ['限时测'], boundaries: ['不超纲'] }],
      concepts: [{ key: 'c0', subject: '物理', title: '牛顿第二定律', summary: 'F=ma', semesterTag: '高二上' }],
      edges: [],
      starterQuestions: [{
        key: 'q0', subject: '物理', title: '斜面受力', prompt: '求加速度', answer: 'g*sin(theta)',
        rigor: { experiment: null, decimal: null, premises: [] },
        rubric: '受力分析', conceptKeys: ['c0'], difficulty: 'core',
      }],
      honestyNote: '按rubric自评或由我批改，RUBRICS见 https://example.org/rubric?q=rubrics。另见Rubric，保留rubricId。',
    };
    const okTransport: CompletionTransport = async () => ({
      model: 'gpt-4o', content: JSON.stringify(validPlan), usage: { prompt_tokens: 10, completion_tokens: 20 },
    });
    const res = await runOnboardingSkill(parseOnboardingInput({ profileText: '高二物理期中' }, '2026-12-01', 'Asia/Shanghai'),
      { provider, transport: okTransport });
    expect(res.plan).toMatchObject({ source: 'llm', goalText: '高二物理期中前十', campaign: 'sprint' });
    expect(res.plan.honestyNote).toBe('按参考要点自评或由我批改，参考要点见 https://example.org/rubric?q=rubrics。另见参考要点，保留rubricId。');
    expect(res.plan.starterQuestions[0]?.rubric).toBe('受力分析');
    expect(res.usage?.inputTokens).toBe(10);

    const badTransport: CompletionTransport = async () => ({ model: 'gpt-4o', content: 'not json' });
    const input = parseOnboardingInput({ profileText: '高二物理期中' }, '2026-12-01', 'Asia/Shanghai');
    await expect(runOnboardingSkill(input, { provider, transport: badTransport }))
      .rejects.toThrow('暂时没能生成学习计划，请再试一次。');
  });

  it('extracts Zhejiang 技术 subjects, exam dates, and weekly rest days without truncating 200-char goals (MAN-71)', async () => {
    const profile = '我是浙江高二选考物理、化学、技术的学生，2026年12月9日高二月考，每周六彻底休息不安排学习任务，每天学习60分钟。';
    const manual = buildManualOnboardingPlan(
      parseOnboardingInput({ profileText: profile, mode: 'offline_manual' }, '2026-11-08', 'Asia/Shanghai'),
    );
    expect(manual.disciplines.map(d => d.title)).toEqual(['物理', '化学', '技术']);
    expect(manual.exams).toEqual([{ title: '高二月考', date: '2026-12-09', subjects: ['物理', '化学', '技术'] }]);
    expect(manual.restWeekdays).toEqual([6]);

    const longGoal = '面向2026年12月9日浙江高二月考，在每日60分钟、周六休整节奏下攻克电磁感应方向判据、化学平衡移动与Python算法追踪，形成可独立复测验证的完整备考闭环，确保三大选考科目稳步提升并无盲区。';
    const llmTransport: CompletionTransport = async () => ({
      model: 'gpt-4o',
      content: JSON.stringify({
        goalText: longGoal, campaign: 'steady', dailyMinutes: 60, companionMemo: '物化技',
        disciplines: [{ key: 'd0', title: '物理', learningScope: '电磁感应', mastery: '稳定', assessment: ['小测'], boundaries: [] }],
        concepts: [{ key: 'c0', subject: '物理', title: '楞次定律', summary: '阻碍变化', semesterTag: '高二上' }],
        edges: [], starterQuestions: [], honestyNote: '估算',
      }),
    });
    const stages: Array<[string, string]> = [];
    const res = await runOnboardingSkill(parseOnboardingInput({ profileText: profile }, '2026-11-08', 'Asia/Shanghai'), {
      provider,
      transport: llmTransport,
      onStage: (s, label) => { stages.push([s, label]); },
    });
    expect(res.plan.goalText).toBe(longGoal);
    expect(res.plan.exams?.[0]?.date).toBe('2026-12-09');
    expect(res.plan.restWeekdays).toEqual([6]);
    expect(stages.map(([s]) => s)).toEqual(['parsing_profile', 'planning_curriculum']);
  });

  it('MAN-132: preserves long exam subjects, assessments, boundaries, and conceptKeys without truncation', async () => {
    const longSubjects = ['多元微积分', '大学物理·波动光学', 'Rust 异步并发'];
    const llmTransport: CompletionTransport = async () => ({
      model: 'gpt-4o',
      content: JSON.stringify({
        goalText: '期末稳步拿下多元微积分、大学物理波动光学与 Rust 异步并发。',
        campaign: 'sprint',
        dailyMinutes: 60,
        exams: [{ title: '秋季期末考', date: '2026-12-20', subjects: longSubjects }],
        companionMemo: '理工三科并进',
        disciplines: [
          {
            key: 'd0', title: '大学物理·波动光学', learningScope: '干涉衍射偏振', mastery: '推导稳定',
            assessment: ['完整推导光程差与明暗条纹位置'], boundaries: ['不拓展非线性光学'],
          },
        ],
        concepts: [{ key: 'concept_wave_optics_1', subject: '大学物理·波动光学', title: '双缝干涉光程差', summary: '半波损失判定', semesterTag: '大一上' }],
        edges: [],
        starterQuestions: [
          {
            key: 'q0', subject: '大学物理·波动光学', title: '薄膜干涉判断', prompt: '求最小厚度', answer: 'lambda/4n',
            rigor: { experiment: null, decimal: null, premises: [] },
            rubric: '核对半波损失', conceptKeys: ['concept_wave_optics_1'], difficulty: 'core',
          },
        ],
        honestyNote: '按rubric自评或由我批改，RUBRICS见 https://example.org/rubric?q=rubrics。另见Rubric，保留rubricId。',
      }),
    });
    const res = await runOnboardingSkill(parseOnboardingInput({ profileText: '大学物理波动光学与Rust异步并发' }, '2026-12-01', 'Asia/Shanghai'), {
      provider,
      transport: llmTransport,
    });
    expect(res.plan.exams?.[0]?.subjects).toEqual(longSubjects);
    expect(res.plan.disciplines[0]?.assessment).toEqual(['完整推导光程差与明暗条纹位置']);
    expect(res.plan.disciplines[0]?.boundaries).toEqual(['不拓展非线性光学']);
    expect(res.plan.starterQuestions[0]?.conceptKeys).toEqual(['concept_wave_optics_1']);
  });
});

it('摸底自检过滤错误评分分支、缺常数和未声明机制，保留合格题', async () => {
  const rigor = { experiment: null, decimal: null, premises: [] };
  const base = { title: '弱酸', subject: '化学', prompt: '写出 pH 的表达式。', answer: '3 − ½ lg 1.8', rigor };
  const experiment = { kind: 'verification', variables: 1, conclusions: 1, countercase: true };
  const decimal = { calculatorAllowed: true, constants: [] };
  const plan = {
    disciplines: [{ title: '化学', calculatorAllowed: false }], concepts: [{ subject: '化学', title: '电离' }],
    starterQuestions: [
      { ...base, prompt: '验证温度影响反应速率。', rubric: '无差异分支占一分', rigor: { ...rigor, experiment } },
      { ...base, prompt: '求 pH，保留两位小数。', rigor: { ...rigor, decimal } },
      { ...base, prompt: '加入试剂 A 后如何变化？', rigor: { ...rigor, premises: ['A 是催化剂'] } },
      base,
    ],
  };
  let system = '';
  const transport: CompletionTransport = async (_url, raw) => {
    system = JSON.parse(raw).messages[0].content;
    return { model: provider.model, content: JSON.stringify(plan) };
  };
  const input = parseOnboardingInput({ profileText: '浙江选考' }, '2026-12-01', 'Asia/Shanghai');
  const result = await runOnboardingSkill(input, { provider, transport });
  expect(system).toContain('单一自变量');
  expect(system).toContain('唯一预期结论');
  expect(system).toContain('非整指数');
  expect(system).toContain('阻断');
  expect(result.plan.starterQuestions).toMatchObject([{ prompt: base.prompt }]);
  expect(result.plan.starterQuestions[0]).not.toHaveProperty('rigor');
});
