import { teachingSkillSections } from '../skill-content.ts';
import {
  AgentBudgets, cleanBody, cleanText, extractJsonObject, formatCurrentDatePrompt, isRecord, runAgent, stringList,
  ToolRegistry, type AgentSpec, type AgentTurnMessage, type AgentUsage, type StreamEventSink,
} from '@mangekyo/executor-agent-platform';
import { type CompletionTransport, type TeachingProvider } from '@mangekyo/executor-llm-transport';
import { sandboxSpec } from '../learning-tools.ts';
import { buildSearchSpecs } from '../agent-tools.ts';
import { mapAgentErrorToTeachingError } from '../authoring-shared.ts';
import { passesRigorCheck, rigorSelfCheck } from './question-rigor.ts';

const onboardingSections = teachingSkillSections('onboarding-skill');
const onboardingPrompt = onboardingSections('plan').replace('{{rigor}}', rigorSelfCheck);
const interviewPrompt = onboardingSections('interview');
const PUBLIC_SEARCH_DESC = '通过 Exa 仅检索公开考试时间或考纲（严禁包含学习者姓名、学校、联系方式或个人身份信息）。';

export const MAX_INTERVIEW_MESSAGES = 24;
export const MAX_INTERVIEW_MESSAGE_CHARS = 4000;

export type OnboardingMode = 'llm' | 'offline_manual' | 'auto';
export type OnboardingQuickPrefs = {
  subjects?: string[]; restWeekdays?: number[]; exams?: OnboardingExam[];
  stage?: string; dailyMinutes?: number; campaign?: 'steady' | 'sprint' | 'recovery'; teachingStyle?: string
};
export type OnboardingInput = {
  profileText: string; currentDate: string; timeZone: string; quickPrefs?: OnboardingQuickPrefs; mode?: OnboardingMode
};
export type OnboardingExam = { title: string; date: string; subjects: string[] };
export type OnboardingPlan = {
  goalText: string;
  campaign: 'steady' | 'sprint' | 'recovery';
  dailyMinutes: number;
  exams?: OnboardingExam[];
  restWeekdays?: number[];
  companionMemo: string;
  disciplines: {
    key: string; title: string; learningScope: string; mastery: string;
    assessment: string[]; boundaries: string[]; calculatorAllowed?: boolean;
  }[];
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

export type OnboardingInterviewMessage = { role: 'user' | 'assistant'; content: string };
export type OnboardingInterviewDraft = {
  profileSummary: string;
  goalText: string;
  campaign: 'steady' | 'sprint' | 'recovery';
  dailyMinutes: number;
  subjects: string[];
  exams: OnboardingExam[];
  restWeekdays: number[];
  honestyNote: string;
};
export type OnboardingInterviewContext = {
  existingGoal?: string;
  existingDisciplineCount?: number;
  existingConceptCount?: number;
  currentDraft?: OnboardingInterviewDraft;
};
export type OnboardingInterviewInput = {
  messages: OnboardingInterviewMessage[];
  currentDate: string;
  timeZone: string;
  context?: OnboardingInterviewContext;
};
export type OnboardingInterviewOutput = {
  ready: boolean;
  reply: string;
  suggestions: string[];
  draft?: OnboardingInterviewDraft;
};

function disciplineCore(title: string) {
  return title.replace(/\s+/gu, '').replace(/(?:[（(][^（）()]*[）)])+$/u, '');
}

/** 同一优先级有多个候选时停止，避免用学科顺序消歧。 */
export function resolveOnboardingDiscipline<T extends { key: string; title: string }>(
  disciplines: readonly T[],
  subject: string,
  options: { allowSingleFallback?: boolean } = {},
): T | undefined {
  if (options.allowSingleFallback !== false && disciplines.length === 1) return disciplines[0];
  const value = subject.trim();
  if (!value) return undefined;
  const key = value.toLowerCase();
  const exact = disciplines.filter(d => d.key.trim().toLowerCase() === key || d.title.trim() === value);
  if (exact.length) return exact.length === 1 ? exact[0] : undefined;

  const core = disciplineCore(value);
  if (!core) return undefined;
  const candidates = disciplines.map(d => ({ discipline: d, name: disciplineCore(d.title) }));
  const same = candidates.filter(c => c.name === core);
  if (same.length) return same.length === 1 ? same[0]?.discipline : undefined;
  const partial = candidates.filter(c => c.name && (c.name.includes(core) || core.includes(c.name)));
  return partial.length === 1 ? partial[0]?.discipline : undefined;
}

const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const VALID_CAMPAIGNS = new Set(['steady', 'sprint', 'recovery']);
const clampMins = (v: unknown) =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(480, Math.max(10, Math.round(v))) : undefined;
const pickCampaign = (v: unknown) =>
  typeof v === 'string' && VALID_CAMPAIGNS.has(v) ? (v as OnboardingPlan['campaign']) : undefined;

function validIsoDate(raw: string): string | null {
  if (!ISO_DAY_RE.test(raw)) return null;
  const [y, m, d] = raw.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m! - 1 && dt.getUTCDate() === d ? raw : null;
}

function weekdays(value: unknown) {
  const days = (Array.isArray(value) ? value : []).filter((d): d is number =>
    typeof d === 'number' && Number.isInteger(d) && d >= 0 && d <= 6);
  return [...new Set(days)].sort((a, b) => a - b);
}

function parseExams(value: unknown, fallbackSubjects: readonly string[] = []): OnboardingExam[] {
  return (Array.isArray(value) ? value : []).slice(0, 6).flatMap(row => {
    if (!isRecord(row) || typeof row.date !== 'string') return [];
    const iso = validIsoDate(row.date.trim());
    if (!iso) return [];
    const subs = [...new Set(stringList(row.subjects, 6, 60))];
    return [{
      date: iso,
      title: cleanText(row.title, 60) || '阶段考试',
      subjects: subs.length ? subs : [...fallbackSubjects],
    }];
  });
}

export function parseOnboardingInput(raw: unknown, currentDate: string, timeZone: string): OnboardingInput {
  if (!isRecord(raw)) throw new Error('请求格式无效。');
  const profileText = cleanText(raw.profileText, 6000);
  if (profileText.length < 2) throw new Error('请填写至少 2 个字的学习背景。');
  const qp = isRecord(raw.quickPrefs) ? raw.quickPrefs : undefined;
  const dm = clampMins(qp?.dailyMinutes);
  const campaign = pickCampaign(qp?.campaign);
  const stage = cleanText(qp?.stage, 40);
  const teachingStyle = cleanText(qp?.teachingStyle, 80);
  const subjects = [...new Set(stringList(qp?.subjects, 16, 60))].slice(0, 4);
  const hasExams = Array.isArray(qp?.exams);
  const exams = hasExams ? parseExams(qp.exams) : [];
  const hasRestWeekdays = Array.isArray(qp?.restWeekdays);
  const restWeekdays = hasRestWeekdays ? weekdays(qp.restWeekdays) : [];
  return {
    profileText,
    currentDate,
    timeZone,
    mode: raw.mode === 'manual' || raw.mode === 'offline_manual' ? 'offline_manual'
      : raw.mode === 'smart' || raw.mode === 'llm' ? 'llm' : 'auto',
    quickPrefs: {
      ...(subjects.length ? { subjects } : {}),
      ...(hasExams ? { exams } : {}),
      ...(hasRestWeekdays ? { restWeekdays } : {}),
      ...(stage ? { stage } : {}),
      ...(dm !== undefined ? { dailyMinutes: dm } : {}),
      ...(campaign ? { campaign } : {}),
      ...(teachingStyle ? { teachingStyle } : {}),
    },
  };
}

function manualQuestions(disciplines: OnboardingPlan['disciplines'], concepts: OnboardingPlan['concepts']) {
  return disciplines.slice(0, 4).map(({ key, title }, i) => {
    const concept = concepts.find(c => c.subject === key);
    return {
      key: `q${i}`,
      subject: key,
      title: `${title}起步摸底`,
      prompt: `请用自己的话写出「${title}」目前最卡壳的一个概念及你尝试过的步骤。`,
      answer: '给出具体概念名称、关键条件与卡住的那一步推理。',
      rubric: '1. 说清目标概念；2. 指出关键条件或步骤断点。',
      conceptKeys: concept ? [concept.key] : [],
      difficulty: 'foundation' as const,
    };
  });
}

export function buildManualOnboardingPlan(input: OnboardingInput): OnboardingPlan {
  const subjects = input.quickPrefs?.subjects ?? [];
  const picked = subjects.length ? subjects : ['核心学科'];
  const stage = input.quickPrefs?.stage || '当前阶段';
  const dailyMinutes = input.quickPrefs?.dailyMinutes ?? 45;
  const campaign = input.quickPrefs?.campaign ?? 'steady';
  const exams = input.quickPrefs?.exams ?? [];
  const restWeekdays = input.quickPrefs?.restWeekdays ?? [];
  const disciplines = picked.map((title, i) => ({
    key: `d${i}`,
    title,
    learningScope: `${stage}${title}主线内容`,
    mastery: '独立完成基础到中档题并能自检错因',
    assessment: ['摸底自测', '错因复盘'],
    boundaries: ['暂不提前超纲扩展'],
  }));
  const concepts = disciplines.map(({ key, title }, i) => ({
    key: `c${i}`,
    subject: key,
    title: `${title}核心概念起步`,
    summary: `${stage}${title}首轮聚焦起点`,
    semesterTag: stage,
  }));
  return {
    goalText: cleanText(input.profileText, 200),
    campaign,
    dailyMinutes,
    ...(exams.length ? { exams } : {}),
    ...(restWeekdays.length ? { restWeekdays } : {}),
    companionMemo: `背景：${cleanText(input.profileText, 240)}；节奏：${campaign}，每日 ${dailyMinutes} 分钟。${
      input.quickPrefs?.teachingStyle ? `风格：${input.quickPrefs.teachingStyle}` : ''
    }`,
    disciplines,
    concepts,
    edges: [],
    starterQuestions: manualQuestions(disciplines, concepts),
    honestyNote: '已按离线规则初始化最小起点，可在图谱和设置中随时调整。',
    source: 'offline_manual',
  };
}

function learnerHonestyNote(value: unknown): string {
  const note = cleanText(value, 240);
  // 先匹配完整链接，保留域名、路径和查询参数中的原文。
  return note.replace(/(?:https?:\/\/|www\.)[^\s，。！？；、（）「」<>]+|\brubrics?\b/gi,
    word => (/^rubrics?$/i.test(word) ? '参考要点' : word));
}

function alignDisciplinesToConfirmed(
  rawDisciplines: OnboardingPlan['disciplines'],
  rawConcepts: OnboardingPlan['concepts'],
  confirmedSubjects: readonly string[],
  stage: string,
) {
  const disciplines: OnboardingPlan['disciplines'] = [];
  const usedKeys = new Set<string>();
  const ensureKey = (base: string) => {
    let key = base;
    for (let n = 1; usedKeys.has(key.toLowerCase()); n += 1) key = `${base}_${n}`;
    usedKeys.add(key.toLowerCase());
    return key;
  };
  for (const [i, title] of confirmedSubjects.entries()) {
    const matched = resolveOnboardingDiscipline(rawDisciplines, title, { allowSingleFallback: false });
    if (matched && !usedKeys.has(matched.key.toLowerCase())) {
      usedKeys.add(matched.key.toLowerCase());
      disciplines.push(matched);
    } else {
      disciplines.push({
        key: ensureKey(`d_pref_${i}`),
        title,
        learningScope: `${stage}${title}主线内容`,
        mastery: '独立完成基础到中档题并能自检错因',
        assessment: ['摸底自测', '错因复盘'],
        boundaries: ['暂不提前超纲扩展'],
      });
    }
  }
  const keptKeys = new Set(disciplines.map(d => d.key));
  const concepts = rawConcepts.filter(c => keptKeys.has(c.subject));
  const usedConceptKeys = new Set(concepts.map(c => c.key));
  for (const [i, d] of disciplines.entries()) {
    if (concepts.some(c => c.subject === d.key)) continue;
    let key = `c_pref_${i}`;
    for (let n = 1; usedConceptKeys.has(key); n += 1) key = `c_pref_${i}_${n}`;
    usedConceptKeys.add(key);
    concepts.push({
      key,
      subject: d.key,
      title: `${d.title}核心概念起步`,
      summary: `${stage}${d.title}首轮聚焦起点`,
      semesterTag: stage,
    });
  }
  return { disciplines, concepts };
}

function parseOnboardingPlan(raw: Record<string, unknown>, input: OnboardingInput): OnboardingPlan {
  const fallback = buildManualOnboardingPlan(input);
  const parsedDisciplines = (Array.isArray(raw.disciplines) ? raw.disciplines : [])
    .filter(isRecord)
    .slice(0, 6)
    .map((d, i) => ({
      key: cleanText(d.key, 40) || `d${i}`,
      title: cleanText(d.title, 60) || '学科',
      learningScope: cleanText(d.learningScope, 200) || '基础学习范围',
      mastery: cleanText(d.mastery, 160) || '稳定独立作答',
      assessment: stringList(d.assessment, 6, 80),
      boundaries: stringList(d.boundaries, 6, 80),
      ...(typeof d.calculatorAllowed === 'boolean' ? { calculatorAllowed: d.calculatorAllowed } : {}),
    }))
    .filter(d => d.title);
  if (new Set(parsedDisciplines.map(d => d.key.toLowerCase())).size !== parsedDisciplines.length) {
    throw new Error('学习计划中的学科标识重复。');
  }
  const parsedConcepts = (Array.isArray(raw.concepts) ? raw.concepts : [])
    .filter(isRecord)
    .slice(0, 12)
    .map((c, i) => ({
      key: cleanText(c.key, 40) || `c${i}`,
      subject: cleanText(c.subject, 60),
      title: cleanText(c.title, 80),
      summary: cleanText(c.summary, 240),
      semesterTag: cleanText(c.semesterTag, 40) || '当前',
    }))
    .filter(c => c.title)
    .map(c => {
      const discipline = resolveOnboardingDiscipline(parsedDisciplines, c.subject);
      if (!discipline) throw new Error('无法唯一确定知识点所属的学科。');
      return { ...c, subject: discipline.key };
    });
  const confirmedSubjects = input.quickPrefs?.subjects ?? [];
  const aligned = confirmedSubjects.length
    ? alignDisciplinesToConfirmed(
      parsedDisciplines, parsedConcepts, confirmedSubjects, input.quickPrefs?.stage || '当前阶段',
    )
    : { disciplines: parsedDisciplines, concepts: parsedConcepts };
  const { disciplines, concepts } = aligned;
  if (!disciplines.length || !concepts.length) throw new Error('学习计划还缺少学科或知识点。');
  const conceptSubjects = new Map(concepts.map(c => [c.key, c.subject]));
  const edges = (Array.isArray(raw.edges) ? raw.edges : [])
    .filter(isRecord)
    .slice(0, 16)
    .map(e => ({
      fromKey: cleanText(e.fromKey, 40),
      toKey: cleanText(e.toKey, 40),
      kind: (e.kind === 'prereq_of' ? 'prereq_of' : 'related_to') as 'prereq_of' | 'related_to',
      rationale: cleanText(e.rationale, 200) || '先修依赖',
    }))
    .filter(e => e.fromKey !== e.toKey && conceptSubjects.has(e.fromKey) && conceptSubjects.has(e.toKey));
  const keptByKey = new Map(disciplines.map(d => [d.key, d]));
  const resolveQuestionDiscipline = (subject: string) => {
    const fromRaw = resolveOnboardingDiscipline(parsedDisciplines, subject, { allowSingleFallback: false });
    if (fromRaw) return keptByKey.get(fromRaw.key);
    return resolveOnboardingDiscipline(disciplines, subject, { allowSingleFallback: false });
  };
  const starterQuestions = (Array.isArray(raw.starterQuestions) ? raw.starterQuestions : [])
    .filter(isRecord)
    .slice(0, 6)
    .map((q, i) => ({
      discipline: resolveQuestionDiscipline(cleanText(q.subject, 60)),
      rigor: q.rigor,
      key: cleanText(q.key, 40) || `q${i}`,
      title: cleanText(q.title, 100),
      prompt: cleanText(q.prompt, 1200),
      answer: cleanText(q.answer, 800),
      rubric: cleanText(q.rubric, 600) || '核对关键思路与最终结果',
      conceptKeys: stringList(q.conceptKeys, 4, 40),
      difficulty: (q.difficulty === 'core' || q.difficulty === 'stretch' ? q.difficulty : 'foundation') as
        | 'foundation'
        | 'core'
        | 'stretch',
    }))
    .flatMap(({ discipline, rigor, conceptKeys, ...q }) => {
      if (!discipline || !q.title || !q.prompt || !q.answer) return [];
      if (!passesRigorCheck(rigor, q.prompt, discipline.calculatorAllowed)) return [];
      return [{
        ...q,
        subject: discipline.key,
        conceptKeys: conceptKeys.filter(k => conceptSubjects.get(k) === discipline.key),
      }];
    });
  const disciplineTitles = disciplines.map(d => d.title);
  const rawExams = parseExams(raw.exams, disciplineTitles);
  const confirmedExams = input.quickPrefs?.exams;
  const exams = confirmedExams !== undefined
    ? confirmedExams.map(e => ({ ...e, subjects: e.subjects.length ? e.subjects : disciplineTitles }))
    : rawExams;
  const restWeekdays = input.quickPrefs?.restWeekdays !== undefined
    ? input.quickPrefs.restWeekdays
    : weekdays(raw.restWeekdays);
  return {
    goalText: cleanText(raw.goalText, 320) || fallback.goalText,
    campaign: input.quickPrefs?.campaign ?? pickCampaign(raw.campaign) ?? fallback.campaign,
    dailyMinutes: input.quickPrefs?.dailyMinutes ?? clampMins(raw.dailyMinutes) ?? fallback.dailyMinutes,
    ...(exams.length ? { exams } : {}),
    ...(restWeekdays.length ? { restWeekdays } : {}),
    companionMemo: cleanText(raw.companionMemo, 780) || fallback.companionMemo,
    disciplines,
    concepts,
    edges,
    starterQuestions: starterQuestions.length ? starterQuestions : manualQuestions(disciplines, concepts),
    honestyNote: learnerHonestyNote(raw.honestyNote) || '由 AI 推演初始化，可随时在图谱或设置中调整或 10 秒内撤回。',
    source: 'llm',
  };
}

function sanitizeInterviewDraft(raw: unknown): OnboardingInterviewDraft | undefined {
  if (!isRecord(raw)) return undefined;
  const subjects = [...new Set(stringList(raw.subjects, 16, 60))].slice(0, 4);
  const goalText = cleanText(raw.goalText, 200);
  if (!subjects.length || goalText.length < 2) return undefined;
  const campaign = pickCampaign(raw.campaign) ?? 'steady';
  const dailyMinutes = clampMins(raw.dailyMinutes) ?? 45;
  const exams = parseExams(raw.exams, subjects);
  const restWeekdays = weekdays(raw.restWeekdays);
  const rawSummary = cleanText(raw.profileSummary, 4000);
  const profileSummary = rawSummary.length >= 2
    ? rawSummary
    : `${goalText}。主要学科：${subjects.join('、')}；每日约 ${dailyMinutes} 分钟。`;
  const honestyNote = learnerHonestyNote(raw.honestyNote)
    || '方案由教研团根据对话整理，确认后才会写入学习空间，且 10 秒内可一键撤回。';
  return { profileSummary, goalText, campaign, dailyMinutes, subjects, exams, restWeekdays, honestyNote };
}

export function parseOnboardingInterviewInput(
  raw: unknown,
  currentDate: string,
  timeZone: string,
  serverContext?: Pick<OnboardingInterviewContext, 'existingGoal' | 'existingDisciplineCount' | 'existingConceptCount'>,
): OnboardingInterviewInput {
  if (!isRecord(raw)) throw new Error('请求格式无效。');
  if (!Array.isArray(raw.messages) || raw.messages.length === 0) throw new Error('请先发一句话开始建档对话。');
  if (raw.messages.length > MAX_INTERVIEW_MESSAGES) {
    throw new Error(`单次建档对话最多支持 ${MAX_INTERVIEW_MESSAGES} 条消息。`);
  }
  const messages: OnboardingInterviewMessage[] = [];
  for (const item of raw.messages) {
    if (!isRecord(item)) throw new Error('对话消息格式无效。');
    if (item.role !== 'user' && item.role !== 'assistant') throw new Error('对话角色不在允许范围内。');
    if (typeof item.content !== 'string') throw new Error('对话内容必须为文本。');
    if (item.content.length > MAX_INTERVIEW_MESSAGE_CHARS) {
      throw new Error(`单条消息不能超过 ${MAX_INTERVIEW_MESSAGE_CHARS} 个字符。`);
    }
    const content = cleanBody(item.content, MAX_INTERVIEW_MESSAGE_CHARS);
    if (!content) throw new Error('消息内容不能为空。');
    messages.push({ role: item.role, content });
  }
  if (!messages.some(m => m.role === 'user') || messages[messages.length - 1]?.role !== 'user') {
    throw new Error('请先发送你的回复。');
  }
  const currentDraft = sanitizeInterviewDraft(raw.currentDraft);
  const existingGoal = cleanText(serverContext?.existingGoal, 200);
  const existingDisciplineCount = typeof serverContext?.existingDisciplineCount === 'number'
    && Number.isInteger(serverContext.existingDisciplineCount) && serverContext.existingDisciplineCount > 0
    ? serverContext.existingDisciplineCount : undefined;
  const existingConceptCount = typeof serverContext?.existingConceptCount === 'number'
    && Number.isInteger(serverContext.existingConceptCount) && serverContext.existingConceptCount > 0
    ? serverContext.existingConceptCount : undefined;
  const context: OnboardingInterviewContext = {
    ...(existingGoal ? { existingGoal } : {}),
    ...(existingDisciplineCount !== undefined ? { existingDisciplineCount } : {}),
    ...(existingConceptCount !== undefined ? { existingConceptCount } : {}),
    ...(currentDraft ? { currentDraft } : {}),
  };
  return {
    messages,
    currentDate,
    timeZone,
    ...(Object.keys(context).length ? { context } : {}),
  };
}

export function parseOnboardingInterviewOutput(raw: Record<string, unknown>): OnboardingInterviewOutput {
  const readyFlag = raw.ready === true;
  const draft = readyFlag ? sanitizeInterviewDraft(raw.draft) : undefined;
  const ready = Boolean(readyFlag && draft);
  const suggestions = [...new Set(stringList(raw.suggestions, 16, 60))].slice(0, 4);
  const rawReply = cleanBody(raw.reply, 2000);
  const reply = rawReply || (draft ? `我按你说的整理好了这份起步学习方案（${draft.subjects.join('、')}），看看合不合心意？` : '');
  if (!reply) throw new Error('暂时没能整理出建档回复，请再试一次。');
  return { ready, reply, suggestions, ...(draft ? { draft } : {}) };
}

const JSON_STRING_ESCAPES: Readonly<Record<string, string>> = {
  '"': '"',
  '\\': '\\',
  '/': '/',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
};
const MAX_REPLY_HEADER_BUFFER = 8_192;
const REPLY_HEADER_TAIL = 128;
const MAX_STREAM_REPLY_CHARS = 2_000;
const REPLY_FIELD_START_RE = /"reply"\s*:\s*"/;
const STREAM_CONTROL_CHAR_RE = /[\p{Cc}\p{Cf}]/u;
const HEX_DIGIT_RE = /^[0-9a-fA-F]$/;

function createReplyFieldStreamer(onDelta: (delta: string) => void | Promise<void>) {
  let state: 'searching' | 'value' | 'escape' | 'unicode' | 'closed' = 'searching';
  let headerBuf = '';
  let unicodeBuf = '';
  let pendingCr = false;
  let emitted = 0;

  return async (chunk: string) => {
    if (state === 'closed' || !chunk) return;
    let out = '';
    const appendDecoded = (ch: string): boolean => {
      if (state === 'closed' || emitted >= MAX_STREAM_REPLY_CHARS) {
        state = 'closed';
        return false;
      }
      let mapped: string;
      if (ch === '\r') {
        pendingCr = true;
        mapped = '\n';
      } else if (ch === '\n') {
        if (pendingCr) {
          pendingCr = false;
          return true;
        }
        mapped = '\n';
      } else {
        pendingCr = false;
        mapped = ch === '\t' ? '\t' : STREAM_CONTROL_CHAR_RE.test(ch) ? ' ' : ch;
      }
      const code = mapped.charCodeAt(0);
      if (emitted === MAX_STREAM_REPLY_CHARS - 1 && code >= 0xd800 && code <= 0xdbff) {
        state = 'closed';
        return false;
      }
      out += mapped;
      emitted += 1;
      if (emitted >= MAX_STREAM_REPLY_CHARS) {
        state = 'closed';
        return false;
      }
      return true;
    };

    const consumeValue = (text: string) => {
      for (let i = 0; i < text.length && state !== 'closed'; i += 1) {
        const ch = text[i]!;
        if (state === 'unicode') {
          if (HEX_DIGIT_RE.test(ch)) {
            unicodeBuf += ch;
            if (unicodeBuf.length === 4) {
              const keep = appendDecoded(String.fromCharCode(parseInt(unicodeBuf, 16)));
              unicodeBuf = '';
              if (keep) state = 'value';
            }
            continue;
          }
          let keep = appendDecoded('u');
          for (const h of unicodeBuf) keep = keep && appendDecoded(h);
          unicodeBuf = '';
          if (!keep) break;
          state = 'value';
        }
        if (state === 'escape') {
          if (ch === 'u') {
            state = 'unicode';
            unicodeBuf = '';
          } else {
            const keep = appendDecoded(JSON_STRING_ESCAPES[ch] ?? ch);
            if (keep) state = 'value';
          }
          continue;
        }
        if (ch === '"') {
          state = 'closed';
          break;
        }
        if (ch === '\\') {
          state = 'escape';
          continue;
        }
        appendDecoded(ch);
      }
    };

    if (state === 'searching') {
      headerBuf += chunk;
      const match = REPLY_FIELD_START_RE.exec(headerBuf);
      if (!match) {
        if (headerBuf.length > MAX_REPLY_HEADER_BUFFER) {
          headerBuf = headerBuf.slice(-REPLY_HEADER_TAIL);
        }
        return;
      }
      const remainder = headerBuf.slice(match.index + match[0].length);
      headerBuf = '';
      state = 'value';
      consumeValue(remainder);
    } else {
      consumeValue(chunk);
    }
    if (out) await onDelta(out);
  };
}

export const OnboardingSkill: AgentSpec<OnboardingInput & { allowSearch?: boolean; exaApiKey?: string }, OnboardingPlan> = {
  id: 'onboarding',
  ...AgentBudgets.brief,
  verifyModelFamily: true,
  parallelToolCalls: false,
  tools: input =>
    new ToolRegistry({
      specs: [sandboxSpec(), ...buildSearchSpecs({
        allowSearch: input.allowSearch === true,
        ...(input.exaApiKey ? { exaApiKey: input.exaApiKey } : {}),
        searchDesc: PUBLIC_SEARCH_DESC,
        enforcePublicQuery: true,
        privateSources: [input.profileText],
      })],
      toolSurface: { kind: 'resident', archive: false },
    }),
  buildInitialMessages: input => [
    { role: 'system', content: onboardingPrompt, cache: 'static' },
    { role: 'system', content: formatCurrentDatePrompt(), cache: 'dynamic' },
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
    if (!parsed) throw new Error('暂时没能生成学习计划，请再试一次。');
    return parseOnboardingPlan(parsed, input);
  },
};

export const OnboardingInterviewSkill: AgentSpec<
  OnboardingInterviewInput & { allowSearch?: boolean; exaApiKey?: string },
  OnboardingInterviewOutput
> = {
  id: 'onboarding-interview',
  ...AgentBudgets.brief,
  verifyModelFamily: true,
  parallelToolCalls: false,
  tools: input =>
    new ToolRegistry({
      specs: buildSearchSpecs({
        allowSearch: input.allowSearch === true,
        ...(input.exaApiKey ? { exaApiKey: input.exaApiKey } : {}),
        searchDesc: PUBLIC_SEARCH_DESC,
        enforcePublicQuery: true,
        privateSources: [
          ...input.messages.map(m => m.content),
          ...(input.context?.existingGoal ? [input.context.existingGoal] : []),
          ...(input.context?.currentDraft?.profileSummary ? [input.context.currentDraft.profileSummary] : []),
          ...(input.context?.currentDraft?.goalText ? [input.context.currentDraft.goalText] : []),
        ],
      }),
      toolSurface: { kind: 'resident', archive: false },
    }),
  buildInitialMessages: input => {
    const firstUserIdx = input.messages.findIndex(m => m.role === 'user');
    const history: AgentTurnMessage[] = (firstUserIdx >= 0 ? input.messages.slice(firstUserIdx) : input.messages)
      .map(m => ({ role: m.role, content: m.content }));
    const dynamicContext = {
      currentDate: input.currentDate,
      timeZone: input.timeZone,
      ...(input.context ? { context: input.context } : {}),
    };
    return [
      { role: 'system', content: interviewPrompt, cache: 'static' },
      {
        role: 'system',
        content: `${formatCurrentDatePrompt()}\n当前建档上下文：${JSON.stringify(dynamicContext)}`,
        cache: 'dynamic',
      },
      ...history,
    ];
  },
  finalize(state) {
    const parsed = extractJsonObject(state.lastText);
    if (!parsed) throw new Error('暂时没能整理出建档回复，请再试一次。');
    return parseOnboardingInterviewOutput(parsed);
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
  if (!options?.provider?.baseUrl?.trim()) throw new Error('请先在设置里连接 AI 模型，或离线手动制定计划。');
  try {
    await options.onStage?.('planning_curriculum', '正在构建学科主干、核心知识点与起步题');
    const sink: StreamEventSink | undefined = options.onStage ? {
      onToolStart: async info => {
        if (info.name === 'exa_search') await options.onStage?.('searching_syllabus', '正在核对公开考试时间与考纲');
        else if (info.name === 'run_sandbox') await options.onStage?.('verifying_questions', '正在验算摸底题与参考答案');
      },
    } : undefined;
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
        ...(sink ? { sink } : {}),
      },
    );
    return { plan: res.output, usage: res.usage };
  } catch (err) {
    throw mapAgentErrorToTeachingError(err);
  }
}

export async function runOnboardingInterview(
  input: OnboardingInterviewInput,
  options?: {
    provider?: TeachingProvider;
    allowSearch?: boolean;
    exaApiKey?: string;
    transport?: CompletionTransport;
    signal?: AbortSignal;
    requestId?: string;
    onStage?: (stage: string, label: string) => void | Promise<void>;
    onDelta?: (delta: string) => void | Promise<void>;
  },
): Promise<{ result: OnboardingInterviewOutput; usage?: AgentUsage }> {
  if (!options?.provider?.baseUrl?.trim()) throw new Error('请先在设置里连接一个可用的 AI 模型。');
  await options.onStage?.('thinking', '教研团正在了解你的学习情况');
  let reportedDrafting = false;
  let streamReply = options.onDelta ? createReplyFieldStreamer(options.onDelta) : undefined;
  const sink: StreamEventSink | undefined = options.onStage || options.onDelta ? {
    onToolStart: async info => {
      if (options.onDelta) streamReply = createReplyFieldStreamer(options.onDelta);
      if (info.name === 'exa_search') {
        await options.onStage?.('searching_syllabus', '正在查公开考试日期与考纲');
      } else {
        await options.onStage?.('tool', info.label || '正在核对资料');
      }
    },
    onToolEnd: async () => {
      reportedDrafting = true;
      await options.onStage?.('drafting_plan', '正在整理你的起步方案');
    },
    onProgress: async progress => {
      if (progress.phase === 'replying' && !reportedDrafting) {
        reportedDrafting = true;
        await options.onStage?.('drafting_plan', '正在整理回复与方案');
      }
    },
    ...(options.onDelta ? { onTextDelta: async delta => { await streamReply?.(delta); } } : {}),
  } : undefined;
  try {
    const res = await runAgent(
      OnboardingInterviewSkill,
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
        ...(sink ? { sink } : {}),
      },
    );
    return { result: res.output, usage: res.usage };
  } catch (err) {
    throw mapAgentErrorToTeachingError(err);
  }
}
