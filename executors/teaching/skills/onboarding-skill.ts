import {
  AgentBudgets, cleanText, extractJsonObject, formatCurrentDatePrompt, isRecord, runAgent, stringList, ToolRegistry,
  type AgentSpec, type AgentUsage,
} from '@mangekyo/executor-agent-platform';
import { type CompletionTransport, type TeachingProvider } from '@mangekyo/executor-llm-transport';
import { buildStudyToolSpecs } from '../agent-tools.ts';
import { mapAgentErrorToTeachingError } from '../authoring-shared.ts';

export type OnboardingMode = 'llm' | 'offline_manual' | 'auto';
export type OnboardingQuickPrefs = { stage?: string; dailyMinutes?: number; campaign?: 'steady' | 'sprint' | 'recovery'; teachingStyle?: string };
export type OnboardingInput = { profileText: string; currentDate: string; timeZone: string; quickPrefs?: OnboardingQuickPrefs; mode?: OnboardingMode };
export type OnboardingExam = { title: string; date: string; subjects: string[] };
export type OnboardingPlan = {
  goalText: string;
  campaign: 'steady' | 'sprint' | 'recovery';
  dailyMinutes: number;
  exams?: OnboardingExam[];
  restWeekdays?: number[];
  companionMemo: string;
  disciplines: { key: string; title: string; learningScope: string; mastery: string; assessment: string[]; boundaries: string[] }[];
  concepts: { key: string; subject: string; title: string; summary: string; semesterTag: string }[];
  edges: { fromKey: string; toKey: string; kind: 'prereq_of' | 'related_to'; rationale: string }[];
  starterQuestions: {
    key: string;
    subject: string;
    title: string;
    prompt: string;
    answer: string;
    rubric: string;
    conceptKeys: string[];
    difficulty: 'foundation' | 'core' | 'stretch';
  }[];
  honestyNote: string;
  source: Exclude<OnboardingMode, 'auto'>;
};

const KNOWN_SUBJECTS = [
  '语文', '数学', '英语', '物理', '化学', '生物', '历史', '地理', '政治',
  '技术', '信息技术', '通用技术', '物理竞赛', '高等数学', '线性代数', '概率论', '计算机',
];
const WEEKDAY_MAP: Readonly<Record<string, number>> = { 日: 0, 天: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6 };
const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const VALID_CAMPAIGNS = new Set(['steady', 'sprint', 'recovery']);
const clampMins = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(480, Math.max(10, Math.round(v))) : undefined);
const pickCampaign = (v: unknown) => (typeof v === 'string' && VALID_CAMPAIGNS.has(v) ? (v as OnboardingPlan['campaign']) : undefined);

function validIsoDate(raw: string): string | null {
  if (!ISO_DAY_RE.test(raw)) return null;
  const [y, m, d] = raw.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m! - 1 && dt.getUTCDate() === d ? raw : null;
}

function extractRestWeekdays(profileText: string): number[] {
  const days = new Set<number>();
  const re = /(?:每?周|星期)([日天一二三四五六])[^，。；\n]{0,10}(?:休息|休整|不学|放假|不安排)/g;
  for (const m of profileText.matchAll(re)) {
    const wd = WEEKDAY_MAP[m[1] ?? ''];
    if (wd !== undefined) days.add(wd);
  }
  return [...days].sort((a, b) => a - b);
}

function extractProfileExams(profileText: string, subjects: readonly string[]): OnboardingExam[] {
  const out: OnboardingExam[] = [];
  const seen = new Set<string>();
  const re = /(\d{4})\s*[年\-/.]\s*(\d{1,2})\s*[月\-/.]\s*(\d{1,2})\s*日?([^，。；\n]{0,24}(?:月考|期中|期末|选考|学考|高考|中考|联考|模拟考|考试))/g;
  for (const m of profileText.matchAll(re)) {
    const iso = validIsoDate(`${m[1]}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}`);
    if (!iso || seen.has(iso)) continue;
    seen.add(iso);
    const label = cleanText(m[4], 40).replace(/^[的日\s]+/, '') || '阶段考试';
    out.push({ title: label, date: iso, subjects: [...subjects] });
    if (out.length >= 4) break;
  }
  return out;
}

export function parseOnboardingInput(raw: unknown, currentDate: string, timeZone: string): OnboardingInput {
  if (!isRecord(raw)) throw new Error('请求格式无效。');
  const profileText = cleanText(raw.profileText, 6000);
  if (profileText.length < 2) throw new Error('请填写至少 2 个字的学习背景。');
  const qp = isRecord(raw.quickPrefs) ? raw.quickPrefs : undefined;
  const dm = clampMins(qp?.dailyMinutes),
    campaign = pickCampaign(qp?.campaign);
  const stage = cleanText(qp?.stage, 40),
    teachingStyle = cleanText(qp?.teachingStyle, 80);
  return {
    profileText,
    currentDate,
    timeZone,
    mode: raw.mode === 'manual' || raw.mode === 'offline_manual' ? 'offline_manual'
      : raw.mode === 'smart' || raw.mode === 'llm' ? 'llm' : 'auto',
    quickPrefs: {
      ...(stage ? { stage } : {}),
      ...(dm !== undefined ? { dailyMinutes: dm } : {}),
      ...(campaign ? { campaign } : {}),
      ...(teachingStyle ? { teachingStyle } : {}),
    },
  };
}

export function buildManualOnboardingPlan(input: OnboardingInput): OnboardingPlan {
  const subjects = KNOWN_SUBJECTS.filter(s => input.profileText.includes(s)).slice(0, 4);
  const picked = subjects.length ? subjects : ['核心学科'];
  const stage = input.quickPrefs?.stage || '当前阶段',
    dailyMinutes = input.quickPrefs?.dailyMinutes ?? 45,
    campaign = input.quickPrefs?.campaign ?? 'steady';
  const exams = extractProfileExams(input.profileText, picked);
  const restWeekdays = extractRestWeekdays(input.profileText);
  return {
    goalText: cleanText(input.profileText, 200),
    campaign,
    dailyMinutes,
    ...(exams.length ? { exams } : {}),
    ...(restWeekdays.length ? { restWeekdays } : {}),
    companionMemo: `背景：${cleanText(input.profileText, 240)}；节奏：${campaign}，每日 ${dailyMinutes} 分钟。${input.quickPrefs?.teachingStyle ? `风格：${input.quickPrefs.teachingStyle}` : ''}`,
    disciplines: picked.map((title, i) => ({
      key: `d${i}`,
      title,
      learningScope: `${stage}${title}主线内容`,
      mastery: '独立完成基础到中档题并能自检错因',
      assessment: ['摸底自测', '错因复盘'],
      boundaries: ['暂不提前超纲扩展'],
    })),
    concepts: picked.map((subject, i) => ({
      key: `c${i}`,
      subject,
      title: `${subject}核心概念起步`,
      summary: `${stage}${subject}首轮聚焦起点`,
      semesterTag: stage,
    })),
    edges: [],
    starterQuestions: picked.map((subject, i) => ({
      key: `q${i}`,
      subject,
      title: `${subject}起步摸底`,
      prompt: `请用自己的话写出「${subject}」目前最卡壳的一个概念及你尝试过的步骤。`,
      answer: '给出具体概念名称、关键条件与卡住的那一步推理。',
      rubric: '1. 说清目标概念；2. 指出关键条件或步骤断点。',
      conceptKeys: [`c${i}`],
      difficulty: 'foundation' as const,
    })),
    honestyNote: '已按离线规则初始化最小起点，可在图谱和设置中随时调整。',
    source: 'offline_manual',
  };
}

function sanitizeOnboardingPlan(raw: Record<string, unknown>, input: OnboardingInput): OnboardingPlan {
  const fallback = buildManualOnboardingPlan(input);
  const disciplines = (Array.isArray(raw.disciplines) ? raw.disciplines : [])
    .filter(isRecord)
    .slice(0, 6)
    .map((d, i) => ({
      key: cleanText(d.key, 40) || `d${i}`,
      title: cleanText(d.title, 60) || '学科',
      learningScope: cleanText(d.learningScope, 200) || '基础学习范围',
      mastery: cleanText(d.mastery, 160) || '稳定独立作答',
      assessment: stringList(d.assessment, 6, 80),
      boundaries: stringList(d.boundaries, 6, 80),
    }))
    .filter(d => d.title);
  const concepts = (Array.isArray(raw.concepts) ? raw.concepts : [])
    .filter(isRecord)
    .slice(0, 12)
    .map((c, i) => ({
      key: cleanText(c.key, 40) || `c${i}`,
      subject: cleanText(c.subject, 60) || (disciplines[0]?.title ?? '核心学科'),
      title: cleanText(c.title, 80),
      summary: cleanText(c.summary, 240),
      semesterTag: cleanText(c.semesterTag, 40) || '当前',
    }))
    .filter(c => c.title);
  const cKeys = new Set(concepts.map(c => c.key));
  const edges = (Array.isArray(raw.edges) ? raw.edges : [])
    .filter(isRecord)
    .slice(0, 16)
    .map(e => ({
      fromKey: cleanText(e.fromKey, 40),
      toKey: cleanText(e.toKey, 40),
      kind: (e.kind === 'prereq_of' ? 'prereq_of' : 'related_to') as 'prereq_of' | 'related_to',
      rationale: cleanText(e.rationale, 200) || '先修依赖',
    }))
    .filter(e => e.fromKey && e.toKey && e.fromKey !== e.toKey && cKeys.has(e.fromKey) && cKeys.has(e.toKey));
  const starterQuestions = (Array.isArray(raw.starterQuestions) ? raw.starterQuestions : [])
    .filter(isRecord)
    .slice(0, 6)
    .map((q, i) => ({
      key: cleanText(q.key, 40) || `q${i}`,
      subject: cleanText(q.subject, 60) || (disciplines[0]?.title ?? '核心学科'),
      title: cleanText(q.title, 100),
      prompt: cleanText(q.prompt, 1200),
      answer: cleanText(q.answer, 800),
      rubric: cleanText(q.rubric, 600) || '核对关键思路与最终结果',
      conceptKeys: stringList(q.conceptKeys, 4, 40).filter(k => cKeys.has(k)),
      difficulty: (q.difficulty === 'core' || q.difficulty === 'stretch' ? q.difficulty : 'foundation') as
        | 'foundation'
        | 'core'
        | 'stretch',
    }))
    .filter(q => q.title && q.prompt && q.answer);
  if (!disciplines.length || !concepts.length) throw new Error('冷启动方案缺少学科或核心概念。');
  const disciplineTitles = disciplines.map(d => d.title);
  const rawExams: OnboardingExam[] = (Array.isArray(raw.exams) ? raw.exams : [])
    .filter(isRecord)
    .slice(0, 6)
    .map(e => {
      const iso = typeof e.date === 'string' ? validIsoDate(e.date.trim()) : null;
      const subs = stringList(e.subjects, 6, 60);
      return iso ? { title: cleanText(e.title, 60) || '阶段考试', date: iso, subjects: subs.length ? subs : disciplineTitles } : null;
    })
    .filter((e): e is OnboardingExam => e !== null);
  const exams = rawExams.length ? rawExams : extractProfileExams(input.profileText, disciplineTitles);
  const rawRest = (Array.isArray(raw.restWeekdays) ? raw.restWeekdays : [])
    .filter((d): d is number => typeof d === 'number' && Number.isInteger(d) && d >= 0 && d <= 6);
  const restWeekdays = [...new Set([...rawRest, ...extractRestWeekdays(input.profileText)])].sort((a, b) => a - b);
  return {
    goalText: cleanText(raw.goalText, 320) || fallback.goalText,
    campaign: pickCampaign(raw.campaign) ?? fallback.campaign,
    dailyMinutes: clampMins(raw.dailyMinutes) ?? fallback.dailyMinutes,
    ...(exams.length ? { exams } : {}),
    ...(restWeekdays.length ? { restWeekdays } : {}),
    companionMemo: cleanText(raw.companionMemo, 780) || fallback.companionMemo,
    disciplines,
    concepts,
    edges,
    starterQuestions: starterQuestions.length ? starterQuestions : fallback.starterQuestions,
    honestyNote: cleanText(raw.honestyNote, 240) || '由 AI 推演初始化，可随时在图谱或设置中调整或 10 秒内撤回。',
    source: 'llm',
  };
}

export const OnboardingSkill: AgentSpec<OnboardingInput & { allowSearch?: boolean; exaApiKey?: string }, OnboardingPlan> = {
  id: 'onboarding',
  ...AgentBudgets.singleShot,
  verifyModelFamily: true,
  parallelToolCalls: false,
  tools: input =>
    new ToolRegistry({
      specs: buildStudyToolSpecs({
        allowSearch: input.allowSearch === true,
        ...(input.exaApiKey ? { exaApiKey: input.exaApiKey } : {}),
        pythonDesc: '运行 Python 验证时间/权重计算。',
        searchDesc: '通过 Exa 核对公开考试时间或考纲（不得包含个人身份）。',
      }),
      toolSurface: { kind: 'resident', archive: false },
    }),
  buildInitialMessages: input => [
    {
      role: 'system',
      content: `${formatCurrentDatePrompt()}\n你是学习者私人教研团的冷启动建档专家。根据学习背景一次性规划目标（goalText 控制在 40-100 字完整中文句子）、节奏、考试日期（exams）、固定休息周几（restWeekdays，0=周日..6=周六）、1-4个学科、3-10个核心概念、概念关系与1-4道可独立批改的原创新手摸底题。\n严禁编造已完成的考试或虚假材料；若学习背景提到具体考试日期或固定休息日，必须原样提取进 exams 与 restWeekdays。\n仅输出一个严格 JSON 对象：{"goalText":string,"campaign":"steady"|"sprint"|"recovery","dailyMinutes":number,"exams":[{"title":string,"date":"YYYY-MM-DD","subjects":[string]}],"restWeekdays":[number],"companionMemo":string,"disciplines":[{"key":string,"title":string,"learningScope":string,"mastery":string,"assessment":[string],"boundaries":[string]}],"concepts":[{"key":string,"subject":string,"title":string,"summary":string,"semesterTag":string}],"edges":[{"fromKey":string,"toKey":string,"kind":"prereq_of"|"related_to","rationale":string}],"starterQuestions":[{"key":string,"subject":string,"title":string,"prompt":string,"answer":string,"rubric":string,"conceptKeys":[string],"difficulty":"foundation"|"core"|"stretch"}],"honestyNote":string}`,
    },
    {
      role: 'user',
      content: JSON.stringify({
        profileText: input.profileText,
        currentDate: input.currentDate,
        timeZone: input.timeZone,
        quickPrefs: input.quickPrefs ?? {},
      }),
    },
  ],
  finalize(state, input) {
    const parsed = extractJsonObject(state.lastText);
    if (!parsed) throw new Error('冷启动模型未返回合法的 JSON 方案。');
    return sanitizeOnboardingPlan(parsed, input);
  },
};

export async function runOnboardingSkill(
  input: OnboardingInput,
  options?: {
    provider?: TeachingProvider;
    allowSearch?: boolean;
    exaApiKey?: string;
    transport?: CompletionTransport;
    signal?: AbortSignal;
    requestId?: string;
    onStage?: (stage: string, label: string) => void | Promise<void>;
  },
): Promise<{ plan: OnboardingPlan; usage?: AgentUsage }> {
  await options?.onStage?.('parsing_profile', '正在识别选科、考试日期与每周休整约定');
  if (input.mode === 'offline_manual') return { plan: buildManualOnboardingPlan(input) };
  if (!options?.provider?.baseUrl?.trim()) throw new Error('尚未配置可用的 AI 模型，请先前往设置配置模型或使用离线手动配置。');
  try {
    await options.onStage?.('planning_curriculum', '正在构建学科主干、核心知识点与起步题');
    const res = await runAgent(
      OnboardingSkill,
      {
        ...input,
        ...(options.allowSearch !== undefined ? { allowSearch: options.allowSearch } : {}),
        ...(options.exaApiKey ? { exaApiKey: options.exaApiKey } : {}),
      },
      {
        provider: options.provider,
        ...(options.transport ? { transport: options.transport } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.requestId ? { requestId: options.requestId } : {}),
      },
    );
    return { plan: res.output, usage: res.usage };
  } catch (err) {
    throw mapAgentErrorToTeachingError(err);
  }
}
