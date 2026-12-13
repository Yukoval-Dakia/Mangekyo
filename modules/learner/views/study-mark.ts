import { factId, readable, type ReadContext, type Revision } from '@mangekyo/kernel';
import { materialText, textMaterialType } from './vocab-cue-values.ts';
import { studyKey, type StudyMark } from './study-mark-values.ts';

export type MarkedText = { readonly text: string; readonly title: string; readonly questionId?: string };
export class StudyMarkUnavailable extends Error {
  constructor(message: string, readonly reason: 'denied' | 'missing' | 'mismatch') { super(message); }
}

/** 标记时绑定的那份来源正文：材料取钉住版本，题目取那次作答里冻结的题面。 */
/** 材料走 teaching 读取器（改为仅保存立即不可读，D06）；题目/作答走 storage 读取器。 */
/** 题面授权由宿主注入（教学用途复验材料、来源题与题库依据），learner 不反向依赖 activity。 */
export type QuestionSource = (paperId: string, paperRev: Revision, questionId: string, attemptId: string | undefined) => Promise<{ title: string; text: string } | undefined>;
export type StudyReaders = { readonly material: Pick<ReadContext, 'fact'>; readonly question: Pick<ReadContext, 'fact'> & { readonly questionSource?: QuestionSource } };
export async function readStudySource(readers: StudyReaders, mark: StudyMark): Promise<MarkedText | undefined> {
  if (mark.kind === 'material') {
    // 材料必须同时对 teaching 开放：仅保存（save_only）时，即使调用方持 storage 读取器也不可读。
    const material = await readable(() => readers.material.fact(factId(mark.materialId), { mode: 'pinned', rev: mark.materialRev, requirePurpose: 'teaching' }));
    if (material?.type !== textMaterialType) return;
    return materialText(material.value);
  }
  // 题目来源的正文与授权都由宿主注入的教学读取器决定；读不到就不返回任何题面或卷名。
  return readers.question.questionSource?.(mark.paperId, mark.paperRev, mark.questionId, mark.attemptId);
}

export function studySlice(text: string, mark: Pick<StudyMark, 'language' | 'start' | 'end' | 'head'>) {
  const raw = text.slice(mark.start, mark.end);
  if (!raw || studyKey(mark.language, raw) !== studyKey(mark.language, mark.head)) return;
  return raw;
}

/** 英文取偏移处整词所在句；中文按标点取所在句段。 */
export function studySentence(text: string, start: number, end: number) {
  const han = /\p{Script=Han}/u.test(text.slice(start, end));
  const boundary = han ? /[。！？；;\n]/ : /[.!?。！？\n]/;
  let from = start;
  while (from > 0 && !boundary.test(text[from - 1] ?? '')) from--;
  let to = end;
  while (to < text.length && !boundary.test(text[to] ?? '')) to++;
  if (to < text.length && /[。！？.!?;；]/.test(text[to] ?? '')) to++;
  const raw = text.slice(from, to), lead = raw.length - raw.trimStart().length;
  return { sentence: raw.trim().slice(0, 400), wordIndex: start - from - lead };
}
