// 后端枚举 → 学习者可读中文。

export const CRAMMING_RISK_LABEL = '刚集中练完手感热 · 隔 1–2 天再看一次才算真稳';
export const INTERFERENCE_LABEL = {
  retrieval: '易与相邻概念串台 · 下次放在一起对照辨析更稳',
  encoding: '刚混学相近概念易冲淡 · 隔天分开复习更稳',
};

// 只翻译系统生成的批改说明，作答、引用原文和代码保持原样。
export const assessmentNote = (text: string) => text
  .replace(/保持 unknown/g, '暂时无法判断')
  .replace(/代码沙箱仅产出客观测试结果，定性维度/g, '测试只检查代码运行结果，代码风格')
  .replace(/^已按评分标准完成评阅。$/g, '已完成批改。')
  .replace(/^独立验算：none$/gm, '尚未核对')
  .replace(/^独立验算：(?:dual_solve(?:_and_python)?|python_only)$/gm, '答案已核对')
  .replace(/^独立验算：/gm, '')
  .replace(/尚未执行独立验算/g, '尚未核对')
  .replace(/参考答案与独立盲解存在实质冲突/g, '答案核对存在冲突')
  .replace(/独立盲解完成 (\d+\/2) 路/g, '已完成 $1 次答案核对')
  .replace(/已通过独立双解(?:与 Python 验算|验算)|已通过独立验算|已用 Python 验算/g, '答案已核对')
  // 旧题可能只执行了恒真占位式，不能据此宣称数值正确。
  .replace(/；Python 验算通过(?=。|$)/gm, '')
  .replace(/Python 验算通过/g, '验算已通过')
  .replace(/Python 验算未完成/g, '数值验算未完成')
  .replace(/Python 验算结果为假/g, '数值验算未通过')
  .replace(/独立盲解|独立双解|独立验算/g, '答案核对');

// 与 learner/views/mastery.ts 的短标签保持一致。
const ERROR_STAGE_LABELS: Readonly<Record<string, string>> = {
  reading: '审题漏条件', modeling: '概念与建模', strategy: '思路与策略',
  execution: '计算与执行', expression: '表达规范',
};

const HYPOTHESIS_STATUS_LABELS: Record<string, string> = {
  active: '活跃', tentative: '初步观察', observed: '初步观察', supported: '已有依据',
  disputed: '存在反例', contested: '存在反例', needs_review: '待核对',
  improving: '正在好转', retired: '已解决', relapsed: '再次出现',
};

const ATTEMPT_VERDICT_LABELS: Record<string, string> = {
  correct: '答对', incorrect: '答错', partial: '部分正确', pending: '待评阅',
  unanswered: '未作答', 'self-check': '自评', unknown: '已作答', ungraded: '已作答', submitted: '已作答',
};

const RECORD_KIND_LABELS: Record<string, string> = {
  concept: '概念', question: '题目', material: '材料', capture: '交入原件', source: '原件',
  paper: '试卷', attempt: '作答', textbook: '教材', external: '外部来源', notion: '外部来源',
  misconception: '错因', discussion: '对话', method: '方法', archetype: '题型', discipline: '学科',
  onboarding: '初次设置', note: '笔记', page: '笔记', observation: '观察', goal: '目标', task: '任务', record: '记录',
};

const RELATION_LABELS: Record<string, string> = {
  attempt_of: '对应作答', contains_question: '包含题目', derived_from: '来自', references: '引用',
  based_on: '依据', prereq_of: '前置', prerequisite: '前置', successor: '后继', part_of: '包含',
  contrasts_with: '易混', confusable: '易混', targets_concept: '指向概念', variant_of: '变式',
  explains: '解释', addresses_pitfall: '针对易错', supersedes: '取代', transfer: '迁移',
  maps_to_chapter: '章节映射', instance_of: '实例', supports: '支持', contradicts: '冲突', related_to: '相关',
};

const TOOL_OR_JOB_LABELS: Readonly<Record<string, string>> = {
  'knowledge-maintenance-call-v1': '正在整理知识库关联',
  'knowledge-maintenance-v1': '正在整理知识库关联',
  'research-worker-v1': '正在整理后台教研记录',
  'background-research-scout-v1': '正在查看相关薄弱点',
  'question-independent-solve': '正在核对题目解法',
  'question-contract-validation': '正在检查题目',
  'question-meta-gardening': '正在补充题目知识点',
  'vision-ocr': '正在识别试卷内容',
  'workbook-rubric': '正在按步骤评阅作答',
  'teaching-model': '同伴正在组织讲解',
  'intake-mineru': '正在提取文档内容',
  'onboarding-setup': '正在整理学习画像',
  read_context: '正在回顾相关学习记录',
  find_tools: '正在准备所需资料',
  open_result: '正在查阅具体材料',
  open_tool_result: '正在查阅具体材料',
  search_learning: '正在检索学习记录',
  open_learning: '正在查阅学习记录',
  query_learner_model: '正在核对学习掌握状态',
  run_sandbox: '正在验算关键步骤',
  exa_search: '正在检索参考资料',
  'exa-search': '正在检索参考资料',
  save_belief: '正在记录学习要点',
  save_page: '正在整理活教材内容',
  save_question: '正在保存题目记录',
  save_edge: '正在关联相关概念',
  manage_activity: '正在更新学习活动',
  mount_artifact: '正在生成交互图解',
  edit_handout_blocks: '正在调整后续讲义',
  call_discovered_tool: '正在调用扩展资料工具',
  read_skill: '正在调用教学策略',
  load_skill: '正在调用教学策略',
  read_skill_resource: '正在参考教学细则',
  read_skill_reference: '正在参考教学细则',
  read_workspace: '正在查阅相关材料',
  search_workspace: '正在检索学习资料',
  ask_learner: '互动追问',
  read_learner_radar: '正在查看学情雷达',
  retrieve_memory: '正在检索长期记忆',
  open_memory_region: '正在展开更多记忆片段',
  prepare_targeted_action: '正在准备针对性练习',
  propose_takeaway: '正在整理学习要点',
  propose_standing_directive: '正在起草长期学习约定',
  report_feynman_progress: '正在记录讲解进度',
  record_observation: '正在记录学习观察',
  save_relation: '正在关联相关概念',
  save_workspace: '正在保存学习记录',
  read_evidence: '正在核对历史作答',
  read_lesson: '正在核对课堂原文',
  python_check: '正在验算关键步骤',
};

const containsNonAscii = (v: string) => /[^\x00-\x7F]/.test(v);
const HAS_HAN_RE = /\p{Script=Han}/u;
const ULID_TOKEN_RE = /\b(?:garden:)?[0-9A-HJKMNP-TV-Z]{26}\b/g;
const INTERNAL_SLUG_RE = /^[a-z0-9]+(?:[-_.:][a-z0-9]+)+$/i;
const INTERNAL_NOISE_RE = /[（(]\s*(?:1\s*-?\s*hop|rev\s*\d+|v\d+)\s*[）)]|\brev\s*\d+\b/gi;
const cleanLabel = (value: string): string => value
  .replace(ULID_TOKEN_RE, '').replace(/引用到透镜/g, '引用到同伴').replace(INTERNAL_NOISE_RE, '')
  .replace(/\s*[·•/-]\s*$/, '').replace(/\s{2,}/g, ' ').trim();

function labelFor(value: string | null | undefined, labels: Record<string, string>, fallback: string): string | null {
  const raw = value ? cleanLabel(value) : '';
  if (!raw) return null;
  return labels[raw.toLowerCase()] ?? (containsNonAscii(raw) ? raw : fallback);
}

export function errorStageLabel(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const lowered = value.trim().toLowerCase();
  const stage = lowered === 'comprehension' ? 'reading' : lowered;
  return Object.hasOwn(ERROR_STAGE_LABELS, stage) ? ERROR_STAGE_LABELS[stage]! : null;
}

export const hypothesisStatusLabel = (status: string | null | undefined) =>
  labelFor(status, HYPOTHESIS_STATUS_LABELS, '观察中') ?? '观察中';
export const attemptVerdictLabel = (verdict: string | null | undefined) =>
  labelFor(verdict, ATTEMPT_VERDICT_LABELS, '已作答') ?? '已作答';
export const recordKindLabel = (kind: string | null | undefined) => labelFor(kind, RECORD_KIND_LABELS, '记录');
export const relationLabel = (relation: string | null | undefined) => labelFor(relation, RELATION_LABELS, '关联');

const EMBEDDED_JSON_RE = /\{[\s\S]*\}/;
const EMBEDDED_JSON_ARRAY_RE = /\[[\s\S]*["':][\s\S]*\]/;
const TOOL_PREFIX_RE = /^([a-z0-9_.-]+)\s*(?:[:：(\s]|$)/i;
const CALL_ARGS_RE = /^([a-z][a-z0-9_.-]*)\s*\([\s\S]*\)$/i;
const WRAPPED_TOOL_RE = /^(?:调用工具|tool|error|blocked|loop|invalid arguments)\s*[·•:/-]\s*(.+)$/i;
const MCP_LABEL_RE = /^mcp(?:\s*[·•:/-]|_)/i;
const FOUND_TOOLS_RE = /^found\s+\d+\s+tools?$/i;
const INTERNAL_TOKEN_RE =
  /\b(?:mcp_[a-z0-9_-]+|[a-z][a-z0-9]*(?:_[a-z0-9]+)+)\b|@(?:res|calc)_[a-z0-9_]+|\b[a-z][a-z0-9_]*\s*=\s*\S+/i;
const PATH_ARG_RE = /(?:^|[\s(])\/?(?:[a-z][a-z0-9_.-]{1,}\/)+[a-z0-9_.-]{2,}(?:\.[a-z0-9]{1,8})?\b/i;
const LEGACY_WAIT_RE = /^等你回答$/;
const HIDE_STEP_SUMMARY_TOOLS = new Set([
  'find_tools',
  'open_tool_result',
  'open_result',
  'call_discovered_tool',
  'read_skill',
  'read_skill_resource',
]);

function lookupToolOrJobLabel(raw: string): string | undefined {
  const lower = raw.trim().replace(/^local:/i, '').toLowerCase();
  if (!lower) return undefined;
  if (Object.hasOwn(TOOL_OR_JOB_LABELS, lower)) return TOOL_OR_JOB_LABELS[lower];
  if (MCP_LABEL_RE.test(lower)) return '正在调用扩展资料工具';
  if (FOUND_TOOLS_RE.test(lower)) return '已准备所需资料';
  const underscored = lower.replace(/[\s.-]+/g, '_').replace(/^_+|_+$/g, '');
  if (underscored && Object.hasOwn(TOOL_OR_JOB_LABELS, underscored)) return TOOL_OR_JOB_LABELS[underscored];
  return undefined;
}

function isSafeLearnerStepText(text: string): boolean {
  if (!text || !HAS_HAN_RE.test(text)) return false;
  if (INTERNAL_SLUG_RE.test(text) || INTERNAL_TOKEN_RE.test(text) || PATH_ARG_RE.test(text)) return false;
  if (EMBEDDED_JSON_RE.test(text) || EMBEDDED_JSON_ARRAY_RE.test(text)) return false;
  if (LEGACY_WAIT_RE.test(text)) return false;
  return true;
}

/** 将内部工具 slug、带空格英文标签、ULID 或 JSON 文本清洗为学习者可读的一句话中文。 */
export function humanizeAgentStepLabel(raw: string | null | undefined, fallback = '同伴正在处理…'): string {
  const trimmed = raw?.trim();
  if (!trimmed || trimmed.startsWith('{') || trimmed.startsWith('[')) return fallback;
  if (LEGACY_WAIT_RE.test(trimmed)) return '互动追问';
  const direct = lookupToolOrJobLabel(trimmed);
  if (direct) return direct;
  if (MCP_LABEL_RE.test(trimmed)) return '正在调用扩展资料工具';
  const wrapped = WRAPPED_TOOL_RE.exec(trimmed);
  if (wrapped) return lookupToolOrJobLabel(wrapped[1]!) ?? fallback;
  const callMatch = CALL_ARGS_RE.exec(trimmed);
  if (callMatch) return lookupToolOrJobLabel(callMatch[1]!) ?? fallback;
  if (EMBEDDED_JSON_RE.test(trimmed) || EMBEDDED_JSON_ARRAY_RE.test(trimmed)) {
    const prefix = TOOL_PREFIX_RE.exec(trimmed)?.[1];
    const byPrefix = prefix ? lookupToolOrJobLabel(prefix) : undefined;
    if (byPrefix) return byPrefix;
    const withoutJson = trimmed
      .replace(EMBEDDED_JSON_RE, '')
      .replace(EMBEDDED_JSON_ARRAY_RE, '')
      .replace(/[:：,\s·•-]+$/, '')
      .trim();
    if (!withoutJson) return fallback;
    const byWithout = lookupToolOrJobLabel(withoutJson);
    if (byWithout) return byWithout;
    const cleanedWithout = cleanLabel(withoutJson);
    return isSafeLearnerStepText(cleanedWithout) ? cleanedWithout : fallback;
  }
  const cleaned = cleanLabel(trimmed);
  if (!cleaned) return fallback;
  if (LEGACY_WAIT_RE.test(cleaned)) return '互动追问';
  const mapped = lookupToolOrJobLabel(cleaned);
  if (mapped) return mapped;
  return isSafeLearnerStepText(cleaned) ? cleaned : fallback;
}

export interface AgentStepLabelInput {
  readonly name?: string | null | undefined;
  readonly tool?: string | null | undefined;
  readonly label?: string | null | undefined;
  readonly status?: 'running' | 'done' | 'error' | undefined;
}

export interface AgentStepLabelOptions {
  readonly awaitingAnswer?: boolean | undefined;
  readonly fallback?: string | undefined;
}

function formatMappedStepStatus(mapped: string, status: AgentStepLabelInput['status']): string {
  if (status === 'done') return mapped.replace(/^正在/, '已');
  if (status === 'error') return mapped.replace(/^正在/, '');
  return mapped;
}

export function isAskLearnerStep(
  step: Pick<AgentStepLabelInput, 'name' | 'tool'> | null | undefined,
): boolean {
  const key = (step?.name ?? step?.tool ?? '').trim().toLowerCase();
  return key === 'ask_learner';
}

/** 进度摘要与展开明细共用：优先识别稳定工具名，再回退安全可读标签或通用提示。 */
export function resolveAgentStepLabel(
  step: AgentStepLabelInput | null | undefined,
  options: AgentStepLabelOptions = {},
): string {
  const fallback = options.fallback ?? '处理相关步骤';
  if (!step) return fallback;
  if (isAskLearnerStep(step)) {
    if (step.status === 'running') {
      return options.awaitingAnswer ? '等你回答' : '正在准备互动追问';
    }
    if (step.status === 'error') return '互动追问未完成';
    return '已完成互动追问';
  }
  const rawName = step.name?.trim() || step.tool?.trim() || '';
  if (rawName) {
    const byName = lookupToolOrJobLabel(rawName);
    if (byName) return formatMappedStepStatus(byName, step.status);
  }
  const rawLabel = step.label?.trim() || '';
  if (rawLabel) {
    const byLabel = lookupToolOrJobLabel(rawLabel);
    if (byLabel) return formatMappedStepStatus(byLabel, step.status);
    const humanized = humanizeAgentStepLabel(rawLabel, '');
    if (humanized) return formatMappedStepStatus(humanized, step.status);
  }
  return fallback;
}

export function resolveAgentStepSummary(
  step: (AgentStepLabelInput & { readonly summary?: string | null | undefined }) | null | undefined,
  resolvedTitle: string,
): string {
  const trimmed = step?.summary?.trim();
  if (!trimmed) return '';
  const toolKey = (step?.name ?? step?.tool ?? '').trim().toLowerCase();
  if (HIDE_STEP_SUMMARY_TOOLS.has(toolKey) || MCP_LABEL_RE.test(toolKey)) return '';
  if (LEGACY_WAIT_RE.test(trimmed)) return '';
  if (isAskLearnerStep(step) && trimmed === '互动追问') return '';
  const safe = humanizeAgentStepLabel(trimmed, '');
  return !safe || safe === resolvedTitle ? '' : safe;
}
