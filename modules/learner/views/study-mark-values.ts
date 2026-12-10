import { factId, isFactNotFound, isFactReadDenied, stableId, type ReadContext, type Revision } from '@mangekyo/kernel';
import { normalizeWord } from './vocab-cue-values.ts';

/**
 * 学习者在真实做题或阅读中主动标出的一处词句。每处出现各存一条事实，同词多题不覆盖旧来源。
 * 来源正文与作答在读取时按授权打开，标记文本本身随原件的永久删除一并擦除。
 */
export const studyMarkType = 'learner.studyMark';
export const markStudyText = 'learner.markStudyText';
export const withdrawStudyMark = 'learner.withdrawStudyMark';
export const studyMarkPurpose = 'teaching';

export type StudyRegion = 'passage' | 'stem' | 'option';
export type StudySource =
  | { readonly kind: 'material'; readonly materialId: string; readonly materialRev: Revision }
  | { readonly kind: 'question'; readonly paperId: string; readonly paperRev: Revision; readonly questionId: string; readonly attemptId?: string };

export type StudyMark = StudySource & {
  readonly language: 'en' | 'zh';
  readonly key: string;
  readonly head: string;
  readonly region: StudyRegion;
  readonly start: number;
  readonly end: number;
  /** 撤回是 correct 而非 retract（retract 会把 factId 永久墓碑化，导致同位置永远无法再标）。 */
  readonly withdrawn?: boolean;
};

const id = (value: unknown, label: string) => {
  if (typeof value !== 'string' || !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(value)) throw new Error(`${label}无效。`);
  return factId(value);
};
const rev = (value: unknown) => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new Error('来源版本无效。');
  return value as Revision;
};
const plain = (value: unknown, label: string, limit: number) => {
  if (typeof value !== 'string' || !value.trim() || value.length > limit || !value.isWellFormed() || value.includes('\0'))
    throw new Error(`${label}无效。`);
  return value.trim();
};

/** 英语按词头归并；中文去掉标点与空白后归并。 */
export function studyKey(language: 'en' | 'zh', text: string) {
  return language === 'en' ? normalizeWord(text) : text.replace(/[\s\p{P}\p{S}]/gu, '');
}

function source(value: Record<string, unknown>): StudySource {
  if (value.kind === 'material') return { kind: 'material', materialId: String(id(value.materialId, '材料标识')), materialRev: rev(value.materialRev) };
  if (value.kind !== 'question') throw new Error('标词来源无效。');
  return {
    kind: 'question' as const, paperId: String(id(value.paperId, '试卷标识')), paperRev: rev(value.paperRev),
    questionId: plain(value.questionId, '题位标识', 128),
    ...(value.attemptId === undefined ? {} : { attemptId: String(id(value.attemptId, '作答标识')) }),
  };
}

export function studyMark(input: unknown): StudyMark {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('标词记录无效。');
  const value = input as Record<string, unknown>;
  if (value.language !== 'en' && value.language !== 'zh') throw new Error('标词语言无效。');
  if (value.region !== 'passage' && value.region !== 'stem' && value.region !== 'option') throw new Error('标词区域无效。');
  const start = value.start, end = value.end;
  if (typeof start !== 'number' || typeof end !== 'number' || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
      start < 0 || end <= start || end - start > 400 || end > 4000) throw new Error('标词位置无效。');
  const head = plain(value.head, '标词文本', 400);
  return { ...source(value), language: value.language, key: studyKey(value.language, head), head, region: value.region, start, end,
    ...(value.withdrawn === true ? { withdrawn: true as const } : {}) };
}

export const studyMarkId = (mark: StudyMark) => factId(stableId('study-mark', mark.kind === 'material' ? mark.materialId : mark.paperId,
  mark.kind === 'material' ? String(mark.materialRev) : `${mark.paperRev}:${mark.questionId}:${mark.attemptId ?? 'unsubmitted'}`,
  mark.region, String(mark.start), String(mark.end)));

export async function openStudyMarkForWrite(read: Pick<ReadContext, 'fact'>, originalId: ReturnType<typeof factId>) {
  let id = originalId;
  const current = await read.fact(id, { mode: 'following' }).catch(error => {
    if (isFactNotFound(error)) return undefined;
    if (!isFactReadDenied(error) || error.reason !== 'retracted') throw error;
    id = factId(stableId('study-mark-after-retraction', originalId));
    return read.fact(id, { mode: 'following' }).catch(replacementError => {
      if (isFactNotFound(replacementError)) return undefined;
      throw replacementError;
    });
  });
  return { id, current };
}

/** 撤回只移除这一处出现；同词别处的标记与出处不受影响。 */
export function withdrawStudyMarkInput(input: unknown) {
  const value = input as { id?: unknown };
  return { id: id(value?.id, '标词记录') };
}
