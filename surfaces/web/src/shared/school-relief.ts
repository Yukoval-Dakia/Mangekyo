import { defineWindowEvent } from '../ui/event-bus';

export const schoolPlanChanged = defineWindowEvent('mangekyo:school-plan-changed');

export function schoolReliefNote(chapters: readonly { readonly label: string }[]): string {
  if (!chapters.length) return '';
  const topics = chapters.map(chapter => `「${chapter.label}」`).join('、');
  return `参考你交来的材料，今天会少安排一些${topics}的重复练习。`;
}
