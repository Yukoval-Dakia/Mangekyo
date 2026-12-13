import { teachingSkillSections } from './skill-content.ts';

const skillText = teachingSkillSections('study-kit');

export type StudyKit = { title: string; lesson: string; questions: { prompt: string; answer: string; rubric?: string }[] };

export const prepareLesson = skillText('selection');
export const prepareAgentLesson = skillText('agent');

const bounded = (value: unknown, limit: number): value is string =>
  typeof value === 'string' && Boolean(value.trim()) && value.length <= limit && value.isWellFormed() && !value.includes('\0');

export function studyKit(value: unknown): StudyKit | undefined {
  if (!value || typeof value !== 'object' || !('title' in value) || !bounded(value.title, 180) ||
      !('lesson' in value) || !bounded(value.lesson, 4000) || !('questions' in value) ||
      !Array.isArray(value.questions) || value.questions.length < 2 || value.questions.length > 4) return;
  const questions: StudyKit['questions'] = [];
  for (const item of value.questions) {
    const rubric = typeof item?.rubric === 'string' ? item.rubric.trim() : item?.rubric;
    if (!item || !bounded(item.prompt, 500) || !bounded(item.answer, 600) ||
        (rubric != null && rubric !== '' && !bounded(rubric, 2000)) ||
        questions.some(q => q.prompt === item.prompt.trim())) return;
    questions.push({ prompt: item.prompt.trim(), answer: item.answer.trim(), ...(rubric ? { rubric } : {}) });
  }
  return { title: value.title.trim(), lesson: value.lesson.trim(), questions };
}
