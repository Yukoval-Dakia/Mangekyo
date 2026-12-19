import {
  mergeTextbookBasis, parseAssetBlocks, parseQuestionBlockBody, parseTextbookBasis, questionAsset, type Block, type QuestionAsset,
} from '../../views/asset-contract.ts';
import { choice, compact, fields, opt, pageId, record, revision, text } from '../../views/parse.ts';

export const questionFields = [
  'title', 'prompt', 'response_schema', 'assessment_contract', 'interaction', 'mkx', 'sources', 'shared_materials',
] as const;
const purposes = ['storage', 'teaching'] as const;
export const questionPurpose = (value: unknown) => opt(value, v => choice(v, purposes, '题目用途'));

export function parseQuestionDraft(value: Record<string, unknown>) {
  const id = pageId(value.id);
  const purpose = questionPurpose(value.purpose);
  if (value.expectedRev === undefined) {
    fields(value, 'id', 'asset', 'purpose');
    const asset = questionAsset(value.asset);
    if (asset.intakeConfirmed) throw new Error('题卡核对记录只能由拍卷确认生成。');
    return { id, asset, ...compact({ purpose }) };
  }
  fields(value, 'id', 'expectedRev', 'patch', 'basis');
  const patch = record(value.patch);
  fields(patch, ...questionFields);
  const basis = parseTextbookBasis(value.basis ?? []);
  if (!Object.keys(patch).length && !basis.length) throw new Error('题目修改需要局部差异。');
  return { id, expectedRev: revision(value.expectedRev), patch, basis };
}

export function patchAsset(
  asset: QuestionAsset, { patch, basis }: Extract<ReturnType<typeof parseQuestionDraft>, { expectedRev: number }>,
) {
  const { prompt, sources, shared_materials, interaction, mkx, ...contract } = patch;
  const original = asset.blocks.find(block => block.id === asset.promptBlockId)!;
  let blocks = [...asset.blocks];
  if (prompt !== undefined) {
    const edit = record(prompt);
    fields(edit, 'block_id', 'anchor', 'replacement');
    if (edit.block_id !== original.id || original.body.kind !== 'text') throw new Error('题干块与固定题版不符。');
    const anchor = text(edit.anchor, '题干锚点');
    const start = original.body.text.indexOf(anchor);
    if (start < 0 || start !== original.body.text.lastIndexOf(anchor)) throw new Error('题干锚点须恰好匹配一次。');
    const replacement = text(edit.replacement, '题干替换文字', true);
    const revised: Block = {
      ...original,
      body: { kind: 'text', text: original.body.text.slice(0, start) + replacement + original.body.text.slice(start + anchor.length) },
    };
    blocks = blocks.map(block => (block === original ? revised : block));
  }
  const replacements = [
    [sources, 'reference'], [shared_materials, 'sharedMaterial'], [interaction, 'interaction'], [mkx, 'mkx'],
  ] as const;
  for (const [input, kind] of replacements) {
    if (input === undefined) continue;
    const edits = parseAssetBlocks(input, parseQuestionBlockBody);
    if (edits.some(block => block.body.kind !== kind || block.parentId !== null)) throw new Error('替换块类型不匹配。');
    blocks = [...blocks.filter(block => block.body.kind !== kind), ...edits];
  }
  const { intakeConfirmed, manualClarificationVerified, intakeStructure, ...unreviewed } = asset;
  return questionAsset({ ...unreviewed, ...contract, blocks, basis: mergeTextbookBasis(asset.basis, basis) });
}
