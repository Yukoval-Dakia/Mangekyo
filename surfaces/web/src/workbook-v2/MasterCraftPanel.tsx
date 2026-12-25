import { useState } from 'react';
import MathText from '../math-text.tsx';
import { Button, Chip } from '../ui';
import type { MasterFirst30sWire } from './types.ts';

export type { MasterFirst30sWire };
export type MasterCraftPanelProps = {
  readonly prompt?: string;
  readonly cleanSolution?: string | null;
  readonly masterFirst30s?: MasterFirst30sWire | null;
  readonly heading?: string;
};

export function MasterCraftPanel({ prompt, cleanSolution, masterFirst30s, ...props }: MasterCraftPanelProps) {
  const explanation = cleanSolution?.trim();
  const card = masterFirst30s ?? (prompt?.trim() && explanation ? { source: 'explanation' as const, prompt, explanation } : null);
  return <CraftViews key={JSON.stringify([prompt, explanation, card])} {...props}
    cleanSolution={explanation ?? null} masterFirst30s={card} />;
}

function CraftViews({ cleanSolution, masterFirst30s, heading = '解析视角' }: MasterCraftPanelProps) {
  const [view, setView] = useState<'clean' | 'first30s'>('clean');
  const comparison = masterFirst30s && 'source' in masterFirst30s;
  const solution = cleanSolution?.trim() || (comparison && masterFirst30s.explanation);
  const hasClean = Boolean(solution);
  if (!hasClean && !masterFirst30s) return null;

  return (
    <section className="wbv2-master-craft" aria-label={heading}>
      <div className="wbv2-code-head">
        <span className="wbv2-feedback-label">{heading}</span>
        {masterFirst30s && hasClean && (
          <div role="tablist" aria-label="切换解析视角" className="wbv2-code-meta">
            <Button variant={view === 'clean' ? 'tonal' : 'text'} size="sm" role="tab" aria-selected={view === 'clean'} onClick={() => setView('clean')}>
              洁净解法
            </Button>
            <Button variant={view === 'first30s' ? 'tonal' : 'text'} size="sm" role="tab" aria-selected={view === 'first30s'} onClick={() => setView('first30s')}>
              {comparison ? '对照题目与解析' : '看高手前 30 秒'}
            </Button>
          </div>
        )}
      </div>
      {view === 'clean' && solution ? (
        <div className="wbv2-feedback-value"><MathText text={solution} /></div>
      ) : comparison ? (
        <div className="wbv2-master-craft-first30s">
          <Chip tone="sage">题目原文</Chip>
          <MathText text={masterFirst30s.prompt} />
          <Chip tone="neutral">本题解析</Chip>
          <MathText text={masterFirst30s.explanation} />
          <p>通用审题提示：找出解析第一步用到的条件，再回到题干逐一核对。</p>
        </div>
      ) : masterFirst30s && (
        <div className="wbv2-master-craft-first30s">
          <div>
            <Chip tone="sage">题眼</Chip>
            <p>{masterFirst30s.problemEye}</p>
          </div>
          <div>
            <Chip tone="neutral">候选起手路</Chip>
            <ol>{masterFirst30s.candidateOpenings.map((opening, idx) => <li key={idx}>{opening}</li>)}</ol>
          </div>
          <div>
            <Chip tone="amber">最诱人死胡同与撤退信号</Chip>
            <p><strong>常见弯路：</strong>{masterFirst30s.temptingDeadEnd.trap}</p>
            <p><strong>撤退信号：</strong>{masterFirst30s.temptingDeadEnd.retreatSignal}</p>
          </div>
        </div>
      )}
    </section>
  );
}
