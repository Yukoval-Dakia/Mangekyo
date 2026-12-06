import { isRecord } from '@mangekyo/kernel';
import { cleanText } from '@mangekyo/executor-agent-platform';

export type LateralIntuitionChannel = 'extreme_case' | 'geometric_picture' | 'life_analogy';
export type LateralIntuitionAnchorRef = { readonly domain: string; readonly metaphor: string };
export type LateralIntuitionPromptInput = {
  readonly channel: LateralIntuitionChannel; readonly questionPrompt?: string;
  readonly conceptTitle?: string; readonly intuitionAnchors?: readonly LateralIntuitionAnchorRef[];
  readonly allowGenUi?: boolean;
};
export type MasterFirst30sCard = {
  readonly problemEye: string;
  readonly candidateOpenings: readonly string[];
  readonly temptingDeadEnd: { readonly trap: string; readonly retreatSignal: string };
};

export const LATERAL_CHANNEL_LABELS: Readonly<Record<LateralIntuitionChannel, string>> = Object.freeze({
  extreme_case: '极限特例', geometric_picture: '几何画面', life_analogy: '生活类比',
});
const CHANNEL_DIRECTIVES: Record<LateralIntuitionChannel, string> = {
  extreme_case: '把题中某个量悄悄推到 0、无穷大或极端对称边界，让学习者凭直觉一眼看出方向与趋势，不要代入原题数字求解。',
  geometric_picture: '把抽象关系翻译成一张能看见的画面（曲线走势、面积、向量/受力平衡或对称结构），帮助学习者「看见」结构本身。',
  life_analogy: '用学习者日常熟悉的体感画面打一个干净贴切的类比，只对齐底层结构，绝不生搬硬套或套回原题数值。',
};

export const MASTER_TEACHER_CRAFT_SKILL_PROMPT =
  '名师两大零剧透手艺（严格按需展开，绝不强推）：' +
  '1）横向换频道直觉翻译：卡壳时提供「极限特例 / 几何画面 / 本人熟悉的生活类比」横轨，适合时调用统一 mount_artifact 画直观图景，' +
  '严禁剧透本题算式、中间推导或最终答案；从自然对话里静默记住学习者熟悉的类比锚点（零问卷）。' +
  '2）高手前 30 秒审题雷达：复盘时按需展示「题眼 → 候选起手路 → 最诱人死胡同与撤退信号」，讲清第一步是怎么看出来的。';

function clipClean(value: unknown, maxLen: number): string {
  const text = cleanText(value, maxLen + 1);
  return text.length <= maxLen ? text : `${text.slice(0, maxLen - 1).trimEnd()}…`;
}

export function composeLateralIntuitionPrompt(input: LateralIntuitionPromptInput): string {
  const anchors = (input.intuitionAnchors ?? []).slice(0, 3);
  return [
    `【横向换频道直觉翻译 · ${LATERAL_CHANNEL_LABELS[input.channel]}（严格零剧透）】`,
    `频道要求：${CHANNEL_DIRECTIVES[input.channel]}`,
    ...(input.conceptTitle ? [`相关概念：${clipClean(input.conceptTitle, 60)}`] : []),
    ...(input.questionPrompt ? [`当前卡点背景（只用于对齐结构，绝不直接求解）：${clipClean(input.questionPrompt, 240)}`] : []),
    ...(input.channel === 'life_analogy' && anchors.length > 0
      ? [`学习者自然流露过的熟悉直觉锚点（可直接借用，零问卷）：${anchors.map(a => `${clipClean(a.domain, 24)}（${clipClean(a.metaphor, 42)}）`).join('；')}`]
      : []),
    ...(input.allowGenUi !== false
      ? ['视觉辅助：若一幅可调参数或直观结构图能一秒点透直觉，可调用统一 mount_artifact 生成纯直觉演示（严禁夹带答案或伪小测）。']
      : []),
    '零剧透铁律：',
    '- 严禁写出本题具体算式、关键代入式、逐步推导或最终答案。',
    '- 不要解锁或复述纵向 L1/L2/L3 提示或完整解析。',
    '- 若学习者在回复中自然说出自己熟悉的比喻，记作后续直觉锚点即可，绝不发问卷追问偏好。',
  ].join('\n');
}

export function composeMasterFirst30sPrompt(input: { readonly prompt: string; readonly cleanSolution?: string }): string {
  return [
    '【高手前 30 秒审题雷达（按需复盘，配洁净解法）】',
    `题面：${clipClean(input.prompt, 400)}`,
    ...(input.cleanSolution ? [`洁净解法参考：${clipClean(input.cleanSolution, 400)}`] : []),
    '请严格输出 3 部分（解决「答案每步都懂，第一步怎么想到」）：',
    '1) 题眼（problemEye）：读题前 10 秒最先亮起的结构线索或隐含约束（1 句）。',
    '2) 候选起手路（candidateOpenings）：2 条自然想到的候选起手路，并说明优先试哪条。',
    '3) 最诱人死胡同与撤退信号（temptingDeadEnd）：多数人第一反应容易钻进的弯路（trap）以及看到什么信号就该立刻撤退换路（retreatSignal）。',
  ].join('\n');
}

export function parseMasterFirst30s(raw: unknown): MasterFirst30sCard | undefined {
  if (!isRecord(raw)) return undefined;
  const problemEye = clipClean(raw.problemEye ?? raw.problem_eye ?? raw.eye, 160);
  const rawOpenings = raw.candidateOpenings ?? raw.candidate_openings ?? raw.openings;
  const candidateOpenings = Array.isArray(rawOpenings)
    ? rawOpenings.map(item => clipClean(item, 140)).filter(Boolean).slice(0, 3)
    : typeof rawOpenings === 'string' && clipClean(rawOpenings, 140) ? [clipClean(rawOpenings, 140)] : [];
  const rawDead = raw.temptingDeadEnd ?? raw.tempting_dead_end ?? raw.deadEnd;
  const trap = typeof rawDead === 'string' ? clipClean(rawDead, 160)
    : isRecord(rawDead) ? clipClean(rawDead.trap ?? rawDead.path ?? rawDead.summary, 160) : '';
  const retreatSignal = typeof rawDead === 'string'
    ? clipClean(raw.retreatSignal ?? raw.retreat_signal ?? '列式两步后仍消不掉关键未知量时立刻停手换路', 140)
    : isRecord(rawDead) ? clipClean(rawDead.retreatSignal ?? rawDead.retreat_signal ?? rawDead.signal, 160) : '';
  if (!problemEye || candidateOpenings.length === 0 || !trap) return undefined;
  return {
    problemEye, candidateOpenings,
    temptingDeadEnd: { trap, retreatSignal: retreatSignal || '推演两步发现表达式越来越臃肿且未用到关键条件时立刻撤退。' },
  };
}

export function buildFallbackMasterFirst30s(input: {
  readonly prompt?: string; readonly rubric?: string; readonly explanation?: string | null;
}): MasterFirst30sCard | undefined {
  const source = clipClean(input.explanation ?? input.rubric ?? '', 360);
  if (!source && !clipClean(input.prompt ?? '', 240)) return undefined;
  const sentences = source.split(/[。！？；\n]+/).map(s => s.trim()).filter(s => s.length >= 4);
  return {
    problemEye: sentences[0] ? `先盯住核心结构与隐含约束：${clipClean(sentences[0], 90)}` : '先盯住题干里给出的不变量、边界条件和目标量之间的直接联系。',
    candidateOpenings: [
      sentences[1] ? `顺着核心条件直连目标：${clipClean(sentences[1], 88)}` : '先翻译已知条件与目标量之间的守恒/等价关系，再决定是否设元。',
      '先用极端情形或特值快速验证方向，再动笔展开正式推导。',
    ],
    temptingDeadEnd: {
      trap: '没看清关键约束就直接暴力硬算或套用表面相似的旧模板。',
      retreatSignal: '展开两步后未知量越设越多、却始终没用上题干里的核心条件，立即停手回看题眼。',
    },
  };
}
