import { createSaveEdgeDefinition } from './graph-tools.ts';
import { teachingToolResult } from './tool-result.ts';
import { isRecord } from '@mangekyo/kernel';
import type { Artifact } from '@mangekyo/contracts/presentation';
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
export const submissionFields = {
  question: '出题者写的原题、题干、原始材料或给出的条件',
  answer: '学习者填写的原答、回答、计算过程或草稿',
} as const;
type PracticeField = keyof typeof submissionFields;
type Contrast = 'latest' | 'previous' | 'same' | 'opposite';
type PracticeTarget =
  | { sample: string; number?: never; samples?: never; field?: PracticeField | 'both' }
  | { samples: readonly string[]; number?: never; sample?: never; field: PracticeField | 'both' }
  | { number: number; sample?: string; samples?: never; field: PracticeField }
  | { contrast: Contrast; number?: never; sample?: never; samples?: never; field: PracticeField | 'both' };
export type PracticeSelection = 'catalog' | (PracticeTarget & {
  requested?: string; start?: number; query?: string; contrast?: Contrast; minDays?: number;
});
export type OpenLearningArgs = {
  refs: string[]; part: Part; lens: 'raw' | 'diagnose' | 'trajectory'; selection?: PracticeSelection;
  wholeSubmission?: true; cursor?: string;
};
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

function practiceSelection(raw: unknown): PracticeSelection | undefined {
  if (raw === 'catalog') return raw;
  // Some providers choose the string arm of the union for a JSON object.
  // Decode once, then apply precisely the same closed field and size checks.
  if (typeof raw === 'string') {
    if (raw.length > 2048 || !raw.trimStart().startsWith('{')) return;
    try { raw = JSON.parse(raw); } catch { return; }
  }
  if (isRecord(raw) && Object.hasOwn(raw, 'contrast')) {
    if (Object.keys(raw).some(k => !['contrast', 'minDays', 'field'].includes(k))) return;
    const { contrast, minDays, field } = raw;
    if (contrast !== 'latest' && contrast !== 'previous' && contrast !== 'same' && contrast !== 'opposite') return;
    if (field !== 'answer' && field !== 'question' && field !== 'both') return;
    if (minDays === undefined) return { contrast, field };
    if (contrast === 'latest' || typeof minDays !== 'number' || !Number.isSafeInteger(minDays) || minDays < 1 || minDays > 3650) return;
    return { contrast, minDays, field };
  }
  const supported = ['sample', 'samples', 'number', 'requested', 'field', 'start', 'query'];
  if (!isRecord(raw) || Object.keys(raw).some(key => !supported.includes(key))) return;
  const { sample, samples, number, requested, field, start, query } = raw;
  if (samples !== undefined) {
    if (!Array.isArray(samples) || samples.length < 2 || samples.length > 3 || new Set(samples).size !== samples.length ||
        !samples.every(id => typeof id === 'string' && /^[a-f0-9]{16}$/u.test(id)) ||
        (field !== 'answer' && field !== 'question' && field !== 'both') || Object.keys(raw).length !== 2) return;
    return { samples, field };
  }
  if (requested !== undefined && (typeof requested !== 'string' || !requested.trim() ||
    !requested.isWellFormed() || requested.length > 128)) return;
  let target: PracticeTarget;
  if (number !== undefined) {
    if (!Number.isSafeInteger(number) || typeof number !== 'number' || number < 1) return;
    if (sample !== undefined && (typeof sample !== 'string' || !/^q[a-f0-9]{16}$/u.test(sample))) return;
    if (field !== 'answer' && field !== 'question') return;
    target = { number, field, ...(sample !== undefined && { sample }) };
  } else {
    if (typeof sample !== 'string' || !/^q?[a-f0-9]{16}$/u.test(sample)) return;
    if (field === undefined && start === undefined && query === undefined && requested === undefined)
      return sample.startsWith('q') ? { sample } : { sample, field: 'answer' };
    if (!sample.startsWith('q') && field === 'both' && Object.keys(raw).length === 2) return { sample, field };
    if (field !== 'answer' && field !== 'question') return;
    target = { sample, field };
  }
  const address = { ...target, ...(requested && { requested }) };
  if (start === undefined && query === undefined) return address;
  if (query === undefined && typeof start === 'number' && Number.isSafeInteger(start) && start >= 0)
    return { ...address, start };
  if (start === undefined && typeof query === 'string' && query.trim() && query.isWellFormed() && query.length <= 200)
    return { ...address, query };
  return undefined;
}

export function parseOpenLearningArgs(args: Record<string, unknown>, learnerRequest?: string) {
  const refs = learningRefs(args);
  if (!Array.isArray(refs) || !refs.length || !refs.every(ref => typeof ref === 'string' && ref.trim() && ref.length <= 4096)) {
    return learningToolError('invalid_args', 'refs', `refs 须为 1–${openLearningLimit} 个可打开的引用。`, openLearningSearchNext);
  }
  if (refs.length > openLearningLimit) {
    return learningToolError('budget_or_limit', 'refs', '一次最多打开 8 个引用。', {
      tool: 'open_learning', args: { ...args, refs: refs.slice(0, openLearningLimit) }, why: '缩小范围后重试。',
    });
  }
  const rawCursor = args.cursor;
  if (rawCursor !== undefined && (typeof rawCursor !== 'string' || !rawCursor.trim() || rawCursor.length > 512)) {
    return learningToolError('invalid_args', 'cursor', '请使用上次结果中的有效 cursor。');
  }
  const cursor = typeof rawCursor === 'string' ? rawCursor.trim() : undefined;
  const selection = practiceSelection(args.part);
  const submission = selection && selection !== 'catalog' && (selection.number !== undefined || selection.sample?.startsWith('q'));
  const lens = args.lens === undefined ? selection && !submission ? 'trajectory' : 'raw' : args.lens;
  if (lens !== 'raw' && lens !== 'diagnose' && lens !== 'trajectory') {
    return learningToolError('invalid_args', 'lens', '请选 raw、diagnose 或 trajectory。', { tool: 'open_learning', args: { refs } });
  }
  if ((lens === 'trajectory' || (lens === 'raw' && selection) || cursor !== undefined) && refs.length !== 1) {
    return learningToolError('invalid_args', 'refs', '每次指定一个概念或已交作答。', {
      tool: 'open_learning', args: { refs: refs.slice(0, 1), lens },
    });
  }
  if (args.part === 'submission') {
    if (refs.length !== 1 || lens !== 'raw' || args.crop !== undefined || cursor !== undefined)
      return learningToolError('invalid_args', 'part', 'submission 只能用于一份已核对的 raw 交卷。');
    return { refs: [refs[0].trim()], part: { kind: 'whole' }, lens, wholeSubmission: true } satisfies OpenLearningArgs;
  }
  if (lens === 'raw' && submission && !selection.field)
    return learningToolError('invalid_args', 'part.field', '请先确定来源。要题目本身选 question，要学习者交上的内容选 answer。');
  if (lens === 'raw' && submission && learnerRequest &&
    (!selection.requested || !learnerRequest.includes(selection.requested)))
    return learningToolError('invalid_args', 'part.requested',
      '尚未读取。把本轮指定作者或栏目的一小段原话逐字填入 requested。再据此选原题 question 或本人作答 answer。');
  if (lens === 'raw' && selection && (submission || selection === 'catalog') && args.crop === undefined) {
    if (cursor !== undefined && selection !== 'catalog') {
      return learningToolError('invalid_args', 'cursor', 'raw 模式仅支持 catalog 目录续读。');
    }
    return {
      refs: [refs[0].trim()], part: { kind: 'whole' }, lens, selection, ...(cursor ? { cursor } : {}),
    } satisfies OpenLearningArgs;
  }
  if (lens === 'trajectory') {
    // A concept hit identifies a record set, not the contents to send.
    // Even mixed sampling of past answers requires a positive choice.
    if (args.crop === undefined && (args.part === undefined || args.part === 'mixed')) return {
      refs: [refs[0].trim()], part: { kind: 'whole' }, lens,
      ...(args.part === undefined && { selection: 'catalog' as const }),
      ...(cursor ? { cursor } : {}),
    } satisfies OpenLearningArgs;
    if (submission) return learningToolError('invalid_args', 'lens', '按题号或单卷目录读一栏时，请用 raw。');
    if (isRecord(args.part) && args.part.number !== undefined)
      return learningToolError('invalid_args', 'part.number', '历史目录用 sample 定位，无需卷内题号。跨次只传 samples 和 field。');
    if (!selection || args.crop !== undefined) return learningToolError('invalid_args', 'part',
      '先省略 part，或用 catalog 找到样本。传回 part 对象定位原题或原答，不能同时裁图。');
    return {
      refs: [refs[0].trim()], part: { kind: 'whole' }, lens, selection, ...(cursor ? { cursor } : {}),
    } satisfies OpenLearningArgs;
  }
  if (cursor !== undefined) {
    return learningToolError('invalid_args', 'cursor', 'cursor 仅用于 trajectory 轨迹续读或 raw 目录续读。');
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
  if (args.part === undefined || args.part === 'whole' || args.part === 'assessment') {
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
function savePageTool(bodySchema: object, legacy = false) {
  const operation = (op: string, extra: object = {}) => ({
    type: 'object', required: ['op', 'target', ...Object.keys(extra)], additionalProperties: false,
    properties: { op: { enum: [op] }, target: { ...text, minLength: 1 }, ...extra },
  });
  const position = { type: ['string', 'null'], minLength: 1 };
  const placement = { parent_id: position, before_id: position };
  const content = { anyOf: [text, bodySchema] };
  return toolDef('save_page',
    '新建教材须有本轮已打开的依据，传 title 与 blocks，至少两个非列表内容块。' +
    '每页至多 32 块、12000 码点，满 20 版后请拆分。' +
    '修改先用 open_learning 打开教材页或指定块，再传 ref（页 id、sourceRef JSON 或 current_page）、expected_rev 与 patch。' +
    'target 是块 id；insert_after 另传新 block_id；replace_anchor 传恰好出现一次的原文 anchor 与替换 content。' +
    (legacy ? '' : 'move_block 的 target 为原块，insert_block 为新块并传 content。两者都传 parent_id（根级为 null）与 before_id（同级块前，末尾为 null）。') +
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
      items: legacy ? {
        type: 'object', required: ['op', 'target'], additionalProperties: false,
        properties: {
          op: { type: 'string', enum: ['replace_block', 'insert_after', 'replace_anchor', 'delete_block'] },
          target: text, block_id: text, anchor: text, content,
        },
      } : {
        oneOf: [
          operation('replace_block', { content }), operation('insert_after', { block_id: text, content }),
          operation('replace_anchor', { anchor: text, content: text }), operation('delete_block'),
          operation('move_block', placement), operation('insert_block', { ...placement, content }),
        ],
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
const legacySaveRelationDefinition = toolDef(
  'save_relation',
  '保存知识图谱有向边，from 指向 to。先用 open_learning 打开两个端点（概念或题目）及补充来源的整份记录，传本轮打开的 id 或 sourceRef JSON。' +
    '普通推断返回待本人采纳的 proposed。只有本轮打开且与此边一致的既存核验证明才可传入 verification 并直接保存。',
  {
    kind: {
      ...text,
      description:
        '图谱边类型。例：prereq_of（先修到后继）、contrasts_with（易混对照）、targets_concept（题到考查概念）、variant_of（变式）。',
    },
    from: text,
    to: text,
    scope: { ...text, maxLength: 1000 },
    sources: { ...strings, maxItems: openLearningLimit - 2 },
    verification: text,
    variant: {
      type: 'object',
      required: ['familyId', 'preserved', 'changed', 'spoilsNext'],
      additionalProperties: false,
      properties: {
        familyId: text,
        preserved: strings,
        changed: strings,
        spoilsNext: { type: 'string', enum: ['unknown', 'none', 'former', 'latter'] },
      },
    },
  },
  ['kind', 'from', 'to', 'scope'],
);
export const workspaceDefinitions: ReturnType<typeof toolDef<string>>[] = [
  toolDef('read_learner_radar', '读取当前获准的冻结保持预测和对账、目标、未完成任务、先修查询入口及可用卷面。缺证时保留未知。', {
    scope: { type: 'object', additionalProperties: false, properties: { subject_id: text, kc_ids: { ...strings, maxItems: 8 } } },
    horizon_hours: { type: 'integer', minimum: 1, maximum: 168, description: '只看观察窗口在未来指定小时内截止的保持记录。' },
  }),
  toolDef('open_learning', '打开 1–8 个已获准的学习对象。refs 可传 id、sourceRef JSON 字符串或这些引用的数组。' +
    '重读笔记直接传 refs:"page:用户本轮写出的精确标题" 或 "previous_page"（本会话上一轮唯一保存的页）。只用 raw 整页。' +
    '交卷分栏读取用交卷 id、lens:raw、part:{number,requested,field,query}。number 从1开始。' +
    '先在 requested 逐字摘录用户指定作者或栏目的短语，再据此选 field。' +
    '原题、材料条件选 question；本人交的内容选 answer。query 可按原句找，可换 start 或省略。题序未知先用 raw 和 part:"catalog"。' +
    '按知识点对比表现用 lens:trajectory 和单个概念或作答 id。省略 part 或用 catalog 只读时间目录。' +
    '独立作答用 part:{contrast,field}，latest 取最新一组，previous、same、opposite 另取最近的前一次、同判定、相反判定，' +
    'minDays 为两组之间至少相隔的整天数。field 指定 question、answer 或 both。明确需要混合抽样看帮助和订正才用 part:"mixed"。' +
    '跨次并读用同一 refs 和 trajectory，part:{samples:[两个或三个样本码],field}。单项用 {sample,field,query}。都不传 number。交卷默认只列目录。' +
    '核对日期和版本后确需整份题面与原答，单份 raw 加 part:"submission"。查批改或比较重答用 diagnose。' +
    'scope=submission_only 表示只可见题面与原答，' +
    '不得当成参考、批改或独立完成的证明。完整诊断另列评估和帮助曝光。' +
    'part 支持 question:<题号>、block:<教材块标识>、assessment，或从单个交入材料读 PNG/JPEG 原图的 image_crop。省略 crop 时先查原图尺寸。', {
    refs: { anyOf: [text, { type: 'array', minItems: 1, maxItems: openLearningLimit, items: text }] },
    part: { anyOf: [text, {
      type: 'object', additionalProperties: false, required: ['contrast', 'field'],
      properties: {
        contrast: { type: 'string', enum: ['latest', 'previous', 'same', 'opposite'] },
        minDays: { type: 'integer', minimum: 1, maximum: 3650 },
        field: { type: 'string', enum: ['question', 'answer', 'both'] },
      },
    }, {
      type: 'object', additionalProperties: false,
      anyOf: [{ required: ['sample'] }, { required: ['number', 'field'] }, { required: ['samples', 'field'] }],
      properties: { sample: text, number: { type: 'integer', minimum: 1 },
        samples: { type: 'array', minItems: 2, maxItems: 3, items: text },
        requested: { ...text, maxLength: 128, description: '用户原话里要看的栏目或作者。和要在该栏中找的 query 分开。' },
        field: { type: 'string', enum: ['question', 'answer', 'both'],
          description: 'answer 看本人填写的原答，已含时间线判定和出处。question 看原题。仅 trajectory 核对两栏时可用 both，无定位参数。' },
        start: { type: 'integer', minimum: 0 }, query: { ...text, maxLength: 200 } },
    }] },
    lens: { type: 'string', enum: ['raw', 'diagnose', 'trajectory'] },
    cursor: { type: 'string', minLength: 1, maxLength: 512 },
    crop: {
      type: 'object', additionalProperties: false, required: ['left', 'top', 'width', 'height'],
      description: '仅用于 image_crop。以原件编码像素左上角为 (0,0)，按右下开区间选区，坐标不应用 EXIF 旋转。',
      properties: {
        left: { type: 'integer', minimum: 0 }, top: { type: 'integer', minimum: 0 },
        width: { ...integer, maximum: imageCropEdgeLimit }, height: { ...integer, maximum: imageCropEdgeLimit },
      },
    },
  }, ['refs']),
  toolDef('search_workspace', '找学习记录、题或笔记。笔记用原题名和 page；不确定类型可省略 kind。' +
    '查知识点的作答，传 kind:concept 和知识点名，按 compare 选独立对照或时间目录。检索次序不能给交卷编号。' +
    '指定某日交卷用 submittedOn 精确限定 UTC 日，query 只传卷名。缺失就停，不引用别日记录。' +
    '学习者点名的笔记用 query 传精确标题和 kind:page，按 namedPages 的 open 参数打开后再引用。' +
    '用 conceptId 查有向知识边，用 sourceRef 重开版本。', {
    subject: { ...text, description: '传学科名或「全部」，按科列出授权原件和已批改错题，可配合 cursor 或 since 续读。' },
    query: text,
    kind: {
      enum: [
        'attempt', 'paper', 'material', 'note', 'goal', 'task', 'rule', 'classroom', 'correction',
        'rebuttal', 'self_evaluation', 'dog_ear', 'takeaway', 'memorize', 'posture', 'directive',
        ...workspaceKinds,
      ],
      type: 'string',
    },
    kinds: strings, tags: strings, since: text, related: text, cursor: text,
    pageSize: { type: 'integer', minimum: 1, maximum: 20 },
    submittedOn: { ...text, description: 'UTC 交卷日 YYYY-MM-DD，仅查 attempt。不可和 since 或 subject 混传。' },
    conceptId: text, hops: { type: 'integer', minimum: 0, maximum: 2 }, edgeKinds: strings,
    direction: { type: 'string', enum: ['inbound', 'outbound', 'both'] },
    exposureFilter: { type: 'string', enum: ['exposed', 'unexposed', 'unknown'] },
  }),
  toolDef('read_workspace', '按 id 读原文，learner 读学情概览。长文用 nextOffset 续读。', { id: text, offset: { type: 'integer', minimum: 0 } }, ['id']),
  toolDef('record_observation', '从本轮已打开的原答记录一条可撤回的推断。evidence_refs 使用读回的引用或记录 id。', {
    title: text, text, evidence_refs: { ...strings, minItems: 1, maxItems: openLearningLimit },
  }, ['title', 'text', 'evidence_refs']),
  savePageTool(textbookBlockBody),
  createSaveEdgeDefinition('save_relation'),
  // Retired six-in-one entry kept only for versioned agentVersion 1 replay. New turns use
  // narrowWorkspaceDefinitions (save_page / save_question / save_edge), never this name.
  toolDef('save_workspace', '兼容旧工作区条目。个人教材使用 save_page，有向图谱使用 save_relation。新建旧条目给 kind、title、body；修改给 id 和变动字段。' +
    '出题时 body 只写题面，解答放 answer，评分放 rubric。links 填来源 id，旧关系条目按起点、终点排列。', {
    kind: { type: 'string', enum: workspaceKinds }, title: text, body: text, tags: strings, links: strings,
    answer: text, rubric: text, id: { type: 'string', pattern: '^[0-9A-HJKMNP-TV-Z]{26}$', description: '仅更新时用已有 id；创建时省略。' }, rev: integer,
  }),
];
// The exact wire schema is part of the provider request digest for agentVersion 1 replay.
export const legacyWorkspaceDefinitions = workspaceDefinitions.map(def =>
  def.function.name === 'save_page'
    ? savePageTool(textbookBlockBody, true)
    : def.function.name === 'save_relation'
      ? legacySaveRelationDefinition
      : def,
);

export const retrieveMemoryDefinition = toolDef('retrieve_memory',
  '查找目前获准使用的旧记忆。根据学习者的自然语言判断目标，含糊时先问清。query 可省略，或传可能出现在旧条目中的一小段原文字词。', { query: text });
export const memoryToolDefinitions = [retrieveMemoryDefinition];

type WriteReference = { id: string; rev: number; title: string };
type SavedObservation = { status: 'saved'; text: string; undo_token: string };
type SavedOrProposed = { status: 'saved'; undo_token: string } | { status: 'proposed'; proposalId: string };
type ActivityReceipt = SavedOrProposed & { action: string; autonomy: 'green' | 'yellow' | 'red'; level: 1 | 2 | 3 };
type TakeawayReceipt = SavedOrProposed & {
  kind: 'own_words_takeaway' | 'vocab_mark' | 'mnemonic';
  autonomy: 'green' | 'yellow';
  level: 1 | 2;
};
type TargetedReceipt = {
  status: 'candidate';
  kind: 'micro_paper' | 'isomorphic_variant' | 'targeted_classroom';
  undo_token: string;
};
export type WorkspaceWriteReceipt = WriteReference & {
  observation?: SavedObservation;
  memory?: { status: 'saved'; action: 'remember' | 'correct' | 'forget'; undo_token: string };
  page?: SavedOrProposed; question?: SavedOrProposed; relation?: SavedOrProposed;
  activity?: ActivityReceipt;
  takeaway?: TakeawayReceipt;
  targeted?: TargetedReceipt;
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
export type WorkspaceWriteView = Omit<
  WorkspaceWriteReceipt,
  'observation' | 'memory' | 'page' | 'question' | 'relation' | 'activity' | 'takeaway' | 'targeted'
> & {
  observation?: NonNullable<WorkspaceWriteReceipt['observation']> | ChangedWrite;
  memory?: NonNullable<WorkspaceWriteReceipt['memory']> | ChangedWrite;
  page?: NonNullable<WorkspaceWriteReceipt['page']> | ChangedWrite | { status: 'reverted' };
  question?: SavedOrProposed | { status: Exclude<QuestionWriteStatus, 'saved'> };
  relation?: NonNullable<WorkspaceWriteReceipt['relation']> | ChangedWrite;
  activity?: NonNullable<WorkspaceWriteReceipt['activity']> | ChangedWrite;
  takeaway?: NonNullable<WorkspaceWriteReceipt['takeaway']> | ChangedWrite;
  targeted?: NonNullable<WorkspaceWriteReceipt['targeted']> | ChangedWrite;
};

export function workspaceWriteNeedsCurrentFact(write: WorkspaceWriteReceipt) {
  return Boolean(
    write.observation || write.memory || write.page?.status === 'saved' ||
    write.question?.status === 'saved' || write.relation?.status === 'saved' ||
    write.activity?.status === 'saved' || write.takeaway?.status === 'saved' ||
    write.targeted?.status === 'candidate',
  );
}

export function projectStaleWorkspaceWrite(write: WorkspaceWriteReceipt, withdrawn: boolean, pageUndone: boolean): WorkspaceWriteView {
  const state: ChangedWrite = { status: withdrawn ? 'withdrawn' : 'changed' };
  if (write.page?.status === 'saved') {
    return { ...write, page: { status: pageUndone ? (write.rev === 1 ? 'withdrawn' : 'reverted') : 'changed' } };
  }
  if (write.relation?.status === 'saved') return { ...write, relation: state };
  if (write.question?.status === 'saved') return { ...write, question: state };
  if (write.activity?.status === 'saved') return { ...write, activity: state };
  if (write.takeaway?.status === 'saved') return { ...write, takeaway: state };
  if (write.targeted?.status === 'candidate') return { ...write, targeted: state };
  if (write.memory) return { ...write, memory: state };
  if (write.observation) return { ...write, observation: state };
  return write;
}

function demonstration(title: string, fallback: string, nodes: Artifact['sections'][number]['nodes'], drawingId?: string) {
  const view: Artifact = {
    version: 1, id: 'demo', revision: 'r1', ...(drawingId && { drawingId }),
    title, fallback, sections: [{ id: 'part', title, layout: 'stack', nodes }],
  };
  return { view };
}

export const artifactExamples = {
  steps: demonstration('小实验', '先预测，再测量', [
    { id: 'flow', kind: 'steps', items: ['预测', '测量'] },
  ]),
  stroke: demonstration('水平线', '从左向右画一条水平线', [{
    id: 'board', kind: 'scene', label: '白板', description: '从左向右的一笔', width: 320, height: 240,
    objects: [{ kind: 'line', id: 'segment', stroke: 'ink', points: [{ x: 40, y: 120 }, { x: 280, y: 120 }] }],
  }], 'sketch'),
  curve: demonstration('雨量变化', '降雨量从一毫米上升到四毫米又回落到两毫米', [
    { kind: 'range', id: 'hours', label: '时刻', unit: '时', values: [10, 11, 12], initial: 0 },
    { kind: 'curve', id: 'rain', label: '降雨量', unit: '毫米', source: 'hours', values: [1, 4, 2] },
  ]),
  shadow: demonstration('跟读', '跟读 We saw the moon.', [
    { kind: 'shadow', id: 'sentence', label: 'We saw the moon.', lang: 'en-US' },
  ]),
};

export function presentationTool(schema: object, bindings: string) {
  const line = { type: 'array', minItems: 1, maxItems: 128, items: text }, obj = { type: 'object' }, objs = { type: 'array', items: obj };
  return toolDef('mount_artifact',
    '本轮常驻工具。只接受 version: 1 的受控作品。每个 section 也需要非空 title。单个笔画一次挂载完成，不拆成多段。' +
    '节点字段不确定可用 find_tools 精确查询本工具名。概念图解用正文 mkx；' +
    '所有字段放 view 内，仅含公开图景与题面（排除答案、评分依据与 assessment_contract），正规练习留给独立题目步骤。需冻结预测传 predictionPrompt；正式断句传 sentenceBreaks（仅 v1）。' + bindings, {
      view: schema, predictionPrompt: { ...text, maxLength: 160 },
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

// The learner keeps the original write receipt. Model tools (including
// their expandable archives) only need the resulting reference and state.
export function modelWriteReceipt(value: unknown): unknown {
  if (!isRecord(value) || typeof value.undo_token !== 'string') return value;
  const { undo_token, ...result } = value;
  return { ...result, undoable: Boolean(undo_token) };
}

export function modelWriteOutput(raw: string) {
  if (!raw.includes('"undo_token"')) return raw;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return raw; }
  const projected = modelWriteReceipt(value);
  return projected === value ? raw : JSON.stringify(projected);
}

export function workspaceToolResult(
  output: string, summary: string, publish: Parameters<typeof teachingToolResult>[2], image?: StudyImage,
) {
  return teachingToolResult(modelWriteOutput(output), { summary, ...(image ? { image } : {}) }, publish);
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
    if (write.relation) return [{ id: write.id, rev: write.rev, title: '知识关系回执', relation: write.relation }];
    if (write.activity) return [{ id: write.id, rev: write.rev, title: '活动安排回执', activity: write.activity }];
    if (write.takeaway) return [{ id: write.id, rev: write.rev, title: '口诀标词回执', takeaway: write.takeaway }];
    if (write.targeted) return [{ id: write.id, rev: write.rev, title: '靶向候选回执', targeted: write.targeted }];
    return [];
  });
}
