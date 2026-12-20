import { saveQuestionDefinition } from './question-tool.ts';
import { teachingToolResult } from './tool-result.ts';
import { createHash } from 'node:crypto';
import { isRecord, type JsonObject, type ToolErrorCode } from '@mangekyo/kernel';
import {
  createToolResultArchive, defineToolSpec, findToolsSpec, openToolResultSpec, safeSlice, ToolRegistry, validateToolSpecArgs,
  type ToolAccess, type ToolDefinition, type ToolExecutionOutput, type ToolImage, type ToolResultArchive, type ToolSpec,
} from '@mangekyo/executor-agent-platform';
import { pythonCodeError, runSandbox, type StudyTools, type CalculationArtifact, type CalculationInput } from './agent-tools.ts';
import type { StudyWorkspaceTools } from './companion-tools.ts';
import { pythonReads, sandboxFields, type PythonRead, type PythonReadValue } from './python-sdk.ts';
import { createGuidedToolError, formatToolErrorMessage, learningToolError, TOOL_ERROR_CODES, type ToolError } from './tool-error.ts';
import { nameTool, posIntSchema, resolveToolHandles, stringListSchema, textSchema, toolDef, unexpectedToolField } from './tool-input.ts';
import {
  artifactExamples, diagramSavePageTool, modelWriteReceipt, workspaceDefinitions,
  type ReceiveStudyImage, type StudyImage, type WorkspaceWriteReceipt,
} from './workspace-tools.ts';

export type StandingDirectiveDraft = {
  text: string;
  match: { kind: 'concept_mistake' | 'paper_returned'; domain?: string }
    | { kind: 'exam_approaching'; examDate: string; domain?: string };
};

const directiveDefinition = toolDef(
  'propose_standing_directive', '仅起草一条跨会话后台教研嘱托，学习者点击确认前不生效。', {
    kind: { type: 'string', enum: ['concept_mistake', 'paper_returned', 'exam_approaching'] },
    domain: { type: 'string', minLength: 1, maxLength: 40, description: '原话中的单一学科或考点关键词，如受力分析。' },
    examDate: { type: 'string', description: '仅临考触发需要，学习者指定的考试日期 YYYY-MM-DD。' },
    text: { type: 'string', minLength: 1, maxLength: 120, description: '只写后台要做的事，如「复核错因并备好补丁」。' },
  }, ['kind', 'text'],
);

export function standingDirectiveSpec(offer: (draft: StandingDirectiveDraft) => void): ToolSpec {
  return defineToolSpec(directiveDefinition, {
    access: 'serial', journaled: false, label: '起草长期嘱托',
    async execute(args) {
      const { kind, examDate } = args;
      const text = typeof args.text === 'string' ? args.text.trim() : '';
      const domain = typeof args.domain === 'string' ? args.domain.trim() : '';
      const invalid = () => teachingToolResult(
        formatLearningResult(toolFailure('invalid_args', '请核对触发条件和单句任务，临考需明确日期。', {
          tool: 'propose_standing_directive', args: {},
        })), { summary: '未起草嘱托' },
      );
      if (!text || text.length > 120 || /[\r\n]/.test(text + domain) || domain.length > 40 ||
          (args.domain !== undefined && !domain)) return invalid();
      const scope = domain ? { domain } : {};
      let match: StandingDirectiveDraft['match'];
      let when: string;
      if (kind === 'exam_approaching') {
        if (typeof examDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(examDate) || !Number.isFinite(Date.parse(examDate)) ||
            new Date(examDate).toISOString().slice(0, 10) !== examDate) return invalid();
        match = { kind, examDate, ...scope };
        when = `在 ${examDate} ${domain}考试前三天内`;
      } else {
        if ((kind !== 'concept_mistake' && kind !== 'paper_returned') || examDate !== undefined) return invalid();
        match = { kind, ...scope };
        when = kind === 'concept_mistake' ? `每当获准教研的${domain}作答出现错题时` : `每次提交并授权教研的${domain}试卷后`;
      }
      const draft = { text: `${when}，后台帮你${text}`, match };
      offer(draft);
      return teachingToolResult({ ok: true, pending: draft }, { summary: '已起草长期嘱托，待确认' });
    },
  });
}

export type MotifReport = { learnerQuote: string; checkId?: string };

// The private receipt points at an immutable learner revision. Neither this
// receipt nor an accepted textbook edit stores a second copy of the words.
type ReflectionSource = { sourceId: string; sourceRev: number; accessEpoch: string };
export type ReflectionOffer = ReflectionSource & { quoteRange: { start: number; end: number } };

export function reflectionSpec(source: ReflectionSource, original: string, record: (ref: ReflectionOffer) => void): ToolSpec {
  const tool = 'propose_reflection';
  return defineToolSpec(toolDef(tool,
    '教材边注候选。若本轮学习者完整说出自己得到的新理解，可逐字提议，留待本人审阅。' +
    '未理解、否定、复述他人、普通求助、拒绝记录或语义不明时放弃。不可改写或截掉限定。' +
    'sourceId 用 ' + source.sourceId + '。learnerQuote 为连续逐字的一段，保留原标点，不含教材引文或保存指令。',
    {
      sourceId: { type: 'string', const: source.sourceId },
      learnerQuote: { type: 'string', minLength: 1, maxLength: 1200 },
    }, ['sourceId', 'learnerQuote']), {
    access: 'serial', journaled: false, maxCallsPerTurn: 2, label: '核对教材边注原话',
    async execute(args) {
      const quote = typeof args.learnerQuote === 'string' ? args.learnerQuote : '';
      const start = original.indexOf(quote);
      if (args.sourceId !== source.sourceId || start < 0 || start !== original.lastIndexOf(quote) ||
          !quote.trim() || quote.length > 1200 || !quote.isWellFormed()) {
        return teachingToolResult(formatLearningResult(toolFailure(
          'invalid_args', '本次追问里找不到唯一的逐字原话。核对标点，不能改写，不确定请放弃。', { tool, args: {} }, 'learnerQuote',
        )), { summary: '未核实边注原话' });
      }
      record({ ...source, quoteRange: { start, end: start + quote.length } });
      return teachingToolResult({
        ok: true, state: 'candidate', level: 2, published: false, learnerQuote: quote,
        confirmation: '只在教材原段旁点「钉在段旁」才能采纳，聊天里不能保存或确认。勿改写原话，继续回应学习内容。',
      }, { summary: '边注待本人确认' });
    },
  });
}

export function motifReportSpec(record: (report: MotifReport) => void, source: (quote: string) => MotifReport | undefined) {
  const tool = 'report_motif_counterexample';
  const definition = toolDef(tool, '拆类比边界时，提议保留学习者本轮亲自举出的有效反例，等待本人确认。', {
    learnerQuote: { type: 'string', minLength: 1, description: '不含引子的整段原话或本轮追问的完整回答。' },
  }, ['learnerQuote']);
  return defineToolSpec(definition, {
    access: 'serial', journaled: false, label: '核对反例原话',
    async execute(args) {
      const quote = typeof args.learnerQuote === 'string' && args.learnerQuote.trim();
      const report = quote && source(quote);
      if (!report) return teachingToolResult(
        formatLearningResult(toolFailure('invalid_args', '请逐字核对本轮反例。', { tool, args: {} }, 'learnerQuote')),
        { summary: '未核实反例' },
      );
      record(report);
      return teachingToolResult({ ok: true }, { summary: '反例待本人确认' });
    },
  });
}

export type FeynmanPhase = 'paraphrase' | 'counterexample' | 'boundary_repair' | 'independent_check';
export type FeynmanTurnMeta = Readonly<{
  active: true;
  round: 1 | 2 | 3 | 4;
  phase: FeynmanPhase;
  defensePassed: boolean;
  distilledLearnerQuote?: string;
  blocksSpoiler: true;
}>;
const feynmanRounds: Readonly<Record<FeynmanPhase, 1 | 2 | 3 | 4>> = {
  paraphrase: 1, counterexample: 2, boundary_repair: 3, independent_check: 4,
};
const feynmanProgressDefinition = toolDef(
  'report_feynman_progress', '记录当前「我来教同伴」费曼反驳阶段；学习者修正成立时同步通过信号与逐字原话。', {
    phase: { type: 'string', enum: ['paraphrase', 'counterexample', 'boundary_repair', 'independent_check'] },
    defensePassed: { type: 'boolean', description: '仅在 boundary_repair 或 independent_check 修正成立时为 true。' },
    learnerQuote: {
      type: 'string', minLength: 1, maxLength: 60,
      description: '修正成立时逐字摘录学习者的一句关键原话（不超过 60 字，不可改写）。',
    },
  }, ['phase'],
);

export function feynmanProgressSpec(
  record: (state: FeynmanTurnMeta) => void,
  learnerTexts: () => readonly string[],
): ToolSpec {
  return defineToolSpec(feynmanProgressDefinition, {
    access: 'serial', journaled: false, label: '记录费曼讲解进度',
    async execute(args) {
      const invalid = (message: string, field?: string) => teachingToolResult(
        formatLearningResult(toolFailure('invalid_args', message, { tool: 'report_feynman_progress', args: {} }, field)),
        { summary: '未更新费曼进度' },
      );
      const phase = typeof args.phase === 'string' && Object.hasOwn(feynmanRounds, args.phase)
        ? (args.phase as FeynmanPhase) : undefined;
      if (!phase) return invalid('请选择有效的费曼讲解阶段。', 'phase');
      if (args.defensePassed !== undefined && typeof args.defensePassed !== 'boolean') {
        return invalid('defensePassed 必须为布尔值。', 'defensePassed');
      }
      const round = feynmanRounds[phase];
      const defensePassed = args.defensePassed === true;
      if (defensePassed && round < 3) return invalid('仅在补充条件或独立核验阶段才可标记修正通过。', 'defensePassed');
      let quote: string | undefined;
      if (args.learnerQuote !== undefined) {
        if (!defensePassed || typeof args.learnerQuote !== 'string') {
          return invalid('仅在修正通过时提供学习者原话。', 'learnerQuote');
        }
        quote = args.learnerQuote.trim();
        if (!quote || /[\r\n\]]/u.test(quote) || [...quote].length > 60) {
          return invalid('learnerQuote 须为 60 字以内的单行原话。', 'learnerQuote');
        }
        if (!learnerTexts().some(src => src.includes(quote!))) {
          return invalid('learnerQuote 必须逐字摘自学习者本轮或历史作答原话，不能改写或编造。', 'learnerQuote');
        }
      }
      const state: FeynmanTurnMeta = {
        active: true, round, phase, defensePassed, ...(quote ? { distilledLearnerQuote: quote } : {}), blocksSpoiler: true,
      };
      record(state);
      return teachingToolResult(
        { ok: true, feynman: state }, { summary: defensePassed ? '费曼修正已通过' : '已记录费曼讲解阶段' },
      );
    },
  });
}

export const hostedReads = ['search_learning', 'open_learning', 'read_context'] as const;
export const hostedWrites = ['save_page', 'save_question', 'save_belief', 'save_edge', 'manage_activity'] as const;
export const onDemandTools = ['external_source_read', 'save_method_template', 'query_learner_model'] as const;

export type HostedRead = (typeof hostedReads)[number];
export type HostedWrite = (typeof hostedWrites)[number];
export type OnDemandTool = (typeof onDemandTools)[number];
export type HostedTool = HostedRead | HostedWrite | OnDemandTool | 'mount_artifact';
export type ToolArgs = Record<string, unknown>;
export type { ToolDefinition };
type Definitions<T extends string> = { [K in T]: ToolDefinition & { function: { name: K } } };
export type LearningError = ToolError & { retryable?: false; valid_fields?: readonly string[]; selfHeal?: unknown };
export type LearningResult =
  | (LearningError & { items?: readonly unknown[] })
  | { ok: true; data: unknown; warnings?: readonly LearningError[] };
export type DeliveredToolRange = { step: number; output: string; start: number; end: number };
export type ResultHandle = { step: number; value: string; mediaType?: 'image/png' };

export function toolFailure(code: ToolErrorCode, message: string, next: { tool: string; args: JsonObject }, field?: string): LearningError {
  return createGuidedToolError(code, message, next, [], { ...(field ? { field } : {}), maxMessageLength: 320 });
}

export function terminalToolFailure(code: ToolErrorCode, message: string, field?: string): LearningError {
  return { ...learningToolError(code, field, message), retryable: false };
}

export type PersistedCalcArtifact = Readonly<{
  handle: string;
  artifactId: string;
  artifactRev: number;
  outputSha256: string;
  producer: 'python_calculation_sandbox';
  mediaKind: 'table_json' | 'series_json' | 'svg_plot' | 'png_plot';
  frozenAtIso: string;
  mediaType: string;
  url: string;
  previewSummary?: string;
}>;
export type LearningTools = {
  readonly scope?: 'classroom';
  readonly discoverable?: readonly ToolSpec[];
  definitions: Definitions<HostedRead> &
    Partial<Definitions<Exclude<HostedWrite, 'save_belief'> | OnDemandTool | 'mount_artifact'>>;
  execute(
    name: HostedTool,
    args: ToolArgs,
    context: {
      step: number;
      handles: Readonly<Record<string, ResultHandle>>;
      receiveImage: ReceiveStudyImage;
      priorRead: Promise<unknown>;
    },
  ): Promise<LearningResult>;
  writeKeys(name: HostedWrite | OnDemandTool | 'mount_artifact', args: ToolArgs): readonly string[];
  preparePython(
    reads: readonly PythonRead[],
    step: number,
  ): Promise<LearningError | { ok: true; values: readonly PythonReadValue[]; warnings?: readonly LearningError[] }>;
  authorizeHandles(steps: readonly number[], consumerStep: number): Promise<LearningError | { ok: true }>;
  persistCalcArtifacts?(artifacts: readonly CalculationArtifact[], step: number): Promise<readonly PersistedCalcArtifact[]>;
  snapshot?: () => unknown;
  restore?: (state: unknown) => void;
  onDelivered?(range: DeliveredToolRange): void;
  writes(): readonly WorkspaceWriteReceipt[];
};

const text = { type: 'string', minLength: 1, maxLength: 600 },
  action = { type: 'string', enum: ['remember', 'update', 'forget'] };
const supersedes = { type: 'string', pattern: '^[0-9A-HJKMNP-TV-Z]{26}$' },
  datetime = { type: 'string', format: 'date-time', description: 'UTC 时间，含毫秒。' };
const target = {
  if: { properties: { action: { const: 'remember' } } },
  then: { not: { required: ['supersedes'] } },
  else: { required: ['supersedes'] },
};
const whenAction = (val: string, required: string[]) => ({ if: { properties: { action: { const: val } } }, then: { required } });
export const saveBeliefDefinition: ToolDefinition = {
  type: 'function',
  function: {
    name: 'save_belief',
    description:
      '对一条记忆执行 remember、update 或 forget。学习者的原话与边界用 directive，实证假设用 hypothesis。update 与 forget 用本轮已确认的旧条目作为 supersedes；补充反证用 update。',
    parameters: {
      type: 'object',
      oneOf: [
        {
          type: 'object',
          additionalProperties: false,
          required: ['category', 'action', 'quote_excerpt'],
          properties: {
            category: { type: 'string', enum: ['directive'] },
            action,
            supersedes,
            kind: { type: 'string', enum: ['preference', 'claim', 'state', 'refusal'] },
            quote_excerpt: { ...text, description: '本轮学习者的连续逐字原话。' },
            text: { ...text, description: '可省略。填写时与 quote_excerpt 逐字一致。' },
            scope: { type: 'string', enum: ['general', 'current_object', 'unknown'] },
            valid_until: { type: ['string', 'null'], format: 'date-time', description: '短期状态的明确有效期，UTC 含毫秒。' },
            goal: { ...text, maxLength: 200 },
            intent_key: { ...text, maxLength: 160 },
            target_ids: {
              type: 'array', minItems: 1, maxItems: 32, uniqueItems: true, items: supersedes,
              description: '可选：refusal 对应的稳定实体 ID（概念/学科/材料/试卷）。',
            },
            signals: {
              type: 'object',
              additionalProperties: false,
              description: '可选：preference 对应的显式结构化计划偏好信号。',
              properties: {
                preferredFormat: { type: 'string', enum: ['audio', 'reading', 'practice'] },
                preferRoam: { type: 'boolean' },
                eveningCutoffHour: { type: 'integer', minimum: 18, maximum: 23 },
                optimalStopMinutes: { type: 'integer', minimum: 15, maximum: 120 },
                restWeekdays: {
                  type: 'array', maxItems: 7, uniqueItems: true,
                  items: { type: 'integer', minimum: 0, maximum: 6 },
                },
              },
            },
            reopen_condition: {
              oneOf: [
                { type: 'object', required: ['kind'], additionalProperties: false, properties: { kind: { const: 'learner_request' } } },
                {
                  type: 'object',
                  required: ['kind', 'at'],
                  additionalProperties: false,
                  properties: { kind: { const: 'at' }, at: datetime },
                },
              ],
            },
          },
          allOf: [
            target,
            {
              if: { properties: { action: { const: 'remember' } } },
              then: {
                required: ['kind'],
                allOf: [
                  { if: { properties: { kind: { const: 'refusal' } } }, then: { required: ['goal', 'intent_key', 'reopen_condition'] } },
                  {
                    if: { properties: { kind: { const: 'state' } } },
                    then: { required: ['valid_until'], properties: { valid_until: datetime } },
                  },
                ],
              },
            },
          ],
        },
        {
          type: 'object',
          additionalProperties: false,
          required: ['category', 'action'],
          properties: {
            category: { type: 'string', enum: ['hypothesis'] },
            action,
            supersedes,
            text,
            scope: { type: 'string', enum: ['general', 'current_object'] },
            quote_excerpt: { ...text, description: '撤回时逐字引用本轮学习者要求。' },
            evidence_refs: {
              type: 'array',
              minItems: 1,
              maxItems: 6,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['id', 'rev', 'accessEpoch', 'anchor', 'excerpt', 'direction'],
                properties: {
                  id: supersedes,
                  rev: { type: 'integer', minimum: 1, maximum: 2147483647 },
                  accessEpoch: { type: 'string', pattern: '^(0|[1-9][0-9]*)$' },
                  anchor: { ...text, maxLength: 160 },
                  excerpt: { ...text, maxLength: 360 },
                  direction: { type: 'string', enum: ['support', 'contradict'] },
                },
              },
            },
          },
          allOf: [
            target,
            whenAction('remember', ['text', 'scope', 'evidence_refs']),
            whenAction('update', ['evidence_refs']),
            whenAction('forget', ['quote_excerpt']),
          ],
        },
      ],
    },
  },
};

export function formatLearningResult(result: LearningResult): string {
  const clamp = (value: LearningError) => ({ ...value, message: formatToolErrorMessage(value.message, 320) });
  return JSON.stringify(result.ok ? { ...result, ...(result.warnings && { warnings: result.warnings.map(clamp) }) } : clamp(result));
}

export const workspaceToolAliases = {
  search_learning: 'search_workspace', open_learning: 'open_learning', save_page: 'save_page', save_edge: 'save_relation',
} as const;
const workspaceDefinitionByName = new Map(workspaceDefinitions.map(def => [def.function.name, def]));
workspaceDefinitionByName.set('save_page', diagramSavePageTool);
const renamed = <K extends keyof typeof workspaceToolAliases>(name: K) => {
  const def = workspaceDefinitionByName.get(workspaceToolAliases[name])!;
  return nameTool(def, name);
};
export const learningToolFallback = (name: string) => ({ tool: 'find_tools', args: { query: name } });
type WorkspaceFailure = {
  retryable?: unknown;
  code?: unknown; field?: unknown; message?: unknown; selfHeal?: unknown; next?: { tool: string; args: JsonObject };
};
const PASSTHROUGH_CODES = new Set<ToolErrorCode>(TOOL_ERROR_CODES);
const RETRYABLE_TOOLS = new Set([
  'open_learning', 'search_learning', 'search_workspace', 'read_context', 'save_page', 'save_edge', 'save_belief', 'mount_artifact',
]);

function adaptWorkspaceError(value: WorkspaceFailure, name: HostedTool, catalog?: 'workspace-v2'): LearningError {
  const next = value.next?.tool;
  const redirect =
    next === 'read_workspace'
      ? 'open_learning'
      : next === 'search_workspace'
        ? 'search_learning'
        : next === 'save_relation'
          ? 'save_edge'
          : next;
  const id = value.next?.args?.id;
  const args = next === 'read_workspace' ? (typeof id === 'string' ? { refs: id } : undefined) : value.next?.args;
  const emptyWrite = Boolean(catalog && redirect?.startsWith('save_') && args && !Object.keys(args).length);
  const retry =
    redirect && args && !emptyWrite && RETRYABLE_TOOLS.has(redirect)
      ? { tool: redirect, args }
      : name === 'mount_artifact'
        ? { tool: 'mount_artifact', args: {} }
        : learningToolFallback(name);
  const normalized: ToolErrorCode =
    value.code === 'budget_or_limit'
      ? 'limit_exceeded'
      : typeof value.code === 'string' && PASSTHROUGH_CODES.has(value.code as ToolErrorCode)
        ? (value.code as ToolErrorCode)
        : 'execution_failed';
  const message = String(value.message ?? '工具无法完成。');
  const field = typeof value.field === 'string' ? value.field : undefined;
  const err = value.retryable === false
    ? terminalToolFailure(normalized, message, field)
    : toolFailure(normalized, message, retry, field);
  return value.selfHeal !== undefined ? { ...err, selfHeal: value.selfHeal } : err;
}

export function adaptWorkspaceResult(raw: string, name: HostedTool, catalog?: 'workspace-v2'): LearningResult {
  const value = JSON.parse(raw);
  if (name === 'search_learning' && value?.ok !== false && Array.isArray(value?.results)) {
    let concept = false, columns = false;
    const named = Array.isArray(value.namedPages) && value.namedPages.length > 0;
    for (const hit of value.results) {
      if (!isRecord(hit) || typeof hit.id !== 'string') continue;
      if (hit.kind === 'page' && hit.sourceRef) hit.open = { refs: JSON.stringify(hit.sourceRef), lens: 'raw' };
      if (hit.kind === 'concept') {
        concept = true;
        hit.compare = { refs: hit.id, lens: 'trajectory' };
      }
      if (hit.kind === 'attempt') {
        if (hit.fields) columns = true;
        hit.submission = { refs: hit.id, lens: 'raw' };
        hit.wholeSubmission = { refs: hit.id, lens: 'raw', part: 'submission' };
        hit.withFeedback = { refs: hit.id, lens: 'diagnose' };
      }
    }
    if (named) value.next = {
      tool: 'open_learning', choices: 'namedPages[].open',
      why: '点名笔记已找到。直接用对应的 open 作为完整参数。不要用来源作答、操作摘要或保存回执代替正文。',
    };
    if (columns) value.readField = '此列表不是交卷次序。按知识点数第几次或跨次对照先查 kind:concept。' +
      '交卷包含两位作者。只查一栏时，用 submission 加 part:{number,requested,field,query}。' +
      'requested 逐字摘录用户指定的栏目。原题用 question，本人填写的内容用 answer。先核对 submittedAt，版本不符不打开。';
    if (concept) {
      value.practice = {
        order: '用对应概念的 compare 调 open_learning。同名练习不证明关联。先按这次要解决的问题挑视图。',
        contrasts: '核对独立作答可直接给 compare 加 part:{contrast,field}。锚定最新一组，latest 只取这一组，' +
          'previous 再取前一组，same 或 opposite 再取最近的同判定或相反判定。可用 minDays 限两组最少间隔的整天数。' +
          '看本人填了什么只要 field:"answer"，已含日期、原答、出处及判定。看原题选 question，比较两栏才选 both。保留并列。',
        select: '按日期或次序查特定一次，给 compare 加 part="catalog"，看 positions，复制题项 part 再加 field 精读。' +
          '省略 part 只取目录。要找受助、订正等多种作答可明确选 part:"mixed"。',
      };
    }
  }
  if (value?.ok !== false) return { ok: true, data: value };
  if (name !== 'open_learning' || !Array.isArray(value.items)) return adaptWorkspaceError(value, name, catalog);
  const warnings: LearningError[] = [];
  const items = value.items.map((item: unknown) => {
    if (!isRecord(item) || item.ok !== false) return item;
    const warning = adaptWorkspaceError({ ...item, next: { tool: 'search_learning', args: {} } }, name, catalog);
    warnings.push(warning);
    return warning;
  });
  return value.code === 'partial_success'
    ? { ok: true, data: { code: value.code, items }, warnings }
    : { ...(items.length === 1 && warnings[0] ? warnings[0] : adaptWorkspaceError(value, name, catalog)), items };
}

// The agentVersion 2 catalog names its narrow saves directly; save_workspace stays only in v1 replay.
export const narrowWorkspaceDefinitions: ToolDefinition[] = [
  'read_learner_radar',
  'open_learning',
  'search_workspace',
  'read_workspace',
  'record_observation',
  'save_page',
]
  .map<ToolDefinition>(name => workspaceDefinitionByName.get(name)!)
  .concat(renamed('save_edge'), saveQuestionDefinition);

const methodStepProperties = {
  stepId: textSchema,
  kind: {
    type: 'string',
    enum: [
      'predict',
      'try_first',
      'worked_example',
      'faded_example',
      'counterexample',
      'teach_companion',
      'independent_check',
      'independent_transfer',
      'self_explanation',
      'reflection_summary',
    ],
  },
  title: textSchema,
  promptHint: textSchema,
  observationRequired: { type: 'boolean' },
  blocksSpoiler: { type: 'boolean' },
  maxMinutes: posIntSchema,
};
const saveMethodTemplateDefinition = toolDef(
  'save_method_template',
  '仅在学习者本人对当前动作、templateId 与版本完成显式确认后调用。须同时提供对应 confirmationId 与本轮逐字原话 confirmedExcerpt，' +
  '不得仅凭自然语言前缀推定确认。新建从版本 1 开始；修订沿用 templateId，声明当前 replacesVersion，新 version 加 1。' +
  '教同伴后须有防剧透的独立检查或独立迁移。工具成功后告知版本和课堂入口，保留撤销令牌。',
  {
    confirmationId: textSchema,
    confirmedExcerpt: textSchema,
    templateId: textSchema,
    version: posIntSchema,
    replacesVersion: posIntSchema,
    name: textSchema,
    // API payload parity: callers may echo the persisted author; the handler always writes co_created.
    author: textSchema,
    goal: textSchema,
    disciplineTags: stringListSchema,
    observationRequirements: stringListSchema,
    steps: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: methodStepProperties,
        required: Object.keys(methodStepProperties).filter(key => key !== 'maxMinutes'),
      },
    },
  },
  [
    'confirmationId', 'confirmedExcerpt', 'templateId', 'version',
    'name', 'goal', 'disciplineTags', 'steps', 'observationRequirements',
  ],
);

export const queryLearnerModelDefinition = toolDef(
  'query_learner_model',
  '按需只读辩证查询学习者认知模型与推理链。depth=quick 返回过滤 HNSW + 15 步认知 PPR 证据摘要；depth=deep 额外沿 source_ids 推理树溯源并解析矛盾。',
  {
    question: { type: 'string', minLength: 1, maxLength: 400, description: '要核查的学习者认知或教学策略问题。' },
    depth: { type: 'string', enum: ['quick', 'deep', 'dialectic'], description: 'quick 快速检索；deep / dialectic 深度推理链辩证查询。' },
  },
  ['question'],
);

export function mountArtifactDiscovery(def: ToolDefinition) {
  const fields = def.function.parameters.properties;
  const view = isRecord(fields) && isRecord(fields.view) && fields.view.properties;
  if (!(isRecord(view) && isRecord(view.drawingId))) return {};
  if (!isRecord(view.interaction)) {
    return {
      outlineVariants: true as const,
      examplesForDiscovery: { steps: artifactExamples.steps, stroke: artifactExamples.stroke },
      summaryForDiscovery:
        '仅在辅助讲解需要静态图时调用，无法提供作答或提交。view.version 为数字 1，每个 section 都要 title。' +
        '逐笔画图先取 find_tools(query="mount_artifact",example="stroke")，照例改坐标，单笔调用一次。' +
        '同一画布每笔复用 view.drawingId、view.revision、标题和宽高，不能递增版本。其他静态示例有 steps，完整约束省略 example 查询。',
    };
  }
  return {
    outlineVariants: { fields: ['predictionPrompt'] } as const,
    examplesForDiscovery: artifactExamples,
    summaryForDiscovery:
      '挂载独立作品。view.version 为数字 1，每个 section 都要 title。仅公开内容，不含答案或评分依据。' +
      '逐笔画图先取 find_tools(query="mount_artifact",example="stroke")，照例改坐标，单笔调用一次。' +
      '同一画布每笔复用 view.drawingId、view.revision、标题和宽高，不能递增版本。' +
      '其他示例有 steps、curve、shadow。断句或计算绑定等先省略 example 查完整约束。',
  };
}

export function learningHostDefinitions(
  manageBeliefs: boolean,
  allowedIntents: readonly string[],
  artifact?: ToolDefinition,
  externalSourceRead?: ToolDefinition,
  methodTemplates?: boolean,
  sections?: readonly string[],
  classroom?: boolean,
): LearningTools['definitions'] {
  const reads = {
    search_learning: renamed('search_learning'),
    open_learning: renamed('open_learning'),
    read_context: toolDef(
      'read_context',
      '读取已授权学习上下文。tutoring 深读当前材料、学情和依据，可用 query 聚焦某个概念。planning/execution 读计划或执行情况。history 按科列原件和近45天批改错题。' +
      '回看同页或本卷对话选 history。prior_question.visibleText 是可引用的学习者原话，保留其中的题号和名称。id 只用于引用标记。' +
      'shadow 查朗读练习的原句和自评，query 可选原句片段。visibleText 是学习者看到的原文。没有声音分析。' +
      'radar 读学情雷达（仅 radar 支持 horizon_hours）；从返回的 omitted.expand 可打开更多已授权内容。' +
        (manageBeliefs ? '更正或忘记记忆前，用 intent="management" 与可选 query 查找原条目。' : ''),
      {
        intent: {
          type: 'string',
          enum: ['radar', 'shadow', ...allowedIntents],
          description: '答疑选 tutoring。以前在这页或本卷的对话、原件和错题选 history。找不到原话要说明记录的范围。',
        },
        ...(sections?.length && { section: {
          type: 'string', enum: sections,
          description: '只读所需区域。history 的 discussion 取同页旧提问，inventory 取原件和错题。其余配 tutoring。应用当前偏好选 preferences，不传 query。',
        } }),
        query: {
          type: 'string', minLength: 1, maxLength: 120,
          description: '查以前的会话时留空。history 的 query 会按字面限制学科、概念、标题和原文，翻页自动沿用。辅导时可传概念或题目片段。' +
            (manageBeliefs ? '管理记忆时可按原文查找。' : ''),
        },
        methodRef: {
          type: 'string', pattern: '^m[1-9][0-9]{0,2}$',
          description: '只读目录中相符的一项。传 intent=tutoring、methodRef 和 methodUse。无关或不在目录时勿展开。',
        },
        methodUse: {
          type: 'string', enum: ['quote', 'paraphrase', 'apply'],
          description: '随 methodRef 按本轮意愿选择。逐字引用用 quote，要求换说法或不要照抄用 paraphrase，仅需要示范用 apply。',
        },
        horizon_hours: {
          type: 'integer',
          minimum: 1,
          maximum: 168,
          description: '仅当 intent="radar" 时有效（1–168 小时窗口）；其他 intent 请勿传。',
        },
        expand: {
          type: 'object',
          additionalProperties: false,
          required: ['region', 'start', 'basisDigest'],
          description: '仅用于非 radar 意图的分页展开，需原样传入上次返回的 omitted.expand 对象。',
          properties: {
            region: textSchema,
            start: { type: 'integer', minimum: 0 },
            basisDigest: { type: 'string', pattern: '^[0-9a-f]{64}$' },
          },
        },
        cursor: {
          type: 'string',
          minLength: 1,
          maxLength: 512,
          description: '用于跨窗口安全游标续读，需原样传入上次返回的 nextCursor。',
        },
      },
      ['intent'],
    ),
    ...(artifact ? { mount_artifact: nameTool(artifact, 'mount_artifact') } : {}),
  };
  if (classroom) return reads;
  return {
    ...reads,
    save_page: renamed('save_page'),
    save_edge: renamed('save_edge'),
    save_question: saveQuestionDefinition,
    query_learner_model: queryLearnerModelDefinition,
    ...(methodTemplates ? { save_method_template: saveMethodTemplateDefinition } : {}),
    manage_activity: toolDef(
      'manage_activity',
      '管理学习活动与校园共驾安排。action="reconcile_schoolwork" 记录今日校内作业（传 topic，可选 minutes、stuckPrompt），' +
        '自动免除同主题课外重复刷题并返回防剧透 1 句启动思路；action="report_overload" 仅在学习者本人明确确认过载或' +
        '缺课及起止日期后调用（必填 appliesToLearner=true、severity、date、until、sentence），未发生或转述他人情况不得调用。',
      {
        action: {
          type: 'string',
          enum: ['reconcile_schoolwork', 'report_overload'],
        },
        topic: { ...textSchema, maxLength: 160, description: '校内作业主题（reconcile_schoolwork 必填）。' },
        minutes: { type: 'integer', minimum: 5, maximum: 240, description: '校内作业预计分钟数，默认 30。' },
        stuckPrompt: { ...textSchema, maxLength: 240, description: '可选：卡在哪一步，返回防剧透 1 句启动思路。' },
        appliesToLearner: {
          type: 'boolean', const: true,
          description: 'report_overload 必填，须为 true（仅限学习者本人情况，转述他人请假不得调用）。',
        },
        severity: {
          type: 'string', enum: ['overload', 'missed_class'],
          description: 'report_overload 必填：overload（作业过载）或 missed_class（本人缺课补位）。',
        },
        sentence: { ...textSchema, maxLength: 240, description: '过载或缺课简短说明（report_overload 必填，仅作展示备注）。' },
        note: { ...textSchema, maxLength: 240, description: '可选：与 sentence 等价的简短说明。' },
        date: {
          type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', maxLength: 10,
          description: '生效开始日期 YYYY-MM-DD（report_overload 必填；reconcile_schoolwork 可选）。',
        },
        until: {
          type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', maxLength: 10,
          description: '生效结束日期 YYYY-MM-DD，含当日（report_overload 必填且不得早于 date；仅当天过载时等于 date）。',
        },
        timeZone: { ...textSchema, maxLength: 64, description: '可选：IANA 时区。' },
      },
      ['action'],
    ),
    ...(externalSourceRead ? { external_source_read: nameTool(externalSourceRead, 'external_source_read') } : {}),
  };
}

export const residentTaskHints: Readonly<Record<string, readonly string[]>> = {
  propose_standing_directive: ['长期嘱托', '盯紧', '考前', '交卷后'],
  report_feynman_progress: ['费曼', '我来教同伴', '反例修正', '原话'],
  save_belief: ['记忆', '记住', '牢记', '偏好', '长期', '更正', '忘记', '撤回', 'belief', 'memory', 'remember', 'forget', 'preference'],
  retrieve_memory: ['检索记忆', '查记忆', '旧记忆', 'retrieve'],
  save_page: ['保存教材', '写教材', '修改教材', 'save_page'],
  save_question: ['题', '题目', '草稿', 'question'],
  save_edge: ['边', '关系', '图谱', 'edge', 'relation'],
  search_learning: ['站内搜索', '查找学习', 'search_learning'],
  open_learning: ['打开', '原文', 'open'],
  read_context: ['上下文', '学情', 'context', 'radar', 'management'],
  query_learner_model: ['辩证', '推理链', '深挖', '认知模型', '错因溯源', 'query_learner_model', 'dialectic'],
  manage_activity: [
    '校内作业', '作业核销', '核销', '过载', '缺课', '突发减压',
    'reconcile_schoolwork', 'report_overload',
  ],
  mount_artifact: [
    '挂载',
    '作品',
    '图解',
    '曲线',
    '受力',
    '交互',
    '滑块',
    '演示',
    '直觉',
    '对照',
    'artifact',
    'mount',
    'ui',
    'diagram',
    'chart',
  ],
  run_sandbox: ['计算', '验算', 'python', 'calculation'],
  edit_handout_blocks: ['讲义', '调整讲义', '后续块', '重排', '插题', 'handout', 'edit_handout_blocks'],
};

const toolLabels: Record<string, string> = {
  propose_standing_directive: '起草长期嘱托',
  report_feynman_progress: '记录费曼讲解进度',
  search_workspace: '检索学习资料',
  search_learning: '检索学习资料',
  open_learning: '打开学习原文',
  read_workspace: '打开学习原文',
  read_context: '读取个人记忆与学情',
  read_learner_radar: '查看学情雷达',
  query_learner_model: '辩证深挖学习者认知模型',
  retrieve_memory: '检索长期记忆',
  open_memory_region: '展开更多记忆片段',
  mount_artifact: '生成交互图解组件',
  edit_handout_blocks: '调整后续活讲义',
  manage_activity: '调整学习与校园共驾安排',
  save_page: '整理学习讲义',
  save_belief: '记录学习观察',
  save_question: '生成练习题草稿',
  save_edge: '关联知识图谱',
  save_relation: '关联知识图谱',
  record_observation: '记录学情观察',
  save_workspace: '保存学习记录',
  run_sandbox: '运行 Python 验算',
  exa_search: '搜索公开参考资料',
  external_source_read: '读取外部笔记',
  find_tools: '查找可用工具',
  open_tool_result: '展开工具结果',
  read_file: '读取工作区文件',
  write_file: '写入工作区文件',
};
export const toolDisplayLabel = (name: string) => toolLabels[name] ?? `调用工具 · ${name}`;

const SUMMARY_ARG_FIELD: Record<string, string> = {
  read_context: 'intent',
  query_learner_model: 'question',
  search_learning: 'query',
  search_workspace: 'query',
  exa_search: 'query',
  find_tools: 'query',
  save_page: 'title',
  save_question: 'title',
  record_observation: 'title',
  save_workspace: 'title',
  read_file: 'name',
  write_file: 'name',
};
export function toolCallSummary(name: string, args: ToolArgs | undefined): string | undefined {
  if (!args) return undefined;
  const clip = (v: unknown) => (typeof v === 'string' && v.trim() ? v.replace(/\s+/g, ' ').trim().slice(0, 60) : undefined);
  if (name === 'run_sandbox') return '数值与符号验算';
  if (name === 'manage_activity' && args.action === 'reconcile_schoolwork') return clip(args.topic) ?? '记录校内作业';
  if (name === 'manage_activity' && args.action === 'report_overload') {
    return clip(args.sentence ?? args.note) ?? '开启过载/缺课保护';
  }
  if ((name === 'mount_artifact' || name === 'manage_activity') && isRecord(args.view)) return clip(args.view.title);
  const field = SUMMARY_ARG_FIELD[name];
  return field ? clip(args[field]) : undefined;
}

const canonicalRef = (v: unknown) => {
  if (typeof v !== 'string' || !v.trim()) return '';
  const t = v.trim();
  if (t.startsWith('{')) {
    try {
      const p = JSON.parse(t) as { fact?: { id?: unknown }; id?: unknown };
      const id = p?.fact?.id ?? p?.id;
      if (typeof id === 'string' && id.trim()) return id.trim();
    } catch {
      /* ignore */
    }
  }
  return t.replace(/@\d+$/, '');
};
const TARGET_FIELDS: Record<string, readonly string[]> = {
  save_page: ['ref', 'id', 'title'],
  save_belief: ['supersedes', 'intent_key', 'category'],
  // Creation uses the turn's source grants, independent of the draft title.
  save_question: ['ref'],
  read_context: ['intent'],
  query_learner_model: ['question'],
  external_source_read: ['source_id'],
  open_tool_result: ['handle'],
  manage_activity: ['topic', 'sentence', 'action'],
};
const learningTarget = (tool: string, args: Record<string, unknown>): string => {
  if (tool === 'open_learning') {
    const refs = typeof args.refs === 'string' ? [args.refs] : Array.isArray(args.refs) ? args.refs : [];
    const targets = [...new Set(refs.map(canonicalRef).filter(Boolean))].sort();
    if (!targets.length) return '';
    const lens = args.lens === 'diagnose' || args.lens === 'trajectory' ? args.lens : 'raw';
    const part = typeof args.part === 'string' ? args.part : 'whole';
    const cursor = typeof args.cursor === 'string' ? args.cursor : '';
    return JSON.stringify(cursor ? [targets, lens, part, cursor] : [targets, lens, part]);
  }
  if (tool === 'read_context') {
    if (!args.intent) return '';
    const scope = [args.intent, args.query, args.expand, args.cursor, args.horizon_hours, args.methodRef, args.section];
    return createHash('sha256').update(JSON.stringify(scope)).digest('hex');
  }
  if (tool === 'search_learning' || tool === 'search_workspace') {
    if (args.cursor !== undefined || args.subject !== undefined) {
      const scope = [args.subject, args.query, args.kind, args.kinds, args.conceptId, args.since, args.cursor];
      return createHash('sha256').update(JSON.stringify(scope)).digest('hex');
    }
  }
  if (tool === 'save_edge' || tool === 'save_relation') return [args.from, args.to].map(canonicalRef).filter(Boolean).join('->');
  if (tool === 'mount_artifact') return '';
  for (const key of TARGET_FIELDS[tool] ?? ['query', 'conceptId', 'kind', 'ref', 'id']) {
    if (args[key] !== undefined && args[key] !== null) return canonicalRef(args[key]);
  }
  return '';
};

function withRefs(output: string, refs: Record<string, unknown>) {
  if (output.startsWith('{')) {
    try {
      return JSON.stringify({ ...JSON.parse(output), ...refs });
    } catch {
      /* plain */
    }
  }
  return JSON.stringify({ text: output, ...refs });
}

export function publishLearningWithArchive(
  archive: ToolResultArchive,
  tool: string,
  step: number,
  output: string,
  files: readonly CalculationArtifact[] = [],
  retainHandle = false,
  sourceIds?: readonly string[],
): ToolExecutionOutput & { preview?: string; delivery?: DeliveredToolRange } {
  const artifacts = files.map(({ name, mediaType, value }) => ({
    name,
    handle: archive.store('calc', step, value, mediaType, sourceIds),
    ...(mediaType && { mediaType }),
  }));
  const meta = artifacts.length ? { artifacts } : {};
  const bytes = Buffer.byteLength(output);
  const kind = tool === 'run_sandbox' ? 'calc' : 'res';
  if (bytes <= 8192) {
    const refs = retainHandle || sourceIds?.length
      ? { ...meta, handle: archive.store(kind, step, output, undefined, sourceIds) } : meta;
    return {
      content: Object.keys(refs).length ? withRefs(output, refs) : output,
      ...(tool === 'read_context' && { delivery: { step, output, start: 0, end: output.length } }),
    };
  }
  const handle = archive.store(kind, step, output, undefined, sourceIds);
  let parsed: { data?: Record<string, unknown>; warnings?: unknown[] } | undefined;
  try {
    parsed = JSON.parse(output) as typeof parsed;
  } catch {
    /* ignore */
  }
  const d = isRecord(parsed?.data) ? parsed.data : {};
  const header = {
    status: d.status, ref: d.ref, rev: d.rev, undoable: d.undoable, proposal_id: d.proposal_id,
    cursor: d.cursor, nextCursor: d.nextCursor, truncated: d.truncated, incomplete: d.incomplete,
  };
  const head = safeSlice(output, 600);
  let tailStart = Math.max(head.length, output.length - 300);
  if (tailStart < output.length && output.charCodeAt(tailStart) >= 0xdc00 && output.charCodeAt(tailStart) <= 0xdfff) tailStart++;
  const tail = output.slice(tailStart);
  const summary = {
    ok: true,
    archived: true,
    tool,
    handle,
    bytes,
    totalChars: output.length,
    ...(JSON.stringify(header).length <= 200 ? { head: header } : {}),
    ...(Array.isArray(parsed?.warnings) && parsed.warnings.length ? { warning_count: parsed.warnings.length } : {}),
    ...meta,
    next: { tool: 'open_tool_result', args: { handle, start: head.length } },
  };
  return { content: JSON.stringify({ ...summary, preview: { head, tail } }), preview: JSON.stringify(summary) };
}

const failOut = (err: LearningError, summary?: string) =>
  teachingToolResult(formatLearningResult(err), summary ? { summary } : {});
const badArgs = (tool: string, message: string, field?: string) =>
  failOut(toolFailure('invalid_args', message, learningToolFallback(tool), field));
const handlesFor = async (
  host: LearningTools | undefined, archive: ToolResultArchive, refs: unknown, name: string, step: number,
): Promise<{ ok: true; handles: Record<string, ResultHandle> } | LearningError> => {
  const resolved = resolveToolHandles(archive, refs);
  if (!resolved.ok) {
    const message = resolved.code === 'invalid_args'
      ? '请传最多 8 个本轮工具结果句柄。' : '请使用本轮已返回的结果句柄。';
    return toolFailure(resolved.code, message, learningToolFallback(name));
  }
  const handles = Object.fromEntries(Object.entries(resolved.handles).map(([ref, entry]): [string, ResultHandle] => [
    ref, { step: entry.step, value: entry.value, ...(entry.mediaType === 'image/png' ? { mediaType: 'image/png' } : {}) },
  ]));
  const steps = [...new Set(Object.values(handles).map(e => e.step))];
  if (host && steps.length) {
    const access = await host.authorizeHandles(steps, step);
    if (!access.ok) return access;
  }
  return { ok: true, handles };
};

function openedSourceIds(data: unknown): string[] {
  if (!isRecord(data) || !Array.isArray(data.items)) return [];
  const ids = new Set<string>();
  for (const item of data.items) {
    if (!isRecord(item) || item.ok === false) continue;
    const fact = isRecord(item.sourceRef) ? item.sourceRef.fact : undefined;
    const id = isRecord(fact) && typeof fact.id === 'string' ? fact.id : item.id;
    if (typeof id === 'string') ids.add(id);
    // A trajectory can be rooted at a concept or a different attempt.
    if (!Array.isArray(item.observations)) continue;
    for (const observation of item.observations) {
      if (!isRecord(observation)) continue;
      if (typeof observation.id === 'string') ids.add(observation.id);
      if (typeof observation.correctionOf === 'string') ids.add(observation.correctionOf);
    }
  }
  return [...ids];
}

// Reopening, combining or deriving handles cannot refresh an input fact's allowance.
function sandboxSourceIds({ inputs }: ToolArgs, archive?: ToolResultArchive) {
  if (!Array.isArray(inputs) || inputs.length > 8) return [];
  return [...new Set(inputs.flatMap(ref => archive?.handle(ref)?.sourceIds ?? []))];
}

export function sandboxSpec(
  model?: string, host?: LearningTools, files?: StudyTools, selectAttempts?: StudyWorkspaceTools['preparePythonAttempts'],
  report?: (callId: string, output: ReturnType<typeof publishLearningWithArchive>) => void,
): ToolSpec {
  const { reads, attempts, ...common } = sandboxFields;
  const properties = { ...common, ...(host && { reads }), ...(selectAttempts && { attempts }) };
  const description = [
    '在隔离 Python 中统计、验算或生成图表。print 输出，绘图保存 PNG。inputs 字典按本轮 @res_ 或 @calc_ 句柄取值。',
    host && '在 reads 声明所需的 mangekyo 只读查询，代码中用相同参数。',
    files && '与本轮文件工具共用工作目录。',
    selectAttempts && '用 attempts 选择作答，在代码中用 mangekyo.attempts() 读取。',
  ].filter(Boolean).join('');
  const definition = toolDef('run_sandbox', description, properties, ['code']);
  return defineToolSpec(definition, {
    outlineVariants: true,
    access: 'serial', journaled: !model,
    label: '运行 Python 验算', summarizeArgs: () => '数值与符号验算', allowProxy: true,
    repairTargets: sandboxSourceIds,
    async execute(args, ctx) {
      if (unexpectedToolField(args, properties))
        return badArgs('run_sandbox', '请按本轮沙箱参数声明输入。');
      const code = args.code, invalid = pythonCodeError(code);
      if (invalid || typeof code !== 'string') {
        const errCode = invalid?.code === 'budget_or_limit' ? 'limit_exceeded' : 'invalid_args';
        return failOut(toolFailure(errCode, invalid?.message ?? '请输入 Python 代码。', learningToolFallback('run_sandbox'), 'code'));
      }
      const reads = pythonReads(args.reads);
      if (!reads) return badArgs('run_sandbox', '请按工具参数定义声明最多 8 个只读查询。');
      const inp = await handlesFor(host, ctx.archive, args.inputs ?? [], 'run_sandbox', ctx.step);
      if (!inp.ok) return failOut(inp);
      const sourceIds = sandboxSourceIds(args, ctx.archive);
      const selected = args.attempts !== undefined && selectAttempts && isRecord(args.attempts)
        ? await selectAttempts(args.attempts, ctx.step) : undefined;
      if (args.attempts !== undefined && !selected) return badArgs('run_sandbox', '请指定有效作答引用。', 'attempts');
      if (selected && !selected.ok) return teachingToolResult(selected, { summary: '作答选择不可用' });
      const sel = host ? await host.preparePython(reads, ctx.step) : { ok: true as const, values: [] };
      if (!sel.ok) return failOut(sel);
      const sdk = reads.map((r, i) => ({ ...r, value: sel.values[i] }));
      if (selected) sdk.push({ method: 'attempts', args: {}, value: selected.rows });
      const values = Object.fromEntries(
        Object.entries(inp.handles).map(([k, e]): [string, CalculationInput] => [
          k, e.mediaType ? { value: e.value, mediaType: e.mediaType } : e.value,
        ]),
      );
      const workspace = files?.snapshotFiles();
      const digest = createHash('sha256').update(JSON.stringify({ code, values, sdk, workspace })).digest('hex');
      const run = async () => JSON.stringify(await runSandbox(code, values, sdk, workspace));
      const raw = model && ctx.effectLedger
        ? await ctx.effectLedger.runEffect({ index: ctx.step, model, provider: 'tool:run_sandbox', requestDigest: digest }, run)
        : await run();
      const res: Awaited<ReturnType<typeof runSandbox>> = JSON.parse(raw);
      if (!res.ok) {
        if (res.code === 'execution_failed' && res.field === 'code')
          return badArgs('run_sandbox', res.message, res.field);
        const code = res.code === 'budget_or_limit' ? 'limit_exceeded'
          : res.code === 'tool_unavailable' ? 'not_found' : res.code;
        return failOut(terminalToolFailure(code, res.message, res.field));
      }
      files?.restoreFiles(Object.fromEntries(res.artifacts.filter(a => !a.mediaType).map(a => [a.name, a.value])));
      const persisted = res.artifacts.length && host?.persistCalcArtifacts
        ? await host.persistCalcArtifacts(res.artifacts, ctx.step).catch(() => [])
        : [];
      const payload = formatLearningResult({
        ok: true,
        data: {
          text: res.text, ...(persisted.length ? { calcArtifacts: persisted } : {}),
          ...(selected && { sources: selected.witnesses.map(({ id, rev }) => ({ id, rev })), issues: selected.issues }),
        },
        ...(sel.warnings && { warnings: sel.warnings }),
      });
      const pub = publishLearningWithArchive(
        ctx.archive, 'run_sandbox', ctx.step, payload, res.artifacts, false, sourceIds,
      );
      report?.(ctx.callId, pub);
      return teachingToolResult(pub.content, { ...pub, summary: '完成 Python 计算' });
    },
  });
}

export function buildLearningToolSpecs(
  host: LearningTools,
  model: string,
  onMeta?: (callId: string, out: { content?: string; preview?: string; delivery?: DeliveredToolRange; isError?: boolean }) => void,
): ToolSpec[] {
  const classroom = host.scope === 'classroom';
  const defs: Partial<Record<HostedTool, ToolDefinition>> = classroom
    ? host.definitions : { ...host.definitions, save_belief: saveBeliefDefinition };
  const residentWrites = classroom
    ? []
    : (defs.mount_artifact ? hostedWrites.filter(n => n !== 'manage_activity') : hostedWrites)
        .flatMap(n => defs[n] ?? []);
  const discoverables = classroom ? []
    : [...onDemandTools, ...(defs.mount_artifact ? ['manage_activity' as const] : [])].flatMap(n => defs[n] ?? []);
  const emitMeta = (
    callId: string,
    pub: {
      content?: string | undefined;
      preview?: string | undefined;
      delivery?: DeliveredToolRange | undefined;
      isError?: boolean | undefined;
    },
  ) =>
    onMeta?.(callId, {
      ...(pub.content ? { content: pub.content } : {}),
      ...(pub.preview ? { preview: pub.preview } : {}),
      ...(pub.delivery ? { delivery: pub.delivery } : {}),
      ...(pub.isError !== undefined ? { isError: pub.isError } : {}),
    });
  const wrapHosted = (def: ToolDefinition, discoverable: boolean): ToolSpec => {
    const name = def.function.name as HostedTool;
    const isRead = (hostedReads as readonly string[]).includes(name) || name === 'query_learner_model';
    const access: ToolSpec['access'] = isRead
      ? 'read'
      : name === 'external_source_read'
        ? a => (a.refresh === true ? 'serial' : 'read')
        : a => name === 'mount_artifact' || (name === 'manage_activity' && a.action === 'mount_artifact')
          ? 'serial' : host.writeKeys(name as HostedWrite, a) as ToolAccess;
    return defineToolSpec(def, {
      access, discoverable, journaled: false, label: toolDisplayLabel(name),
      ...(name === 'search_learning' && { independentRead: true }),
      ...((name === 'save_page' || name === 'save_question') && { outlineVariants: true }),
      ...(name === 'mount_artifact' ? mountArtifactDiscovery(def) : {}),
      summarizeArgs: a => toolCallSummary(name, a), recoveryTarget: a => learningTarget(name, a),
      async execute(args, ctx) {
        const refs = name === 'save_page'
          ? [
              ...(Array.isArray(args.insert_artifacts) ? args.insert_artifacts : []),
              ...(Array.isArray(args.patch)
                ? args.patch.flatMap(p => (isRecord(p) && Object.hasOwn(p, 'artifact') ? [p.artifact] : []))
                : []),
            ]
          : [];
        const accessRes = await handlesFor(host, ctx.archive, refs, name, ctx.step);
        if (!accessRes.ok) return failOut(accessRes);
        let image: StudyImage | undefined;
        const val = await host.execute(name, args, {
          step: ctx.step, handles: accessRes.handles, priorRead: ctx.priorRead, receiveImage: img => { image = img; },
        });
        const output = formatLearningResult(val.ok ? { ...val, data: modelWriteReceipt(val.data) } : val);
        if (!val.ok) {
          onMeta?.(ctx.callId, { isError: true });
          return failOut(val, `学习工具 · ${name}`);
        }
        const radar = name === 'read_context' && args.intent === 'radar' && isRecord(val.data) && 'in_flight_todos' in val.data;
        const sources = name === 'open_learning' ? openedSourceIds(val.data) : [];
        const pub = publishLearningWithArchive(ctx.archive, name, ctx.step, output, [], radar, sources);
        emitMeta(ctx.callId, pub);
        return teachingToolResult(pub.content, { ...pub, summary: `学习工具 · ${name}`, ...(image ? { image: image as ToolImage } : {}) });
      },
    });
  };
  const openResultSpec: ToolSpec = {
    ...openToolResultSpec,
    journaled: false,
    recoveryTarget: a => (typeof a.handle === 'string' ? a.handle : ''),
    async execute(args, ctx) {
      const handle = args.handle as string;
      const accessRes = await handlesFor(host, ctx.archive, [handle], 'open_tool_result', ctx.step);
      if (!accessRes.ok) return failOut(accessRes);
      const entry = accessRes.handles[handle]!;
      if (entry.mediaType) {
        return args.start === undefined && args.length === undefined && args.query === undefined
          ? teachingToolResult(formatLearningResult({ ok: true, data: { handle } }), {
              image: { mediaType: entry.mediaType, data: entry.value }, summary: '读取工具结果',
            })
          : badArgs('open_tool_result', '图像句柄不接受分页或查询参数。');
      }
      const opened = ctx.archive.open(args);
      emitMeta(ctx.callId, {
        preview: opened.preview,
        delivery: opened.delivery as DeliveredToolRange | undefined,
        isError: opened.isError,
      });
      return teachingToolResult(opened.content, { ...opened, summary: '读取工具结果' });
    },
  };
  const reads = hostedReads.flatMap(n => defs[n] ? [wrapHosted(defs[n], false)] : []);
  const writes = residentWrites.map(d => wrapHosted(d, false));
  const mounted = defs.mount_artifact ? [wrapHosted(defs.mount_artifact, false)] : [];
  const sandbox = sandboxSpec(model, host, undefined, undefined, emitMeta);
  const needsLookup = discoverables.length > 0 || (!classroom && (host.discoverable?.length ?? 0) > 0) ||
    [...writes, ...mounted, sandbox].some(spec => Boolean(spec.outlineVariants));
  return [
    ...reads,
    ...(needsLookup ? [findToolsSpec] : []),
    ...writes,
    ...mounted,
    sandbox,
    openResultSpec,
    ...discoverables.map(d => wrapHosted(d, true)),
    ...(classroom ? [] : host.discoverable?.filter(tool => tool.discoverable) ?? []),
  ];
}

export function createLearningTurnAdapter(host: LearningTools, model: string) {
  const archive = createToolResultArchive(),
    specs = buildLearningToolSpecs(host, model);
  const byName = new Map(specs.map(s => [s.name, s]));
  const registry = new ToolRegistry({
    specs, toolSurface: { kind: 'resident', archive: true }, residentHints: residentTaskHints, maxEmptyFindTools: 2,
  });
  const resident = registry.definitions();
  const residentNames = new Set(resident.map(d => d.function.name));
  const discoverable = registry
    .definitions(new Set(specs.filter(s => s.discoverable).map(s => s.name)))
    .filter(d => !residentNames.has(d.function.name));
  return {
    registry,
    resident,
    discoverable,
    async execute(name: string, args: ToolArgs, step: number, priorRead: Promise<unknown>) {
      const spec = byName.get(name);
      if (!spec) return undefined;
      const invalid = validateToolSpecArgs(spec, args);
      if (invalid) {
        const error = JSON.parse(invalid.content) as { message?: string; field?: string };
        return teachingToolResult(formatLearningResult(
          toolFailure('invalid_args', error.message ?? '工具参数无效。', learningToolFallback(name), error.field),
        ));
      }
      const out = await spec.execute(args, { round: 0, step, callId: `call-${step}`, priorRead, archive });
      if (typeof out !== 'string' && 'kind' in out) throw new Error('Interaction requires an agent turn');
      return typeof out === 'string' ? teachingToolResult(out) : out;
    },
  };
}
