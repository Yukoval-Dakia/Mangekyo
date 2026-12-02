import { lazy, Suspense } from 'react';

const MathText = lazy(() => import('../math-text'));
const MATH_PATTERN = /\$|\\\(|\\\[/;

export function hasFormulaMarkup(text: string): boolean {
  return MATH_PATTERN.test(text);
}

export function FormulaText({ text, className }: { readonly text: string; readonly className?: string }) {
  if (!hasFormulaMarkup(text)) return className ? <span className={className}>{text}</span> : <>{text}</>;
  return (
    <span className={className ? `recite-math ${className}` : 'recite-math'}>
      <Suspense fallback={<span>{text}</span>}>
        <MathText text={text} />
      </Suspense>
    </span>
  );
}
