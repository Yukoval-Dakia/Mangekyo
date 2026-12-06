import { createHash } from 'node:crypto';
import type { JsonObject, ToolError, ToolErrorCode } from '@mangekyo/kernel';
import {
  createToolResultArchive, ToolRegistry, type ToolAccess, type ToolExecutionOutput, type ToolImage, type ToolResultArchive, type ToolSpec,
} from '@mangekyo/executor-agent-platform';
import { pythonCodeError, runCalculation, type CalculationArtifact, type CalculationInput } from './agent-tools.ts';
import { artifactMountTrace } from './artifact-trace.ts';
import { pythonReads, runCalculationDefinition } from './python-sdk.ts';
import { learningToolError } from './tool-error.ts';
import { workspaceDefinitions, type ReceiveStudyImage, type StudyImage, type WorkspaceWriteReceipt } from './workspace-tools.ts';
import type { PythonRead, PythonReadValue } from './python-sdk.ts';

export const hostedReads = ['search_learning', 'open_learning', 'read_context'] as const;
export const hostedWrites = ['save_page', 'save_question', 'save_belief', 'save_edge', 'manage_activity'] as const;
export const onDemandTools = ['external_source_read', 'save_method_template', 'query_learner_model'] as const;

export type HostedRead = typeof hostedReads[number];
export type HostedWrite = typeof hostedWrites[number];
export type OnDemandTool = typeof onDemandTools[number];
export type HostedTool = HostedRead | HostedWrite | OnDemandTool | 'mount_artifact';
export type ToolArgs = Record<string, unknown>;
export type ToolDefinition = { type: string; function: { name: string; description: string; parameters: Record<string, unknown> } };
type Definitions<T extends string> = { [K in T]: ToolDefinition & { function: { name: K } } };
export type LearningError = ToolError & { field?: string; valid_fields?: readonly string[]; selfHeal?: unknown };
export type LearningResult = (LearningError & { items?: readonly unknown[] }) | { ok: true; data: unknown; warnings?: readonly LearningError[] };
export type DeliveredToolRange = { step: number; output: string; start: number; end: number };
export type ResultHandle = { step: number; value: string; mediaType?: 'image/png' };
const toolMessage = (message: string) => [...message.toWellFormed()].slice(0, 320).join('');
export function toolFailure(code: ToolErrorCode, message: string, next: { tool: string; args: JsonObject }, field?: string): LearningError {
  const fields = { ok: false as const, message: toolMessage(message), next, ...(field && { field }) };
  return code === 'not_found' ? { ...fields, code, candidates: [] } : { ...fields, code };
}
export type PersistedCalcArtifact = {
  readonly handle: string;
  readonly artifactId: string;
  readonly artifactRev: number;
  readonly outputSha256: string;
  readonly producer: 'python_calculation_sandbox';
  readonly mediaKind: 'table_json' | 'series_json' | 'svg_plot' | 'png_plot';
  readonly frozenAtIso: string;
  readonly mediaType: string;
  readonly url: string;
  readonly previewSummary?: string;
};
export type LearningTools = {
  readonly freezeDiscoveredTools?: boolean;
  definitions: Definitions<HostedRead | Exclude<HostedWrite, 'save_belief'>> & Partial<Definitions<OnDemandTool | 'mount_artifact'>>;
  execute(name: HostedTool, args: ToolArgs, context: { step: number; handles: Readonly<Record<string, ResultHandle>>; receiveImage: ReceiveStudyImage; priorRead: Promise<unknown> }): Promise<LearningResult>;
  writeKeys(name: HostedWrite | OnDemandTool | 'mount_artifact', args: ToolArgs): readonly string[];
  preparePython(reads: readonly PythonRead[], step: number): Promise<LearningError | { ok: true; values: readonly PythonReadValue[]; warnings?: readonly LearningError[] }>;
  authorizeHandles(steps: readonly number[], consumerStep: number): Promise<LearningError | { ok: true }>;
  persistCalcArtifacts?(artifacts: readonly CalculationArtifact[], step: number): Promise<readonly PersistedCalcArtifact[]>;
  onDelivered?(range: DeliveredToolRange): void;
  writes(): readonly WorkspaceWriteReceipt[];
};

const text = {type: 'string', minLength: 1, maxLength: 600};
const action = {type: 'string', enum: ['remember', 'update', 'forget']};
const supersedes = {type: 'string', pattern: '^[0-9A-HJKMNP-TV-Z]{26}$'};
const datetime = {type: 'string', format: 'date-time', description: 'UTC 时间，含毫秒。'};
const target = {if: {properties: {action: {const: 'remember'}}},
  then: {not: {required: ['supersedes']}}, else: {required: ['supersedes']}};
export const saveBeliefDefinition = {type: 'function', function: {
  name: 'save_belief',
  description: '对一条记忆执行 remember、update 或 forget。学习者的原话与边界用 directive，实证假设用 hypothesis。update 与 forget 用本轮已确认的旧条目作为 supersedes；补充反证用 update。',
  parameters: {type: 'object', oneOf: [
    {type: 'object', additionalProperties: false, required: ['category', 'action', 'quote_excerpt'], properties: {
      category: {type: 'string', enum: ['directive']}, action, supersedes,
      kind: {type: 'string', enum: ['preference', 'claim', 'state', 'refusal']},
      quote_excerpt: {...text, description: '本轮学习者的连续逐字原话。'},
      text: {...text, description: '可省略。填写时与 quote_excerpt 逐字一致。'},
      scope: {type: 'string', enum: ['general', 'current_object', 'unknown']},
      valid_until: {type: ['string', 'null'], format: 'date-time', description: '短期状态的明确有效期，UTC 含毫秒。'},
      goal: {...text, maxLength:200}, intent_key: {...text, maxLength:160},
      reopen_condition: {oneOf: [
        {type: 'object', required: ['kind'], additionalProperties: false, properties: {kind: {const: 'learner_request'}}},
        {type: 'object', required: ['kind', 'at'], additionalProperties: false,
          properties: {kind: {const: 'at'}, at: datetime}},
      ]},
    }, allOf: [target, {
      if: {properties: {action: {const:'remember'}}},
      then: {required:['kind'], allOf: [
        {if: {properties: {kind: {const:'refusal'}}}, then: {required:['goal', 'intent_key', 'reopen_condition']}},
        {if: {properties: {kind: {const:'state'}}}, then: {required:['valid_until'], properties:{valid_until:datetime}}},
      ]},
    }]},
    {type: 'object', additionalProperties: false, required: ['category', 'action'], properties: {
      category: {type: 'string', enum: ['hypothesis']}, action, supersedes, text,
      scope: {type: 'string', enum: ['general', 'current_object']},
      quote_excerpt: {...text, description: '撤回时逐字引用本轮学习者要求。'},
      evidence_refs: {type: 'array', minItems: 1, maxItems: 6, items: {
        type: 'object', additionalProperties: false, required: ['id', 'rev', 'accessEpoch', 'anchor', 'excerpt', 'direction'],
        properties: {id: supersedes, rev: {type: 'integer', minimum: 1, maximum:2147483647},
          accessEpoch: {type:'string', pattern:'^(0|[1-9][0-9]*)$'}, anchor: {...text,maxLength:160},
          excerpt: {...text,maxLength:360}, direction: {type:'string', enum:['support','contradict']}},
      }},
    }, allOf:[target,
      {if:{properties:{action:{const:'remember'}}}, then:{required:['text','scope','evidence_refs']}},
      {if:{properties:{action:{const:'update'}}}, then:{required:['evidence_refs']}},
      {if:{properties:{action:{const:'forget'}}}, then:{required:['quote_excerpt']}},
    ]},
  ]},
}};

export function formatLearningResult(result: LearningResult): string {
  function error(value: LearningError) {
    return {...value, message:toolMessage(value.message)};
  }
  return JSON.stringify(result.ok
    ? {...result, ...(result.warnings && {warnings: result.warnings.map(error)})}
    : error(result));
}

export const workspaceToolAliases = {search_learning:'search_workspace',open_learning:'open_learning',
  save_page:'save_page',save_edge:'save_relation'} as const;
function renamed<K extends keyof typeof workspaceToolAliases>(name: K) {
  const definition = workspaceDefinitions.find(tool => tool.function.name === workspaceToolAliases[name])!;
  return {...definition,function:{...definition.function,name}};
}
function tool<K extends string>(name: K, description: string, properties: Record<string, unknown>, required: string[] = []) {
  return {type:'function',function:{name,description,parameters:{type:'object',additionalProperties:false,properties,required}}};
}
export const learningToolFallback = (name: string) => ({tool:'find_tools',args:{query:name}});
type WorkspaceFailure = {
  code?: unknown;
  field?: unknown;
  message?: unknown;
  selfHeal?: unknown;
  next?: {tool: string; args: JsonObject};
};

function adaptWorkspaceError(value: WorkspaceFailure, name: HostedTool, catalog?: 'workspace-v2'): LearningError {
  const code = value.code;
  const next = value.next?.tool;
  const redirect = next === 'read_workspace' ? 'open_learning' : next === 'search_workspace' && !catalog ? 'search_learning' :
    next === 'save_relation' ? 'save_edge' : next;
  const id = value.next?.args?.id;
  const args = next === 'read_workspace' ? (typeof id === 'string' ? {refs:id} : undefined) : value.next?.args;
  const emptyWrite = catalog && redirect?.startsWith('save_') && args && !Object.keys(args).length;
  const retry = redirect && args && !emptyWrite &&
    ['open_learning','search_learning','search_workspace','save_page','save_edge','save_belief','mount_artifact'].includes(redirect)
    ? {tool:redirect,args}
    : name === 'mount_artifact' ? {tool:'mount_artifact',args:{}} : learningToolFallback(name);
  const normalized = code === 'budget_or_limit' ? 'limit_exceeded' :
    code === 'not_found' || code === 'access_revoked' || code === 'basis_stale' ||
    code === 'version_conflict' || code === 'evidence_not_opened' || code === 'limit_exceeded' ? code : 'invalid_args';
  const err = toolFailure(normalized,String(value.message ?? '工具无法完成。'),retry,
    typeof value.field === 'string' ? value.field : undefined);
  return value.selfHeal !== undefined ? {...err, selfHeal: value.selfHeal} : err;
}

export function adaptWorkspaceResult(raw: string, name: HostedTool, catalog?: 'workspace-v2'): LearningResult {
  const value = JSON.parse(raw);
  if (value?.ok !== false) return {ok:true,data:value};
  if (name !== 'open_learning' || !Array.isArray(value.items)) return adaptWorkspaceError(value,name,catalog);
  const warnings: LearningError[] = [];
  const items = value.items.map((item: unknown) => {
    if (!item || typeof item !== 'object' || !('ok' in item) || item.ok !== false) return item;
    // A failed item may come from an older receipt without a witness for its hint.
    const warning = adaptWorkspaceError({...item,next:{tool:'search_workspace',args:{}}},name,catalog);
    warnings.push(warning);
    return warning;
  });
  if (value.code === 'partial_success') return {ok:true,data:{code:value.code,items},warnings};
  return {...adaptWorkspaceError(value,name,catalog),items};
}

const saveQuestionDefinition = tool('save_question','保存独立题面草稿；若是大题下的小题，可用 shared_materials 引用大题共享题干/阅读材料，并用 save_edge 建立 part_of 关系。题库核验前不可发放。',{
  title:{type:'string',maxLength:240},prompt:{type:'string',maxLength:8000},
  shared_materials:{type:'array',items:{type:'string'},maxItems:8},
  response_schema:{type:'array',items:{type:'object'},maxItems:32},
  assessment_contract:{type:'array',items:{type:'object'},maxItems:32},
},['title','prompt']);

const workspaceDefinitionByName = new Map(workspaceDefinitions.map(definition => [definition.function.name, definition]));
// The agentVersion 2 catalog names its narrow saves directly. The retired six-in-one
// save_workspace stays only in the versioned agentVersion 1 catalog for replayed turns.
export const narrowWorkspaceDefinitions: ToolDefinition[] = [
  'read_learner_radar','open_learning','search_workspace','read_workspace','record_observation','save_page',
].map(name => workspaceDefinitionByName.get(name)!)
  .concat(renamed('save_edge'), saveQuestionDefinition);

const methodStepProperties = {
  stepId: {type:'string'}, kind: {type:'string', enum:['predict','try_first','worked_example','faded_example','counterexample',
    'teach_companion','independent_check','independent_transfer','self_explanation','reflection_summary']},
  title: {type:'string'}, promptHint: {type:'string'}, observationRequired: {type:'boolean'}, blocksSpoiler: {type:'boolean'},
  maxMinutes: {type:'integer',minimum:1},
};

const saveMethodTemplateDefinition = tool('save_method_template',
  '仅在学习者本轮明确确认保存或修订具名学法后调用。confirmedExcerpt 引用本轮完整一行，以「请保存」或「请修订」等明确指令开头并包含学法名称。' +
  '新建从版本 1 开始；修订沿用 templateId，声明当前 replacesVersion，新 version 加 1。教同伴后须有防剧透的独立检查或独立迁移。' +
  '工具成功后告知版本和课堂入口，保留撤销令牌。', {
    confirmedExcerpt: {type:'string'}, templateId: {type:'string'}, version: {type:'integer',minimum:1},
    replacesVersion: {type:'integer',minimum:1}, name: {type:'string'}, goal: {type:'string'},
    disciplineTags: {type:'array',items:{type:'string'}}, observationRequirements: {type:'array',items:{type:'string'}},
    steps: {type:'array',items:{type:'object',additionalProperties:false,properties:methodStepProperties,
      required:Object.keys(methodStepProperties).filter(key => key !== 'maxMinutes')}},
  }, ['confirmedExcerpt','templateId','version','name','goal','disciplineTags','steps','observationRequirements']);

export const queryLearnerModelDefinition = tool(
  'query_learner_model',
  '按需只读辩证查询学习者认知模型与推理链。depth=quick 返回过滤 HNSW + 15 步认知 PPR 证据摘要；depth=deep 额外沿 source_ids 推理树溯源并解析矛盾。',
  {
    question: { type: 'string', minLength: 1, maxLength: 400, description: '要核查的学习者认知或教学策略问题。' },
    depth: { type: 'string', enum: ['quick', 'deep', 'dialectic'], description: 'quick 快速检索；deep / dialectic 深度推理链辩证查询。' },
  },
  ['question'],
);

export function learningHostDefinitions(manageBeliefs: boolean, allowedIntents: readonly string[],
  artifact?: ToolDefinition, externalSourceRead?: ToolDefinition, methodTemplates?: boolean): LearningTools['definitions'] {
  return {
    search_learning:renamed('search_learning'),open_learning:renamed('open_learning'),
    read_context:tool('read_context','读取已授权学习上下文。intent=tutoring/conversation 读当前辅导上下文（无需额外参数）；planning/execution/history 读对应视点；radar 读学情雷达（仅 radar 支持 horizon_hours）；从返回的 omitted.expand 可打开更多已授权内容。' +
      (manageBeliefs ? '更正或忘记记忆前，用 intent="management" 与可选 query 查找原条目。' : ''),{
      intent:{type:'string',enum:['radar','conversation',...allowedIntents],description:'要读取的上下文视点；日常答疑只需传 { intent: "tutoring" }。'},
      ...(manageBeliefs ? {query:{type:'string',minLength:1,maxLength:120,description:'仅当 intent="management" 时有效，用于按关键词查找记忆条目；tutoring 等其他 intent 请勿传。'}} : {}),
      horizon_hours:{type:'integer',minimum:1,maximum:168,description:'仅当 intent="radar" 时有效（1–168 小时窗口）；其他 intent 请勿传。'},
      expand:{type:'object',additionalProperties:false,required:['region','start','basisDigest'],description:'仅用于非 radar 意图的分页展开，需原样传入上次返回的 omitted.expand 对象。',properties:{
        region:{type:'string'},start:{type:'integer',minimum:0},basisDigest:{type:'string',pattern:'^[0-9a-f]{64}$'},
      }},
    },['intent']),
    save_page:renamed('save_page'),save_edge:renamed('save_edge'),
    save_question:saveQuestionDefinition,
    query_learner_model:queryLearnerModelDefinition,
    ...(methodTemplates ? {save_method_template:saveMethodTemplateDefinition} : {}),
    manage_activity:tool('manage_activity','用正常挂载命令为当前回合发放作品。动作 mount_artifact。',{
      action:{const:'mount_artifact'},...((artifact?.function.parameters.properties ?? {}) as object),
    },['action','view']),
    ...(artifact ? {mount_artifact:{...artifact,function:{...artifact.function,name:'mount_artifact' as const}}} : {}),
    ...(externalSourceRead ? {external_source_read:{...externalSourceRead,function:{...externalSourceRead.function,name:'external_source_read' as const}}} : {}),
  };
}

export const residentTaskHints: Readonly<Record<string, readonly string[]>> = {
  save_belief: ['记忆', '记住', '牢记', '偏好', '长期', '更正', '忘记', '撤回', 'belief', 'memory', 'remember', 'forget', 'preference'],
  retrieve_memory: ['检索记忆', '查记忆', '旧记忆', 'retrieve'],
  save_page: ['保存教材', '写教材', '修改教材', 'save_page'],
  save_question: ['题', '题目', '草稿', 'question'],
  save_edge: ['边', '关系', '图谱', 'edge', 'relation'],
  search_learning: ['站内搜索', '查找学习', 'search_learning'],
  open_learning: ['打开', '原文', 'open'],
  read_context: ['上下文', '学情', 'context', 'radar', 'management'],
  query_learner_model: ['辩证', '推理链', '深挖', '认知模型', '错因溯源', 'query_learner_model', 'dialectic'],
  manage_activity: ['挂载', '作品', 'artifact', 'mount'],
  mount_artifact: ['挂载', '作品', '图解', '曲线', '受力', '交互', '滑块', '演示', '直觉', '对照', 'artifact', 'mount', 'ui', 'diagram', 'chart'],
  run_calculation: ['计算', '验算', 'python', 'calculation'],
};

const toolLabels: Record<string, string> = {
  search_workspace: '检索学习资料', search_learning: '检索学习资料', open_learning: '打开学习原文',
  read_workspace: '打开学习原文', read_context: '读取个人记忆与学情', read_learner_radar: '查看学情雷达',
  query_learner_model: '辩证深挖学习者认知模型',
  retrieve_memory: '检索长期记忆', open_memory_region: '展开更多记忆片段', mount_artifact: '生成交互图解组件',
  manage_activity: '发放交互学习组件', save_page: '整理学习讲义', save_belief: '记录学习观察',
  save_question: '生成练习题草稿', save_edge: '关联知识图谱',
  save_relation: '关联知识图谱', record_observation: '记录学情观察', save_workspace: '保存学习记录',
  python: '运行 Python 验算', run_calculation: '运行 Python 验算', exa_search: '搜索公开参考资料',
  external_source_read: '读取外部笔记', find_tools: '查找可用工具', open_tool_result: '展开工具结果',
  read_file: '读取工作区文件', write_file: '写入工作区文件', schedule_followup: '安排后续跟进',
  evolve_graph: '更新知识图谱', refresh_living_slots: '刷新活资产内容',
};
export const toolDisplayLabel = (name: string) => toolLabels[name] ?? `调用工具 · ${name}`;

export function toolCallSummary(name: string, args: ToolArgs | undefined): string | undefined {
  if (!args) return undefined;
  const clip = (v: unknown) => typeof v === 'string' && v.trim() ? v.replace(/\s+/g, ' ').trim().slice(0, 60) : undefined;
  if (name === 'read_context' && typeof args.intent === 'string') return clip(args.intent);
  if (name === 'query_learner_model') return clip(args.question);
  if ((name === 'mount_artifact' || name === 'manage_activity') && args.view && typeof args.view === 'object') return clip((args.view as Record<string, unknown>).title);
  if (name === 'search_learning' || name === 'search_workspace' || name === 'exa_search' || name === 'find_tools') return clip(args.query);
  if (name === 'save_page' || name === 'save_question' || name === 'record_observation' || name === 'save_workspace') return clip(args.title);
  if (name === 'read_file' || name === 'write_file') return clip(args.name);
  if (name === 'run_calculation' || name === 'python') return '数值与符号验算';
  return undefined;
}

const canonicalRef = (v: unknown) => {
  if (typeof v !== 'string' || !v.trim()) return '';
  const t = v.trim();
  if (t.startsWith('{')) {
    try {
      const p = JSON.parse(t) as { fact?: { id?: unknown }; id?: unknown };
      const id = p?.fact?.id ?? p?.id;
      if (typeof id === 'string' && id.trim()) return id.trim();
    } catch { /* ignore */ }
  }
  return t.replace(/@\d+$/, '');
};
const learningTarget = (tool: string, args: Record<string, unknown>): string => {
  if (tool === 'open_learning') return [...new Set((typeof args.refs === 'string' ? [args.refs] : Array.isArray(args.refs) ? args.refs : []).map(canonicalRef).filter(Boolean))].sort().join(',');
  if (tool === 'save_page') return canonicalRef(args.ref ?? args.id ?? args.title);
  if (tool === 'save_edge' || tool === 'save_relation') return [args.from, args.to].map(canonicalRef).filter(Boolean).join('->');
  if (tool === 'save_belief') return canonicalRef(args.supersedes ?? args.intent_key ?? args.category);
  if (tool === 'save_question') return canonicalRef(args.title);
  if (tool === 'read_context') return canonicalRef(args.intent);
  if (tool === 'query_learner_model') return canonicalRef(args.question);
  if (tool === 'external_source_read') return canonicalRef(args.source_id);
  if (tool === 'open_tool_result') return canonicalRef(args.handle);
  if (tool === 'run_calculation') return '';
  return canonicalRef(args.query ?? args.conceptId ?? args.kind ?? args.ref ?? args.id);
};

function withRefs(output: string, refs: Record<string, unknown>) {
  if (output.startsWith('{')) { try { return JSON.stringify({ ...JSON.parse(output), ...refs }); } catch { /* plain */ } }
  return JSON.stringify({ text: output, ...refs });
}
const splitChar = (t: string, i: number) => i > 0 && i < t.length && t.charCodeAt(i - 1) >= 0xd800 && t.charCodeAt(i - 1) <= 0xdbff && t.charCodeAt(i) >= 0xdc00 && t.charCodeAt(i) <= 0xdfff;

export function publishLearningWithArchive(
  archive: ToolResultArchive, tool: string, step: number, output: string, files: readonly CalculationArtifact[] = [], retainHandle = false,
): ToolExecutionOutput & { preview?: string; delivery?: DeliveredToolRange } {
  const artifacts = files.map(({ name, mediaType, value }) => ({
    name, handle: archive.store('calc', step, value, mediaType), ...(mediaType && { mediaType }),
  }));
  const meta = artifacts.length ? { artifacts } : {};
  const bytes = Buffer.byteLength(output);
  if (bytes <= 8192) {
    const refs = retainHandle ? { ...meta, handle: archive.store('res', step, output) } : meta;
    return {
      content: Object.keys(refs).length ? withRefs(output, refs) : output,
      ...(tool === 'read_context' && { delivery: { step, output, start: 0, end: output.length } }),
    };
  }
  const handle = archive.store(tool === 'run_calculation' ? 'calc' : 'res', step, output);
  let parsed: { data?: Record<string, unknown>; warnings?: unknown[] } | undefined;
  try { parsed = JSON.parse(output) as typeof parsed; } catch { /* ignore */ }
  const d = parsed?.data && typeof parsed.data === 'object' && !Array.isArray(parsed.data) ? parsed.data : {};
  const header = { status: d.status, ref: d.ref, rev: d.rev, undo_token: d.undo_token, proposal_id: d.proposal_id, cursor: d.cursor };
  let headEnd = Math.min(600, output.length);
  if (splitChar(output, headEnd)) headEnd--;
  let tailStart = Math.max(headEnd, output.length - 300);
  if (splitChar(output, tailStart)) tailStart++;
  const summary = {
    ok: true, archived: true, tool, handle, bytes, ...(JSON.stringify(header).length <= 200 ? { head: header } : {}),
    ...(Array.isArray(parsed?.warnings) && parsed.warnings.length ? { warning_count: parsed.warnings.length } : {}),
    ...meta, next: { tool: 'open_tool_result', args: { handle, start: headEnd } },
  };
  return { content: JSON.stringify({ ...summary, preview: { head: output.slice(0, headEnd), tail: output.slice(tailStart) } }), preview: JSON.stringify(summary) };
}

export function buildLearningToolSpecs(
  host: LearningTools, model: string,
  onMeta?: (callId: string, out: { preview?: string; delivery?: DeliveredToolRange; isError?: boolean }) => void,
): ToolSpec[] {
  const defs = { ...host.definitions, save_belief: saveBeliefDefinition };
  const residentWrites = defs.mount_artifact ? hostedWrites.filter(n => n !== 'manage_activity') : hostedWrites;
  const discoverables = [...onDemandTools, ...(defs.mount_artifact ? ['manage_activity' as const] : [])].flatMap(n => defs[n] ?? []);
  const handlesFor = async (archive: ToolResultArchive, refs: unknown, name: string, step: number): Promise<{ ok: true; handles: Record<string, ResultHandle> } | LearningError> => {
    if (!Array.isArray(refs) || refs.length > 8 || refs.some(r => typeof r !== 'string')) return toolFailure('invalid_args', '请传最多 8 个本轮工具结果句柄。', learningToolFallback(name));
    const handles: Record<string, ResultHandle> = {};
    for (const r of refs) {
      const e = archive.handle(r);
      if (!e) return toolFailure('not_found', '请使用本轮已返回的结果句柄。', learningToolFallback(name));
      handles[r] = { step: e.step, value: e.value, ...(e.mediaType === 'image/png' ? { mediaType: 'image/png' } : {}) };
    }
    const steps = [...new Set(Object.values(handles).map(e => e.step))];
    if (steps.length) { const access = await host.authorizeHandles(steps, step); if (!access.ok) return access; }
    return { ok: true, handles };
  };
  const wrapHosted = (def: ToolDefinition, discoverable: boolean): ToolSpec => {
    const name = def.function.name as HostedTool;
    const isRead = (hostedReads as readonly string[]).includes(name) || name === 'query_learner_model';
    const access: ToolSpec['access'] = isRead ? 'read' : name === 'external_source_read' ? a => a.refresh === true ? 'serial' : 'read' : a => host.writeKeys(name as HostedWrite, a) as ToolAccess;
    return {
      name, description: def.function.description, parameters: def.function.parameters, access, discoverable, journaled: false,
      label: toolDisplayLabel(name), summarizeArgs: a => toolCallSummary(name, a), recoveryTarget: a => learningTarget(name, a),
      async execute(args, ctx) {
        const refs = name === 'save_page' ? [...(Array.isArray(args.insert_artifacts) ? args.insert_artifacts : []), ...(Array.isArray(args.patch) ? args.patch.flatMap(p => p && typeof p === 'object' && Object.hasOwn(p, 'artifact') ? [p.artifact] : []) : [])] : [];
        const accessRes = await handlesFor(ctx.archive, refs, name, ctx.step);
        if (!accessRes.ok) return { content: formatLearningResult(accessRes), isError: true };
        let image: StudyImage | undefined;
        const val = await host.execute(name, args, { step: ctx.step, handles: accessRes.handles, priorRead: ctx.priorRead, receiveImage: img => { image = img; } });
        const output = formatLearningResult(val);
        if (!val.ok) { onMeta?.(ctx.callId, { isError: true }); return { content: output, summary: `学习工具 · ${name}`, isError: true }; }
        const radar = name === 'read_context' && args.intent === 'radar' && val.data !== null && typeof val.data === 'object' && 'in_flight_todos' in val.data;
        const pub = publishLearningWithArchive(ctx.archive, name, ctx.step, output, [], radar);
        onMeta?.(ctx.callId, { ...(pub.preview ? { preview: pub.preview } : {}), ...(pub.delivery ? { delivery: pub.delivery } : {}) });
        return { ...pub, summary: `学习工具 · ${name}`, ...(image ? { image: image as ToolImage } : {}) };
      },
    };
  };
  const calcSpec: ToolSpec = {
    name: runCalculationDefinition.function.name, description: runCalculationDefinition.function.description,
    parameters: runCalculationDefinition.function.parameters, access: 'serial', journaled: false, label: '运行 Python 验算',
    summarizeArgs: () => '数值与符号验算', recoveryTarget: () => '',
    async execute(args, ctx) {
      if (Object.keys(args).some(k => !['code', 'inputs', 'reads'].includes(k))) return { content: formatLearningResult(toolFailure('invalid_args', '计算仅接受 code、inputs 和 reads。', learningToolFallback('run_calculation'))), isError: true };
      const code = args.code, invalid = pythonCodeError(code);
      if (invalid || typeof code !== 'string') return { content: formatLearningResult(toolFailure(invalid?.code === 'budget_or_limit' ? 'limit_exceeded' : 'invalid_args', invalid?.message ?? '请输入 Python 代码。', learningToolFallback('run_calculation'), 'code')), isError: true };
      const reads = pythonReads(args.reads);
      if (!reads) return { content: formatLearningResult(toolFailure('invalid_args', '请按工具参数定义声明最多 8 个只读查询。', learningToolFallback('run_calculation'))), isError: true };
      const inp = await handlesFor(ctx.archive, args.inputs === undefined ? [] : args.inputs, 'run_calculation', ctx.step);
      if (!inp.ok) return { content: formatLearningResult(inp), isError: true };
      const sel = await host.preparePython(reads, ctx.step);
      if (!sel.ok) return { content: formatLearningResult(sel), isError: true };
      const sdk = reads.map((r, i) => ({ ...r, value: sel.values[i] }));
      const values = Object.fromEntries(Object.entries(inp.handles).map(([k, e]): [string, CalculationInput] => [k, e.mediaType ? { value: e.value, mediaType: e.mediaType } : e.value]));
      const digest = createHash('sha256').update(JSON.stringify({ code, values, sdk })).digest('hex');
      const raw = ctx.effectLedger
        ? await ctx.effectLedger.runEffect({ index: ctx.step, model, provider: 'tool:run_calculation', requestDigest: digest }, async () => JSON.stringify(await runCalculation(code, values, sdk)))
        : JSON.stringify(await runCalculation(code, values, sdk));
      const res: Awaited<ReturnType<typeof runCalculation>> = JSON.parse(raw);
      if (!res.ok) return { content: formatLearningResult(toolFailure(res.code === 'budget_or_limit' ? 'limit_exceeded' : res.code === 'tool_unavailable' ? 'not_found' : 'invalid_args', res.message, { tool: 'run_calculation', args: {} }, res.field)), summary: '完成 Python 计算', isError: true };
      const persisted = res.artifacts?.length && host.persistCalcArtifacts
        ? await host.persistCalcArtifacts(res.artifacts, ctx.step).catch(() => [])
        : [];
      const pub = publishLearningWithArchive(
        ctx.archive,
        'run_calculation',
        ctx.step,
        formatLearningResult({
          ok: true,
          data: { text: res.text, ...(persisted.length ? { calcArtifacts: persisted } : {}) },
          ...(sel.warnings && { warnings: sel.warnings }),
        }),
        res.artifacts,
      );
      onMeta?.(ctx.callId, { ...(pub.preview ? { preview: pub.preview } : {}), ...(pub.delivery ? { delivery: pub.delivery } : {}) });
      return { ...pub, summary: '完成 Python 计算' };
    },
  };
  const openResultSpec: ToolSpec = {
    name: 'open_tool_result', description: '按本轮句柄读取工具原始结果的一段。', access: 'read', journaled: false, label: '展开工具结果',
    parameters: { type: 'object', properties: { handle: { type: 'string' }, start: { type: 'integer', minimum: 0 } }, required: ['handle'], additionalProperties: false },
    recoveryTarget: a => typeof a.handle === 'string' ? a.handle : '',
    async execute(args, ctx) {
      if (Object.keys(args).some(k => k !== 'handle' && k !== 'start') || typeof args.handle !== 'string') return { content: formatLearningResult(toolFailure('invalid_args', '请传本轮的结果句柄及可选起始位置。', learningToolFallback('open_tool_result'))), isError: true };
      const accessRes = await handlesFor(ctx.archive, [args.handle], 'open_tool_result', ctx.step);
      if (!accessRes.ok) return { content: formatLearningResult(accessRes), isError: true };
      const entry = accessRes.handles[args.handle]!;
      if (entry.mediaType) return args.start === undefined ? { content: formatLearningResult({ ok: true, data: { handle: args.handle } }), image: { mediaType: entry.mediaType, data: entry.value }, summary: '读取工具结果' }
        : { content: formatLearningResult(toolFailure('invalid_args', '图像句柄不接受分页位置。', learningToolFallback('open_tool_result'))), isError: true };
      const opened = ctx.archive.open(args);
      onMeta?.(ctx.callId, { ...(opened.preview ? { preview: opened.preview } : {}), ...(opened.delivery ? { delivery: opened.delivery as DeliveredToolRange } : {}), ...(opened.isError !== undefined ? { isError: opened.isError } : {}) });
      return { ...opened, summary: '读取工具结果' };
    },
  };
  const findToolsMarker: ToolSpec = {
    name: 'find_tools', description: '按任务关键词或准确名称查找本轮已授权的按需工具。匹配工具的参数定义在结果中返回，之后用 call_discovered_tool 传入工具名与参数对象调用。',
    parameters: { type: 'object', properties: { query: { type: 'string', minLength: 1, maxLength: 500 } }, required: ['query'], additionalProperties: false },
    access: 'read', journaled: false, label: '查找可用工具', async execute() { return ''; },
  };
  return [
    ...hostedReads.map(n => wrapHosted(defs[n], false)),
    ...(discoverables.length ? [findToolsMarker] : []),
    ...residentWrites.map(n => wrapHosted(defs[n], false)),
    ...(defs.mount_artifact ? [wrapHosted(defs.mount_artifact, false)] : []),
    calcSpec,
    openResultSpec,
    ...discoverables.map(d => wrapHosted(d, true)),
  ];
}

/** Convenience test/PG adapter exposing execute, registry & resident/discoverable definitions backed by ToolResultArchive. */
export function createLearningTurnAdapter(host: LearningTools, model: string) {
  const archive = createToolResultArchive();
  const specs = buildLearningToolSpecs(host, model);
  const byName = new Map(specs.map(s => [s.name, s]));
  const registry = new ToolRegistry({ specs, residentHints: residentTaskHints, maxEmptyFindTools: 2 });
  return {
    registry,
    resident: specs.filter(s => !s.discoverable).map(s => ({ type: 'function', function: { name: s.name, description: s.description, parameters: s.parameters } })),
    discoverable: specs.filter(s => s.discoverable).map(s => ({ type: 'function', function: { name: s.name, description: s.description, parameters: s.parameters } })),
    async execute(name: string, args: ToolArgs, step: number, priorRead: Promise<unknown>) {
      const spec = byName.get(name);
      if (!spec) return undefined;
      const out = await spec.execute(args, { round: 0, step, callId: `call-${step}`, priorRead, archive });
      return typeof out === 'string' ? { content: out } : out;
    },
  };
}
