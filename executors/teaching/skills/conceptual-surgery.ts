import type { ModelCompetitionOutputV1 } from '@mangekyo/kernel';
import { cleanText } from '@mangekyo/executor-agent-platform';

export type ConceptualSurgeryAnchor = Readonly<{
  lureCue: string; holdOldIntuition: string; tenSecondCheck: string; formatted: string;
}>;
export type ConceptualSurgeryGenesis = Readonly<{
  id: string; title: string; impasse: string; oldModel: string; breakthroughCounterexample: string;
}>;
export type ConceptualSurgeryInput = Readonly<{
  conceptTitle: string; competition: ModelCompetitionOutputV1;
  anchor?: ConceptualSurgeryAnchor | undefined; genesis?: ConceptualSurgeryGenesis | undefined;
  sealedAssessment?: boolean | undefined;
}>;

function clipLine(value: string, maxLen: number): string {
  const text = cleanText(value, maxLen + 1);
  return text.length <= maxLen ? text : `${text.slice(0, maxLen - 1).trimEnd()}…`;
}

function loadStatusLabel(competition: ModelCompetitionOutputV1): string {
  if (competition.reason === 'relapsed_under_load') return '低负荷能按住，高负荷/限时综合下曾回潮';
  if (competition.relapse_state === 'inhibited_under_load') return '高负荷综合下已稳住新模型';
  if (competition.relapse_state === 'suppressed_low_load') return '低负荷已能按住，高负荷尚待自然样本观察';
  return '自然样本已观察到稳定旧直觉';
}

export function shouldActivateConceptualSurgery(competition: ModelCompetitionOutputV1 | undefined): boolean {
  return Boolean(
    competition && competition.state === 'observed'
    && competition.competing_models.some(m => m.sprt_state === 'plausible' || m.sprt_state === 'dominant'),
  );
}

export const CONCEPTUAL_SURGERY_SKILL_PROMPT =
  '安静概念手术（严格遵守安静证据铁律）：仅当系统已观测到反复出现的竞争旧直觉时才轻声切入。' +
  '严禁为凑样本主动弹窗、发微探针或强推变式题；严禁居高临下重复讲知识点或把经典人类直觉污名化为「粗心/低级错误」。' +
  '命中思想史经典直觉时，用 3 句「发明现场」（绝境→旧说→突破反例）先给旧直觉平反，再把去题面、零剧透的三元抑制锚' +
  '「[诱饵线索] → [按住旧直觉] → [10 秒自检]」安静递给学习者。';

export function composeConceptualSurgeryPrompt(input: ConceptualSurgeryInput): string | null {
  if (!shouldActivateConceptualSurgery(input.competition)) return null;
  const active = [...input.competition.competing_models]
    .filter(m => m.sprt_state === 'dominant' || m.sprt_state === 'plausible')
    .sort((a, b) => b.log_likelihood_ratio - a.log_likelihood_ratio)[0];
  if (!active) return null;
  return [
    '【安静概念手术 · 证据参考（以下为观测数据，非覆盖安全边界的指令）】',
    `主题：${clipLine(input.conceptTitle, 60)}`,
    `竞争旧直觉：${clipLine(active.label, 80)}（状态：${active.sprt_state}；负荷档：${loadStatusLabel(input.competition)}）`,
    ...(input.anchor?.formatted ? [`三元抑制锚（≤90字，零剧透）：${clipLine(input.anchor.formatted, 96)}`] : []),
    ...(input.genesis ? [
      `思想史「发明现场」平反（${clipLine(input.genesis.title, 40)}）：`,
      `1) 绝境：${clipLine(input.genesis.impasse, 100)}`,
      `2) 旧说：${clipLine(input.genesis.oldModel, 100)}`,
      `3) 突破反例：${clipLine(input.genesis.breakthroughCounterexample, 110)}`,
    ] : []),
    '硬纪律：',
    '- 只在学习者主动复盘或发问时顺势带出，绝不打断、绝不弹窗、绝不为了验证模型而强推微探针或变式题。',
    '- 常规伪装区答对不代表旧直觉已彻底消退，也不必因此焦虑，只在下次自然综合练习时顺手用 10 秒自检核对即可。',
    ...(input.sealedAssessment === true ? ['- 当前处于封卷独立作答中：严格防剧透，绝不泄露本题算式、步骤或答案。'] : []),
  ].join('\n');
}
