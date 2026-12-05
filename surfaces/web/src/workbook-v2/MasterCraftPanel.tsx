import { useCallback, useState } from 'react';
import MathText from '../math-text.tsx';
import { Button, Chip } from '../ui';
import { recordHintExposure, type LateralChannelWire } from './api.ts';

export type MasterFirst30sWire = {
  readonly problemEye: string;
  readonly candidateOpenings: readonly string[];
  readonly temptingDeadEnd: {
    readonly trap: string;
    readonly retreatSignal: string;
  };
};

export type MasterCraftPanelProps = {
  /** Clean solution markdown / math text (always shown by default). */
  readonly cleanSolution?: string | null;
  /** Optional structured Master First-30s radar card (collapsed by default). */
  readonly masterFirst30s?: MasterFirst30sWire | null;
  /** Optional fallback heading label when rendering standalone. */
  readonly heading?: string;
};

export type LateralIntuitionBarProps = {
  readonly paperId: string;
  readonly paperRev: number;
  readonly itemId: string;
  readonly questionTitle?: string;
  readonly disabled?: boolean;
  /**
   * Invoked after recording independent `lateral_intuition` exposure so the host
   * can open Companion with a strictly zero-spoiler lateral-channel prompt.
   */
  readonly onRequestLateral?: (payload: {
    readonly channel: LateralChannelWire;
    readonly label: string;
    readonly prompt: string;
  }) => void;
};

const LATERAL_CHANNELS: readonly {
  readonly channel: LateralChannelWire;
  readonly label: string;
  readonly buildPrompt: (title?: string) => string;
}[] = [
  {
    channel: 'extreme_case',
    label: '极限特例',
    buildPrompt: title =>
      `【换个视角看·极限特例】我在${title ? `「${title}」` : '这道题'}卡住了。请帮我把某个量推到极限或边界特例，只帮我看清直觉方向，绝不要写出本题算式、步骤或答案。`,
  },
  {
    channel: 'geometric_picture',
    label: '几何画面',
    buildPrompt: title =>
      `【换个视角看·几何画面】我在${title ? `「${title}」` : '这道题'}卡住了。请用几何图像或直观画面（必要时画一张交互直觉图）帮我看见结构本身，绝不要剧透本题算式或答案。`,
  },
  {
    channel: 'life_analogy',
    label: '生活类比',
    buildPrompt: title =>
      `【换个视角看·生活类比】我在${title ? `「${title}」` : '这道题'}卡住了。请用贴近生活体感的一个干净类比帮我翻译背后的道理，绝不要泄露本题步骤或答案。`,
  },
];

/**
 * Solution-area 1-click toggle between `洁净解法` (default) and `看高手前 30 秒`
 * (`题眼 → 候选起手路 → 最诱人死胡同与撤退信号`).
 */
export function MasterCraftPanel({ cleanSolution, masterFirst30s, heading = '解析视角' }: MasterCraftPanelProps) {
  const [view, setView] = useState<'clean' | 'first30s'>('clean');
  const hasClean = Boolean(cleanSolution && cleanSolution.trim());
  const hasFirst30s = Boolean(masterFirst30s);

  if (!hasClean && !hasFirst30s) return null;

  return (
    <section
      className="wbv2-master-craft"
      aria-label={heading}
      style={{
        border: '1px solid var(--md-sys-color-outline-variant, rgba(128,128,128,0.22))',
        borderRadius: '12px',
        padding: '12px 14px',
        display: 'grid',
        gap: '10px',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' }}>
        <span style={{ fontSize: '0.84rem', fontWeight: 600, color: 'var(--md-sys-color-on-surface-variant, #555)' }}>
          {heading}
        </span>
        {hasFirst30s && (
          <div role="tablist" aria-label="切换洁净解法或高手前30秒" style={{ display: 'inline-flex', gap: '6px' }}>
            <Button
              variant={view === 'clean' ? 'tonal' : 'text'}
              size="sm"
              role="tab"
              aria-selected={view === 'clean'}
              onClick={() => setView('clean')}
            >
              洁净解法
            </Button>
            <Button
              variant={view === 'first30s' ? 'tonal' : 'text'}
              size="sm"
              role="tab"
              aria-selected={view === 'first30s'}
              onClick={() => setView('first30s')}
            >
              看高手前 30 秒
            </Button>
          </div>
        )}
      </div>

      {view === 'clean' ? (
        hasClean ? (
          <div className="wbv2-master-craft-clean" style={{ fontSize: '0.92rem', lineHeight: 1.65 }}>
            <MathText text={cleanSolution!} />
          </div>
        ) : (
          <p style={{ margin: 0, fontSize: '0.86rem', color: 'var(--md-sys-color-on-surface-variant, #666)' }}>
            点击右上角「看高手前 30 秒」展开审题雷达。
          </p>
        )
      ) : (
        masterFirst30s && (
          <div className="wbv2-master-craft-first30s" style={{ display: 'grid', gap: '8px', fontSize: '0.88rem', lineHeight: 1.55 }}>
            <div>
              <Chip tone="sage">题眼</Chip>
              <p style={{ margin: '4px 0 0' }}>{masterFirst30s.problemEye}</p>
            </div>
            <div>
              <Chip tone="neutral">候选起手路</Chip>
              <ol style={{ margin: '4px 0 0', paddingLeft: '18px', display: 'grid', gap: '4px' }}>
                {masterFirst30s.candidateOpenings.map((opening, idx) => (
                  <li key={idx}>{opening}</li>
                ))}
              </ol>
            </div>
            <div>
              <Chip tone="amber">最诱人死胡同与撤退信号</Chip>
              <p style={{ margin: '4px 0 2px' }}>
                <strong>常见弯路：</strong>
                {masterFirst30s.temptingDeadEnd.trap}
              </p>
              <p style={{ margin: 0 }}>
                <strong>撤退信号：</strong>
                {masterFirst30s.temptingDeadEnd.retreatSignal}
              </p>
            </div>
          </div>
        )
      )}
    </section>
  );
}

/**
 * Pre-submit lateral-channel intuition bar (`换个视角看`).
 * Independently records `lateral_intuition` exposure without unlocking vertical L1/L2/solution spoilers.
 */
export function LateralIntuitionBar({
  paperId,
  paperRev,
  itemId,
  questionTitle,
  disabled = false,
  onRequestLateral,
}: LateralIntuitionBarProps) {
  const [busyChannel, setBusyChannel] = useState<LateralChannelWire | null>(null);
  const [openedChannels, setOpenedChannels] = useState<ReadonlySet<LateralChannelWire>>(() => new Set());
  const [error, setError] = useState<string | null>(null);

  const handleChoose = useCallback(
    async (entry: (typeof LATERAL_CHANNELS)[number]) => {
      if (disabled || busyChannel) return;
      setBusyChannel(entry.channel);
      setError(null);
      try {
        await recordHintExposure(paperId, {
          paperRev,
          itemId,
          level: 'lateral_intuition',
          channel: entry.channel,
        });
        setOpenedChannels(prev => new Set([...prev, entry.channel]));
        onRequestLateral?.({
          channel: entry.channel,
          label: entry.label,
          prompt: entry.buildPrompt(questionTitle),
        });
      } catch (err) {
        setError(err instanceof Error && err.message ? err.message : '横向视角记录失败，请稍后重试。');
      } finally {
        setBusyChannel(null);
      }
    },
    [busyChannel, disabled, itemId, onRequestLateral, paperId, paperRev, questionTitle],
  );

  return (
    <div
      className="wbv2-lateral-bar"
      role="group"
      aria-label="换个视角看（零剧透横向直觉频道）"
      style={{ display: 'grid', gap: '6px' }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
        <span style={{ fontSize: '0.82rem', color: 'var(--md-sys-color-on-surface-variant, #666)' }}>
          换个视角看（不剧透步骤）：
        </span>
        {LATERAL_CHANNELS.map(entry => {
          const opened = openedChannels.has(entry.channel);
          return (
            <Button
              key={entry.channel}
              variant={opened ? 'tonal' : 'outlined'}
              size="sm"
              disabled={disabled || busyChannel !== null}
              loading={busyChannel === entry.channel}
              onClick={() => void handleChoose(entry)}
            >
              {entry.label}
            </Button>
          );
        })}
      </div>
      {error && (
        <p className="wbv2-error" role="alert" style={{ margin: 0, fontSize: '0.8rem' }}>
          {error}
        </p>
      )}
    </div>
  );
}
