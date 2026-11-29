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

function upsertByKey(existing: readonly unknown[], incoming: readonly unknown[], keyOf: (item: Record<string, unknown>) => string): unknown[] {
  const out = [...existing];
  const indexByKey = new Map<string, number>();
  for (let i = 0; i < out.length; i++) {
    const item = out[i];
    if (isRec(item)) {
      const k = keyOf(item);
      if (k) indexByKey.set(k, i);
    }
  }
  for (const item of incoming) {
    if (!isRec(item)) continue;
    const k = keyOf(item);
    const idx = k ? indexByKey.get(k) : undefined;
    if (idx !== undefined) out[idx] = item;
    else {
      if (k) indexByKey.set(k, out.length);
      out.push(item);
    }
  }
  return out;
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
        description: '提交或修订学习者画像摘要（learnerSummary）与已考/待考考试时间轴（examStatus）。支持多次调用，传 mode="merge" 可按科目/ID 增量追加或局部修订而不覆盖已有内容。',
        parameters: {
          type: 'object',
          properties: {
            mode: { type: 'string', enum: ['replace', 'merge'], description: '默认 replace；传 merge 可只补录/更新局部字段或单场考试' },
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
        description: '提交或修订分学科教学语境（disciplines）与阶段学习计划（studyPlan）。支持多次调用，mode="merge" 按学科 key 增量合并。',
        parameters: {
          type: 'object',
          properties: {
            mode: { type: 'string', enum: ['replace', 'merge'] },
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
        description: '提交或增量扩充高层开局知识图谱（累计 14–22 个“大模块/主干章节级”顶层节点与 10–20 条主干先修/关联边，各活跃学科与待考学考科目均衡覆盖，每科 3–5 个；不要堆砌零散细小解题技巧）。推荐按学科分批用 mode="merge" 快速提交，随时可按 key 修订。',
        parameters: {
          type: 'object',
          properties: {
            mode: { type: 'string', enum: ['replace', 'merge'], description: '默认 replace；传 merge 按 concept.key 与边键增量合并' },
            concepts: {
              type: 'array',
              items: {
                type: 'object',
                required: ['key', 'subject', 'title', 'summary', 'semesterTag', 'selected'],
                properties: {
                  key: { type: 'string' },
                  subject: { type: 'string' },
                  title: { type: 'string', description: '高层主干模块/章节名（如“力学与运动规律”“静电场与带电粒子”“水溶液中的离子平衡”“算法与程序设计”），避免细碎小题型' },
                  summary: { type: 'string', description: '概括本模块的核心骨架、包含的主要子主题与关键认知边界' },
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
        description: '提交或增量增改诊断摸底题（累计 6–8 道，含规范 $...$ LaTeX、标准答案与分步 rubric）。凡多小问大题或带共享阅读材料的题组，必须把公共题干/阅读材料放在 prompt，把各小问独立写进 parts 数组（系统将原样建父大题 + 独立小题资产 + sharedMaterial 块 + part_of 边），不要把 (1)/(2)/(3) 硬挤进一段纯文本。支持分批调用与 mode="merge" 按 key 局部修正单题。',
        parameters: {
          type: 'object',
          properties: {
            mode: { type: 'string', enum: ['replace', 'merge'], description: '默认 replace；传 merge 按 question.key 增量添加或修正单题' },
            starterQuestions: {
              type: 'array',
              items: {
                type: 'object',
                required: ['key', 'subject', 'title', 'prompt', 'answer', 'rubric', 'conceptKeys', 'difficulty', 'selected'],
                properties: {
                  key: { type: 'string' },
                  subject: { type: 'string' },
                  title: { type: 'string' },
                  prompt: { type: 'string', description: '单问题目直接写题干；多小问大题仅写公共题干/共享阅读材料，各小问正文写进 parts 数组' },
                  answer: { type: 'string', description: '单问题写标准答案；多小问大题可写总览摘要或留空（每小问答案写在 parts[i].answer）' },
                  rubric: { type: 'string', description: '单问题写评分要点与错因；多小问大题每小问评分要点写在 parts[i].rubric' },
                  parts: {
                    type: 'array',
                    description: '多小问大题/阅读题组必填：每个小问作为独立结构化题项落库（自动绑定 sharedMaterial 指向父题干并建 part_of 边）',
                    items: {
                      type: 'object',
                      required: ['prompt', 'answer', 'rubric'],
                      properties: {
                        key: { type: 'string', description: '可选：小问稳定键，如 part-1、part-2' },
                        label: { type: 'string', description: '小问标号，如 (1)、(2)、(3)' },
                        prompt: { type: 'string', description: '该小问自身设问（不含公共题干）' },
                        answer: { type: 'string', description: '该小问标准答案' },
                        rubric: { type: 'string', description: '该小问得分点与常见错因' },
                        conceptKeys: { type: 'array', items: { type: 'string' }, description: '可选：该小问精准命中的知识点 key（不填则继承父题）' },
                      },
                    },
                  },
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
        name: 'inspect_draft',
        description: '只读查看当前冷启动草稿摘要（各块进度、已录入考试/学科/概念 key/摸底题 key 与交叉引用告警），便于定稿前快速查漏补缺。',
        parameters: { type: 'object', properties: {} },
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

function hasUnstructuredSubPartsInPrompt(q: Record<string, unknown>): boolean {
  const parts = Array.isArray(q.parts) ? q.parts.filter(isRec) : [];
  if (parts.length >= 2) return false;
  const strippedMath = str(q.prompt).replace(/\$\$[\s\S]*?\$\$|\$(?:\\.|[^$\\])+\$/g, ' ');
  return /(?:^|[\s。？！；：，、.?!;:,])(?:\(\s*1\s*\)|（\s*1\s*）|①)[\s\S]+[\s。？！；：，、.?!;:,](?:\(\s*2\s*\)|（\s*2\s*）|②)/.test(strippedMath);
}

function preserveStructuredQuestion(raw: unknown): unknown {
  if (!isRec(raw)) return raw;
  const rawParts = Array.isArray(raw.parts) ? raw.parts.filter(isRec) : [];
  if (rawParts.length < 2) {
    const next = { ...raw };
    delete next.parts;
    return next;
  }
  const parts = rawParts
    .map((part, idx) => ({
      key: str(part.key) || `part-${idx + 1}`,
      label: str(part.label) || `(${idx + 1})`,
      prompt: str(part.prompt),
      answer: str(part.answer),
      rubric: str(part.rubric),
      ...(Array.isArray(part.conceptKeys) ? { conceptKeys: part.conceptKeys.filter((k): k is string => typeof k === 'string' && k.trim().length > 0) } : {}),
    }))
    .filter(part => part.prompt);
  if (parts.length < 2) {
    const next = { ...raw };
    delete next.parts;
    return next;
  }
  return { ...raw, parts };
}

function summarizeGraphDiagnostics(state: OnboardingToolState): {
  subjectCounts: Record<string, number>;
  warnings: string[];
  conceptKeys: string[];
} {
  const concepts = Array.isArray(state.knowledgeGraph?.concepts)
    ? state.knowledgeGraph.concepts.filter(isRec)
    : [];
  const subjectCounts: Record<string, number> = {};
  const conceptKeys: string[] = [];
  for (const c of concepts) {
    const k = str(c.key);
    if (k) conceptKeys.push(k);
    const subj = str(c.subject) || '未分类';
    subjectCounts[subj] = (subjectCounts[subj] ?? 0) + 1;
  }
  const warnings: string[] = [];
  const disciplineTitles = (state.disciplines ?? [])
    .filter(isRec)
    .map(d => str(d.title))
    .filter(Boolean);
  for (const title of disciplineTitles) {
    const matched = Object.entries(subjectCounts).some(([subj, count]) =>
      count > 0 && (subj === title || subj.includes(title) || title.includes(subj)),
    );
    if (!matched) warnings.push(`学科「${title}」尚无任何知识图谱主干节点，建议用 mode="merge" 补齐 3–5 个高层模块节点。`);
  }
  const counts = Object.values(subjectCounts);
  if (counts.length >= 2) {
    const maxCount = Math.max(...counts);
    const minCount = Math.min(...counts);
    if (minCount <= 2 && maxCount >= 6 && maxCount >= minCount * 3) {
      warnings.push(
        `图谱学科分布偏斜（${Object.entries(subjectCounts).map(([k, v]) => `${k}:${v}`).join('，')}）。初始开局图谱应为高层主干模块级，建议精简过细节点并用 mode="merge" 补齐偏少学科至每科 3–5 个模块。`,
      );
    }
  }
  if (concepts.length > 26) {
    warnings.push(`当前已有 ${concepts.length} 个节点，作为初始开局偏细，建议收拢至 14–22 个高层主干模块。`);
  }
  return { subjectCounts, warnings, conceptKeys };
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
      if (options.state.searchCount >= 5) {
        return JSON.stringify({ ok: false, error: '本轮联网检索配额（5 次）已用完，请直接基于已查证结果分步提交方案。' });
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
      if (options.state.pythonCount >= 6) {
        return JSON.stringify({ ok: false, error: '本轮 Python 验算次数已达上限（6 次），请提交摸底题。' });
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
      const merge = rawArgs.mode === 'merge';
      const incomingSummary = isRec(rawArgs.learnerSummary) ? rawArgs.learnerSummary : undefined;
      const incomingExamStatus = isRec(rawArgs.examStatus) ? rawArgs.examStatus : undefined;
      if (!merge && (!incomingSummary || !incomingExamStatus)) {
        return JSON.stringify({ ok: false, error: 'replace 模式下必须同时提供 learnerSummary 和 examStatus 对象；局部补录请传 mode="merge"。' });
      }
      if (merge && !incomingSummary && !incomingExamStatus && !Array.isArray(rawArgs.researchSources)) {
        return JSON.stringify({ ok: false, error: 'merge 模式下请至少提供 learnerSummary、examStatus 或 researchSources 之一。' });
      }
      const existingCompleted = Array.isArray(options.state.examStatus?.completedExams) ? options.state.examStatus.completedExams : [];
      const existingUpcoming = Array.isArray(options.state.examStatus?.upcomingExams) ? options.state.examStatus.upcomingExams : [];
      const incomingCompleted = Array.isArray(incomingExamStatus?.completedExams) ? incomingExamStatus.completedExams : [];
      const incomingUpcoming = Array.isArray(incomingExamStatus?.upcomingExams) ? incomingExamStatus.upcomingExams : [];
      const upcoming = merge
        ? upsertByKey(existingUpcoming, incomingUpcoming, ex => str(ex.id) || str(ex.title))
        : incomingUpcoming;
      const completed = merge
        ? upsertByKey(existingCompleted, incomingCompleted, ex => `${str(ex.subject)}::${str(ex.examName)}`)
        : incomingCompleted;
      for (const exam of upcoming) {
        if (!isRec(exam)) continue;
        const weights = Array.isArray(exam.weights) ? exam.weights : [];
        const total = weights.reduce((sum, w) => sum + (isRec(w) && typeof w.weight === 'number' ? w.weight : 0), 0);
        if (total > 100.001) {
          return JSON.stringify({ ok: false, error: `考试「${str(exam.title)}」的权重之和为 ${total}，不能超过 100。请修正后重新调用 submit_profile_and_exams。` });
        }
      }
      if (incomingSummary) {
        options.state.learnerSummary = merge && options.state.learnerSummary
          ? { ...options.state.learnerSummary, ...incomingSummary }
          : incomingSummary;
      }
      if (incomingExamStatus || !merge) {
        options.state.examStatus = { completedExams: completed, upcomingExams: upcoming };
      }
      if (Array.isArray(rawArgs.researchSources)) {
        for (const src of rawArgs.researchSources) {
          const clean = str(src);
          if (clean && !options.state.researchSources.includes(clean)) options.state.researchSources.push(clean);
        }
      }
      await options.emitter.setStage('profile_exams');
      const subjects = Array.isArray(incomingSummary?.selectedSubjects) ? incomingSummary.selectedSubjects : [];
      for (const s of subjects) if (typeof s === 'string' && s.trim()) await options.emitter.finding('profile_exams', 'subject', s);
      for (const ex of incomingCompleted) if (isRec(ex) && str(ex.examName)) await options.emitter.finding('profile_exams', 'exam', str(ex.examName), '已考/待核对');
      for (const ex of incomingUpcoming) if (isRec(ex) && str(ex.title)) await options.emitter.finding('profile_exams', 'exam', str(ex.title), str(ex.date) || undefined);
      return JSON.stringify({
        ok: true,
        saved: 'profile_and_exams',
        mode: merge ? 'merge' : 'replace',
        completedExamCount: completed.length,
        upcomingExamCount: upcoming.length,
        next: '可随时再用 mode="merge" 补录/修改单场考试，或继续调用 submit_disciplines_and_plan。',
      });
    }

    if (name === 'submit_disciplines_and_plan') {
      const merge = rawArgs.mode === 'merge';
      const incomingDisciplines = Array.isArray(rawArgs.disciplines) ? rawArgs.disciplines : undefined;
      const incomingPlan = isRec(rawArgs.studyPlan) ? rawArgs.studyPlan : undefined;
      if (!merge && (!incomingDisciplines?.length || !incomingPlan)) {
        return JSON.stringify({ ok: false, error: 'replace 模式下必须提供非空 disciplines 数组和 studyPlan 对象；局部修订请传 mode="merge"。' });
      }
      if (merge && !incomingDisciplines?.length && !incomingPlan) {
        return JSON.stringify({ ok: false, error: 'merge 模式下请至少提供 disciplines 或 studyPlan 之一。' });
      }
      if (incomingDisciplines?.length) {
        options.state.disciplines = merge && Array.isArray(options.state.disciplines)
          ? upsertByKey(options.state.disciplines, incomingDisciplines, d => str(d.key) || str(d.title))
          : incomingDisciplines;
      }
      if (incomingPlan) {
        options.state.studyPlan = merge && options.state.studyPlan
          ? { ...options.state.studyPlan, ...incomingPlan }
          : incomingPlan;
      }
      await options.emitter.setStage('disciplines_plan');
      if (str(incomingPlan?.goalText)) await options.emitter.finding('disciplines_plan', 'goal', str(incomingPlan?.goalText));
      for (const d of incomingDisciplines ?? []) if (isRec(d) && str(d.title)) await options.emitter.finding('disciplines_plan', 'discipline', str(d.title));
      return JSON.stringify({
        ok: true,
        saved: 'disciplines_and_plan',
        mode: merge ? 'merge' : 'replace',
        disciplineCount: options.state.disciplines?.length ?? 0,
        next: '请调用 submit_knowledge_graph 提交高层开局知识图谱（推荐按学科分批 mode="merge" 快速提交，每科 3–5 个主干模块）。',
      });
    }

    if (name === 'submit_knowledge_graph') {
      const merge = rawArgs.mode === 'merge';
      const incomingConcepts = Array.isArray(rawArgs.concepts) ? rawArgs.concepts : [];
      const incomingEdges = Array.isArray(rawArgs.edges) ? rawArgs.edges : [];
      const existingConcepts = Array.isArray(options.state.knowledgeGraph?.concepts) ? options.state.knowledgeGraph.concepts : [];
      const existingEdges = Array.isArray(options.state.knowledgeGraph?.edges) ? options.state.knowledgeGraph.edges : [];
      const concepts = merge
        ? upsertByKey(existingConcepts, incomingConcepts, c => str(c.key) || `${str(c.subject)}::${str(c.title)}`)
        : incomingConcepts;
      if (!concepts.length) return JSON.stringify({ ok: false, error: 'concepts 不能为空，请提供 14–22 个高层主干模块节点（可按学科分批 mode="merge" 提交）。' });
      const rawEdges = merge
        ? upsertByKey(existingEdges, incomingEdges, e => `${str(e.fromKey)}::${str(e.toKey)}::${str(e.kind)}`)
        : incomingEdges;
      const keys = new Set(concepts.map(c => (isRec(c) ? str(c.key) : '')).filter(Boolean));
      const cleanEdges = rawEdges.filter(e => isRec(e) && keys.has(str(e.fromKey)) && keys.has(str(e.toKey)) && str(e.fromKey) !== str(e.toKey));
      options.state.knowledgeGraph = { concepts, edges: cleanEdges };
      await options.emitter.setStage('knowledge_graph');
      for (const c of incomingConcepts) if (isRec(c) && str(c.title)) await options.emitter.finding('knowledge_graph', 'concept', str(c.title), str(c.subject) || undefined);
      for (const e of incomingEdges) if (isRec(e) && str(e.rationale)) await options.emitter.finding('knowledge_graph', 'edge', str(e.rationale));
      const diag = summarizeGraphDiagnostics(options.state);
      return JSON.stringify({
        ok: true,
        saved: 'knowledge_graph',
        mode: merge ? 'merge' : 'replace',
        conceptCount: concepts.length,
        edgeCount: cleanEdges.length,
        subjectCounts: diag.subjectCounts,
        droppedInvalidEdges: rawEdges.length - cleanEdges.length,
        ...(diag.warnings.length ? { balanceWarnings: diag.warnings } : {}),
        next: diag.warnings.length
          ? '检测到图谱覆盖或均衡告警，建议先用 mode="merge" 补齐/收拢图谱，或继续调用 submit_starter_questions。'
          : '可继续用 mode="merge" 追加学科/关系边，或调用 verify_python + submit_starter_questions 提交 6–8 道诊断摸底题。',
      });
    }

    if (name === 'submit_starter_questions') {
      const merge = rawArgs.mode === 'merge';
      const incomingRaw = Array.isArray(rawArgs.starterQuestions) ? rawArgs.starterQuestions : [];
      const incoming = incomingRaw.map(preserveStructuredQuestion);
      const existing = Array.isArray(options.state.starterQuestions) ? options.state.starterQuestions : [];
      const questions = merge
        ? upsertByKey(existing, incoming, q => str(q.key) || str(q.title))
        : incoming;
      if (!questions.length) return JSON.stringify({ ok: false, error: 'starterQuestions 不能为空，请提供 6–8 道分层诊断摸底题（可分批 mode="merge" 提交）。' });
      options.state.starterQuestions = questions;
      await options.emitter.setStage('starter_questions');
      for (const q of incoming) if (isRec(q) && str(q.title)) await options.emitter.finding('starter_questions', 'question', str(q.title), str(q.subject) || undefined);
      const unstructured = questions
        .filter(isRec)
        .filter(hasUnstructuredSubPartsInPrompt)
        .map(q => str(q.key) || str(q.title));
      return JSON.stringify({
        ok: true,
        saved: 'starter_questions',
        mode: merge ? 'merge' : 'replace',
        questionCount: questions.length,
        ...(unstructured.length
          ? {
            structureWarnings: [
              `以下题目在 prompt 中包含多小问编号但未拆分到结构化 parts 数组：${unstructured.join(', ')}。请用 mode="merge" 把公共题干放 prompt、各小问拆入 parts 数组，以便系统建立大题 sharedMaterial 与 part_of 关系。`,
            ],
          }
          : {}),
        next: unstructured.length
          ? '请优先用 mode="merge" 将上述多小问大题拆入 parts 数组，随后调用 inspect_draft 或 finalize_onboarding_plan。'
          : questions.length < 6
            ? `当前已录入 ${questions.length} 道摸底题，可继续用 mode="merge" 补充或局部修订，完成后调用 inspect_draft 或 finalize_onboarding_plan。`
            : '可调用 inspect_draft 快速复查覆盖与交叉引用，确认无误后调用 finalize_onboarding_plan 完成装订。',
      });
    }

    if (name === 'inspect_draft') {
      const missing = missingOnboardingSections(options.state);
      const diag = summarizeGraphDiagnostics(options.state);
      const conceptKeySet = new Set(diag.conceptKeys);
      const upcoming = Array.isArray(options.state.examStatus?.upcomingExams) ? options.state.examStatus.upcomingExams.filter(isRec) : [];
      const completed = Array.isArray(options.state.examStatus?.completedExams) ? options.state.examStatus.completedExams.filter(isRec) : [];
      const questions = Array.isArray(options.state.starterQuestions) ? options.state.starterQuestions.filter(isRec) : [];
      const unlinkedConceptKeys = new Set<string>();
      const unstructuredQuestions: string[] = [];
      for (const q of questions) {
        if (hasUnstructuredSubPartsInPrompt(q)) unstructuredQuestions.push(str(q.key) || str(q.title));
        const allKeys = [
          ...(Array.isArray(q.conceptKeys) ? q.conceptKeys : []),
          ...(Array.isArray(q.parts) ? q.parts.flatMap(p => (isRec(p) && Array.isArray(p.conceptKeys) ? p.conceptKeys : [])) : []),
        ];
        for (const ck of allKeys) {
          const clean = str(ck);
          if (clean && !conceptKeySet.has(clean)) unlinkedConceptKeys.add(clean);
        }
      }
      const warnings = [...diag.warnings];
      if (unlinkedConceptKeys.size > 0) {
        warnings.push(`存在未匹配到图谱节点 key 的摸底题引用：${[...unlinkedConceptKeys].join(', ')}。`);
      }
      if (unstructuredQuestions.length > 0) {
        warnings.push(`存在未拆入 parts 数组的多小问大题：${unstructuredQuestions.join(', ')}，请用 mode="merge" 拆成结构化 parts。`);
      }
      return JSON.stringify({
        ok: true,
        missingSections: missing,
        headlineLength: str(options.state.learnerSummary?.headline).length,
        completedExams: completed.map(e => `${str(e.subject)}:${str(e.examName)}(${str(e.status)})`),
        upcomingExams: upcoming.map(e => `${str(e.id)}:${str(e.title)}(${str(e.date)})`),
        disciplines: (options.state.disciplines ?? []).filter(isRec).map(d => `${str(d.key)}:${str(d.title)}`),
        conceptCount: diag.conceptKeys.length,
        subjectCounts: diag.subjectCounts,
        edgeCount: Array.isArray(options.state.knowledgeGraph?.edges) ? options.state.knowledgeGraph.edges.length : 0,
        questionCount: questions.length,
        questionKeys: questions.map(q => str(q.key)),
        structuredMultiPartCount: questions.filter(q => Array.isArray(q.parts) && q.parts.length >= 2).length,
        warnings,
      });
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
