import { useContext, useState } from 'react';
import type { ExampleContrast, WorkedExample } from '@mangekyo/presentation-runtime/worked-example';
import MathTextView from '../math-text';
import { foldTexEscapes, normalizeMathDelimiters } from '../math-blocks';
import { TextbookZoomContext } from './ElasticTextbookWidgets';
import './textbook.css';
import './worked-example.css';

function MathText({ text }: { text: string }) {
  const titles = useContext(TextbookZoomContext)?.conceptTitles;
  return <MathTextView textbook text={text} recordTitles={titles} />;
}

function ContrastLines({ contrast }: { contrast: ExampleContrast }) {
  const [selected, select] = useState<number>();
  const { lines, slipIndex, intuition, check } = contrast;
  const relation = selected === slipIndex ? '从这一行开始走偏了。' :
    selected !== undefined && selected < slipIndex ? `再往下看，转折在第 ${slipIndex + 1} 行。` : `往前看，转折在第 ${slipIndex + 1} 行。`;
  return (
    <div className="tb-contrast">
      <p>哪一行开始走偏了？点一下，看看那一步。</p>
      {lines.map((line, index) => (
        <button type="button" key={index} aria-pressed={selected === index} onClick={() => select(index)}>
          <span>{index + 1}</span>
          <span><MathTextView text={normalizeMathDelimiters(foldTexEscapes(line), true)} mathOnly /></span>
        </button>
      ))}
      <div role="status" aria-atomic="true">
        {selected !== undefined && <>
          <div><MathText text={`${relation}这里沿用了一个直觉——${intuition}`} /></div>
          <div><MathText text={check} /></div>
        </>}
      </div>
    </div>
  );
}

export function WorkedExampleView({ example, contrast }: {
  example: WorkedExample; contrast?: ExampleContrast | undefined;
}) {
  const [revealed, setRevealed] = useState(0);
  const [comparing, setComparing] = useState<ExampleContrast>();
  const steps = example.steps ?? [];
  const available = steps.length > 0 && contrast;
  const compare = !!available && comparing === available;
  return (
    <section className="tb-callout tb-callout--example" aria-label={example.title}>
      <div className="tb-callout-head">
        <span className="tb-callout-kicker">分步例题</span>
        {example.title !== '分步例题' && <strong className="tb-callout-title"><MathText text={example.title} /></strong>}
        {available && (
          <div className="tb-example-switch" role="group" aria-label="例题视角">
            <button type="button" aria-pressed={!compare} onClick={() => setComparing(undefined)}>洁净解法</button>
            <button type="button" aria-pressed={compare} onClick={() => setComparing(available)}>常见滑坡对照</button>
          </div>
        )}
      </div>
      {example.body && <div className="tb-callout-body"><MathText text={example.body} /></div>}
      {compare && available ? <ContrastLines contrast={available} /> : steps.length > 0 && (
        <div className="tb-steps">
          {steps.slice(0, revealed).map((step, idx) => (
            <div key={idx} className="tb-step-card">
              <span className="tb-step-num">{idx + 1}</span>
              <div className="tb-callout-body">
                {step.title && <strong><MathText text={step.title} /></strong>}
                <MathText text={step.content} />
              </div>
            </div>
          ))}
          <div className="tb-step-controls">
            <button type="button" className={`m3-btn m3-btn--${revealed < steps.length ? 'tonal' : 'text'} m3-btn--sm`}
              onClick={() => setRevealed(c => (c < steps.length ? c + 1 : 0))}>
              {revealed === 0 ? `看第 1 步（共 ${steps.length} 步）`
                : revealed < steps.length ? `继续看第 ${revealed + 1} 步` : '收起解题步骤'}
            </button>
            {revealed > 0 && revealed < steps.length && (
              <button type="button" className="m3-btn m3-btn--text m3-btn--sm" onClick={() => setRevealed(steps.length)}>全部展开</button>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
