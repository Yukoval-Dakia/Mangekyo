import { factId, isFactNotFound, isFactReadDenied, stableId, type ReadContext, type Revision } from '@mangekyo/kernel';
import { normalizeWord } from '../facts/vocabulary/fields.ts';

/**
 * 学习者在真实做题或阅读中主动标出的一处词句。每处出现各存一条事实，同词多题不覆盖旧来源。
 * 来源正文与作答在读取时按授权打开，标记文本本身随原件的永久删除一并擦除。
 */
export const studyMarkType = 'learner.studyMark';
export const markStudyText = 'learner.markStudyText';
export const markStudyTextL1 = 'learner.markStudyTextL1';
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

/** 英语按词头归并；中文去掉标点与空白后归并。 */
export function studyKey(language: 'en' | 'zh', text: string) {
  return language === 'en' ? normalizeWord(text) : text.replace(/[\s\p{P}\p{S}]/gu, '');
}

export const studyMarkId = (mark: StudyMark) => factId(stableId('study-mark', mark.kind === 'material' ? mark.materialId : mark.paperId,
  mark.kind === 'material' ? String(mark.materialRev) : `${mark.paperRev}:${mark.questionId}:${mark.attemptId ?? 'unsubmitted'}`,
  mark.region, String(mark.start), String(mark.end)));

// 按稳定 ID 读取当前记录。只有旧记录已墓碑化时才查找替代记录，其他拒绝原样传播。
export async function readCurrentStudyMark(read: Pick<ReadContext, 'fact'>, originalId: ReturnType<typeof factId>) {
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
