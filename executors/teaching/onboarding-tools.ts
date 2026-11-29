import { createStudyTools } from './agent-tools.ts';
import type {
  OnboardingFindingKind,
  OnboardingProposalDraft,
  OnboardingStageId,
} from './onboarding-agent.ts';

export type OnboardingToolDef = {
  readonly type: 'function';
  readonly function: {
    readonly name: string;
    readonly description: string;
    readonly parameters: Record<string, unknown>;
  };
};

export type OnboardingToolEmitter = {
  readonly setStage: (stage: OnboardingStageId, detail?: string) => Promise<void>;
  readonly finding: (stage: OnboardingStageId, kind: OnboardingFindingKind, label: string, detail?: string) => Promise<void>;
};

export type OnboardingToolState = {
  learnerSummary?: Record<string, unknown>;
  examStatus?: Record<string, unknown>;
  studyPlan?: Record<string, unknown>;
  disciplines?: unknown[];
  knowledgeGraph?: Record<string, unknown>;
  starterQuestions?: unknown[];
  honestyNote?: string;
  researchSources: string[];
  finalized: boolean;
  searchCount: number;
  pythonCount: number;
};

export function createOnboardingToolState(): OnboardingToolState {
  return { researchSources: [], finalized: false, searchCount: 0, pythonCount: 0 };
}

function isRec(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export function buildOnboardingToolDefinitions(options: {
  readonly allowSearch: boolean;
  readonly allowPythonVerify: boolean;
}): OnboardingToolDef[] {
  const defs: OnboardingToolDef[] = [];
  if (options.allowSearch) {
    defs.push({
      type: 'function',
      function: {
        name: 'web_search',
        description: '通过 Exa 联网检索真实考试院日程、地区选考/学考政策、教材章节与高频易错点（免密钥）。遇到具体地区、学段、考制或教材版本时先查证，再落方案。',
        parameters: {
          type: 'object',
          required: ['query'],
          properties: {
            query: { type: 'string', description: '精准中文或英文检索词，如“2027年1月 浙江 高中学考 选考 时间 科目”' },
          },
        },
      },
    });
  }
  if (options.allowPythonVerify) {
    defs.push({
      type: 'function',
      function: {
        name: 'verify_python',
        description: '在隔离 Python 沙盒中验算诊断摸底题的数值计算、代数推导或分步答案，确保出题零算术错误。',
        parameters: {
          type: 'object',
          required: ['code'],
          properties: {
            code: { type: 'string', description: '简短自包含的 Python 验算代码，用 print 输出核验结果' },
          },
        },
      },
    });
  }
  defs.push(
    {
      type: 'function',
      function: {
        name: 'submit_profile_and_exams',
        description: '第 1 步提交：学习者画像摘要（learnerSummary）与已考/待考考试时间轴（examStatus）。',
        parameters: {
          type: 'object',
          required: ['learnerSummary', 'examStatus'],
          properties: {
            learnerSummary: {
              type: 'object',
              required: ['headline', 'stage', 'regionOrSchool', 'selectedSubjects', 'inferredPeriod', 'dailyMinutes', 'teachingStyle'],
              properties: {
                headline: { type: 'string', description: '1 句精炼标题（<= 28 字），概括学段、核心方向与当前主线，不要写长段落' },
                stage: { type: 'string' },
                regionOrSchool: { type: 'string' },
                selectedSubjects: { type: 'array', items: { type: 'string' } },
                inferredPeriod: { type: 'string' },
                dailyMinutes: { type: 'number' },
                teachingStyle: { type: 'string' },
              },
            },
            examStatus: {
              type: 'object',
              required: ['completedExams', 'upcomingExams'],
              properties: {
                completedExams: {
                  type: 'array',
                  description: '该学段/考制下全部相关统考/学考/合格考科目状态清单（含非选考但须参加学考的科目，如思想政治/历史/地理/生物等），按 completed/upcoming/exempt 完整列出，勿只列选考科目',
                  items: {
                    type: 'object',
                    required: ['subject', 'examName', 'status', 'confidence', 'reason'],
                    properties: {
                      subject: { type: 'string' },
                      examName: { type: 'string' },
                      status: { type: 'string', enum: ['completed', 'upcoming', 'exempt'] },
                      confidence: { type: 'string', enum: ['high', 'needs_confirm'] },
                      reason: { type: 'string' },
                    },
                  },
                },
                upcomingExams: {
                  type: 'array',
                  description: '接下来所有关键考试节点；若同一统考窗口包含多门待考科目（含非选考的学考科目如思想政治学考），须逐科单独建条或全部纳入 scope，禁止只在 note 中提及却漏记',
                  items: {
                    type: 'object',
                    required: ['id', 'title', 'date', 'dateCertainty', 'scope', 'weights', 'note'],
                    properties: {
                      id: { type: 'string' },
                      title: { type: 'string' },
                      date: { type: 'string', description: 'YYYY-MM-DD' },
                      dateCertainty: { type: 'string', enum: ['exact', 'estimated'] },
                      scope: { type: 'array', items: { type: 'string' } },
                      weights: {
                        type: 'array',
                        items: {
                          type: 'object',
                          required: ['topic', 'weight'],
                          properties: { topic: { type: 'string' }, weight: { type: 'number' } },
                        },
                      },
                      note: { type: 'string' },
                    },
                  },
                },
              },
            },
            researchSources: {
              type: 'array',
              items: { type: 'string' },
              description: '可选：本步检索查证到的关键出处摘要或域名',
            },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'submit_disciplines_and_plan',
        description: '第 2 步提交：分学科深度教学语境（disciplines）与阶段学习计划（studyPlan）。',
        parameters: {
          type: 'object',
          required: ['disciplines', 'studyPlan'],
          properties: {
            disciplines: {
              type: 'array',
              items: {
                type: 'object',
                required: ['key', 'title', 'learningScope', 'mastery', 'assessment', 'boundaries'],
                properties: {
                  key: { type: 'string' },
                  title: { type: 'string' },
                  learningScope: { type: 'string' },
                  mastery: { type: 'string' },
                  assessment: { type: 'array', items: { type: 'string' } },
                  boundaries: { type: 'array', items: { type: 'string' } },
                },
              },
            },
            studyPlan: {
              type: 'object',
              required: ['goalText', 'campaign', 'dailyWindow', 'progressTopics', 'companionMemo', 'preferenceNotes'],
              properties: {
                goalText: { type: 'string' },
                campaign: { type: 'string', enum: ['steady', 'sprint', 'recovery'] },
                dailyWindow: {
                  type: 'object',
                  required: ['weekday', 'start', 'end', 'label'],
                  properties: {
                    weekday: { type: ['integer', 'null'] },
                    start: { type: 'integer' },
                    end: { type: 'integer' },
                    label: { type: 'string' },
                  },
                },
                progressTopics: {
                  type: 'array',
                  items: {
                    type: 'object',
                    required: ['topic', 'stage'],
                    properties: { topic: { type: 'string' }, stage: { type: 'string', enum: ['current', 'preview'] } },
                  },
                },
                companionMemo: { type: 'string' },
                preferenceNotes: { type: 'array', items: { type: 'string' } },
              },
            },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'submit_knowledge_graph',
        description: '第 3 步提交：紧扣当前学期与考试范围的深度初始知识图谱（10–18 个高信号概念与 8–16 条先修/关联边）。',
        parameters: {
          type: 'object',
          required: ['concepts', 'edges'],
          properties: {
            concepts: {
              type: 'array',
              items: {
                type: 'object',
                required: ['key', 'subject', 'title', 'summary', 'semesterTag', 'selected'],
                properties: {
                  key: { type: 'string' },
                  subject: { type: 'string' },
                  title: { type: 'string' },
                  summary: { type: 'string', description: '包含核心原理、边界条件与典型易错坑' },
                  semesterTag: { type: 'string' },
                  selected: { type: 'boolean' },
                },
              },
            },
            edges: {
              type: 'array',
              items: {
                type: 'object',
                required: ['fromKey', 'toKey', 'kind', 'rationale'],
                properties: {
                  fromKey: { type: 'string' },
                  toKey: { type: 'string' },
                  kind: { type: 'string', enum: ['prereq_of', 'related_to'] },
                  rationale: { type: 'string' },
                },
              },
            },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'submit_starter_questions',
        description: '第 4 步提交：6–8 道分层诊断摸底题（foundation/core/stretch），须含规范 $...$ LaTeX、明确标准答案与分步评分要点及易错诊断。',
        parameters: {
          type: 'object',
          required: ['starterQuestions'],
          properties: {
            starterQuestions: {
              type: 'array',
              items: {
                type: 'object',
                required: ['key', 'subject', 'title', 'prompt', 'answer', 'rubric', 'conceptKeys', 'difficulty', 'selected'],
                properties: {
                  key: { type: 'string' },
                  subject: { type: 'string' },
                  title: { type: 'string' },
                  prompt: { type: 'string' },
                  answer: { type: 'string' },
                  rubric: { type: 'string' },
                  conceptKeys: { type: 'array', items: { type: 'string' } },
                  difficulty: { type: 'string', enum: ['foundation', 'core', 'stretch'] },
                  selected: { type: 'boolean' },
                },
              },
            },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'finalize_onboarding_plan',
        description: '第 5 步完成装订：核对前 4 步已全部提交且交叉引用一致，并写入诚实不确定性说明（honestyNote）。',
        parameters: {
          type: 'object',
          required: ['honestyNote'],
          properties: {
            honestyNote: { type: 'string', description: '1–3 句诚实说明：哪些信息来自联网查证，哪些日期/已考科目为估算待核对。' },
          },
        },
      },
    },
  );
  return defs;
}

export function missingOnboardingSections(state: OnboardingToolState): string[] {
  const missing: string[] = [];
  if (!state.learnerSummary || !state.examStatus) missing.push('submit_profile_and_exams');
  if (!state.disciplines || !state.studyPlan) missing.push('submit_disciplines_and_plan');
  if (!state.knowledgeGraph) missing.push('submit_knowledge_graph');
  if (!state.starterQuestions) missing.push('submit_starter_questions');
  return missing;
}

export function assembleToolProposal(state: OnboardingToolState): Record<string, unknown> | null {
  if (missingOnboardingSections(state).length > 0) return null;
  return {
    learnerSummary: state.learnerSummary,
    examStatus: state.examStatus,
    studyPlan: state.studyPlan,
    disciplines: state.disciplines,
    knowledgeGraph: state.knowledgeGraph,
    starterQuestions: state.starterQuestions,
    meta: {
      ...(state.honestyNote ? { honestyNote: state.honestyNote } : {}),
    },
  };
}

export function createOnboardingToolExecutor(options: {
  readonly state: OnboardingToolState;
  readonly emitter: OnboardingToolEmitter;
  readonly allowSearch: boolean;
  readonly allowPythonVerify: boolean;
  readonly exaApiKey?: string;
  readonly searchTool?: (query: string) => Promise<string>;
  readonly pythonTool?: (code: string) => Promise<string>;
}) {
  const studyTools = createStudyTools({
    allowSearch: options.allowSearch,
    ...(options.exaApiKey ? { exaApiKey: options.exaApiKey } : {}),
    pythonOnly: true,
  });

  const execute = async (name: string, rawArgs: Record<string, unknown>): Promise<string> => {
    if (name === 'web_search') {
      if (!options.allowSearch) return JSON.stringify({ ok: false, error: '当前未开启在线检索，请基于已知信息谨慎推演并将未确认日期标为 estimated。' });
      const query = str(rawArgs.query);
      if (!query) return JSON.stringify({ ok: false, error: 'query 不能为空。' });
      if (options.state.searchCount >= 4) {
        return JSON.stringify({ ok: false, error: '本轮联网检索配额（4 次）已用完，请直接基于已查证结果分步提交方案。' });
      }
      options.state.searchCount += 1;
      await options.emitter.setStage('profile_exams');
      await options.emitter.finding('profile_exams', 'search', query, 'Exa 联网查证');
      try {
        const result = options.searchTool
          ? await options.searchTool(query)
          : await studyTools.execute('exa_search', { query });
        if (typeof result === 'string') {
          return JSON.stringify({ ok: true, query, results: result.slice(0, 6_000) });
        }
        return JSON.stringify({ ok: false, error: result.message || '检索暂时不可用，请保守标注 estimated / needs_confirm。' });
      } catch (error) {
        return JSON.stringify({ ok: false, error: error instanceof Error ? error.message : '检索失败，请保守标注不确定项。' });
      }
    }

    if (name === 'verify_python') {
      if (!options.allowPythonVerify) return JSON.stringify({ ok: false, error: 'Python 验算沙盒未启用。' });
      const code = typeof rawArgs.code === 'string' ? rawArgs.code : '';
      if (!code.trim()) return JSON.stringify({ ok: false, error: 'code 不能为空。' });
      if (options.state.pythonCount >= 4) {
        return JSON.stringify({ ok: false, error: '本轮 Python 验算次数已达上限（4 次），请提交摸底题。' });
      }
      options.state.pythonCount += 1;
      await options.emitter.setStage('starter_questions');
      await options.emitter.finding('starter_questions', 'verify', `Python 验算 #${options.state.pythonCount}`, '沙盒核验答案');
      try {
        const result = options.pythonTool
          ? await options.pythonTool(code)
          : await studyTools.execute('python', { code });
        if (typeof result === 'string') return JSON.stringify({ ok: true, output: result.slice(0, 3_000) });
        return JSON.stringify({ ok: false, error: result.message || 'Python 验算未通过。' });
      } catch (error) {
        return JSON.stringify({ ok: false, error: error instanceof Error ? error.message : 'Python 验算失败。' });
      }
    }

    if (name === 'submit_profile_and_exams') {
      if (!isRec(rawArgs.learnerSummary) || !isRec(rawArgs.examStatus)) {
        return JSON.stringify({ ok: false, error: '必须同时提供 learnerSummary 和 examStatus 对象。' });
      }
      const upcoming = Array.isArray(rawArgs.examStatus.upcomingExams) ? rawArgs.examStatus.upcomingExams : [];
      const completed = Array.isArray(rawArgs.examStatus.completedExams) ? rawArgs.examStatus.completedExams : [];
      for (const exam of upcoming) {
        if (!isRec(exam)) continue;
        const weights = Array.isArray(exam.weights) ? exam.weights : [];
        const total = weights.reduce((sum, w) => sum + (isRec(w) && typeof w.weight === 'number' ? w.weight : 0), 0);
        if (total > 100.001) {
          return JSON.stringify({ ok: false, error: `考试「${str(exam.title)}」的权重之和为 ${total}，不能超过 100。请修正后重新调用 submit_profile_and_exams。` });
        }
      }
      options.state.learnerSummary = rawArgs.learnerSummary;
      options.state.examStatus = { completedExams: completed, upcomingExams: upcoming };
      if (Array.isArray(rawArgs.researchSources)) {
        for (const src of rawArgs.researchSources) {
          const clean = str(src);
          if (clean && !options.state.researchSources.includes(clean)) options.state.researchSources.push(clean);
        }
      }
      await options.emitter.setStage('profile_exams');
      const subjects = Array.isArray(rawArgs.learnerSummary.selectedSubjects) ? rawArgs.learnerSummary.selectedSubjects : [];
      for (const s of subjects) if (typeof s === 'string' && s.trim()) await options.emitter.finding('profile_exams', 'subject', s);
      for (const ex of completed) if (isRec(ex) && str(ex.examName)) await options.emitter.finding('profile_exams', 'exam', str(ex.examName), '已考/待核对');
      for (const ex of upcoming) if (isRec(ex) && str(ex.title)) await options.emitter.finding('profile_exams', 'exam', str(ex.title), str(ex.date) || undefined);
      return JSON.stringify({ ok: true, saved: 'profile_and_exams', next: '请调用 submit_disciplines_and_plan 提交深度分科语境与学习计划。' });
    }

    if (name === 'submit_disciplines_and_plan') {
      if (!Array.isArray(rawArgs.disciplines) || !rawArgs.disciplines.length || !isRec(rawArgs.studyPlan)) {
        return JSON.stringify({ ok: false, error: '必须提供非空 disciplines 数组和 studyPlan 对象。' });
      }
      options.state.disciplines = rawArgs.disciplines;
      options.state.studyPlan = rawArgs.studyPlan;
      await options.emitter.setStage('disciplines_plan');
      if (str(rawArgs.studyPlan.goalText)) await options.emitter.finding('disciplines_plan', 'goal', str(rawArgs.studyPlan.goalText));
      for (const d of rawArgs.disciplines) if (isRec(d) && str(d.title)) await options.emitter.finding('disciplines_plan', 'discipline', str(d.title));
      return JSON.stringify({ ok: true, saved: 'disciplines_and_plan', next: '请调用 submit_knowledge_graph 提交 10–18 个高信号概念与 8–16 条先修/关联边。' });
    }

    if (name === 'submit_knowledge_graph') {
      const concepts = Array.isArray(rawArgs.concepts) ? rawArgs.concepts : [];
      const edges = Array.isArray(rawArgs.edges) ? rawArgs.edges : [];
      if (!concepts.length) return JSON.stringify({ ok: false, error: 'concepts 不能为空，请提供 10–18 个核心知识点。' });
      const keys = new Set(concepts.map(c => (isRec(c) ? str(c.key) : '')).filter(Boolean));
      const cleanEdges = edges.filter(e => isRec(e) && keys.has(str(e.fromKey)) && keys.has(str(e.toKey)) && str(e.fromKey) !== str(e.toKey));
      options.state.knowledgeGraph = { concepts, edges: cleanEdges };
      await options.emitter.setStage('knowledge_graph');
      for (const c of concepts) if (isRec(c) && str(c.title)) await options.emitter.finding('knowledge_graph', 'concept', str(c.title), str(c.subject) || undefined);
      for (const e of cleanEdges) if (isRec(e) && str(e.rationale)) await options.emitter.finding('knowledge_graph', 'edge', str(e.rationale));
      return JSON.stringify({
        ok: true,
        saved: 'knowledge_graph',
        conceptCount: concepts.length,
        edgeCount: cleanEdges.length,
        droppedInvalidEdges: edges.length - cleanEdges.length,
        next: '请为关键定量题调用 verify_python 验算后，调用 submit_starter_questions 提交 6–8 道深度诊断摸底题。',
      });
    }

    if (name === 'submit_starter_questions') {
      const questions = Array.isArray(rawArgs.starterQuestions) ? rawArgs.starterQuestions : [];
      if (!questions.length) return JSON.stringify({ ok: false, error: 'starterQuestions 不能为空，请提供 6–8 道分层诊断摸底题。' });
      options.state.starterQuestions = questions;
      await options.emitter.setStage('starter_questions');
      for (const q of questions) if (isRec(q) && str(q.title)) await options.emitter.finding('starter_questions', 'question', str(q.title), str(q.subject) || undefined);
      return JSON.stringify({ ok: true, saved: 'starter_questions', questionCount: questions.length, next: '请调用 finalize_onboarding_plan 完成校验与装订。' });
    }

    if (name === 'finalize_onboarding_plan') {
      const missing = missingOnboardingSections(options.state);
      if (missing.length > 0) {
        return JSON.stringify({ ok: false, error: `尚缺少以下必需分步提交：${missing.join(', ')}。请先补齐后再调用 finalize_onboarding_plan。` });
      }
      const note = str(rawArgs.honestyNote);
      if (note) options.state.honestyNote = note;
      options.state.finalized = true;
      await options.emitter.setStage('verify');
      return JSON.stringify({ ok: true, finalized: true });
    }

    return JSON.stringify({ ok: false, error: `未知工具：${name}` });
  };

  return { execute };
}

export type OnboardingProposalShape = OnboardingProposalDraft;
