import { GENUI_CAPABILITY_REFERENCE } from '@mangekyo/presentation-runtime/micro-canvas-kit';
import { cleanText, isRecord, whitelistedIds, type StructuredSkillSpec } from '@mangekyo/executor-agent-platform';
import { runAuthoringSkill, type AuthoringUsage, type BackgroundSkillOptions } from '../authoring-shared.ts';

export type CraftPlaybookSignal = Readonly<{
  id: string; polarity: 'effective' | 'anti_pattern'; verified: boolean; title: string;
  triggerWhen: readonly string[]; actionHow: readonly string[]; counterexamples?: readonly string[];
}>;
export type RepresentationResearchInput = Readonly<{
  topic: string; mode: 'full' | 'cheatsheet'; mistakes?: readonly string[]; stickingPoints?: readonly string[];
  sourceTitles?: readonly string[]; craftPlaybooks?: readonly CraftPlaybookSignal[];
}>;
export type RepresentationResearchPlan = Readonly<{
  cognitiveBottleneck: string; informationHierarchy: readonly string[]; visualInteractiveDesign: string;
  antiPatternsToAvoid: readonly string[]; appliedPlaybookIds: readonly string[]; hypothesisToTest: string;
}>;

const cleanList = (raw: unknown, maxLen: number, maxItems: number) =>
  Array.isArray(raw) ? raw.map(v => cleanText(v, maxLen)).filter(Boolean).slice(0, maxItems) : [];

const sysPrompt = [
  '你是学习者的私人教研团教学表达研究员。',
  '严禁套用死板学科模板：请依据学习者的真实错因、卡点、材料与既有实证经验（craftPlaybooks），',
  '研究该主题真正的认知瓶颈，自主设计信息层次（从母思想到分支细节）与最贴切的交互可视化形态（不限于函数图），',
  '并给出可在后续独立迁移作答中被证伪的表达假设。优先采纳已核验有效经验，规避已核验反模式。',
  '交互与联动铁律：优先画布内对象直操（MangekyoCanvas.drag），严禁堆砌 >3 个无意义滑块表单墙；仅当存在真实因果/几何/函数耦合时启用 data-sym 联动，严禁给普通陈述性段落加装饰。',
  GENUI_CAPABILITY_REFERENCE,
  '仅输出严格 JSON：{"cognitiveBottleneck":string,"informationHierarchy":[string],',
  '"visualInteractiveDesign":string,"antiPatternsToAvoid":[string],"appliedPlaybookIds":[string],"hypothesisToTest":string}。',
].join('\n');

export const facultyRepresentationResearchSkill: StructuredSkillSpec<RepresentationResearchInput, RepresentationResearchPlan> = {
  id: 'faculty-representation-research-v1',
  mode: 'background_light',
  cacheTtl: '5m',
  retryOnEmpty: 1,
  retryOnTruncated: true,
  autoRepairRounds: 1,
  buildPrompt: input => [
    { role: 'system', content: sysPrompt },
    {
      role: 'user',
      content:
        '请针对以下学习证据与教研经验，研究教学表达与交互设计方案并输出 JSON：\n' +
        JSON.stringify({
          topic: input.topic.slice(0, 200),
          mode: input.mode,
          mistakes: (input.mistakes ?? []).slice(0, 8),
          stickingPoints: (input.stickingPoints ?? []).slice(0, 8),
          sourceTitles: (input.sourceTitles ?? []).slice(0, 6),
          craftPlaybooks: (input.craftPlaybooks ?? []).slice(0, 12),
        }),
    },
  ],
  parse(raw, _text, input) {
    if (!isRecord(raw)) throw new Error('表达研究方案格式无效。');
    const cognitiveBottleneck = cleanText(raw.cognitiveBottleneck, 400);
    const visualInteractiveDesign = cleanText(raw.visualInteractiveDesign, 900);
    const informationHierarchy = cleanList(raw.informationHierarchy, 220, 8);
    if (!cognitiveBottleneck || !visualInteractiveDesign || !informationHierarchy.length) {
      throw new Error('表达研究方案缺少核心认知瓶颈、层次或视觉交互设计。');
    }
    const allowed = new Set((input.craftPlaybooks ?? []).map(p => p.id));
    return {
      cognitiveBottleneck,
      informationHierarchy,
      visualInteractiveDesign,
      antiPatternsToAvoid: cleanList(raw.antiPatternsToAvoid, 240, 6),
      appliedPlaybookIds: whitelistedIds(raw.appliedPlaybookIds, allowed, 8),
      hypothesisToTest: cleanText(raw.hypothesisToTest, 320) || '观察后续独立迁移题中同类瓶颈错误率是否下降。',
    };
  },
};

export async function researchRepresentationWithModel(
  input: RepresentationResearchInput,
  options: BackgroundSkillOptions = {},
): Promise<{ readonly plan: RepresentationResearchPlan; readonly usage: AuthoringUsage }> {
  const { output: plan, usage } = await runAuthoringSkill(facultyRepresentationResearchSkill, input, options);
  return { plan, usage };
}
