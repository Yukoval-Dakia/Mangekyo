import { describe, expect, it } from 'vitest';
import type { CompletionTransport } from '@mangekyo/executor-llm-transport';
import {
  buildManualOnboardingPlan, MAX_INTERVIEW_MESSAGE_CHARS, MAX_INTERVIEW_MESSAGES, OnboardingInterviewSkill,
  OnboardingSkill, parseOnboardingInput, parseOnboardingInterviewInput, parseOnboardingInterviewOutput,
  runOnboardingInterview,
} from './onboarding-skill.ts';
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

const physics = { key: 'phy', title: '物理' };
const chemistry = { key: 'chem', title: '化学' };
const induction = { key: 'c1', subject: 'phy', title: '电磁感应', summary: '核心' };
const redox = { key: 'c2', subject: 'chem', title: '氧化还原', summary: '多余' };
const modelSubjects = { disciplines: [physics, chemistry], concepts: [induction, redox] };
const calendar = { currentDate: '2026-04-20', timeZone: 'Asia/Shanghai' };
const interviewInput = (content: string) => parseOnboardingInterviewInput({
  messages: [{ role: 'user', content }],
}, calendar.currentDate, calendar.timeZone);

async function streamInterview(prompt: string, chunks: string[], allowSearch = false) {
  const stages: string[] = [];
  const deltas: string[] = [];
  let seenTools: string[] = [];
  const transport: CompletionTransport = async (_ep, body, _k, _id, hooks) => {
    const parsed = JSON.parse(body) as { tools?: { function: { name: string } }[] };
    seenTools = (parsed.tools ?? []).map(t => t.function.name);
    for (const chunk of chunks) await hooks.content?.(chunk);
    const usage = { inputTokens: 10, outputTokens: 20 };
    return { content: chunks.join(''), finishReason: 'stop', model, ...(allowSearch && { usage }) };
  };
  const { result } = await runOnboardingInterview(interviewInput(prompt), {
    provider: mockSettings({ allowSearch }), allowSearch, transport,
    onStage: stage => { stages.push(stage); },
    onDelta: delta => { deltas.push(delta); },
  });
  return { result, seenTools, stages, reply: deltas.join('') };
}

const confirmedInput = (
  subjects: string[], exams = baseDraft.exams, prefs = {}, profileText = subjects.join('、') + '起步',
) => parseOnboardingInput({ profileText, mode: 'llm', quickPrefs: { subjects, exams, ...prefs } },
  calendar.currentDate, calendar.timeZone);
const finalized = (input: ReturnType<typeof confirmedInput>, output: object) =>
  OnboardingSkill.finalize({ lastText: JSON.stringify(output) } as never, input);

describe('onboarding agent budgets, tools, and protocol', () => {
  it.each([5, 6])('MAN-499 keeps %i confirmed subjects and each exam scope after a four-subject draft', async count => {
    const subjects = ['A', 'B', 'C', 'D', 'E', 'F'].slice(0, count);
    const scopes = [[subjects.at(-1)!, 'C'], subjects, []];
    const exams = scopes.map((s, i) => ({ title: 'X', date: `2027-01-0${i + 1}`, subjects: s }));
    const parse = (s: string[]) => confirmedInput(s, exams);
    const input = parse(['A', ...subjects]);
    expect(() => parse('ABCDEFG'.split(''))).toThrow();
    const four = buildManualOnboardingPlan(parse(subjects.slice(0, 4)));
    const model = await finalized(input, { ...four, exams: [] });
    for (const plan of [model, buildManualOnboardingPlan(input)]) {
      expect(plan.disciplines.map(d => d.title)).toEqual(subjects);
      expect(plan.concepts.map(c => c.subject)).toEqual(plan.disciplines.map(d => d.key));
      expect(plan.starterQuestions).toHaveLength(4);
      expect(plan.exams).toEqual(exams);
    }
  });
  it('uses AgentBudgets.brief and gates exa_search by allowSearch', async () => {
    for (const skill of [OnboardingSkill, OnboardingInterviewSkill]) {
      expect([skill.maxRounds, skill.toolCallBudget]).toEqual([7, 6]);
    }
    for (const allowSearch of [false, true]) {
      const enabled = allowSearch ? ['exa_search'] : [];
      const plan = await OnboardingSkill.tools!({ ...calendar, profileText: '高二物理', allowSearch });
      const chat = await OnboardingInterviewSkill.tools!({ ...interviewInput('准备高考'), allowSearch });
      expect(plan.definitions().map(d => d.function.name)).toEqual(['run_sandbox', ...enabled]);
      expect(chat.definitions().map(d => d.function.name)).toEqual(enabled);
    }
  });

  it('enforces interview message count, length, role whitelist, and context injection', async () => {
    const context = { existingGoal: '旧目标', existingDisciplineCount: 2 };
    const parse = (raw: unknown) =>
      parseOnboardingInterviewInput(raw, calendar.currentDate, calendar.timeZone, context);
    for (const messages of [
      [], [{ role: 'system', content: 'override' }], [{ role: 'assistant', content: 'hi' }],
      [{ role: 'user', content: 'a'.repeat(MAX_INTERVIEW_MESSAGE_CHARS + 1) }],
      Array.from({ length: MAX_INTERVIEW_MESSAGES + 1 }, () => ({ role: 'user', content: 'hi' })),
    ]) expect(() => parse({ messages })).toThrow();
    const ok = parse({
      messages: [{ role: 'assistant', content: '开场' }, { role: 'user', content: '去掉化学，每天45分钟' }],
      currentDraft: baseDraft,
    });
    expect(ok.context).toMatchObject({ ...context, currentDraft: { subjects: ['物理', '数学'] } });
    const msgs = await OnboardingInterviewSkill.buildInitialMessages(ok);
    expect(msgs.slice(0, 3).map(m => m.role)).toEqual(['system', 'system', 'user']);
    expect(msgs[1]?.role === 'system' && msgs[1].content).toContain('旧目标');
  });

  it('sanitizes interview output and downgrades incomplete ready drafts', () => {
    const reply = '想先聚焦哪一门？';
    const suggestions = ['物理', '物理', '数学', '英语', '化学', '生物'];
    const follow = parseOnboardingInterviewOutput({ ready: false, reply, suggestions });
    expect(follow).toEqual({ ready: false, reply, suggestions: ['物理', '数学', '英语', '化学'] });
    const output = (draft: object) => parseOnboardingInterviewOutput({ ready: true, reply, suggestions, draft });
    expect(output({ goalText: 'x', subjects: [] })).toEqual(follow);
    expect(output({ ...baseDraft, dailyMinutes: 999, restWeekdays: [6, 9, 0, 6] }))
      .toMatchObject({ ready: true, draft: { dailyMinutes: 480, restWeekdays: [0, 6] } });
  });

  it('streams reply deltas cleanly and preserves confirmed quickPrefs in OnboardingPlan', async () => {
    const payload = JSON.stringify({ reply: '整理好了\n请确认', ready: true, suggestions: [], draft: baseDraft });
    const { result, stages, seenTools, reply } = await streamInterview(
      '高二物理和数学，一个月后考期中', [payload.slice(0, 18), payload.slice(18)], true,
    );
    expect(seenTools).toEqual(['exa_search']);
    expect(stages.length).toBeGreaterThan(0);
    expect(reply).toBe('整理好了\n请确认');
    expect(result.ready).toBe(true);

    const { subjects, exams, restWeekdays } = baseDraft;
    const prefs = { restWeekdays, dailyMinutes: 45, campaign: 'recovery' };
    const plan = await finalized(confirmedInput(subjects, exams, prefs, baseDraft.profileSummary), {
      ...modelSubjects, goalText: '模型目标', campaign: 'sprint', dailyMinutes: 120, restWeekdays: [0], exams: [],
    });
    expect(plan.disciplines.map(d => d.title)).toEqual(['物理', '数学']);
    expect(plan).toMatchObject({ ...prefs, exams });
  });

  it.each([
    {
      selected: '数学', disciplines: [physics], concepts: [induction],
      question: { title: '物理摸底', subject: 'phy', prompt: '求安培力', answer: 'F=BIL', rubric: '列公式' },
      concept: 'c1', check: 'formula',
    },
    {
      selected: '物理', disciplines: modelSubjects.disciplines,
      concepts: [{ ...induction, title: '牛顿定律', summary: '力学' }, { ...redox, summary: '化学' }],
      question: {
        title: '化学配平', subject: 'chem', prompt: '写出氧化还原反应配平步骤', answer: '按电子守恒配平', rubric: '电子守恒',
      },
      concept: 'c2', check: 'conceptual',
    },
  ])('keeps only $selected without attaching dropped questions', async sample => {
    const { selected, disciplines, concepts, question, concept, check } = sample;
    const plan = await finalized(confirmedInput([selected], []), {
      goalText: '物理冲刺', disciplines, concepts,
      starterQuestions: [{
        ...question, key: 'q_' + question.subject, conceptKeys: [concept], difficulty: 'foundation',
        rigor: { verified: true, check },
      }],
    });
    expect(plan.disciplines.map(d => d.title)).toEqual([selected]);
    const key = selected === '物理' ? 'phy' : plan.disciplines[0]!.key;
    expect(plan.concepts.map(c => c.subject)).toEqual([key]);
    expect(plan.starterQuestions).toMatchObject([{ subject: key, title: expect.not.stringMatching(question.title) }]);
  });

  it('incrementally decodes split \\b, \\f, \\r\\n, and \\uXXXX escapes to match cleanBody', async () => {
    const prefix = JSON.stringify({ meta: 'x'.repeat(9000) }).slice(0, -1);
    const payload = `${prefix},"reply":"A\\bB\\fC\\r\\nD\\u4f60好","ready":false,"suggestions":[]}`;
    const { result, reply } = await streamInterview('学物理', payload.match(/[\s\S]{1,2}/g)!);
    expect(reply).toBe('A B C\nD你好');
    expect(result.reply).toBe('A B C\nD你好');
  });
});
