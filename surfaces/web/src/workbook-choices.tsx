import { foldTexEscapes } from './math-blocks.ts';
import MathText from './math-text.tsx';

export type ObjectiveChoice = { readonly label: string; readonly text: string };
export type QuestionChoice = { readonly multiple: boolean; readonly options: readonly ObjectiveChoice[] };

export function validQuestionChoice(choice?: QuestionChoice | null): QuestionChoice | null {
  return choice && choice.options.length >= 2 ? choice : null;
}

export function stripChoiceOptionsSuffix(prompt: string, choice?: QuestionChoice | null): string {
  const valid = validQuestionChoice(choice);
  const optionLines = valid ? valid.options.map(o => `\n${o.label}. ${o.text}`).join('') : '';
  return optionLines && prompt.endsWith(optionLines) ? prompt.slice(0, -optionLines.length) : prompt;
}

type ChoiceListProps = {
  readonly options: readonly ObjectiveChoice[];
  readonly multiple: boolean;
  readonly name?: string | undefined;
  readonly selectedLabels?: readonly string[] | undefined;
  readonly disabled?: boolean | undefined;
  readonly onSelect?: ((label: string) => void) | undefined;
  readonly readOnlyPrint?: boolean | undefined;
};

export function ObjectiveChoiceList({
  options, multiple, name, selectedLabels, disabled, onSelect, readOnlyPrint = false,
}: ChoiceListProps) {
  const mode = multiple ? 'multiple' : 'single';
  return (
    <div
      className={readOnlyPrint ? 'print-choices' : 'wbv2-choices'}
      role={readOnlyPrint ? 'list' : multiple ? 'group' : 'radiogroup'}
      aria-label={multiple ? '多选题选项' : '单选题选项'}
      data-choice-mode={mode}
    >
      {options.map(option => {
        const key = <span className={readOnlyPrint ? 'print-choice-key' : 'wbv2-choice-key'}>{option.label}</span>;
        const text = (
          <span className={readOnlyPrint ? 'print-choice-text' : 'wbv2-choice-text'}>
            <MathText text={foldTexEscapes(option.text)} />
          </span>
        );
        if (readOnlyPrint) {
          return (
            <div key={option.label} className="print-choice" role="listitem" data-choice-label={option.label}>
              <span className={`print-choice-mark print-choice-mark--${mode}`} aria-hidden="true" />
              {key}
              {text}
            </div>
          );
        }
        const selected = selectedLabels?.includes(option.label) ?? false;
        return (
          <label key={option.label} className="wbv2-choice" data-selected={selected || undefined}>
            <input type={multiple ? 'checkbox' : 'radio'} name={name} checked={selected} disabled={disabled}
              onChange={() => onSelect?.(option.label)} />
            {key}
            {text}
          </label>
        );
      })}
    </div>
  );
}
