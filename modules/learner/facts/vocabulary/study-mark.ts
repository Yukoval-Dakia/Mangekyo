import { factId, type Revision } from '@mangekyo/kernel';
import { studyKey, type StudyMark, type StudySource } from '../../views/study-mark-values.ts';
import { record, text } from './fields.ts';

export const studyRefId = (value: unknown, label: string) => {
  if (typeof value !== 'string' || !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(value)) throw new Error(`${label}无效。`);
  return factId(value);
};
const rev = (value: unknown) => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new Error('来源版本无效。');
  return value as Revision;
};

function source(value: Record<string, unknown>): StudySource {
  if (value.kind === 'material') return { kind: 'material', materialId: String(studyRefId(value.materialId, '材料标识')), materialRev: rev(value.materialRev) };
  if (value.kind !== 'question') throw new Error('标词来源无效。');
  return {
    kind: 'question' as const, paperId: String(studyRefId(value.paperId, '试卷标识')), paperRev: rev(value.paperRev),
    questionId: text(value.questionId, '题位标识', 128),
    ...(value.attemptId === undefined ? {} : { attemptId: String(studyRefId(value.attemptId, '作答标识')) }),
  };
}

export function studyMark(input: unknown): StudyMark {
  const value = record(input, '标词记录');
  if (value.language !== 'en' && value.language !== 'zh') throw new Error('标词语言无效。');
  if (value.region !== 'passage' && value.region !== 'stem' && value.region !== 'option') throw new Error('标词区域无效。');
  const start = value.start, end = value.end;
  if (typeof start !== 'number' || typeof end !== 'number' || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
      start < 0 || end <= start || end - start > 400 || end > 4000) throw new Error('标词位置无效。');
  const head = text(value.head, '标词文本', 400);
  return { ...source(value), language: value.language, key: studyKey(value.language, head), head, region: value.region, start, end,
    ...(value.withdrawn === true ? { withdrawn: true as const } : {}) };
}
