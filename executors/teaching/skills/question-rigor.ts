import { isRecord } from '@mangekyo/executor-agent-platform';
import { teachingSkillSections } from '../skill-content.ts';

const instructions = teachingSkillSections('question-author-skill');
export const rigorRules = instructions('rigor');
export const rigorSelfCheck = [rigorRules, instructions('self-check')].join('\n');

export type QuestionDiscipline = {
  readonly calculatorAllowed?: boolean;
  readonly boundaries?: readonly string[];
  readonly assessment?: readonly string[];
};

// The model identifies the required givens. Only verbatim evidence surviving sanitization counts.
export function passesRigorCheck(raw: unknown, prompt: string, calculatorAllowed?: boolean): boolean {
  if (!isRecord(raw)) return false;
  const { experiment, decimal, premises } = raw;
  if (experiment !== null && experiment !== 'exploration') {
    if (!isRecord(experiment) || experiment.kind !== 'verification' ||
        experiment.variables !== 1 || experiment.conclusions !== 1 || experiment.countercase !== false) return false;
  }
  const given = (quote: unknown) => typeof quote === 'string' && quote.trim() !== '' && prompt.includes(quote);
  if (!Array.isArray(premises) || !premises.every(given)) return false;
  if (decimal === null) return true;
  if (!isRecord(decimal) || typeof decimal.calculatorAllowed !== 'boolean' || !Array.isArray(decimal.constants)) return false;
  if (calculatorAllowed !== false && decimal.calculatorAllowed) return true;
  return decimal.constants.length > 0 && decimal.constants.every(given);
}
