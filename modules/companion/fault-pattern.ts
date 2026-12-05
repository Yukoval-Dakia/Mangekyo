import type { ModelCompetitionOutputV1 } from '@mangekyo/kernel';
import { projectModelCompetitionView, type ModelCompetitionView } from '@mangekyo/module-learner/facts/model-competition-engine';

export const INHIBITION_ANCHOR_MAX_CHARS = 90;

export type TernaryInhibitionAnchor = {
  readonly lureCue: string;
  readonly holdOldIntuition: string;
  readonly tenSecondCheck: string;
  /** De-questioned, zero-spoiler ternary string strictly <= 90 Unicode characters. */
  readonly formatted: string;
};

export type GenesisCard = {
  readonly id: string;
  readonly title: string;
  readonly keywords: readonly string[];
  readonly impasse: string;
  readonly oldModel: string;
  readonly breakthroughCounterexample: string;
};

export type IntuitionAnchor = {
  readonly domain: string;
  readonly metaphor: string;
  readonly conceptHint?: string;
  readonly sourceTurnRef?: string;
};

export type FaultMistakeCrystalSource = {
  readonly id: string;
  readonly conceptId: string;
  readonly patternKey: string;
  readonly rule: string;
  readonly sourceCount: number;
};

export type FaultPreSubmitPitfallSource = {
  readonly conceptId?: string;
  readonly title: string;
  readonly cue?: string;
  readonly check?: string;
};

export type FaultBacktraceMistakeSource = {
  readonly attemptId: string;
  readonly conceptId?: string;
  readonly errorStage?: string;
  readonly mechanismSummary: string;
};

export type FaultPatternProjection = {
  readonly id: string;
  readonly conceptId: string;
  readonly conceptTitle: string;
  readonly patternKey: string;
  readonly anchor: TernaryInhibitionAnchor;
  readonly genesis?: GenesisCard;
  readonly competition: ModelCompetitionView;
  readonly sources: {
    readonly mistakeCrystalIds: readonly string[];
    readonly backtraceAttemptIds: readonly string[];
    readonly preSubmitPitfallCount: number;
  };
  readonly intuitionAnchors: readonly IntuitionAnchor[];
  readonly quietMode: true;
};

export type ProjectFaultPatternsInput = {
  readonly conceptId?: string;
  readonly conceptTitles?: Readonly<Record<string, string>>;
  readonly mistakeCrystals?: readonly FaultMistakeCrystalSource[];
  readonly preSubmitPitfalls?: readonly FaultPreSubmitPitfallSource[];
  readonly backtraceMistakes?: readonly FaultBacktraceMistakeSource[];
  readonly competitions?: Readonly<Record<string, ModelCompetitionOutputV1>>;
  readonly intuitionAnchors?: readonly IntuitionAnchor[];
};

const EMPTY_COMPETITION: ModelCompetitionOutputV1 = {
  state: 'unknown', competing_models: [], camouflage_zone: false,
  low_load_passes: 0, high_load_passes: 0, relapse_state: 'unknown',
  evidence_refs: [], reason: 'insufficient_same_signature_errors',
};

/** Curated history-of-thought Genesis cards: dignifies classic human intuitions instead of shaming them. */
export const GENESIS_CATALOG: readonly GenesisCard[] = Object.freeze([
  {
    id: 'genesis_aristotle_motion',
    title: '亚里士多德运动观',
    keywords: ['力维持运动', '惯性', '牛顿第一', '减速', '不受力', '匀速', 'aristotle', 'impetus', 'force_maintains_motion'],
    impasse: '日常世界处处有摩擦，推车一停手车就停，人眼很难直接看见不受力时的运动。',
    oldModel: '亚里士多德曾顺理成章地认为「持续运动需要持续的推力」，这套直觉统治了近两千年。',
    breakthroughCounterexample: '伽利略把斜面不断打磨光滑并放平，发现阻力越小滑行越远，才看到力改变的是速度而不是维持速度。',
  },
  {
    id: 'genesis_caloric_heat',
    title: '热质说与能量传递',
    keywords: ['热质', '热量', '内能', '温度', '比热', '做功生热', 'caloric', 'heat_substance'],
    impasse: '热水与冷水混合时温度像液体一样从高处流向低处，让人直觉地把「热」当成一种守恒流体。',
    oldModel: '18 世纪的拉瓦锡等大师也曾把热看作「热质」，觉得物体里存着多少热量。',
    breakthroughCounterexample: '伦福德钻炮筒时发现只要持续摩擦做功就能无穷无尽生热，证明热是过程量而非物体里藏着的流体。',
  },
  {
    id: 'genesis_instantaneous_rate',
    title: '瞬时速度与极限悖论',
    keywords: ['瞬时速度', '导数', '极限', '0/0', '切线', '无穷小', 'instantaneous', 'derivative'],
    impasse: '在「一瞬间」里时间间隔为零、位移也为零，怎么还能谈运动快慢曾让古希腊芝诺与后世学者困扰两千年。',
    oldModel: '直觉总想把某一点的变化率直接算成静态比值，或者把瞬时速度和平均速度混为一谈。',
    breakthroughCounterexample: '牛顿与柯西把静态比值改写成不断缩小的邻域趋势，才让「瞬间趋势」有了严密落脚点。',
  },
  {
    id: 'genesis_geocentric_frame',
    title: '绝对静止参考系直觉',
    keywords: ['参考系', '相对运动', '地心', '惯性系', '参照物', 'geocentric', 'reference_frame'],
    impasse: '脚下大地稳如磐石、日月东升西落，身体感官天然把脚下当成宇宙唯一的「绝对静止」。',
    oldModel: '托勒密体系曾以大地绝对静止为前提，用层层本轮精密拟合行星轨迹。',
    breakthroughCounterexample: '伽利略在匀速大船船舱里滴水跳远，发现一切力学现象与岸上无异，揭开了参考系相对性的大门。',
  },
  {
    id: 'genesis_phlogiston_conservation',
    title: '燃素直觉与质量守恒',
    keywords: ['燃素', '燃烧', '质量守恒', '氧化', '变轻', '气体逸出', 'phlogiston', 'conservation'],
    impasse: '木柴烧完只剩一小撮灰，肉眼看不见溜走的气体，直觉很容易以为物质被烧没了。',
    oldModel: '17 世纪化学家提出「燃素说」，认为燃烧就是物体把内部的燃素释放出去。',
    breakthroughCounterexample: '拉瓦锡把金属放进密闭玻璃罩称量煅烧前后总质量，证实氧气参与反应且封闭体系总质量一丝不差。',
  },
  {
    id: 'genesis_conditional_probability',
    title: '条件概率反转与赌徒直觉',
    keywords: ['条件概率', '贝叶斯', '独立事件', '赌徒谬误', '基础概率', 'bayes', 'conditional_prob'],
    impasse: '面对连出五次正面或高准确率检测，大脑会自动把「条件方向」和「历史平衡感」混在一起。',
    oldModel: '早期博弈者常相信小数定律能迅速拉平短期波动，或把 P(A|B) 直接当成 P(B|A)。',
    breakthroughCounterexample: '贝叶斯用先验基数与树状样本空间一拆，立刻看出罕见事件下假阳性人数为何会盖过真阳性。',
  },
  {
    id: 'genesis_circuit_current',
    title: '电流沿路被用掉直觉',
    keywords: ['串联电流', '电流消耗', '电阻', '电路', '电压分配', 'current_used_up', 'circuit'],
    impasse: '灯泡发亮会耗电，人们很自然地联想到电流像水流被喝掉一样越过灯泡就变小。',
    oldModel: '早期电学直觉常把「电能消耗」等同于「电荷数量减少」，以为下游电流比上游小。',
    breakthroughCounterexample: '在串联灯泡前后各接一只电流表读数完全一致，说明被消耗的是电势能落差而非电荷流量。',
  },
  {
    id: 'genesis_chain_rule',
    title: '复合变化率截断直觉',
    keywords: ['链式法则', '内层导数', '复合函数', '漏乘', 'chain_rule', 'inner_derivative'],
    impasse: '看到外层套着熟悉公式时，视觉注意力全被外层形状吸走，容易把内层当成普通自变量。',
    oldModel: '初学者常把复合函数按外层模板直接求导，忽略内层齿轮转动速度对总变化率的放大。',
    breakthroughCounterexample: '把齿轮咬合比作链条：大齿轮转一圈带动小齿轮转三圈，总转速必然是两级传动比的乘积。',
  },
]);

function trimCodePoints(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, ' ').replace(/第\s*\d+\s*题/g, '').trim();
  const chars = [...clean];
  if (chars.length <= maxChars) return clean;
  return maxChars <= 1 ? chars.slice(0, Math.max(0, maxChars)).join('') : chars.slice(0, maxChars - 1).join('').trimEnd() + '…';
}

/** Formats a de-questioned, zero-spoiler ternary inhibition anchor strictly <= 90 chars. */
export function formatInhibitionAnchor(parts: {
  readonly lureCue: string;
  readonly holdOldIntuition: string;
  readonly tenSecondCheck: string;
}): TernaryInhibitionAnchor {
  let lureCue = trimCodePoints(parts.lureCue || '看到熟悉表象', 24);
  let holdOldIntuition = trimCodePoints(parts.holdOldIntuition || '先停一拍不套旧模板', 26);
  let tenSecondCheck = trimCodePoints(parts.tenSecondCheck || '用边界或极端情形自检', 26);
  const assemble = (a: string, b: string, c: string) => `[${a}] → [${b}] → [${c}]`;
  let formatted = assemble(lureCue, holdOldIntuition, tenSecondCheck);
  while ([...formatted].length > INHIBITION_ANCHOR_MAX_CHARS) {
    const la = [...lureCue].length;
    const lb = [...holdOldIntuition].length;
    const lc = [...tenSecondCheck].length;
    if (lc >= la && lc >= lb && lc > 4) tenSecondCheck = trimCodePoints(tenSecondCheck, lc - 1);
    else if (lb >= la && lb > 4) holdOldIntuition = trimCodePoints(holdOldIntuition, lb - 1);
    else if (la > 4) lureCue = trimCodePoints(lureCue, la - 1);
    else break;
    formatted = assemble(lureCue, holdOldIntuition, tenSecondCheck);
  }
  return { lureCue, holdOldIntuition, tenSecondCheck, formatted };
}

/** Matches classic human-thought Genesis cards by concept title, pattern key, or error rule. */
export function matchGenesisCard(query: string): GenesisCard | undefined {
  const hay = query.normalize('NFKC').toLowerCase();
  if (!hay.trim()) return undefined;
  return GENESIS_CATALOG.find(card => card.keywords.some(kw => hay.includes(kw.toLowerCase())));
}

const DOMAIN_HINTS: readonly { readonly domain: string; readonly terms: readonly string[] }[] = [
  { domain: '骑行/跑步配速', terms: ['骑车', '骑行', '跑步', '配速', '刹车', '加速'] },
  { domain: '游戏机制', terms: ['打游戏', '游戏', '冷却', '血条', '暴击', '卡池', '抽卡'] },
  { domain: '水流/水管', terms: ['水流', '水管', '水压', '蓄水池', '水龙头'] },
  { domain: '生活做饭/日常', terms: ['做饭', '煮水', '保温', '电梯', '坐车', '排队'] },
  { domain: '音乐/节拍', terms: ['音乐', '节拍', '音高', '共振', '琴弦'] },
];

const METAPHOR_CUE = /(?:就像|好比|有点像|感觉像|可以理解成|相当于)([^。！？\n]{3,36})/;

/** Passively distills personal intuition anchors (`intuition_anchor`) from natural dialogue (zero questionnaires). */
export function extractIntuitionAnchorsFromConversation(
  turns: readonly { readonly role: string; readonly text: string; readonly ref?: string }[],
  limit = 6,
): readonly IntuitionAnchor[] {
  const anchors: IntuitionAnchor[] = [];
  const seen = new Set<string>();
  for (const turn of turns) {
    if (turn.role !== 'user' && turn.role !== 'learner') continue;
    const text = turn.text.trim();
    if (!text) continue;
    const matchedDomain = DOMAIN_HINTS.find(item => item.terms.some(t => text.includes(t)));
    const metaphorMatch = METAPHOR_CUE.exec(text);
    if (!matchedDomain && !metaphorMatch) continue;
    const domain = matchedDomain?.domain ?? '个人生活直觉';
    const metaphor = trimCodePoints(metaphorMatch?.[1] ?? text, 42);
    const key = `${domain}:${metaphor}`;
    if (seen.has(key)) continue;
    seen.add(key);
    anchors.push({ domain, metaphor, ...(turn.ref ? { sourceTurnRef: turn.ref } : {}) });
    if (anchors.length >= limit) break;
  }
  return anchors;
}

function deriveAnchorFromRule(title: string, ruleText: string, stage?: string): TernaryInhibitionAnchor {
  const cleanRule = ruleText.replace(/（\d+次）/g, '').replace(/\d+次/g, '').trim();
  const stageCue =
    stage === 'reading' ? '看到题面高频熟词'
      : stage === 'modeling' ? '遇到似曾相识情境'
        : stage === 'strategy' ? '想直接套常规起手'
          : stage === 'execution' ? '进入连续符号变形'
            : `遇到「${trimCodePoints(title, 10)}」情境`;
  const hold = cleanRule ? `按住「${trimCodePoints(cleanRule, 18)}」旧习惯` : '先停一拍按住旧直觉';
  const check = stage === 'reading' ? '十秒圈出隐藏限定条件' : stage === 'modeling' ? '十秒用极端特例验方向' : '十秒代特值或查边界条件';
  return formatInhibitionAnchor({ lureCue: stageCue, holdOldIntuition: hold, tenSecondCheck: check });
}

/** Unified FaultPattern projection merging mistakeCrystal, pre-submit pitfalls, dual-backtrace, and quiet model competition. */
export function projectFaultPatterns(input: ProjectFaultPatternsInput): readonly FaultPatternProjection[] {
  const conceptIds = new Set<string>();
  if (input.conceptId) conceptIds.add(input.conceptId);
  for (const c of input.mistakeCrystals ?? []) conceptIds.add(c.conceptId);
  for (const p of input.preSubmitPitfalls ?? []) if (p.conceptId) conceptIds.add(p.conceptId);
  for (const b of input.backtraceMistakes ?? []) if (b.conceptId) conceptIds.add(b.conceptId);
  for (const cid of Object.keys(input.competitions ?? {})) conceptIds.add(cid);

  const results: FaultPatternProjection[] = [];
  for (const cid of conceptIds) {
    if (input.conceptId && cid !== input.conceptId) continue;
    const crystals = (input.mistakeCrystals ?? []).filter(c => c.conceptId === cid);
    const pitfalls = (input.preSubmitPitfalls ?? []).filter(p => !p.conceptId || p.conceptId === cid);
    const backtraces = (input.backtraceMistakes ?? []).filter(b => !b.conceptId || b.conceptId === cid);
    const competition = projectModelCompetitionView(input.competitions?.[cid] ?? EMPTY_COMPETITION);
    if (!crystals.length && !pitfalls.length && !backtraces.length && competition.state !== 'observed') continue;

    const conceptTitle = input.conceptTitles?.[cid] || pitfalls[0]?.title || competition.activeModel?.label || cid;
    const primaryRule = crystals[0]?.rule || competition.activeModel?.label || backtraces[0]?.mechanismSummary || pitfalls[0]?.cue || conceptTitle;
    const patternKey = crystals[0]?.patternKey || competition.activeModel?.model_id || `fault:${cid}`;
    const anchor = pitfalls[0]?.cue && pitfalls[0]?.check
      ? formatInhibitionAnchor({ lureCue: pitfalls[0].cue, holdOldIntuition: primaryRule, tenSecondCheck: pitfalls[0].check })
      : deriveAnchorFromRule(conceptTitle, primaryRule, backtraces[0]?.errorStage);
    const genesis = matchGenesisCard([conceptTitle, patternKey, primaryRule].join(' '));

    results.push({
      id: `${cid}:${patternKey}`, conceptId: cid, conceptTitle, patternKey, anchor,
      ...(genesis ? { genesis } : {}),
      competition,
      sources: {
        mistakeCrystalIds: crystals.map(c => c.id),
        backtraceAttemptIds: [...new Set(backtraces.map(b => b.attemptId))],
        preSubmitPitfallCount: pitfalls.length,
      },
      intuitionAnchors: input.intuitionAnchors ?? [],
      quietMode: true,
    });
  }

  return results.sort((a, b) => {
    const score = (p: FaultPatternProjection) =>
      (p.competition.loadStatus === 'relapsed_under_load' ? 4 : p.competition.state === 'observed' ? 3 : 1) +
      (p.genesis ? 1 : 0) + p.sources.mistakeCrystalIds.length;
    return score(b) - score(a);
  });
}
