import { parseTextbookBasis, questionAsset } from '../../views/asset-contract.ts';
import { choice, compact, fields, opt, pageId, record, revision } from '../../views/parse.ts';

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
