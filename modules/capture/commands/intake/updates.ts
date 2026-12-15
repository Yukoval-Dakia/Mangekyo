import { factId, FactNotFoundError, type CommandContext, type FactId, type FactSnapshot,
  type FactWrite, type Revision } from '@mangekyo/kernel';
import materialFact from '@mangekyo/module-content/facts/material';
import { buildDrafts, intakeExtraction, text } from '../../facts/intake/extraction.ts';
import { captureObject as object, captureRecord, captureRev, compact } from '../../views/parse.ts';
import {
  intakeDocument, intakeFactType, intakeTextLimit, isSealedIntake, materialTextLimit, materialType,
  pendingVisionExtraction, retainedWithoutExtraction,
  type IntakeDocument, type IntakeExtraction, type IntakePageExtraction, type IntakeRequestedExtraction,
} from '../../views/intake-document.ts';

const intakeFailureText = '这份原件已保存，但未能自动识别文字。请打开材料详情下载原件，或在这里手动补充文字。';
const intakePendingText = '原件已保存，正在由 MinerU 云识别。';
const intakeVisionPendingText = '原件已保存，正在由视觉模型识别公式与手写内容。';

function materialPreview(body: string): string {
  if (body.length <= materialTextLimit) return body;
  for (let prefixLength = materialTextLimit; prefixLength >= 0; prefixLength -= 1) {
    const suffix = `\n\n…（全文共 ${body.length} 字；材料卡片只显示前 ${prefixLength} 字，打开材料详情可查看完整文字和原件。）`;
    if (prefixLength + suffix.length > materialTextLimit) continue;
    const prefix = body.slice(0, prefixLength);
    if (prefix.isWellFormed()) return prefix + suffix;
  }
  return body.slice(0, materialTextLimit).toWellFormed();
}

function intakePreview(extraction: IntakeExtraction): string {
  if (extraction.status === 'pending') return extraction.method === 'vision_llm' ? intakeVisionPendingText : intakePendingText;
  if (extraction.status === 'failed') {
    return extraction.error === retainedWithoutExtraction.error ? retainedWithoutExtraction.error! : intakeFailureText;
  }
  const learnerAnswers: string[] = [];
  for (const question of extraction.drafts?.questions ?? []) {
    const label = `${question.pageNumber === undefined ? '' : `第 ${question.pageNumber} 页 · `}第 ${question.questionNumber} 题`;
    if (question.studentAnswer.learnerCorrected) learnerAnswers.push(`- ${label}：${question.studentAnswer.text ?? '未作答'}`);
    for (const part of question.parts ?? []) {
      if (part.studentAnswer?.learnerCorrected) learnerAnswers.push(`- ${label} ${part.label}：${part.studentAnswer.text ?? '未作答'}`);
    }
  }
  const heading = extraction.status === 'corrected' ? '本人更正的正文' : '机器识别原文';
  const display = learnerAnswers.length === 0
    ? extraction.text
    : `${['## 本人更正的原答', ...learnerAnswers].join('\n\n')}\n\n## ${heading}\n\n${extraction.text}`.slice(0, intakeTextLimit).toWellFormed();
  return materialPreview(display);
}

function materialCard<T>(document: IntakeDocument, savedAt: T) {
  return compact({ title: document.title, text: intakePreview(document.extraction), savedAt });
}

export function captureIntakeInput(input: unknown) {
  const value = object(input);
  const materialId = factId(text(value.materialId, '材料标识', 26));
  const intakeId = factId(text(value.intakeId, '交入记录标识', 26));
  const document = intakeDocument({ ...value, materialId });
  if (document.purposePreset && document.purposePreset !== 'learning' && document.requestedExtraction) {
    throw new Error('所选用途不允许后台识别。');
  }
  const material = materialFact.schema.parse(materialCard(document, value.savedAt));
  return { materialId, intakeId, data: { material, document } };
}

export function queueVisionPages(
  { drafts, paperProcess }: IntakeExtraction, pageExtractions: readonly IntakePageExtraction[], mode: 'append' | 'retry',
) {
  const readyPages = new Set(pageExtractions.filter(item => item.status === 'ready').map(item => item.page));
  const kept = drafts?.questions
    .map(question => mode === 'append' ? { ...question, pageNumber: question.pageNumber ?? 1 } : question)
    .filter(question => question.pageNumber !== undefined && readyPages.has(question.pageNumber))
    .map((question, index) => ({ ...question, index: index + 1 }));
  return pendingVisionExtraction('queued', compact({
    pageExtractions,
    preservedDrafts: drafts && kept?.length ? buildDrafts(drafts.paperTitle, drafts.subject, kept) : undefined,
    preservedProcess: mode === 'append' ? paperProcess : paperProcess?.filter(page => readyPages.has(page.page)),
  }));
}

export async function readEditableIntake(
  ctx: CommandContext,
  input: { readonly intakeId: FactId; readonly materialId: FactId; readonly expectedRev: number; readonly expectedMaterialRev?: number },
  conflict: (msg: string) => Error, revMessage: string,
) {
  const document = await ctx.read.fact(input.intakeId, { mode: 'following' });
  if (document.type !== intakeFactType) throw new FactNotFoundError(input.intakeId);
  if (document.ref.rev !== input.expectedRev) throw conflict(revMessage);
  const archived = intakeDocument(document.value);
  if (archived.materialId !== input.materialId) throw conflict('材料标识与交入记录不匹配。');
  const material = await ctx.read.fact(archived.materialId, { mode: 'following' });
  if (material.type !== materialType) throw new FactNotFoundError(archived.materialId);
  if (input.expectedMaterialRev !== undefined && material.ref.rev !== input.expectedMaterialRev) throw conflict('材料版本已经变更，请刷新后再试。');
  return { document, material, archived };
}

export function intakeUpdateWrites(
  material: FactSnapshot, intakeId: FactId, intakeRev: Revision, nextDocument: IntakeDocument,
): readonly FactWrite[] {
  const saved = materialFact.schema.parse(material.value);
  return [
    { kind: 'correct', id: material.ref.id, expectedRev: material.ref.rev, data: materialCard(nextDocument, saved.savedAt) },
    { kind: 'correct', id: intakeId, expectedRev: intakeRev, data: nextDocument },
  ];
}

export function parseIntakeCompletionInput(input: unknown, label: string, valid: (extraction: IntakeExtraction) => boolean) {
  const missing = `${label}缺少有效的交入版本。`;
  const row = captureRecord(input, missing);
  if (typeof row.intakeId !== 'string' || !('extraction' in row)) throw new Error(missing);
  const expectedRev = captureRev(row.expectedRev, missing);
  const expectedMaterialRev = captureRev(row.expectedMaterialRev, missing);
  const extraction = intakeExtraction(row.extraction);
  if (!valid(extraction)) throw new Error(`${label}没有可保存的结果。`);
  return { intakeId: factId(row.intakeId), expectedRev, expectedMaterialRev, extraction };
}

export async function writeIntakeCompletion(
  ctx: CommandContext, input: ReturnType<typeof parseIntakeCompletionInput>, requested: IntakeRequestedExtraction,
): Promise<readonly FactWrite[]> {
  const document = await ctx.read.fact(input.intakeId, { mode: 'following' });
  if (document.type !== intakeFactType || document.ref.rev !== input.expectedRev) return [];
  const archived = intakeDocument(document.value);
  if (archived.requestedExtraction !== requested || archived.extraction.status !== 'pending') return [];
  if (requested === 'mineru') {
    const sealed = isSealedIntake(archived.title);
    const remote = input.extraction.method === 'mineru';
    if (!sealed && !remote) return [];
    if (sealed && remote && input.extraction.status !== 'failed') return [];
  }
  const material = await ctx.read.fact(archived.materialId, { mode: 'following' });
  if (material.type !== materialType || material.ref.rev !== input.expectedMaterialRev) return [];
  if (requested === 'vision_llm') {
    // 确认只对本轮选中的页有效。后续重试或加页沿用确认要求，不沿用接收方。
    const { visionConsent, ...documentWithoutConsent } = archived;
    const extraction = visionConsent || archived.extraction.requiresVisionConsent
      ? { ...input.extraction, requiresVisionConsent: true as const } : input.extraction;
    return intakeUpdateWrites(material, input.intakeId, document.ref.rev, { ...documentWithoutConsent, extraction });
  }
  return intakeUpdateWrites(material, input.intakeId, document.ref.rev, { ...archived, extraction: input.extraction });
}
