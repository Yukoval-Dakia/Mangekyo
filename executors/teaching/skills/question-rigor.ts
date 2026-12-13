import { cleanBody, isRecord } from '@mangekyo/executor-agent-platform';
import { teachingSkillSections } from '../skill-content.ts';

const instructions = teachingSkillSections('question-author-skill');
export const rigorRules = instructions('rigor');
export const rigorSelfCheck = [rigorRules, instructions('self-check')].join('\n');

export type QuestionDiscipline = {
  readonly calculatorAllowed?: boolean;
  readonly boundaries?: readonly string[];
  readonly assessment?: readonly string[];
};

// Only text that will actually reach the learner can supply a missing stem.
export function questionPromptWithMaterials(item: Record<string, unknown>, limit = 8_000, batch?: Record<string, unknown>): string {
  const prompt = cleanBody(item.prompt, limit + 1);
  if (!prompt) return '';
  const shared = item.sharedMaterials ?? batch?.sharedMaterials;
  const materials = Array.isArray(shared) ? shared : [];
  const pieces = materials.flatMap(material => {
    if (!isRecord(material)) return [material];
    return Array.isArray(material.pieces) ? material.pieces : [material];
  });
  const stems = [item.sharedStem ?? batch?.sharedStem, ...pieces]
    .map(piece => cleanBody(isRecord(piece) ? piece.text : piece, limit + 1));
  const combined = [...new Set(stems.filter(text => text && !prompt.startsWith(text))), prompt].join('\n');
  return combined.length <= limit ? combined : '';
}

const partLabel = /^\s*(?:[A-Z](?:\s+|[.、．])|[（(]\d+[)）]|\d+[.、．](?!\d)|[①-⑳])\s*/u;
const antecedents = {
  溶液: /溶液|混合液|溶于|溶解|配制|盐酸|氨水|溶质|mol\s*[/·]\s*L/u,
  混合液: /混合|加入|倒入|滴入|滴加|混匀|中和/u,
  装置: /装置|仪器|电路|连接|组装|滑轮|电池|烧瓶|试管|容器/u,
  反应: /反应|生成|分解|燃烧|氧化|还原|中和|电解|⇌|→|->/u,
  实验: /实验|测定|测量|探究|验证|分组|对照|观察|取样|分别|记录/u,
  过程: /过程|反应|变化|转化|移动|运动|加热|升温|降温|加压|压缩|膨胀|加入|滴加|平衡|光合|呼吸|分裂|→|⇌/u,
};
const references = Object.entries(antecedents).map(([subject, evidence]) => ({
  subject, evidence, reference: new RegExp('(?:该|上述|以上|此)' + subject, 'u'),
}));

function hasDiagram(interaction: unknown): boolean {
  if (isRecord(interaction) && interaction.kind === 'mkx' && typeof interaction.source === 'string') {
    return /<(?:Stage|Sim)\b/.test(interaction.source);
  }
  const sections = isRecord(interaction) && Array.isArray(interaction.sections) ? interaction.sections : [];
  return sections.some(section => isRecord(section) && Array.isArray(section.nodes) &&
    section.nodes.some(node => isRecord(node) && (node.kind === 'scene' || node.kind === 'curve')));
}

export function isSelfContainedPrompt(prompt: string, interaction?: unknown): boolean {
  const text = prompt.replace(partLabel, '');
  const diagram = hasDiagram(interaction);
  if (!diagram && /如图|如下图|见图|图中所示/u.test(text)) return false;
  for (const { subject, reference, evidence } of references) {
    const match = reference.exec(text);
    if (!match || (diagram && subject === '装置')) continue;
    const after = text.slice(match.index + match[0].length);
    if (/^(?:由.+组成|如下[:：]|[:：]|[（(].+?[)）]|(?:为|是(?!否)|指).+?[，；])/u.test(after)) continue;
    if (!evidence.test(text.slice(0, match.index))) return false;
  }
  const bareTask = /^(?:求|计算|写出|分析|说明)\s*(?:结果|原因|pH|电荷守恒等式)[。？?]?$/iu;
  return text !== '' && (text === prompt || !bareTask.test(text));
}

// The model identifies the required givens. Only verbatim evidence surviving sanitization counts.
export function passesRigorCheck(raw: unknown, prompt: string, calculatorAllowed?: boolean, interaction?: unknown): boolean {
  if (!isRecord(raw) || !isSelfContainedPrompt(prompt, interaction)) return false;
  const { experiment, decimal, premises } = raw;
  if (experiment !== null && experiment !== 'exploration') {
    if (!isRecord(experiment) || experiment.kind !== 'verification' ||
        experiment.variables !== 1 || experiment.conclusions !== 1 || experiment.countercase !== false) return false;
  }
  const given = (quote: unknown) => typeof quote === 'string' && quote.trim() !== '' && prompt.includes(quote);
  if (!Array.isArray(premises) || !premises.every(given)) return false;
  if (decimal === null) return true;
  if (!isRecord(decimal) || typeof decimal.calculatorAllowed !== 'boolean' || !Array.isArray(decimal.constants)) return false;
  if (calculatorAllowed !== false && decimal.calculatorAllowed) return true;
  return decimal.constants.length > 0 && decimal.constants.every(given);
}
