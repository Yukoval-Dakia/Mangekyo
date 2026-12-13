import { isSpoilerMarkup } from '@mangekyo/kernel';
import {
  forbiddenMkxAssessmentText, mkxSummary, validateMkxAssessmentBindings, validateMkxSource,
} from '@mangekyo/presentation-runtime/mkx';
import { assessmentSlots, criterionInputs, type AnswerSlot } from './assessment.ts';
import type { QuestionAsset, TextbookBlockBody } from './asset-contract.ts';
import { compact, fields, opt, record, text } from './parse.ts';

type MkxBody = Extract<TextbookBlockBody, { kind: 'mkx' }>;

function diagramLabel(input: unknown, limit: number) {
  const label = mkxSummary(text(input, '图解说明'));
  if (!label || label.length > limit || isSpoilerMarkup(label) || /@calc_|assessment[_-]?contract/i.test(label)) {
    throw new Error('图解标题和摘要须为简短、不含答案的纯文本。');
  }
  return label;
}

export function parseMkxBlock(input: unknown, mode: 'presentation' | 'assessment', declaredSlots?: readonly AnswerSlot[]) {
  const value = record(input);
  fields(value, 'kind', 'source', 'fallback', 'title');
  const source = text(value.source, '图解源码');
  const result = validateMkxSource(source, { mode, ...compact({ declaredSlots }) });
  if (value.kind !== 'mkx' || !result.ok || !result.doc.children.some(node => node.kind === 'element') || isSpoilerMarkup(source)) {
    throw new Error('图解须为 16 KiB 以内的有效 mkx 演示，不能包含答案或评分契约。');
  }
  const fallback = diagramLabel(value.fallback, 1000);
  const title = opt(value.title, v => diagramLabel(v, 180));
  if (mode === 'assessment' && (forbiddenMkxAssessmentText(fallback) || forbiddenMkxAssessmentText(title ?? ''))) {
    throw new Error('图解标题和摘要不能包含答案或外链。');
  }
  const body: MkxBody = { kind: 'mkx', source, fallback, ...compact({ title }) };
  return { body, doc: result.doc };
}

export function checkQuestionMkx(
  bodies: readonly MkxBody[], contract: Pick<QuestionAsset, 'response_schema' | 'assessment_contract'>,
  releaseSlots?: readonly AnswerSlot[],
) {
  if (!bodies.length) return;
  const slots = contract.response_schema === undefined ? [] : assessmentSlots(contract.response_schema);
  const docs = bodies.map(body => parseMkxBlock(body, 'assessment', slots).doc);
  const criteria = (contract.assessment_contract ?? []).map(row => ({ inputs: criterionInputs(row.inputs) }));
  const result = validateMkxAssessmentBindings(docs, slots, criteria);
  if (!result.ok || (releaseSlots && !validateMkxAssessmentBindings(docs, releaseSlots, criteria).ok)) {
    throw new Error('题面交互与作答字段或评估标准不匹配。');
  }
}
