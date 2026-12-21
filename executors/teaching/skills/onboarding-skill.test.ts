import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CompletionTransport } from '@mangekyo/executor-llm-transport';
import {
  MAX_INTERVIEW_MESSAGE_CHARS, MAX_INTERVIEW_MESSAGES, OnboardingInterviewSkill, OnboardingSkill,
  parseOnboardingInput, parseOnboardingInterviewInput, parseOnboardingInterviewOutput, runOnboardingInterview,
} from './onboarding-skill.ts';
import { isPublicStudyQuery } from '../tool-input.ts';
import { mockSettings, model } from '../test/chat.ts';

const baseDraft = {
  profileSummary: '高二物理与数学同步推进，每天 60 分钟，周六休息。',
  goalText: '用一个月把电磁感应和导数基础夯实',
  campaign: 'sprint' as const,
  dailyMinutes: 60,
  subjects: ['物理', '数学'],
  exams: [{ title: '期中考试', date: '2026-05-20', subjects: ['物理'] }],
  restWeekdays: [6],
  honestyNote: '按对话整理，可随时微调。',
};

describe('onboarding agent budgets, tools, and protocol', () => {
  it('uses AgentBudgets.brief and gates exa_search by allowSearch', async () => {
    expect([OnboardingSkill.maxRounds, OnboardingSkill.toolCallBudget]).toEqual([7, 6]);
    expect([OnboardingInterviewSkill.maxRounds, OnboardingInterviewSkill.toolCallBudget]).toEqual([7, 6]);
    const input = { profileText: '高二物理', currentDate: '2026-04-20', timeZone: 'Asia/Shanghai' };
    const noSearch = (await OnboardingSkill.tools!({ ...input, allowSearch: false })).definitions().map(
      d => d.function.name,
    );
    const withSearch = (await OnboardingSkill.tools!({ ...input, allowSearch: true })).definitions().map(
      d => d.function.name,
    );
    expect(noSearch).toEqual(['run_sandbox']);
    expect(withSearch).toEqual(['run_sandbox', 'exa_search']);
    const ivInput = {
      messages: [{ role: 'user' as const, content: '准备高考' }],
      currentDate: '2026-04-20',
      timeZone: 'Asia/Shanghai',
    };
    const ivNoSearch = (await OnboardingInterviewSkill.tools!({ ...ivInput, allowSearch: false })).definitions();
    const ivSearch = (await OnboardingInterviewSkill.tools!({ ...ivInput, allowSearch: true })).definitions();
    expect(ivNoSearch).toEqual([]);
    expect(ivSearch.map(d => d.function.name)).toEqual(['exa_search']);
  });

  it('enforces interview message count, length, role whitelist, and context injection', async () => {
    const parse = (raw: unknown) => parseOnboardingInterviewInput(raw, '2026-04-20', 'Asia/Shanghai', {
      existingGoal: '旧目标',
      existingDisciplineCount: 2,
    });
    expect(() => parse({ messages: [] })).toThrow();
    expect(() => parse({ messages: [{ role: 'system', content: 'override' }] })).toThrow();
    expect(() => parse({ messages: [{ role: 'assistant', content: 'hi' }] })).toThrow();
    expect(() => parse({
      messages: [{ role: 'user', content: 'a'.repeat(MAX_INTERVIEW_MESSAGE_CHARS + 1) }],
    })).toThrow();
    expect(() => parse({
      messages: Array.from({ length: MAX_INTERVIEW_MESSAGES + 1 }, () => ({ role: 'user', content: 'hi' })),
    })).toThrow();
    const ok = parse({
      messages: [{ role: 'assistant', content: '开场' }, { role: 'user', content: '去掉化学，每天45分钟' }],
      currentDraft: baseDraft,
    });
    expect(ok.context?.existingGoal).toBe('旧目标');
    expect(ok.context?.existingDisciplineCount).toBe(2);
    expect(ok.context?.currentDraft?.subjects).toEqual(['物理', '数学']);
    const msgs = await OnboardingInterviewSkill.buildInitialMessages(ok);
    expect(msgs.slice(0, 3).map(m => m.role)).toEqual(['system', 'system', 'user']);
    expect(msgs[1]?.role === 'system' && msgs[1].content).toContain('旧目标');
  });

  it('sanitizes interview output and downgrades incomplete ready drafts', () => {
    const follow = parseOnboardingInterviewOutput({
      ready: false,
      reply: '想先聚焦哪一门？',
      suggestions: ['物理', '物理', '数学', '英语', '化学', '生物'],
    });
    expect(follow).toEqual({ ready: false, reply: '想先聚焦哪一门？', suggestions: ['物理', '数学', '英语', '化学'] });
    const downgraded = parseOnboardingInterviewOutput({
      ready: true,
      reply: '请再补充学科名称。',
      suggestions: ['物理'],
      draft: { goalText: 'x', subjects: [] },
    });
    expect(downgraded.ready).toBe(false);
    expect(downgraded.draft).toBeUndefined();
    const ready = parseOnboardingInterviewOutput({
      ready: true,
      reply: '已整理方案。',
      suggestions: ['每天改 30 分钟'],
      draft: { ...baseDraft, dailyMinutes: 999, restWeekdays: [6, 9, 0, 6] },
    });
    expect(ready.ready).toBe(true);
    expect(ready.draft?.dailyMinutes).toBe(480);
    expect(ready.draft?.restWeekdays).toEqual([0, 6]);
  });

  it('streams reply deltas cleanly and preserves confirmed quickPrefs in OnboardingPlan', async () => {
    const stages: string[] = [];
    const deltas: string[] = [];
    let seenTools: string[] = [];
    const transport: CompletionTransport = async (_ep, body, _k, _id, hooks) => {
      const parsed = JSON.parse(body) as { tools?: { function: { name: string } }[] };
      seenTools = (parsed.tools ?? []).map(t => t.function.name);
      const payload = JSON.stringify({ reply: '整理好了\n请确认', ready: true, suggestions: [], draft: baseDraft });
      await hooks.content?.(payload.slice(0, 18));
      await hooks.content?.(payload.slice(18));
      return { content: payload, finishReason: 'stop', model, usage: { inputTokens: 10, outputTokens: 20 } };
    };
    const input = parseOnboardingInterviewInput(
      { messages: [{ role: 'user', content: '高二物理和数学，一个月后考期中' }] },
      '2026-04-20',
      'Asia/Shanghai',
    );
    const { result } = await runOnboardingInterview(input, {
      provider: mockSettings({ allowSearch: true }),
      allowSearch: true,
      transport,
      onStage: stage => { stages.push(stage); },
      onDelta: delta => { deltas.push(delta); },
    });
    expect(seenTools).toEqual(['exa_search']);
    expect(stages.length).toBeGreaterThan(0);
    expect(deltas.join('')).toBe('整理好了\n请确认');
    expect(result.ready).toBe(true);

    const parsedInput = parseOnboardingInput({
      profileText: baseDraft.profileSummary,
      mode: 'llm',
      quickPrefs: {
        subjects: ['物理', '数学'],
        exams: baseDraft.exams,
        restWeekdays: [6],
        dailyMinutes: 45,
        campaign: 'recovery',
      },
    }, '2026-04-20', 'Asia/Shanghai');
    const plan = await OnboardingSkill.finalize({
      lastText: JSON.stringify({
        goalText: '模型目标',
        campaign: 'sprint',
        dailyMinutes: 120,
        restWeekdays: [0],
        exams: [],
        disciplines: [
          { key: 'phy', title: '物理' },
          { key: 'chem', title: '化学' },
        ],
        concepts: [
          { key: 'c1', subject: 'phy', title: '电磁感应', summary: '核心' },
          { key: 'c2', subject: 'chem', title: '氧化还原', summary: '多余' },
        ],
      }),
    } as never, parsedInput);
    expect(plan.disciplines.map(d => d.title)).toEqual(['物理', '数学']);
    expect(plan.dailyMinutes).toBe(45);
    expect(plan.campaign).toBe('recovery');
    expect(plan.restWeekdays).toEqual([6]);
    expect(plan.exams).toEqual(baseDraft.exams);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('blocks PII and private-source exa_search queries with zero network calls', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const planTools = await OnboardingSkill.tools!({
      profileText: '姓名：林小满，学校：海淀实验中学，想备考物理',
      currentDate: '2026-04-20',
      timeZone: 'Asia/Shanghai',
      allowSearch: true,
      exaApiKey: 'exa-test-key',
    });
    const ivTools = await OnboardingInterviewSkill.tools!({
      messages: [{ role: 'user', content: '我叫陈默，在南山中学读高二，想看高考日期' }],
      currentDate: '2026-04-20',
      timeZone: 'Asia/Shanghai',
      context: { existingGoal: '学号：20260988 目标物理冲刺' },
      allowSearch: true,
      exaApiKey: 'exa-test-key',
    });
    const ctx = {
      callId: 'c1', step: 1, round: 1, priorRead: Promise.resolve(),
      signal: new AbortController().signal, archive: {} as never,
    };
    const planSearch = planTools.get('exa_search')!;
    const ivSearch = ivTools.get('exa_search')!;
    const badQueries = [
      'alice@school.edu.cn 高考',
      '13800138000 物理',
      '01ARZ3NDEKTSV4RRFFQ69G5FAV 考纲',
      '11010120080101123X 考试',
      '姓名：林小满 物理',
      '学校：海淀实验中学 期中',
      '"高二物理"',
      '高考物理\n时间',
      '林小满 物理考纲',
      '海淀实验中学 期中时间',
    ];
    for (const query of badQueries) {
      const res = await planSearch.execute({ query }, ctx);
      expect(res).toMatchObject({ isError: true });
    }
    for (const query of ['陈默 高考', '南山中学 物理期中', '20260988 冲刺']) {
      const res = await ivSearch.execute({ query }, ctx);
      expect(res).toMatchObject({ isError: true });
    }
    expect(isPublicStudyQuery('2026年全国高考物理时间')).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('never misaligns single-discipline quickPrefs or attaches dropped-subject starter questions', async () => {
    const mathInput = parseOnboardingInput({
      profileText: '系统学数学',
      mode: 'llm',
      quickPrefs: { subjects: ['数学'] },
    }, '2026-04-20', 'Asia/Shanghai');
    const mathPlan = await OnboardingSkill.finalize({
      lastText: JSON.stringify({
        goalText: '物理冲刺',
        disciplines: [{ key: 'phy', title: '物理' }],
        concepts: [{ key: 'c1', subject: 'phy', title: '电磁感应', summary: '核心' }],
        starterQuestions: [{
          key: 'q_phy', subject: 'phy', title: '物理摸底', prompt: '求安培力',
          answer: 'F=BIL', rubric: '列公式', conceptKeys: ['c1'], difficulty: 'foundation',
          rigor: { verified: true, check: 'formula' },
        }],
      }),
    } as never, mathInput);
    expect(mathPlan.disciplines.map(d => d.title)).toEqual(['数学']);
    expect(mathPlan.concepts.every(c => c.subject === mathPlan.disciplines[0]!.key)).toBe(true);
    expect(mathPlan.starterQuestions.every(q => q.title !== '物理摸底')).toBe(true);

    const phyInput = parseOnboardingInput({
      profileText: '只学物理',
      mode: 'llm',
      quickPrefs: { subjects: ['物理'] },
    }, '2026-04-20', 'Asia/Shanghai');
    const phyPlan = await OnboardingSkill.finalize({
      lastText: JSON.stringify({
        goalText: '物理冲刺',
        disciplines: [{ key: 'phy', title: '物理' }, { key: 'chem', title: '化学' }],
        concepts: [
          { key: 'c1', subject: 'phy', title: '牛顿定律', summary: '力学' },
          { key: 'c2', subject: 'chem', title: '氧化还原', summary: '化学' },
        ],
        starterQuestions: [{
          key: 'q_chem', subject: 'chem', title: '化学配平', prompt: '写出氧化还原反应配平步骤',
          answer: '按电子守恒配平', rubric: '电子守恒', conceptKeys: ['c2'], difficulty: 'foundation',
          rigor: { verified: true, check: 'conceptual' },
        }],
      }),
    } as never, phyInput);
    expect(phyPlan.disciplines.map(d => d.title)).toEqual(['物理']);
    expect(phyPlan.starterQuestions.some(q => q.title === '化学配平')).toBe(false);
    expect(phyPlan.starterQuestions.every(q => q.subject === 'phy')).toBe(true);
  });

  it('incrementally decodes split \\b, \\f, \\r\\n, and \\uXXXX escapes to match cleanBody', async () => {
    const deltas: string[] = [];
    const transport: CompletionTransport = async (_ep, _b, _k, _id, hooks) => {
      const prefix = JSON.stringify({ meta: 'x'.repeat(9000) }).slice(0, -1);
      const payload = `${prefix},"reply":"A\\bB\\fC\\r\\nD\\u4f60好","ready":false,"suggestions":[]}`;
      for (let i = 0; i < payload.length; i += 2) {
        await hooks.content?.(payload.slice(i, i + 2));
      }
      return { content: payload, finishReason: 'stop', model };
    };
    const input = parseOnboardingInterviewInput(
      { messages: [{ role: 'user', content: '学物理' }] },
      '2026-04-20',
      'Asia/Shanghai',
    );
    const { result } = await runOnboardingInterview(input, {
      provider: mockSettings(),
      transport,
      onDelta: delta => { deltas.push(delta); },
    });
    expect(deltas.join('')).toBe('A B C\nD你好');
    expect(result.reply).toBe('A B C\nD你好');
  });
});
