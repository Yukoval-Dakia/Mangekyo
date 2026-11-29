import { describe, expect, it } from 'vitest';
import {
  extractJsonObject,
  OnboardingAgentError,
  proposeOnboardingWithAgent,
  type OnboardingAgentInput,
  type OnboardingStreamEvent,
  type OnboardingTransport,
} from './onboarding-agent.ts';
import type { TeachingProvider } from './provider.ts';
import { createOnboardingToolExecutor, createOnboardingToolState } from './onboarding-tools.ts';

const provider: TeachingProvider = { baseUrl: 'http://127.0.0.1:3425/v1', apiKey: 'test-key', protocol: 'openai', model: 'auto/deepseek-v4.1-flash' };
const sampleInput: OnboardingAgentInput = {
  profileText: '我是大三软件工程学生，准备明年12月考计算机 408，每天晚上有 90 分钟。',
  currentDate: '2026-11-23',
  timeZone: 'Asia/Shanghai',
  quickPrefs: { dailyMinutes: 90, campaign: 'steady' },
};

const validDraft = {
  learnerSummary: { headline: '计算机 408 备考', stage: '大学本科', regionOrSchool: '未指定', selectedSubjects: ['数据结构', '操作系统'], inferredPeriod: '大三上学期中后段', dailyMinutes: 90, teachingStyle: '先原理后刷题' },
  examStatus: {
    completedExams: [{ subject: '程序设计基础', examName: '本科先修课', status: 'completed', confidence: 'needs_confirm', reason: '按大三阶段常规培养方案推断，请核对。' }],
    upcomingExams: [{ id: 'exam-408', title: '全国硕士研究生招生考试 408', date: '2027-12-25', dateCertainty: 'estimated', scope: ['数据结构', '操作系统'], weights: [{ topic: '数据结构', weight: 50 }, { topic: '操作系统', weight: 50 }], note: '按历年12月下旬估算' }],
  },
  studyPlan: { goalText: '一年内打牢 408 核心基础并完成两轮真题', campaign: 'steady', dailyWindow: { weekday: null, start: 1200, end: 1290, label: '晚间自习' }, progressTopics: [{ topic: '二叉树与图遍历', stage: 'current' }], companionMemo: '大三软工，备考408，晚间90分钟。', preferenceNotes: ['先讲直觉再推公式'] },
  disciplines: [{ key: 'cs408', title: '计算机学科专业基础 408', learningScope: '数据结构、组成原理、操作系统、计网', mastery: '能独立分析复杂度与并发问题', assessment: ['选择与综合应用题'], boundaries: ['不替写完整作业'] }],
  knowledgeGraph: {
    concepts: [{ key: 'ds-tree', subject: '数据结构', title: '二叉树遍历', summary: '前中后序与层序遍历及递归/栈实现', semesterTag: '基础阶段', selected: true }],
    edges: [],
  },
  starterQuestions: [{ key: 'q1', subject: '数据结构', title: '满二叉树结点数', prompt: '高度为 $h$ 的满二叉树共有多少个结点？', answer: '$2^h - 1$', rubric: '给出 $2^h - 1$ 且说明等比求和依据', conceptKeys: ['ds-tree'], difficulty: 'foundation', selected: true }],
  meta: { generatedAt: '', currentDate: '2026-11-23', timeZone: 'Asia/Shanghai', source: 'llm', honestyNote: '考试日期按历年规律估算，请核对。' },
};

describe('onboarding-agent', () => {
  it('extracts JSON from plain text, fenced markdown, and thinking-wrapped prose', () => {
    expect(extractJsonObject('<think>reasoning</think>\n```json\n{"a":1,"b":"x}y"}\n```')).toEqual({ a: 1, b: 'x}y' });
    expect(extractJsonObject('结果如下：{"ok":true,"nested":{"k":"{v}"}} 完毕')).toEqual({ ok: true, nested: { k: '{v}' } });
    expect(extractJsonObject('not json at all')).toBeNull();
  });

  it('repairs unescaped single-backslash LaTeX commands without breaking valid escapes', () => {
    const raw = '{"formula":"$\\Delta H = \\sin\\alpha + \\sqrt{2gh} + \\vec{v} + \\underline{x}$","escaped":"\\\\Delta\\n\\u0041"}';
    expect(extractJsonObject(raw)).toEqual({
      formula: '$\\Delta H = \\sin\\alpha + \\sqrt{2gh} + \\vec{v} + \\underline{x}$',
      escaped: '\\Delta\nA',
    });
  });

  it('injects exact date/weekday/timezone, supports anthropic protocol, and reports usage', async () => {
    let seenBody = '';
    let seenEndpoint = '';
    const transport: OnboardingTransport = async (endpoint, body) => {
      seenEndpoint = endpoint;
      seenBody = body;
      return {
        model: 'claude-sonnet-4-5',
        content: '```json\n' + JSON.stringify(validDraft) + '\n```',
        usage: { prompt_tokens: 420, completion_tokens: 980, total_tokens: 1400 },
      };
    };
    let tick = 1_700_000_000_000;
    const result = await proposeOnboardingWithAgent(sampleInput, {
      provider: { baseUrl: 'https://api.example.test/v1', apiKey: 'sk-ant', protocol: 'anthropic', model: 'claude-sonnet-4-5', reasoningEffort: 'high' },
      transport,
      now: () => new Date((tick += 250)),
    });
    expect(seenEndpoint).toBe('https://api.example.test/v1/messages');
    const sent = JSON.parse(seenBody);
    expect(sent.reasoning_effort).toBe('high');
    expect(sent.max_tokens).toBe(8192);
    expect(Array.isArray(sent.tools)).toBe(true);
    expect(sent.tools.map((t: { function: { name: string } }) => t.function.name)).toEqual(
      expect.arrayContaining(['web_search', 'verify_python', 'submit_profile_and_exams', 'submit_disciplines_and_plan', 'submit_knowledge_graph', 'submit_starter_questions', 'inspect_draft', 'finalize_onboarding_plan']),
    );
    expect(seenBody).toContain('14–22 个');
    expect(seenBody).toContain('6–8 道');
    expect(seenBody).toContain('2026-11-23（星期一 / Monday）');
    expect(seenBody).toContain('Asia/Shanghai');
    expect(result.proposal.meta.model).toBe('claude-sonnet-4-5');
    expect(result.proposal.meta.source).toBe('llm');
    expect(result.usage).toEqual({ model: 'claude-sonnet-4-5', reportedModel: 'claude-sonnet-4-5', inputTokens: 420, outputTokens: 980, durationMs: 250 });

    let defaultBody = '';
    await proposeOnboardingWithAgent(sampleInput, {
      provider: { ...provider, reasoningEffort: 'default' },
      transport: async (_ep, body) => { defaultBody = body; return { model: provider.model, content: JSON.stringify(validDraft) }; },
    });
    expect(JSON.parse(defaultBody).reasoning_effort).toBeUndefined();
  });

  it('performs one targeted JSON repair retry on truncation or syntax error and accumulates tokens', async () => {
    let calls = 0;
    const transport: OnboardingTransport = async (_ep, body) => {
      calls++;
      if (calls === 1) {
        return { model: 'lobster/deepseek-flash', truncated: true, usage: { prompt_tokens: 300, completion_tokens: 1000 } };
      }
      expect(body).toContain('输出达到长度上限被截断');
      return { model: 'lobster/deepseek-flash', content: JSON.stringify(validDraft), usage: { prompt_tokens: 500, completion_tokens: 700 } };
    };
    const result = await proposeOnboardingWithAgent(sampleInput, { provider, transport });
    expect(calls).toBe(2);
    expect(result.usage.inputTokens).toBe(800);
    expect(result.usage.outputTokens).toBe(1700);
    expect(result.proposal.starterQuestions).toHaveLength(1);
  });

  it('streams real thinking, monotonic stages, and incremental findings during JSON generation', async () => {
    const events: OnboardingStreamEvent[] = [];
    const full = JSON.stringify(validDraft);
    const transport: OnboardingTransport = async (_ep, _body, _key, _rid, hooks) => {
      hooks.model?.('deepseek-v4.1-flash');
      await hooks.thinking?.('分析学习者背景并规划408路线');
      const mid = full.indexOf('"knowledgeGraph"');
      await hooks.content?.(full.slice(0, mid));
      await hooks.content?.(full);
      return { model: 'deepseek-v4.1-flash', content: full, usage: { prompt_tokens: 100, completion_tokens: 200 } };
    };
    await proposeOnboardingWithAgent(sampleInput, { provider, transport, onEvent: e => { events.push(e); } });
    expect(events.some(e => e.event === 'thinking' && e.data.delta.includes('规划408路线'))).toBe(true);
    expect(events.flatMap(e => e.event === 'stage' && e.data.status === 'active' ? [e.data.stage] : []))
      .toEqual(['connect', 'profile_exams', 'disciplines_plan', 'knowledge_graph', 'starter_questions', 'verify']);
    expect(events.flatMap(e => e.event === 'finding' ? [`${e.data.kind}:${e.data.label}`] : []))
      .toEqual(expect.arrayContaining(['subject:数据结构', 'exam:全国硕士研究生招生考试 408', 'goal:一年内打牢 408 核心基础并完成两轮真题', 'discipline:计算机学科专业基础 408', 'concept:二叉树遍历', 'question:满二叉树结点数']));
  });

  it('executes multi-step research, Python verification, and staged submission tools cleanly', async () => {
    const events: OnboardingStreamEvent[] = [];
    const searches: string[] = [];
    const scripts: string[] = [];
    let round = 0;
    const transport: OnboardingTransport = async () => {
      round += 1;
      if (round === 1) {
        return {
          model: 'deepseek-v4.1-flash',
          toolCalls: [{ id: 'c1', type: 'function', function: { name: 'web_search', arguments: JSON.stringify({ query: '2027 计算机 408 考试大纲' }) } }],
          usage: { prompt_tokens: 100, completion_tokens: 40 },
        };
      }
      if (round === 2) {
        return {
          model: 'deepseek-v4.1-flash',
          toolCalls: [
            { id: 'c2', type: 'function', function: { name: 'submit_profile_and_exams', arguments: JSON.stringify({ learnerSummary: validDraft.learnerSummary, examStatus: validDraft.examStatus }) } },
            { id: 'c3', type: 'function', function: { name: 'submit_disciplines_and_plan', arguments: JSON.stringify({ disciplines: validDraft.disciplines, studyPlan: validDraft.studyPlan }) } },
          ],
          usage: { prompt_tokens: 200, completion_tokens: 180 },
        };
      }
      if (round === 3) {
        return {
          model: 'deepseek-v4.1-flash',
          toolCalls: [
            { id: 'c4', type: 'function', function: { name: 'submit_knowledge_graph', arguments: JSON.stringify(validDraft.knowledgeGraph) } },
            { id: 'c5', type: 'function', function: { name: 'verify_python', arguments: JSON.stringify({ code: 'print(2**4 - 1)' }) } },
          ],
          usage: { prompt_tokens: 260, completion_tokens: 150 },
        };
      }
      return {
        model: 'deepseek-v4.1-flash',
        toolCalls: [
          { id: 'c6', type: 'function', function: { name: 'submit_starter_questions', arguments: JSON.stringify({ starterQuestions: validDraft.starterQuestions }) } },
          { id: 'c7', type: 'function', function: { name: 'finalize_onboarding_plan', arguments: JSON.stringify({ honestyNote: '已通过 Exa 核对考纲，考试具体日期估算待确认。' }) } },
        ],
        usage: { prompt_tokens: 300, completion_tokens: 140 },
      };
    };
    const result = await proposeOnboardingWithAgent(sampleInput, {
      provider,
      transport,
      searchTool: async q => { searches.push(q); return '408 涵盖数据结构、组成原理、操作系统、计网'; },
      pythonTool: async code => { scripts.push(code); return '15'; },
      onEvent: e => { events.push(e); },
    });
    expect(round).toBe(4);
    expect(searches).toEqual(['2027 计算机 408 考试大纲']);
    expect(scripts).toEqual(['print(2**4 - 1)']);
    expect(result.proposal.meta.honestyNote).toContain('Exa');
    expect(result.usage.inputTokens).toBe(860);
    expect(events.some(e => e.event === 'finding' && e.data.kind === 'search')).toBe(true);
    expect(events.some(e => e.event === 'finding' && e.data.kind === 'verify')).toBe(true);

    // Plain-text endpoints rejecting `tools` with HTTP 400 automatically retry toolless JSON.
    let toollessCalls = 0;
    const fallbackRes = await proposeOnboardingWithAgent(sampleInput, {
      provider,
      transport: async (_ep, body) => {
        toollessCalls += 1;
        const parsed = JSON.parse(body);
        if (parsed.tools) return { rejectedHttpStatus: 400 };
        return { model: 'plain-text-model', content: JSON.stringify(validDraft) };
      },
    });
    expect(toollessCalls).toBe(2);
    expect(fallbackRes.proposal.meta.model).toBe('plain-text-model');
  });

  it('maps missing provider, HTTP rejection, timeout, and double parse failure to structured OnboardingAgentError', async () => {
    await expect(proposeOnboardingWithAgent(sampleInput, { provider: null })).rejects.toMatchObject({ name: 'OnboardingAgentError', code: 'model_unavailable' });
    await expect(proposeOnboardingWithAgent(sampleInput, {
      provider, transport: async () => ({ rejectedHttpStatus: 401 }),
    })).rejects.toMatchObject({ name: 'OnboardingAgentError', code: 'model_unavailable' });
    await expect(proposeOnboardingWithAgent(sampleInput, {
      provider, timeoutMs: 50, transport: () => new Promise(() => {}),
    })).rejects.toMatchObject({ name: 'OnboardingAgentError', code: 'timeout' });
    await expect(proposeOnboardingWithAgent(sampleInput, {
      provider, transport: async () => ({ model: 'auto/deepseek-v4.1-flash', content: '{broken json' }),
    })).rejects.toThrow(OnboardingAgentError);
    await expect(proposeOnboardingWithAgent(sampleInput, {
      provider, transport: async () => ({ model: 'auto/deepseek-v4.1-flash', content: '{broken json' }),
    })).rejects.toMatchObject({ code: 'model_failed' });
  });

  it('supports iterative mode=merge upserts, inspect_draft balance warnings, and structured parts', async () => {
    const state = createOnboardingToolState();
    const { execute } = createOnboardingToolExecutor({
      state,
      emitter: { setStage: async () => {}, finding: async () => {} },
      allowSearch: false,
      allowPythonVerify: false,
    });
    await execute('submit_profile_and_exams', { learnerSummary: validDraft.learnerSummary, examStatus: validDraft.examStatus });
    await execute('submit_disciplines_and_plan', {
      disciplines: [
        { key: 'phy', title: '物理', learningScope: '电磁学', mastery: '推导', assessment: ['计算'], boundaries: ['独立'] },
        { key: 'pol', title: '思想政治', learningScope: '必修一至四', mastery: '辨析', assessment: ['材料题'], boundaries: ['独立'] },
      ],
      studyPlan: validDraft.studyPlan,
    });
    const g1 = JSON.parse(await execute('submit_knowledge_graph', {
      concepts: Array.from({ length: 6 }, (_, i) => ({ key: `phy-${i}`, subject: '物理', title: `物理模块${i}`, summary: '骨架', semesterTag: '高二上', selected: true })),
      edges: [{ fromKey: 'phy-0', toKey: 'phy-1', kind: 'prereq_of', rationale: '先修' }],
    }));
    expect(g1.balanceWarnings?.length).toBeGreaterThan(0);

    const g2 = JSON.parse(await execute('submit_knowledge_graph', {
      mode: 'merge',
      concepts: [
        { key: 'phy-0', subject: '物理', title: '力学与运动规律', summary: '已修订', semesterTag: '高二上', selected: true },
        { key: 'pol-1', subject: '思想政治', title: '哲学与文化', summary: '唯物论与辩证法', semesterTag: '高二上', selected: true },
        { key: 'pol-2', subject: '思想政治', title: '经济与社会', summary: '市场与宏观调控', semesterTag: '高二上', selected: true },
        { key: 'pol-3', subject: '思想政治', title: '政治与法治', summary: '制度与依法治国', semesterTag: '高二上', selected: true },
      ],
      edges: [{ fromKey: 'pol-1', toKey: 'pol-2', kind: 'related_to', rationale: '关联' }],
    }));
    expect(g2.conceptCount).toBe(9);
    expect(g2.edgeCount).toBe(2);
    expect(g2.subjectCounts).toEqual({ 物理: 6, 思想政治: 3 });
    expect(g2.balanceWarnings).toBeUndefined();

    const flatRes = JSON.parse(await execute('submit_starter_questions', {
      starterQuestions: [{
        key: 'q-mag',
        subject: '物理',
        title: '匀强磁场圆周运动',
        prompt: '一个电子垂直射入匀强磁场。(1) 求半径；(2) 速度大小是否改变？',
        answer: '略',
        rubric: '略',
        conceptKeys: ['phy-0'],
        difficulty: 'core',
        selected: true,
      }],
    }));
    expect(flatRes.structureWarnings?.length).toBe(1);

    const structuredRes = JSON.parse(await execute('submit_starter_questions', {
      mode: 'merge',
      starterQuestions: [{
        key: 'q-mag',
        subject: '物理',
        title: '匀强磁场圆周运动',
        prompt: '一个电子以 $v = 2.0 \\times 10^6\\text{ m/s}$ 垂直射入匀强磁场，不计重力。',
        answer: '',
        rubric: '',
        parts: [
          { key: 'part-1', label: '(1)', prompt: '求半径 $r$ 与周期 $T$', answer: '$r = 2.3 \\times 10^{-5}\\text{ m}$', rubric: '列式 $evB = mv^2/r$' },
          { key: 'part-2', label: '(2)', prompt: '速度大小是否改变？', answer: '不改变', rubric: '洛伦兹力不做功' },
        ],
        conceptKeys: ['phy-0'],
        difficulty: 'core',
        selected: true,
      }],
    }));
    expect(structuredRes.structureWarnings).toBeUndefined();
    const q = (state.starterQuestions?.[0] ?? {}) as { prompt: string; parts?: { label: string; prompt: string; answer: string }[] };
    expect(q.prompt).toContain('不计重力');
    expect(q.prompt).not.toContain('(1)');
    expect(q.parts).toHaveLength(2);
    expect(q.parts?.[0]).toMatchObject({ label: '(1)', prompt: '求半径 $r$ 与周期 $T$', answer: '$r = 2.3 \\times 10^{-5}\\text{ m}$' });

    const draft = JSON.parse(await execute('inspect_draft', {}));
    expect(draft.ok).toBe(true);
    expect(draft.missingSections).toEqual([]);
    expect(draft.structuredMultiPartCount).toBe(1);
    expect(draft.warnings).toEqual([]);
  });
});
