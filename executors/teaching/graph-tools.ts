import { isRecord, type JsonObject, type ToolErrorCode } from '@mangekyo/kernel';
import {
  defineToolSpec, type ToolDefinition, type ToolSpec,
} from '@mangekyo/executor-agent-platform';
import { createGuidedToolError, formatToolErrorMessage, learningToolError, type ToolError } from './tool-error.ts';
import { posIntSchema, stringListSchema, textSchema, toolDef } from './tool-input.ts';
import { teachingToolResult } from './tool-result.ts';

const ulidSchema = { type: 'string', pattern: '^[0-9A-HJKMNP-TV-Z]{26}$' };
const blockIdSchema = { type: 'string', pattern: '^[A-Za-z0-9_.-]{1,128}$' };
const epochSchema = { type: 'string', pattern: '^(?:0|[1-9][0-9]{0,18})$' };

export const graphToolDiscoveryTopic = '知识图谱结构合拆、改边、撤边与可重算活槽刷新';

export const motifBridgeSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['sharedSkeleton', 'analogyBreakdown', 'disciplines'],
  properties: {
    sharedSkeleton: { type: 'string', minLength: 1, maxLength: 1000 },
    analogyBreakdown: { type: 'string', minLength: 1, maxLength: 1000 },
    disciplines: {
      type: 'array',
      minItems: 2,
      maxItems: 16,
      items: { type: 'string', minLength: 1, maxLength: 80 },
    },
  },
};

export const variantEdgeSchema = {
  type: 'object',
  required: ['familyId', 'preserved', 'changed', 'spoilsNext'],
  additionalProperties: false,
  properties: {
    familyId: textSchema,
    preserved: stringListSchema,
    changed: stringListSchema,
    spoilsNext: { type: 'string', enum: ['unknown', 'none', 'former', 'latter'] },
  },
};

export const saveEdgeExtendedProperties: Record<string, unknown> = {
  action: {
    type: 'string',
    enum: ['create', 'withdraw'],
    description: 'create 新增知识边（默认）；withdraw 提议撤回已有知识边（走黄灯待审，保留历史引用）。',
  },
  kind: {
    ...textSchema,
    description:
      '图谱边类型：prereq_of、contrasts_with、targets_concept、variant_of、explains（支持块级锚点）、' +
      'shares_motif（须配 motifBridge 且两端为合法概念/母题）。',
  },
  from: textSchema,
  to: textSchema,
  fromBlockId: { ...blockIdSchema, description: '可选：起点块级锚点 ID（如教材页特定块）。' },
  toBlockId: { ...blockIdSchema, description: '可选：终点块级锚点 ID。' },
  scope: { ...textSchema, maxLength: 1000 },
  sources: { ...stringListSchema, maxItems: 6 },
  verification: textSchema,
  variant: variantEdgeSchema,
  motifBridge: motifBridgeSchema,
  edgeId: { ...ulidSchema, description: 'action="withdraw" 必填：待撤回知识边 ID。' },
  expectedRev: { ...posIntSchema, description: 'action="withdraw" 必填：待撤回知识边当前修订号。' },
  expectedAccessEpoch: { ...epochSchema, description: '可选：待撤回知识边的预期访问代次。' },
  reason: { type: 'string', minLength: 1, maxLength: 500, description: '可选：撤回或变更理由。' },
};

export function createSaveEdgeDefinition<K extends 'save_edge' | 'save_relation' = 'save_edge'>(
  name: K = 'save_edge' as K,
) {
  return {
    type: 'function' as const,
    function: {
      name,
      description:
        '保存或提议撤回知识图谱有向边（from 指向 to）。支持块级 explains（传块级 sourceRef 或 fromBlockId）、' +
        '合法 shares_motif（传 motifBridge 且两端为概念/母题，走黄灯待审）与 action="withdraw"（撤回边并保留历史轨迹，' +
        '走黄灯待审）。结构性加边、改边、撤边与已有边覆写一律进入黄灯 L2 待审；仅显式授权或附有效核验证明的无争议可逆新增' +
        '返回可撤回 undo_token。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: [] as string[],
        properties: saveEdgeExtendedProperties,
        oneOf: [
          { required: ['kind', 'from', 'to', 'scope'] },
          {
            properties: { action: { enum: ['withdraw'] } },
            required: ['action', 'edgeId', 'expectedRev'],
          },
        ],
      },
    },
  };
}

export const saveEdgeExtendedDefinition: ToolDefinition = createSaveEdgeDefinition('save_edge');

export const evolveGraphDefinition: ToolDefinition = {
  type: 'function',
  function: {
    name: 'evolve_graph',
    description:
      '按需发现工具：提议知识图谱结构演进（合并 merge、拆分 split、改边 update_edge、撤边 withdraw_edge）。' +
      '逐项复验端点与来源的授权、修订、代次、暂缓与隔离边界，一律进入黄灯 L2 待审（零静默改图），' +
      '采纳或撤回后保持历史引用完整。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['merge', 'split', 'update_edge', 'withdraw_edge'] },
        id: { ...ulidSchema, description: 'merge/split 时的源实体 ID。' },
        into: { ...ulidSchema, description: 'merge 时的目标实体 ID。' },
        expectedRev: posIntSchema,
        targetRev: posIntSchema,
        edgeId: { ...ulidSchema, description: 'update_edge/withdraw_edge 时的知识边 ID。' },
        expectedAccessEpoch: epochSchema,
        reason: { type: 'string', minLength: 1, maxLength: 1000 },
        children: {
          type: 'array',
          minItems: 2,
          maxItems: 16,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['canonicalName'],
            properties: {
              canonicalName: { type: 'string', minLength: 1, maxLength: 240 },
              aliases: { type: 'array', maxItems: 32, items: { type: 'string', minLength: 1, maxLength: 240 } },
              summary: { type: 'string', minLength: 1, maxLength: 600 },
              sources: { type: 'array', maxItems: 8, items: textSchema },
            },
          },
        },
        reattachments: {
          type: 'array',
          maxItems: 32,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['edgeId', 'edgeRev', 'childName', 'evidence'],
            properties: {
              edgeId: ulidSchema,
              edgeRev: posIntSchema,
              edgeAccessEpoch: epochSchema,
              childName: { type: 'string', minLength: 1, maxLength: 240 },
              evidence: { type: 'array', minItems: 1, maxItems: 8, items: textSchema },
            },
          },
        },
        kind: textSchema,
        from: textSchema,
        to: textSchema,
        fromBlockId: blockIdSchema,
        toBlockId: blockIdSchema,
        scope: { type: 'string', minLength: 1, maxLength: 1000 },
        sources: { type: 'array', maxItems: 6, items: textSchema },
        variant: variantEdgeSchema,
        motifBridge: motifBridgeSchema,
      },
      oneOf: [
        {
          properties: { action: { enum: ['merge'] } },
          required: ['action', 'id', 'expectedRev', 'into', 'targetRev'],
        },
        {
          properties: { action: { enum: ['split'] } },
          required: ['action', 'id', 'expectedRev', 'reason', 'children'],
        },
        {
          properties: { action: { enum: ['update_edge'] } },
          required: ['action', 'edgeId', 'expectedRev', 'kind', 'from', 'to', 'scope', 'reason'],
        },
        {
          properties: { action: { enum: ['withdraw_edge'] } },
          required: ['action', 'edgeId', 'expectedRev', 'reason'],
        },
      ],
    },
  },
};

export const refreshLivingSlotsDefinition: ToolDefinition = toolDef(
  'refresh_living_slots',
  '按需发现工具：仅刷新指定概念、教材页或题目的可重算活槽层（overlay.concept_living / overlay.textbook_living / ' +
    'overlay.question_meta）。严禁修改原答、学习者本人编辑或 sticky 事实；刷新前逐源复验教学授权、memoryHold、' +
    'carePause 与 curiosity/turn_only 隔离，返回真实刷新回执。',
  {
    targets: {
      type: 'array',
      minItems: 1,
      maxItems: 8,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['kind', 'id'],
        properties: {
          kind: { type: 'string', enum: ['concept', 'textbook_page', 'question'] },
          id: ulidSchema,
        },
      },
    },
    reason: { type: 'string', minLength: 1, maxLength: 240 },
  },
  ['targets'],
);

export type GraphToolFailure = ToolError & { readonly retryable?: false };
export type GraphToolResult<T = unknown> =
  | GraphToolFailure
  | { readonly ok: true; readonly data: T };

export function graphToolFailure(
  code: ToolErrorCode,
  message: string,
  next?: { readonly tool: string; readonly args: JsonObject },
  field?: string,
): GraphToolFailure {
  if (!next) return { ...learningToolError(code, field, message), retryable: false };
  return createGuidedToolError(code, message, next, [], {
    ...(field ? { field } : {}),
    maxMessageLength: 320,
  });
}

function redactUndoToken(value: unknown): unknown {
  if (!isRecord(value) || typeof value.undo_token !== 'string') return value;
  const { undo_token, ...rest } = value;
  return { ...rest, undoable: Boolean(undo_token) };
}

function serializeGraphToolResult(result: GraphToolResult): string {
  if (result.ok) {
    return JSON.stringify({ ok: true, data: redactUndoToken(result.data) });
  }
  return JSON.stringify({ ...result, message: formatToolErrorMessage(result.message, 320) });
}

export const graphToolLabels: Readonly<Record<string, string>> = {
  evolve_graph: '提议图谱结构演进',
  refresh_living_slots: '刷新可重算活槽',
};

export const graphToolSynonyms: readonly (readonly string[])[] = [
  ['合拆', '合并', '拆分', '改边', '撤边', '演化', '图谱演进', 'evolve_graph', 'merge', 'split', 'withdraw'],
  ['活槽', '刷新', '派生槽', '重算', 'refresh_living_slots', 'living_slot', 'overlay'],
];

export function graphToolCallSummary(name: string, args: Record<string, unknown> | undefined): string | undefined {
  if (!args) return undefined;
  if (name === 'evolve_graph') {
    const action = typeof args.action === 'string' ? args.action : '';
    return action ? `图谱演进 · ${action}` : '提议图谱结构演进';
  }
  if (name === 'refresh_living_slots') {
    const count = Array.isArray(args.targets) ? args.targets.length : 0;
    return count > 0 ? `刷新 ${count} 个可重算活槽` : '刷新可重算活槽';
  }
  return undefined;
}

export type GraphEvolutionToolHandlers = Readonly<{
  evolveGraph: (args: Record<string, unknown>, step: number) => Promise<GraphToolResult>;
  refreshLivingSlots: (args: Record<string, unknown>, step: number) => Promise<GraphToolResult>;
}>;

export function createEvolveGraphToolSpec(
  execute: GraphEvolutionToolHandlers['evolveGraph'],
): ToolSpec {
  return defineToolSpec(evolveGraphDefinition, {
    access: 'serial',
    discoverable: true,
    discoveryTopic: graphToolDiscoveryTopic,
    journaled: false,
    guidedErrors: true,
    label: graphToolLabels.evolve_graph!,
    summarizeArgs: a => graphToolCallSummary('evolve_graph', a),
    async execute(args, ctx) {
      const result = await execute(args, ctx.step);
      const output = serializeGraphToolResult(result);
      return teachingToolResult(output, {
        summary: result.ok ? '已提交图谱演进黄灯提议' : '图谱演进提议未通过校验',
      });
    },
  });
}

export function createRefreshLivingSlotsToolSpec(
  execute: GraphEvolutionToolHandlers['refreshLivingSlots'],
): ToolSpec {
  return defineToolSpec(refreshLivingSlotsDefinition, {
    access: 'serial',
    discoverable: true,
    discoveryTopic: graphToolDiscoveryTopic,
    journaled: false,
    guidedErrors: true,
    label: graphToolLabels.refresh_living_slots!,
    summarizeArgs: a => graphToolCallSummary('refresh_living_slots', a),
    async execute(args, ctx) {
      const result = await execute(args, ctx.step);
      const output = serializeGraphToolResult(result);
      const refreshed = result.ok && isRecord(result.data) && Array.isArray(result.data.refreshed)
        ? result.data.refreshed.length : 0;
      return teachingToolResult(output, {
        summary: result.ok ? `已刷新 ${refreshed} 个可重算活槽` : '活槽刷新未完成',
      });
    },
  });
}

export function buildGraphEvolutionToolSpecs(handlers: GraphEvolutionToolHandlers): readonly ToolSpec[] {
  return [
    createEvolveGraphToolSpec(handlers.evolveGraph),
    createRefreshLivingSlotsToolSpec(handlers.refreshLivingSlots),
  ];
}
