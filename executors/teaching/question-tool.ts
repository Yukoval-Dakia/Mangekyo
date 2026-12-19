import { artifactSchema, list, obj, word } from '@mangekyo/contracts/presentation';
import { posIntSchema, textSchema as text } from './tool-input.ts';

const source_ref = word(4096);
const solutions = list({
  ...obj({
    method: word(160), explanation: word(4000), source_ref, steps: list(word(1600), 16, 0),
    hints: list(word(1600), 3, 0), discriminator: word(4000),
  }),
  required: ['method', 'explanation'],
}, 8, 0);
const tags = list({
  ...obj({
    kind: { enum: ['target_skill', 'prerequisite', 'optional_method', 'discriminator'] },
    term: word(64), scope: word(240), source_ref, version: text,
    contrast: obj({ change: word(500), before: word(500), after: list(word(500), 2, 2) }),
  }),
  required: ['kind', 'term', 'scope', 'source_ref'],
}, 16, 0);
const hint_ladder = {
  ...obj({ l1: word(25), l2: word(1600), l3: word(4000), source_ref, worked_example: word(1600) }),
  required: ['l1', 'l2', 'l3', 'source_ref'],
};
const append_metadata = {
  ...obj({ solutions, tags, hint_ladder }), required: [],
  anyOf: [
    { required: ['solutions'], properties: { solutions: { minItems: 1 } } },
    { required: ['tags'], properties: { tags: { minItems: 1 } } },
    { required: ['hint_ladder'] },
  ],
};
const references = list(source_ref, 8, 0);
const rows = list({ type: 'object' }, 32);
const fields = {
  title: word(240), shared_materials: references, sources: references, response_schema: rows, assessment_contract: rows,
  mkx: {
    ...obj({ kind: { enum: ['mkx'] }, source: word(16384), fallback: word(1000), title: word(180) }),
    required: ['source', 'fallback'],
  },
  interaction: artifactSchema,
};
const prompt = obj({ block_id: word(128), anchor: word(2000), replacement: { ...text, maxLength: 4000 } });
const patchFields = { ...fields, prompt };
const patch = {
  ...obj(patchFields), required: [], anyOf: Object.keys(patchFields).map(field => ({ required: [field] })),
};

export const saveQuestionDefinition = {
  type: 'function' as const,
  function: {
    name: 'save_question' as const,
    description: '新建未核验、不可发放的题面草稿用 title 和 prompt。shared_materials 与 sources 引用本轮已打开的材料。' +
      '修订只传 ref、expected_rev 与 patch 或 append_metadata。patch.prompt 按唯一锚点替换。' +
      'mkx 和 interaction 二选一，作答位与评分契约须匹配。题解、标签另行待审，本人题面须先确认修改。',
    parameters: {
      type: 'object',
      oneOf: [
        { ...obj({ ...fields, prompt: word(8000), append_metadata }), required: ['title', 'prompt'] },
        {
          type: 'object', additionalProperties: false,
          properties: { ref: source_ref, expected_rev: posIntSchema, patch, append_metadata },
          required: ['ref', 'expected_rev'], anyOf: [{ required: ['patch'] }, { required: ['append_metadata'] }],
        },
      ],
    },
  },
};
