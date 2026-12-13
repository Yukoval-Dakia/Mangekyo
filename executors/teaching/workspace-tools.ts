import { teachingToolResult } from './tool-result.ts';
import { isRecord } from '@mangekyo/kernel';
import { learningToolError } from './tool-error.ts';
import { posIntSchema, stringListSchema, textSchema, toolDef, unexpectedToolField } from './tool-input.ts';
export { posIntSchema, stringListSchema, textSchema, toolDef } from './tool-input.ts';
export { editHandoutBlocksTool } from './skills/classroom-skill.ts';

const text = textSchema, strings = stringListSchema, integer = posIntSchema;

export const workspaceKinds = ['question', 'page', 'concept', 'relation', 'observation', 'annotation'] as const;
export const openLearningLimit = 8;
export const imageCropEdgeLimit = 512;
export type ImageCrop = { left: number; top: number; width: number; height: number };
export type StudyImage = { mediaType: 'image/png'; data: string };
export type ReceiveStudyImage = (image: StudyImage) => void;
export const openLearningSearchNext = { tool: 'search_learning' as const, args: {}, why: '从当前可读结果选择引用。' };
type Part = { kind: 'whole' | 'assessment' } | { kind: 'question'; index: number } | { kind: 'block'; blockId: string };
export type OpenLearningArgs = { refs: string[]; part: Part; lens: 'raw' | 'diagnose' };
type OpenImageArgs = { refs: [string]; part: { kind: 'image_crop'; crop?: ImageCrop }; lens: 'raw' };

function imageCrop(value: unknown): ImageCrop | undefined {
  if (!isRecord(value) || Object.keys(value).length !== 4) return;
  const { left, top, width, height } = value;
  const nonNegInt = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
  const edgeInt = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= imageCropEdgeLimit;
  if (!nonNegInt(left) || !nonNegInt(top) || !edgeInt(width) || !edgeInt(height)) return;
  return { left, top, width, height };
}

function learningRefs(args: Record<string, unknown>): unknown {
  const fields = ['refs', 'id', 'ref'].filter(key => Object.hasOwn(args, key));
  if (fields.length !== 1) return;
  const raw = args[fields[0]!];
  if (typeof raw !== 'string') return fields[0] === 'refs' ? raw : undefined;
  const value = raw.trim();
  if (!value.startsWith('[')) return [raw];
  if (fields[0] !== 'refs' || value.length > openLearningLimit * 4096 * 6 + 128) return;
  try {
    return JSON.parse(value);
  } catch {
    return;
  }
}

export function parseOpenLearningArgs(args: Record<string, unknown>) {
  const refs = learningRefs(args);
  if (!Array.isArray(refs) || !refs.length || !refs.every(ref => typeof ref === 'string' && ref.trim() && ref.length <= 4096)) {
    return learningToolError('invalid_args', 'refs', `refs 须为 1–${openLearningLimit} 个可打开的引用。`, openLearningSearchNext);
  }
  if (refs.length > openLearningLimit) {
    return learningToolError('budget_or_limit', 'refs', '一次最多打开 8 个引用。', {
      tool: 'open_learning', args: { ...args, refs: refs.slice(0, openLearningLimit) }, why: '缩小范围后重试。',
    });
  }
  const lens = args.lens === undefined ? 'raw' : args.lens;
  if (lens !== 'raw' && lens !== 'diagnose') {
    return learningToolError('invalid_args', 'lens', 'lens 须为 raw 或 diagnose。', { tool: 'open_learning', args: { refs }, why: '打开原记录。' });
  }
  if (lens === 'diagnose' && args.part !== undefined) {
    return learningToolError('invalid_args', 'part', 'diagnose 读取整份已交卷作答。', {
      tool: 'open_learning', args: { refs, lens }, why: '一次打开题面与作答依据。',
    });
  }
  if (args.part === 'image_crop') {
    if (refs.length !== 1) return learningToolError('invalid_args', 'refs', '原图裁剪每次只接受一个交入材料引用。');
    const crop = imageCrop(args.crop);
    if (args.crop !== undefined && !crop) {
      return learningToolError('invalid_args', 'crop', `crop 须包含非负整数 left、top 和 1–${imageCropEdgeLimit} 的整数 width、height。`);
    }
    return { refs: [refs[0].trim()], part: { kind: 'image_crop', ...(crop ? { crop } : {}) }, lens: 'raw' } satisfies OpenImageArgs;
  }
  if (args.crop !== undefined) return learningToolError('invalid_args', 'crop', 'crop 仅可用于 part: image_crop。');
  let part: Part;
  if (args.part === undefined || args.part === 'assessment') {
    part = { kind: args.part ?? 'whole' };
  } else {
    const question = typeof args.part === 'string' && /^question:([1-9]\d?)$/.exec(args.part);
    const block = typeof args.part === 'string' && /^block:([A-Za-z0-9_.-]{1,128})$/.exec(args.part);
    if (question) part = { kind: 'question', index: Number(question[1]) };
    else if (block && block[1]) part = { kind: 'block', blockId: block[1] };
    else {
      return learningToolError('invalid_args', 'part', 'part 须为 question:<题号>、block:<块标识>、assessment 或 image_crop。', {
        tool: 'open_learning', args: { refs }, why: '先打开可用范围，再选择题号。',
      });
    }
  }
  return { refs: refs.map(ref => ref.trim()), part, lens } satisfies OpenLearningArgs;
}

const textbookBlockBody = {
  type: 'object', required: ['kind'], additionalProperties: false,
  properties: {
    kind: { type: 'string', enum: ['text', 'list', 'table', 'formula', 'image', 'reference', 'related'] },
    text, latex: text, order: text, rows: { type: 'array', items: strings }, source: { type: 'object' }, alt: text, role: text,
    target: { anyOf: [text, { type: 'object' }] }, allOf: { type: 'array', items: { type: 'object' } },
  },
};
function savePageTool(bodySchema: object) {
  return toolDef('save_page',
    '新建教材传 title 与 content 或 blocks。' +
    '修改先用 open_learning 打开教材页或指定块，再传 ref（页 id、sourceRef JSON 或 current_page）、expected_rev 与 patch。' +
    'target 是块 id；insert_after 另传新 block_id；replace_anchor 传恰好出现一次的原文 anchor 与替换 content。' +
    'links 使用本轮实际打开的来源 id。' +
    'insert_artifacts 可传本轮 @calc_* 句柄将验算图表或摘要插入教材。' +
    '本人编辑过的页返回可选差异，尚未应用。', {
    title: text, content: text, tags: strings, links: { ...strings, maxItems: openLearningLimit }, ref: text, expected_rev: integer,
    insert_artifacts: { ...strings, maxItems: 16 },
    blocks: {
      type: 'array', minItems: 1, maxItems: 64,
      items: {
        type: 'object', required: ['id', 'parentId', 'body'], additionalProperties: false,
        properties: { id: text, parentId: { type: ['string', 'null'] }, body: bodySchema },
      },
    },
    patch: {
      type: 'array', minItems: 1, maxItems: 24,
      items: {
        type: 'object', required: ['op', 'target'], additionalProperties: false,
        properties: {
          op: { type: 'string', enum: ['replace_block', 'insert_after', 'replace_anchor', 'delete_block'] },
          target: text, block_id: text, anchor: text, content: { anyOf: [text, bodySchema] },
        },
      },
    },
  });
}

export const diagramSavePageTool = savePageTool({
  anyOf: [textbookBlockBody, {
    type: 'object', additionalProperties: false, required: ['kind', 'source', 'fallback'],
    properties: {
      kind: { enum: ['mkx'] }, title: { ...text, maxLength: 180 },
      source: { ...text, description: '仅演示用的 mkx 源文本，不含围栏、答案、评分表单或 @calc_，上限 16 KiB。' },
      fallback: { ...text, maxLength: 1000, description: '朗读与精简模式使用的纯文本摘要。' },
    },
  }],
});
// This order and wire schema are part of the provider request digest for v1 turns.
export const workspaceDefinitions: ReturnType<typeof toolDef<string>>[] = [
  toolDef('read_learner_radar', '读取当前获准的冻结保持预测和对账、目标、未完成任务、先修查询入口及可用卷面。缺证时保留未知。', {
    scope: { type: 'object', additionalProperties: false, properties: { subject_id: text, kc_ids: { ...strings, maxItems: 8 } } },
    horizon_hours: { type: 'integer', minimum: 1, maximum: 168, description: '只看观察窗口在未来指定小时内截止的保持记录。' },
  }),
  toolDef('open_learning', '打开 1–8 个已获准的学习对象。refs 可传 id、sourceRef JSON 字符串或这些引用的数组。' +
    '已交卷作答用 lens: diagnose 读取题面、原答、评估和帮助曝光。' +
    'part 支持 question:<题号>、block:<教材块标识>、assessment，或从单个交入材料读 PNG/JPEG 原图的 image_crop。省略 crop 时先查原图尺寸。', {
    refs: { anyOf: [text, { type: 'array', minItems: 1, maxItems: openLearningLimit, items: text }] }, part: text,
    lens: { type: 'string', enum: ['raw', 'diagnose'] },
    crop: {
      type: 'object', additionalProperties: false, required: ['left', 'top', 'width', 'height'],
      description: '仅用于 image_crop。以原件编码像素左上角为 (0,0)，按右下开区间选区，坐标不应用 EXIF 旋转。',
      properties: {
        left: { type: 'integer', minimum: 0 }, top: { type: 'integer', minimum: 0 },
        width: { ...integer, maximum: imageCropEdgeLimit }, height: { ...integer, maximum: imageCropEdgeLimit },
      },
    },
  }, ['refs']),
  toolDef('search_workspace', '找学习记录、题或笔记。用 conceptId 查有向知识边，用 sourceRef 重开版本。', {
    subject: { ...text, description: '单独传学科名或「全部」，按科列出授权原件和近45天已批改错题。' },
    query: text, kind: { enum: ['attempt', 'paper', 'material', 'note', 'goal', 'task', ...workspaceKinds], type: 'string' },
    kinds: strings, tags: strings, since: text, related: text, cursor: text,
    conceptId: text, hops: { type: 'integer', minimum: 0, maximum: 2 }, edgeKinds: strings,
    direction: { type: 'string', enum: ['inbound', 'outbound', 'both'] },
    exposureFilter: { type: 'string', enum: ['exposed', 'unexposed', 'unknown'] },
  }),
  toolDef('read_workspace', '按 id 读原文，learner 读学情概览。长文用 nextOffset 续读。', { id: text, offset: { type: 'integer', minimum: 0 } }, ['id']),
  toolDef('record_observation', '从本轮已打开的原答记录一条可撤回的推断。evidence_refs 使用读回的引用或记录 id。', {
    title: text, text, evidence_refs: { ...strings, minItems: 1, maxItems: openLearningLimit },
  }, ['title', 'text', 'evidence_refs']),
  savePageTool(textbookBlockBody),
  toolDef('save_relation', '保存知识图谱有向边，from 指向 to。先用 open_learning 打开两个端点（概念或题目）及补充来源的整份记录，传本轮打开的 id 或 sourceRef JSON。' +
    '普通推断返回待本人采纳的 proposed。只有本轮打开且与此边一致的既存核验证明才可传入 verification 并直接保存。', {
    kind: { ...text, description: '图谱边类型。例：prereq_of（先修到后继）、contrasts_with（易混对照）、targets_concept（题到考查概念）、variant_of（变式）。' },
    from: text, to: text, scope: { ...text, maxLength: 1000 }, sources: { ...strings, maxItems: openLearningLimit - 2 },
    verification: text,
    variant: {
      type: 'object', required: ['familyId', 'preserved', 'changed', 'spoilsNext'], additionalProperties: false,
      properties: {
        familyId: text, preserved: strings, changed: strings,
        spoilsNext: { type: 'string', enum: ['unknown', 'none', 'former', 'latter'] },
      },
    },
  }, ['kind', 'from', 'to', 'scope']),
  // Retired six-in-one entry kept only for versioned agentVersion 1 replay. New turns use
  // narrowWorkspaceDefinitions (save_page / save_question / save_edge), never this name.
  toolDef('save_workspace', '兼容旧工作区条目。个人教材使用 save_page，有向图谱使用 save_relation。新建旧条目给 kind、title、body；修改给 id 和变动字段。' +
    '出题时 body 只写题面，解答放 answer，评分放 rubric。links 填来源 id，旧关系条目按起点、终点排列。', {
    kind: { type: 'string', enum: workspaceKinds }, title: text, body: text, tags: strings, links: strings,
    answer: text, rubric: text, id: { type: 'string', pattern: '^[0-9A-HJKMNP-TV-Z]{26}$', description: '仅更新时用已有 id；创建时省略。' }, rev: integer,
  }),
];
export const retrieveMemoryDefinition = toolDef('retrieve_memory',
  '查找目前获准使用的旧记忆。根据学习者的自然语言判断目标，含糊时先问清。query 可省略，或传可能出现在旧条目中的一小段原文字词。', { query: text });
export const memoryToolDefinitions = [retrieveMemoryDefinition];

type WriteReference = { id: string; rev: number; title: string };
type SavedObservation = { status: 'saved'; text: string; undo_token: string };
type SavedOrProposed = { status: 'saved'; undo_token: string } | { status: 'proposed'; proposalId: string };
export type WorkspaceWriteReceipt = WriteReference & {
  observation?: SavedObservation;
  memory?: { status: 'saved'; action: 'remember' | 'correct' | 'forget'; undo_token: string };
  page?: SavedOrProposed; question?: SavedOrProposed; relation?: SavedOrProposed;
};
type ChangedWrite = { status: 'changed' } | { status: 'withdrawn' };
export type QuestionWriteStatus = 'saved' | 'missing' | 'changed' | 'withdrawn' | 'reverted';
export function matchesQuestionReceipt(
  learner: string, id: string, rev: number, token: string, command: { input: unknown; receipt: unknown } | undefined,
) {
  if (!isRecord(command?.input) || command.input.actor !== 'companion' || !isRecord(command.input.input)) return false;
  const input = command.input.input;
  const receipt = command.receipt;
  if (!isRecord(receipt) || receipt.state !== 'done' || receipt.commandId !== token || !Array.isArray(receipt.wrote)) return false;
  const ref = receipt.wrote[0];
  return isRecord(ref) && ref.learner === learner && ref.id === id && ref.rev === rev &&
    input.id === id && input.expectedRev === (rev === 1 ? undefined : rev - 1);
}
export type WorkspaceWriteView = Omit<WorkspaceWriteReceipt, 'observation' | 'memory' | 'page' | 'question' | 'relation'> & {
  observation?: NonNullable<WorkspaceWriteReceipt['observation']> | ChangedWrite;
  memory?: NonNullable<WorkspaceWriteReceipt['memory']> | ChangedWrite;
  page?: NonNullable<WorkspaceWriteReceipt['page']> | ChangedWrite | { status: 'reverted' };
  question?: SavedOrProposed | { status: Exclude<QuestionWriteStatus, 'saved'> };
  relation?: NonNullable<WorkspaceWriteReceipt['relation']> | ChangedWrite;
};

export function workspaceWriteNeedsCurrentFact(write: WorkspaceWriteReceipt) {
  return Boolean(write.observation || write.memory || write.page?.status === 'saved' ||
    write.question?.status === 'saved' || write.relation?.status === 'saved',
  );
}

export function projectStaleWorkspaceWrite(write: WorkspaceWriteReceipt, withdrawn: boolean, pageUndone: boolean): WorkspaceWriteView {
  const state: ChangedWrite = { status: withdrawn ? 'withdrawn' : 'changed' };
  if (write.page?.status === 'saved') {
    return { ...write, page: { status: pageUndone ? (write.rev === 1 ? 'withdrawn' : 'reverted') : 'changed' } };
  }
  if (write.relation?.status === 'saved') return { ...write, relation: state };
  if (write.question?.status === 'saved') return { ...write, question: state };
  if (write.memory) return { ...write, memory: state };
  if (write.observation) return { ...write, observation: state };
  return write;
}

const V2_NODE_GUIDE =
  '节点数组（NativeKit 与 micro_canvas 均由教研表达按需自由组合，支持顶层 sectionLayout:"stack"|"tabs"|"split"、presets 与 {{stateKey}} 插值）：' +
  'plot / compare / graph(禁手写x/y) / annotatedText / timeline / checklist / pivot_actions / text / ' +
  'micro_canvas(html|svg|markup + 可选 style/script，内置 .mk-* 排版组件样式、data-tex KaTeX MathML、' +
  'MangekyoCanvas.{el,svg,tabs,stepper,toggleGroup,math} 与 MangekyoBridge；严禁外链/fetch/storage/eval)。';

export function presentationTool(schema: object, bindings: string) {
  const line = { type: 'array', minItems: 1, maxItems: 128, items: text }, obj = { type: 'object' }, objs = { type: 'array', items: obj };
  const v2Schema = {
    type: 'object',
    description: 'GenUI 3.5 InteractiveArtifactV2（version: 2，兼容 version: 1）。支持 sectionLayout("stack"|"tabs"|"split")' +
      '、presets、skippable:true 的 predictGate 与 micro_canvas；禁含 assessment_contract。',
    oneOf: [{
      type: 'object', required: ['version', 'id', 'title', 'sections'],
      properties: {
        version: { const: 2 }, id: text, revision: text, title: text, fallback: text, simpleSummary: text,
        sectionLayout: { type: 'string', enum: ['stack', 'tabs', 'split'] },
        visualMode: { type: 'string', enum: ['auto', 'rich', 'simple'] }, detents: { type: 'array', items: { type: 'number' } },
        presets: objs, predictGate: { ...obj, description: '可选猜想条，须带 skippable: true。' }, calcBindings: objs, capture: obj,
        sections: {
          type: 'array', minItems: 1,
          items: { type: 'object', required: ['id', 'title', 'nodes'], properties: {
            id: text, title: text, summary: text, badge: text, layout: { type: 'string', enum: ['stack', 'columns'] },
            nodes: { type: 'array', minItems: 1, items: obj, description: V2_NODE_GUIDE },
          },
        },
        },
      },
    }, schema,
    ],
  };
  return toolDef('mount_artifact',
    '本轮常驻工具（直接调用，勿经 find_tools）。用 GenUI 2.0 view 挂载交互图解/对照/演变轴/精读批注/micro_canvas；' +
    '所有字段放 view 内，仅含公开图景与题面（排除答案、评分依据与 assessment_contract），正规练习留给独立题目步骤。需冻结预测传 predictionPrompt；正式断句传 sentenceBreaks（仅 v1）。' + bindings, {
      view: v2Schema, predictionPrompt: { ...text, maxLength: 160 },
      sentenceBreaks: {
        anyOf: [
          { type: 'array', minItems: 2, maxItems: 2, items: line },
          {
            type: 'object', required: ['alternatives'], additionalProperties: false,
            properties: { alternatives: { type: 'array', minItems: 1, items: line }, maxBreaks: integer },
          },
        ],
      },
      calcBindings: {
        type: 'array', minItems: 1, maxItems: 32, items: obj,
        description: '精密计算先用 Python 验算，再在 view 中引用本轮 @calc_ 句柄自动绑定。',
      },
    }, ['view'],
  );
}

export function workspaceToolResult(
  output: string, summary: string, publish: Parameters<typeof teachingToolResult>[2], image?: StudyImage,
) {
  return teachingToolResult(output, { summary, ...(image ? { image } : {}) }, publish);
}

export const workspaceWriteResult = (
  state: string, command: string, written: { id: string; rev: number } | undefined, observation: boolean,
) =>
  !written ? { state, command }
    : observation ? { ok: true, status: 'saved', kind: 'inferred', ref: { id: written.id, rev: written.rev }, undo_token: command }
      : { state, id: written.id, rev: written.rev };

export const workspaceStoredReceipt = (
  { id, rev }: { id: string; rev: number }, entry: Record<string, unknown>, command: string, observation: boolean,
): WorkspaceWriteReceipt => ({
  id, rev, title: String(entry.title),
  ...(observation ? { observation: { status: 'saved', text: String(entry.body), undo_token: command } } : {}),
});

export function radarArguments(args: Record<string, unknown>, isFactId: (value: unknown) => boolean) {
  const { scope, horizon_hours: hours } = args;
  if (hours !== undefined && (typeof hours !== 'number' || !Number.isSafeInteger(hours) || hours < 1 || hours > 168)) return;
  if (scope !== undefined) {
    if (!isRecord(scope)) return;
    const { subject_id, kc_ids, ...other } = scope;
    if (Object.keys(other).length || (subject_id !== undefined && !isFactId(subject_id)) ||
        (kc_ids !== undefined && (!Array.isArray(kc_ids) || kc_ids.length > 8 || !kc_ids.every(isFactId)))) return;
    if (subject_id !== undefined || (Array.isArray(kc_ids) && kc_ids.length)) return { scoped: true };
  }
  const now = Date.now();
  const horizon = hours === undefined
    ? undefined
    : { from: new Date(now).toISOString(), through: new Date(now + hours * 3_600_000).toISOString() };
  return { scoped: false, horizon };
}

export function observationToolInput(args: Record<string, unknown>, isReference: (value: string) => boolean) {
  const { title, text: body, evidence_refs: refs } = args;
  if (typeof title !== 'string' || !title.trim() || typeof body !== 'string' || !body.trim())
    return learningToolError('invalid_args', 'text', '请填写标题和作为推断的观察正文。');
  if (!Array.isArray(refs) || !refs.length || refs.length > openLearningLimit ||
      !refs.every(ref => typeof ref === 'string' && ref.length <= 4096 && isReference(ref))) {
    return learningToolError('invalid_args', 'evidence_refs', '请提供 1–8 个原答引用。');
  }
  return { title, text: body, refs: refs as string[] };
}

export function validateWorkspaceToolArgs(name: string, args: Record<string, unknown>) {
  const def = workspaceDefinitions.find(t => t.function.name === name);
  if (!def) return learningToolError('tool_unavailable', undefined, '请从本轮提供的工作区工具中选择。');
  const properties = def.function.parameters.properties;
  const fields = name === 'open_learning' ? { ...properties, id: text, ref: text } : properties;
  const unknown = unexpectedToolField(args, fields);
  if (!unknown) return undefined;
  return {
    ...learningToolError('invalid_args', unknown.slice(0, 60), '发现工具定义之外的字段。', {
      tool: name, args: Object.fromEntries(Object.entries(args).filter(([key]) => Object.hasOwn(fields, key))), why: '仅传工具支持的字段。',
    }),
    valid_fields: Object.keys(fields),
  };
}

export type WorkspaceTools = {
  narrowSaves?: true;
  presentationTool?: (typeof workspaceDefinitions)[number];
  writes: () => readonly WorkspaceWriteReceipt[];
  execute: (name: string, args: Record<string, unknown>, step: number, receiveImage?: ReceiveStudyImage) => Promise<string>;
};

/** A learner decision or undo can still be managed after its originating reply is hidden. */
export function revokedReplyWriteReceipts(writes: readonly WorkspaceWriteReceipt[]) {
  return writes.flatMap<WorkspaceWriteReceipt>(write => {
    if (write.memory) return [{ id: write.id, rev: write.rev, title: '记忆回执', memory: write.memory }];
    if (!write.relation) return [];
    return [{ id: write.id, rev: write.rev, title: '知识关系回执', relation: write.relation }];
  });
}
