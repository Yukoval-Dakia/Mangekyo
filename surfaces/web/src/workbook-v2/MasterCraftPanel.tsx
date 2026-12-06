import { useCallback, useState } from 'react';
import { formatLearnerError } from '../api.ts';
import MathText from '../math-text.tsx';
import { Button, Chip } from '../ui';
import { recordHintExposure, type LateralChannelWire } from './api.ts';
import type { MasterFirst30sWire } from './types.ts';

export type { MasterFirst30sWire };
export type MasterCraftPanelProps = {
  readonly cleanSolution?: string | null;
  readonly masterFirst30s?: MasterFirst30sWire | null;
  readonly heading?: string;
};
export type LateralChannelOption = {
  readonly channel: LateralChannelWire;
  readonly label: string;
  readonly buildPrompt: (title?: string) => string;
};
export type LateralIntuitionBarProps = {
  readonly paperId: string;
  readonly paperRev: number;
  readonly itemId: string;
  readonly questionTitle?: string;
  readonly channels?: readonly LateralChannelOption[];
  readonly disabled?: boolean;
  readonly onRequestLateral?: (payload: { readonly channel: LateralChannelWire; readonly label: string; readonly prompt: string }) => void;
};

export const UNIVERSAL_LATERAL_CHANNELS: readonly LateralChannelOption[] = [
  {
    channel: 'extreme_case', label: '反例与边界',
    buildPrompt: title => `【换个视角看·反例与边界】我在${title ? `「${title}」` : '这道题'}卡住了。请帮我把关键前提推到边界、缩小成极简情形，或举一个反例/对照，只帮我看清核心规律与方向，绝不要写出本题步骤或答案。`,
  },
  {
    channel: 'geometric_picture', label: '拆解结构',
    buildPrompt: title => `【换个视角看·拆解结构】我在${title ? `「${title}」` : '这道题'}卡住了。请按本题所属领域最自然的方式帮我拆清核心概念、条件关系或内在结构（适合可视化时可配一张直观图示），只帮我看清切入点，绝不要剧透本题步骤或答案。`,
  },
  {
    channel: 'life_analogy', label: '生活类比',
    buildPrompt: title => `【换个视角看·生活类比】我在${title ? `「${title}」` : '这道题'}卡住了。请用一个贴近日常经验的干净类比帮我翻译背后的道理，绝不要泄露本题步骤或答案。`,
  },
];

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

export function LateralIntuitionBar({
  paperId, paperRev, itemId, questionTitle, channels = UNIVERSAL_LATERAL_CHANNELS, disabled = false, onRequestLateral,
}: LateralIntuitionBarProps) {
  const [busyChannel, setBusyChannel] = useState<LateralChannelWire | null>(null);
  const [openedChannels, setOpenedChannels] = useState<ReadonlySet<LateralChannelWire>>(() => new Set());
  const [error, setError] = useState<string | null>(null);

  const handleChoose = useCallback(async (entry: LateralChannelOption) => {
    if (disabled || busyChannel) return;
    setBusyChannel(entry.channel);
    setError(null);
    try {
      await recordHintExposure(paperId, { paperRev, itemId, level: 'lateral_intuition', channel: entry.channel });
      setOpenedChannels(prev => new Set([...prev, entry.channel]));
      onRequestLateral?.({ channel: entry.channel, label: entry.label, prompt: entry.buildPrompt(questionTitle) });
    } catch (err) {
      setError(formatLearnerError(err, '横向视角记录失败，请稍后重试。'));
    } finally {
      setBusyChannel(null);
    }
  }, [busyChannel, disabled, itemId, onRequestLateral, paperId, paperRev, questionTitle]);

  return (
    <div className="wbv2-lateral-bar" role="group" aria-label="换个视角看（零剧透横向直觉频道）">
      <div className="wbv2-code-meta">
        <span className="wbv2-scaffold-label">换个视角看（不剧透步骤）：</span>
        {channels.map(entry => (
          <Button
            key={entry.channel} variant={openedChannels.has(entry.channel) ? 'tonal' : 'outlined'} size="sm"
            disabled={disabled || busyChannel !== null} loading={busyChannel === entry.channel}
            onClick={() => void handleChoose(entry)}
          >
            {entry.label}
          </Button>
        ))}
      </div>
      {error && <p className="wbv2-error" role="alert">{error}</p>}
    </div>
  );
}
