import { useState } from 'react';
import MathText from '../math-text.tsx';
import { Button, Chip } from '../ui';
import type { MasterFirst30sWire } from './types.ts';

export type { MasterFirst30sWire };
export type MasterCraftPanelProps = {
  readonly cleanSolution?: string | null;
  readonly masterFirst30s?: MasterFirst30sWire | null;
  readonly heading?: string;
};

export function MasterCraftPanel({ cleanSolution, masterFirst30s, heading = '解析视角' }: MasterCraftPanelProps) {
  const [view, setView] = useState<'clean' | 'first30s'>('clean');
  const hasClean = Boolean(cleanSolution?.trim());
  if (!hasClean && !masterFirst30s) return null;

  return (
    <section className="wbv2-master-craft" aria-label={heading}>
      <div className="wbv2-code-head">
        <span className="wbv2-feedback-label">{heading}</span>
        {masterFirst30s && (
          <div role="tablist" aria-label="切换洁净解法或高手前30秒" className="wbv2-code-meta">
            <Button variant={view === 'clean' ? 'tonal' : 'text'} size="sm" role="tab" aria-selected={view === 'clean'} onClick={() => setView('clean')}>
              洁净解法
            </Button>
            <Button variant={view === 'first30s' ? 'tonal' : 'text'} size="sm" role="tab" aria-selected={view === 'first30s'} onClick={() => setView('first30s')}>
              看高手前 30 秒
            </Button>
          </div>
        )}
      </div>
      {view === 'clean' ? (
        hasClean ? <div className="wbv2-feedback-value"><MathText text={cleanSolution!} /></div> : (
          <p className="wbv2-confirm-text">点击右上角「看高手前 30 秒」展开审题雷达。</p>
        )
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
