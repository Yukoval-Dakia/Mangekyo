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
  /** Optional subject / paper / prompt text used to tailor the 3 lateral lenses to the discipline. */
  readonly subjectHint?: string;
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

type LateralChannelSpec = {
  readonly channel: LateralChannelWire;
  readonly label: string;
  readonly buildPrompt: (title?: string) => string;
};

type DisciplineProfile = 'chem_bio' | 'tech_code' | 'politics_humanities' | 'language' | 'math_physics' | 'general';

function inferDiscipline(hint?: string): DisciplineProfile {
  const text = (hint ?? '').trim();
  if (!text) return 'general';
  if (/化学|反应|平衡常数|浓度|摩尔|mol|氧化|还原|离子|分子|原子|滴定|有机|无机|催化剂|电解|生物|细胞|基因|DNA|RNA|遗传|光合|呼吸|神经|激素|生态|代谢|蛋白质|酶|pH/i.test(text)) {
    return 'chem_bio';
  }
  if (/代码|编程|算法|时间复杂度|空间复杂度|递归|链表|二叉树|数组|数据库|SQL|HTTP|TCP|网络协议|状态机|Python|JavaScript|TypeScript|Java|Rust|排序|哈希/i.test(text)) {
    return 'tech_code';
  }
  if (/历史|朝代|史料|近代|现代|古代|改革|条约|政治|哲学|唯物|辩证|矛盾|经济|市场|宏观调控|制度|民主|法治|主权|外交|地理|气候|地形|洋流|季风|区位|人口|城市化|水循环|板块/i.test(text)) {
    return 'politics_humanities';
  }
  if (/阅读理解|文言文|古诗|诗词|赏析|修辞|主旨|段落|作者|情感|论证|作文|语病|成语|翻译|语法|时态|从句|完形填空|短文|sentence|grammar|passage|vocabulary|paragraph/i.test(text)) {
    return 'language';
  }
  if (/数学|函数|方程|导数|积分|向量|矩阵|几何|三角|数列|概率|不等式|极限|圆锥曲线|物理|力学|加速度|速度|动量|能量|电场|磁场|电路|电流|电压|电阻|光学|折射|热力学|牛顿|欧姆|功和能|\\frac|\\int|\\sum/i.test(text)) {
    return 'math_physics';
  }
  return 'general';
}

const LATERAL_BY_DISCIPLINE: Record<DisciplineProfile, readonly LateralChannelSpec[]> = {
  chem_bio: [
    {
      channel: 'extreme_case',
      label: '条件推演',
      buildPrompt: title =>
        `【换个视角看·条件推演】我在${title ? `「${title}」` : '这道题'}卡住了。请把温度、浓度、压强或关键外界条件推到极端，帮我看清体系往哪边变化，绝不要写出本题算式、步骤或答案。`,
    },
    {
      channel: 'geometric_picture',
      label: '微观过程',
      buildPrompt: title =>
        `【换个视角看·微观过程】我在${title ? `「${title}」` : '这道题'}卡住了。请从微观粒子碰撞、反应机理或生理过程的角度帮我看见背后正在发生什么，绝不要剧透本题算式或答案。`,
    },
    {
      channel: 'life_analogy',
      label: '生活类比',
      buildPrompt: title =>
        `【换个视角看·生活类比】我在${title ? `「${title}」` : '这道题'}卡住了。请用贴近生活体感的一个干净类比帮我翻译这个现象背后的道理，绝不要泄露本题步骤或答案。`,
    },
  ],
  tech_code: [
    {
      channel: 'extreme_case',
      label: '跑一组小数据',
      buildPrompt: title =>
        `【换个视角看·跑一组小数据】我在${title ? `「${title}」` : '这道题'}卡住了。请用极小规模或边界输入（如空集、1个元素）帮我推演核心规律，绝不要给出本题代码、步骤或答案。`,
    },
    {
      channel: 'geometric_picture',
      label: '结构与流向',
      buildPrompt: title =>
        `【换个视角看·结构与流向】我在${title ? `「${title}」` : '这道题'}卡住了。请用数据流向、状态转换或结构示意帮我看清内在关系，绝不要剧透本题完整解法或答案。`,
    },
    {
      channel: 'life_analogy',
      label: '生活类比',
      buildPrompt: title =>
        `【换个视角看·生活类比】我在${title ? `「${title}」` : '这道题'}卡住了。请用生活里熟悉的流程类比帮我理解这个机制，绝不要泄露本题步骤或答案。`,
    },
  ],
  politics_humanities: [
    {
      channel: 'extreme_case',
      label: '反例辨析',
      buildPrompt: title =>
        `【换个视角看·反例辨析】我在${title ? `「${title}」` : '这道题'}卡住了。请假设拿掉某个关键前提或换个反面情形，帮我看清核心因果，绝不要直接给出本题答案要点。`,
    },
    {
      channel: 'geometric_picture',
      label: '拆主体与脉络',
      buildPrompt: title =>
        `【换个视角看·拆主体与脉络】我在${title ? `「${title}」` : '这道题'}卡住了。请帮我拆清涉及的核心主体、因果链条或时空脉络，只帮我看清审题切入点，绝不要剧透本题答案。`,
    },
    {
      channel: 'life_analogy',
      label: '现实案例',
      buildPrompt: title =>
        `【换个视角看·现实案例】我在${title ? `「${title}」` : '这道题'}卡住了。请用一个熟悉的现实情境或同类案例帮我理解背后的逻辑，绝不要泄露本题答案。`,
    },
  ],
  language: [
    {
      channel: 'extreme_case',
      label: '替换对比',
      buildPrompt: title =>
        `【换个视角看·替换对比】我在${title ? `「${title}」` : '这道题'}卡住了。请把关键用词、句式或表达换一种说法对比一下，帮我体会原本的作用与差别，绝不要直接给出本题答案。`,
    },
    {
      channel: 'geometric_picture',
      label: '结构与线索',
      buildPrompt: title =>
        `【换个视角看·结构与线索】我在${title ? `「${title}」` : '这道题'}卡住了。请帮我梳理句段结构、上下文线索或逻辑承接，只帮我看清读法，绝不要剧透本题答案。`,
    },
    {
      channel: 'life_analogy',
      label: '换场景体会',
      buildPrompt: title =>
        `【换个视角看·换场景体会】我在${title ? `「${title}」` : '这道题'}卡住了。请换一个日常熟悉的语境帮我体会这里的意思与语气，绝不要泄露本题答案。`,
    },
  ],
  math_physics: [
    {
      channel: 'extreme_case',
      label: '极限特例',
      buildPrompt: title =>
        `【换个视角看·极限特例】我在${title ? `「${title}」` : '这道题'}卡住了。请帮我把某个量推到极限或边界特例，只帮我看清直觉方向，绝不要写出本题算式、步骤或答案。`,
    },
    {
      channel: 'geometric_picture',
      label: '画图直觉',
      buildPrompt: title =>
        `【换个视角看·画图直觉】我在${title ? `「${title}」` : '这道题'}卡住了。请用图像、受力/电路示意或直观画面（必要时画一张交互直觉图）帮我看见结构本身，绝不要剧透本题算式或答案。`,
    },
    {
      channel: 'life_analogy',
      label: '生活类比',
      buildPrompt: title =>
        `【换个视角看·生活类比】我在${title ? `「${title}」` : '这道题'}卡住了。请用贴近生活体感的一个干净类比帮我翻译背后的道理，绝不要泄露本题步骤或答案。`,
    },
  ],
  general: [
    {
      channel: 'extreme_case',
      label: '极简例子',
      buildPrompt: title =>
        `【换个视角看·极简例子】我在${title ? `「${title}」` : '这道题'}卡住了。请先缩小成一个最简单的小例子或边界情形，帮我看清背后的规律，绝不要剧透本题步骤或答案。`,
    },
    {
      channel: 'geometric_picture',
      label: '拆解结构',
      buildPrompt: title =>
        `【换个视角看·拆解结构】我在${title ? `「${title}」` : '这道题'}卡住了。请把核心条件与关系拆成清晰的结构脉络，只帮我看清切入点，绝不要剧透本题答案。`,
    },
    {
      channel: 'life_analogy',
      label: '生活类比',
      buildPrompt: title =>
        `【换个视角看·生活类比】我在${title ? `「${title}」` : '这道题'}卡住了。请用贴近生活体感的一个干净类比帮我翻译背后的道理，绝不要泄露本题步骤或答案。`,
    },
  ],
};

export function resolveLateralChannels(subjectHint?: string): readonly LateralChannelSpec[] {
  return LATERAL_BY_DISCIPLINE[inferDiscipline(subjectHint)];
}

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
  subjectHint,
  disabled = false,
  onRequestLateral,
}: LateralIntuitionBarProps) {
  const [busyChannel, setBusyChannel] = useState<LateralChannelWire | null>(null);
  const [openedChannels, setOpenedChannels] = useState<ReadonlySet<LateralChannelWire>>(() => new Set());
  const [error, setError] = useState<string | null>(null);
  const channels = resolveLateralChannels(subjectHint ?? questionTitle);

  const handleChoose = useCallback(
    async (entry: LateralChannelSpec) => {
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
        {channels.map(entry => {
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
