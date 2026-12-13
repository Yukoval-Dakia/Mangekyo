import { isSpoilerMarkup, type JsonObject } from '@mangekyo/kernel';
import {
  forbiddenMkxAssessmentText, mkxSummary, stripInline, validateMkxAssessmentBindings, validateMkxSource,
} from '@mangekyo/presentation-runtime/mkx';
import { assessmentSlots, criterionInputs, type AnswerSlot } from './assessment.ts';
import type { QuestionAsset, TextbookBlockBody } from './asset-contract.ts';
import { compact, fields, isPlainObject, opt, record, text } from './parse.ts';
import { publicAnswerControls } from './question-controls.ts';
import { projectTopologyDiagram, questionTopologyInputs } from './question-topology.ts';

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
  if (value.kind !== 'mkx' || !result.ok || !result.doc.children.some(node => node.kind === 'element') ||
      isSpoilerMarkup(source) || isSpoilerMarkup(stripInline(source, true))) {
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

type QuestionMkxContext = {
  readonly prompt?: string;
  readonly interactions?: readonly JsonObject[];
};

function interactionCovered(
  context: QuestionMkxContext | undefined, slots: readonly AnswerSlot[],
  assessmentContract: QuestionAsset['assessment_contract'],
) {
  const interactions = context?.interactions;
  if (!interactions?.length || interactions.length > 1) return [];
  const [view] = interactions;
  if (!view) return [];
  if (view.kind === 'diagram_overlay') {
    const projected = projectTopologyDiagram(view, questionTopologyInputs(assessmentContract, slots));
    return projected ? [{ slotId: projected.slotId, path: projected.path }] : [];
  }
  const fallback = context?.prompt ?? (typeof view.fallback === 'string' ? view.fallback : '');
  const projected = publicAnswerControls(view, fallback, slots, true);
  if (!projected || !Array.isArray(projected.controls)) return [];
  const byId = new Map(slots.map(slot => [slot.slotId, slot]));
  const covered: { slotId: string; path: string }[] = [];
  for (const control of projected.controls) {
    if (!isPlainObject(control) || typeof control.id !== 'string') continue;
    const slot = byId.get(control.id);
    if (!slot) continue;
    if (control.kind === 'capture') covered.push(...slot.fields.map(field => ({ slotId: slot.slotId, path: field.path })));
    else covered.push({ slotId: slot.slotId, path: '' });
  }
  return covered;
}

export function checkQuestionMkx(
  bodies: readonly MkxBody[], contract: Pick<QuestionAsset, 'response_schema' | 'assessment_contract'>,
  releaseSlots?: readonly AnswerSlot[], context?: QuestionMkxContext,
) {
  if (!bodies.length) return;
  const slots = contract.response_schema === undefined ? [] : assessmentSlots(contract.response_schema);
  const docs = bodies.map(body => parseMkxBlock(body, 'assessment', slots).doc);
  const criteria = (contract.assessment_contract ?? []).map(row => ({
    inputs: criterionInputs(row.inputs), evaluator: row.evaluator, parameters: row.parameters,
  }));
  const covered = interactionCovered(context, slots, contract.assessment_contract);
  const result = validateMkxAssessmentBindings(docs, slots, criteria, covered);
  const releaseCovered = releaseSlots ? interactionCovered(context, releaseSlots, contract.assessment_contract) : undefined;
  if (!result.ok || (releaseSlots && !validateMkxAssessmentBindings(docs, releaseSlots, criteria, releaseCovered).ok)) {
    throw new Error('题面交互与作答字段或评估标准不匹配。');
  }
}
