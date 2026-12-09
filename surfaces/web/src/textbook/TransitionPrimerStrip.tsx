import { useState } from 'react';
import { Button } from '../ui';

export type TransitionPrimerView = {
  readonly conceptId: string; readonly title: string; readonly promptLine: string; readonly anchorLine: string;
  readonly threeLineEssence: readonly string[]; readonly skippable: true; readonly writesMastery: false;
};
type Stage = 'prompt' | 'anchor' | 'essence' | 'done';
const NEXT_STAGE: Readonly<Record<Exclude<Stage, 'done'>, readonly (readonly [label: string, next: Stage, tonal: boolean])[]>> = {
  prompt: [['先想了，看锚点', 'anchor', true], ['略过', 'done', false]],
  anchor: [['想起来了', 'done', true], ['忘了，补一眼', 'essence', false]],
  essence: [['好了，开始这一章', 'done', false]],
};

/** Zero-typing, skippable 60s recall cue; pure view state, zero mastery write. */
export function TransitionPrimerStrip({ primer }: { readonly primer: TransitionPrimerView }) {
  const [stage, setStage] = useState<Stage>('prompt');
  if (stage === 'done') return null;
  return (
    <section className="tb-callout tb-primer" aria-label="60 秒过渡引子">
      <p>{stage === 'prompt' ? primer.promptLine : primer.anchorLine}</p>
      {stage === 'essence' && <ul>{primer.threeLineEssence.map(line => <li key={line}>{line}</li>)}</ul>}
      <div className="tb-actions tb-primer-actions">
        {NEXT_STAGE[stage].map(([label, next, tonal]) => (
          <Button key={label} variant={tonal ? 'tonal' : 'text'} size="sm" onClick={() => setStage(next)}>{label}</Button>
        ))}
      </div>
    </section>
  );
}
