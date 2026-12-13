import { teachingSkillSections } from '../skill-content.ts';
import type { ModelCompetitionOutputV1 } from '@mangekyo/kernel';
import { clipText } from '../authoring-shared.ts';

export type ConceptualSurgeryAnchor = Readonly<{ lureCue: string; holdOldIntuition: string; tenSecondCheck: string; formatted: string }>;
export type ConceptualSurgeryGenesis = Readonly<{ id: string; title: string; impasse: string; oldModel: string; breakthroughCounterexample: string }>;
export type ConceptualSurgeryInput = Readonly<{
  conceptTitle: string; competition: ModelCompetitionOutputV1;
  anchor?: ConceptualSurgeryAnchor | undefined; genesis?: ConceptualSurgeryGenesis | undefined; sealedAssessment?: boolean | undefined;
}>;

const surgeryText = teachingSkillSections('conceptual-surgery', 'inhibition-anchor');

const loadStatusLabel = (c: ModelCompetitionOutputV1) =>
  c.reason === 'relapsed_under_load' ? '低负荷能按住，高负荷/限时综合下曾回潮'
    : c.relapse_state === 'inhibited_under_load' ? '高负荷综合下已稳住新模型'
      : c.relapse_state === 'suppressed_low_load' ? '低负荷已能按住，高负荷尚待自然样本观察' : '自然样本已观察到稳定旧直觉';

export const shouldActivateConceptualSurgery = (competition: ModelCompetitionOutputV1 | undefined): boolean =>
  Boolean(competition?.state === 'observed' && competition.competing_models.some(m => m.sprt_state === 'plausible' || m.sprt_state === 'dominant'));

export function composeConceptualSurgeryPrompt(input: ConceptualSurgeryInput): string | null {
  if (!shouldActivateConceptualSurgery(input.competition)) return null;
  const active = [...input.competition.competing_models]
    .filter(m => m.sprt_state === 'dominant' || m.sprt_state === 'plausible')
    .sort((a, b) => b.log_likelihood_ratio - a.log_likelihood_ratio)[0];
  if (!active) return null;
  return [
    surgeryText('evidence-header'),
    `主题：${clipText(input.conceptTitle, 60)}`,
    `竞争旧直觉：${clipText(active.label, 80)}（状态：${active.sprt_state}；负荷档：${loadStatusLabel(input.competition)}）`,
    ...(input.anchor?.formatted ? [`三元抑制锚（≤90字，零剧透）：${clipText(input.anchor.formatted, 96)}`] : []),
    ...(input.genesis ? [
      `思想史「发明现场」平反（${clipText(input.genesis.title, 40)}）：`,
      `1) 绝境：${clipText(input.genesis.impasse, 100)}`,
      `2) 旧说：${clipText(input.genesis.oldModel, 100)}`,
      `3) 突破反例：${clipText(input.genesis.breakthroughCounterexample, 110)}`,
    ] : []),
    surgeryText('guard-header'),
    surgeryText('quiet-evidence'),
    surgeryText('natural-check'),
    ...(input.sealedAssessment === true ? [surgeryText('sealed')] : []),
  ].join('\n');
}
