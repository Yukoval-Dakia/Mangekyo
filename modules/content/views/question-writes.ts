import { arithmeticPractice, arithmeticQuestion } from './arithmetic-practice.ts';
import { parseTextbookBasis, questionAsset } from './asset-contract.ts';
import { choice, fields, opt, pageId, record, revision } from './parse.ts';
import { parseSaveQuestion } from './question-authoring.ts';

export const saveQuestionCommand = 'content.saveQuestion';
export const correctQuestionCommand = 'content.correctQuestion';
export const undoQuestionCommand = 'content.undoQuestionWrite';
export const proposeQuestionMetaCommand = 'content.proposeQuestionMeta';

const patchFields = ['title', 'prompt', 'response_schema', 'assessment_contract', 'interaction', 'sources', 'shared_materials'] as const;
const writePurposes = ['storage', 'teaching'] as const;

export function parseQuestionWrite(input: unknown) {
  const value = record(input);
  const id = pageId(value.id);
  const purpose = opt(value.purpose, v => choice(v, writePurposes, '题目用途'));
  if (value.arithmeticPractice !== undefined) {
    fields(value, 'id', 'arithmeticPractice', 'purpose');
    const practice = arithmeticPractice(value.arithmeticPractice);
    return { id, asset: arithmeticQuestion(practice).asset, teaching: purpose !== 'storage', arithmeticPractice: practice };
  }
  if (value.expectedRev === undefined) {
    fields(value, 'id', 'asset', 'purpose');
    return { id, asset: questionAsset(value.asset), teaching: purpose === 'teaching' };
  }
  fields(value, 'id', 'expectedRev', 'patch', 'basis');
  const patch = record(value.patch);
  fields(patch, ...patchFields);
  if (!Object.keys(patch).length) throw new Error('题目修改需要局部差异。');
  return { id, expectedRev: revision(value.expectedRev), patch, basis: parseTextbookBasis(value.basis ?? []) };
}

export function parseQuestionUndo(input: unknown) {
  const value = record(input);
  fields(value, 'id', 'expectedRev', 'priorRev');
  return { id: pageId(value.id), expectedRev: revision(value.expectedRev), priorRev: value.priorRev === null ? null : revision(value.priorRev) };
}

export function parseQuestionMetaProposal(input: unknown) {
  const value = record(input);
  fields(value, 'id', 'expectedRev', 'expectedMetaRev', 'append_metadata', 'basis');
  const id = pageId(value.id);
  const expectedRev = revision(value.expectedRev);
  const parsed = parseSaveQuestion({ ref: id, expected_rev: expectedRev, append_metadata: value.append_metadata });
  if (!parsed.append_metadata) throw new Error('题目元信息提议为空。');
  return {
    id, expectedRev, expectedMetaRev: opt(value.expectedMetaRev, revision),
    append_metadata: parsed.append_metadata, basis: parseTextbookBasis(value.basis),
  };
}
