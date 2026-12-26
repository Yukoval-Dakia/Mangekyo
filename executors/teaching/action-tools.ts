import { posIntSchema, stringListSchema, textSchema, toolDef } from './tool-input.ts';

const ulidSchema = { type: 'string', pattern: '^[0-9A-HJKMNP-TV-Z]{26}$' } as const;
const isoDateSchema = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', maxLength: 10 } as const;

const quoteRefSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['sourceId', 'sourceRev', 'start', 'end', 'excerpt'],
  properties: {
    sourceId: ulidSchema,
    sourceRev: posIntSchema,
    start: { type: 'integer', minimum: 0 },
    end: posIntSchema,
    excerpt: { type: 'string', minLength: 1, maxLength: 240 },
  },
} as const;

export const prepareTargetedActionDefinition = toolDef(
  'prepare_targeted_action',
  '以学习者点选的薄弱题位为锚点，准备 1–5 题靶向微卷、同构变式或靶向课堂候选。' +
    '只写 candidate 候选草稿，不直接发放试卷或开课；无合格题位、版本漂移或授权失效时保守拒绝，不补造题目。',
  {
    kind: { type: 'string', enum: ['micro_paper', 'isomorphic_variant', 'targeted_classroom'] },
    anchor: {
      type: 'object',
      additionalProperties: false,
      required: ['paperId', 'paperRev', 'attemptId', 'attemptRev', 'itemId'],
      properties: {
        paperId: ulidSchema,
        paperRev: posIntSchema,
        attemptId: ulidSchema,
        attemptRev: posIntSchema,
        itemId: { type: 'string', minLength: 1, maxLength: 128 },
        surfaceKind: { type: 'string', enum: ['paper', 'classroom', 'material'] },
        surfaceId: ulidSchema,
        surfaceRev: posIntSchema,
      },
    },
    title: { type: 'string', minLength: 1, maxLength: 160 },
    count: { type: 'integer', minimum: 1, maximum: 5 },
    candidateQuestionIds: {
      type: 'array', minItems: 1, maxItems: 5, uniqueItems: true, items: ulidSchema,
    },
    topic: { type: 'string', minLength: 1, maxLength: 160 },
    minutes: { type: 'integer', minimum: 5, maximum: 90 },
    rationale: { type: 'string', minLength: 1, maxLength: 240 },
    requestQuote: quoteRefSchema,
  },
  ['kind', 'anchor'],
);

export const proposeTakeawayDefinition = toolDef(
  'propose_takeaway',
  '绑定学习者本人逐字原话（校验 author=learner、原话内容、版本与位置）提议本人口诀，或处理标词与助记。' +
    '主动建议一律走黄灯 L2 待审；仅当学习者明确要求标词或添加助记且可撤回时允许走绿灯 L1 返回 undo_token。',
  {
    kind: { type: 'string', enum: ['own_words_takeaway', 'vocab_mark', 'mnemonic'] },
    quote: quoteRefSchema,
    learnerRequested: { type: 'boolean' },
    requestQuote: quoteRefSchema,
    paperId: ulidSchema,
    paperRev: posIntSchema,
    attemptId: ulidSchema,
    attemptRev: posIntSchema,
    itemId: { type: 'string', minLength: 1, maxLength: 128 },
    conceptId: ulidSchema,
    targetKind: { type: 'string', enum: ['material', 'question'] },
    materialId: ulidSchema,
    materialRev: posIntSchema,
    questionId: { type: 'string', minLength: 1, maxLength: 128 },
    language: { type: 'string', enum: ['en', 'zh'] },
    region: { type: 'string', enum: ['passage', 'stem', 'option'] },
    start: { type: 'integer', minimum: 0 },
    end: posIntSchema,
    head: { type: 'string', minLength: 1, maxLength: 400 },
  },
  ['kind', 'quote'],
);

export const manageActivityDefinition = toolDef(
  'manage_activity',
  '管理学习活动与校园共驾安排。L1 绿灯仅在 learnerAuthorized=true 且可撤回时直落（reconcile_schoolwork、' +
    'report_overload、reschedule、create_todo、create_note）。本人临时停学用 reschedule 的 date，跳章用 previousTopic、topic，' +
    '同一句的两项变动合成一次，appliesToLearner=true。碰到锁定安排只提议。未授权或修改已有待办走拒绝/黄灯 L2 提议；' +
    '考期（draft_exam）、学习目标（draft_goal）与锁定任务（draft_lock）一律只起草并等待红灯 L3 显式确认。',
  {
    action: {
      type: 'string',
      enum: [
        'reconcile_schoolwork',
        'report_overload',
        'reschedule',
        'create_todo',
        'complete_todo',
        'create_note',
        'draft_exam',
        'draft_goal',
        'draft_lock',
      ],
    },
    learnerAuthorized: { type: 'boolean' },
    requestQuote: quoteRefSchema,
    topic: { ...textSchema, maxLength: 160 },
    previousTopic: { ...textSchema, maxLength: 160 },
    minutes: { type: 'integer', minimum: 5, maximum: 240 },
    stuckPrompt: { ...textSchema, maxLength: 240 },
    appliesToLearner: { type: 'boolean', const: true },
    severity: { type: 'string', enum: ['overload', 'missed_class'] },
    sentence: { ...textSchema, maxLength: 240 },
    note: { ...textSchema, maxLength: 240 },
    date: isoDateSchema,
    until: isoDateSchema,
    timeZone: { ...textSchema, maxLength: 64 },
    title: { type: 'string', minLength: 1, maxLength: 240 },
    markdown: { type: 'string', minLength: 1, maxLength: 8000 },
    materialId: ulidSchema,
    materialRev: posIntSchema,
    taskId: ulidSchema,
    done: { type: 'boolean' },
    expectedRev: posIntSchema,
    ruleId: ulidSchema,
    scope: stringListSchema,
    weights: {
      type: 'array',
      maxItems: 40,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['topic', 'weight'],
        properties: {
          topic: { type: 'string', minLength: 1, maxLength: 120 },
          weight: { type: 'integer', minimum: 0, maximum: 100 },
        },
      },
    },
    maximumScore: { type: 'integer', minimum: 1, maximum: 10000 },
    goalId: ulidSchema,
    goalText: { type: 'string', minLength: 1, maxLength: 400 },
    goalStatus: { type: 'string', enum: ['active', 'paused', 'completed', 'exited'] },
    activityId: { type: 'string', minLength: 1, maxLength: 160 },
  },
  ['action'],
);
