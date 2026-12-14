import { runBackgroundSkill, type BackgroundSkill } from '../authoring-shared.ts';
import { teachingSkillSections } from '../skill-content.ts';
import { isRecord } from '@mangekyo/kernel';
import { composePromptLayers, type ComposedPrompt } from '@mangekyo/executor-agent-platform';
import type { CompletionTransport, TeachingProvider } from '@mangekyo/executor-llm-transport';

export type StudioCritiqueAction = 'layered_critique' | 'specimen_dissection' | 'reader_lens' | 'pressure_test';
export type StudioCritiqueSkillInput = Readonly<{
  action: StudioCritiqueAction; projectKind: 'essay' | 'code' | 'research' | 'project';
  title: string; briefGoal: string; spineSummary?: string; draftBody?: string;
  critiqueLayer?: 'macro' | 'meso' | 'micro'; readerLens?: 'reviewer' | 'layperson' | 'future_maintainer';
  mentorExcerpt?: string; learnerStuckExcerpt?: string;
  codeSandboxReport?: Readonly<{ passed: number; total: number; failedCases: readonly string[] }>;
  selectedSpan?: string;
  now?: Date | string;
}>;
export type StudioCritiqueSkillOutput = Readonly<{
  action: StudioCritiqueAction;
  counterexampleQuestion?: string;
  layer?: 'macro' | 'meso' | 'micro';
  annotations?: readonly Readonly<{ id: string; quote: string; observation: string; promptQuestion: string }>[];
  codeSandboxSummary?: string; readabilityNotes?: readonly string[];
  structuralContrast?: string; counterfactualPrompt?: string; readerLensNote?: string;
}>;

const MAX_ANCHORS = 3;
const REWRITE_BANNED_PHRASES = ['以下是为您重写', '修改后的完整版本', '完整改写稿', 'here is the rewritten'] as const;
// 与 modules/activity/views/assessment-values.ts 的开放作答双轨批注共用同一组硬守卫上限（测试锁定，防漂移）。
export const studioCritiqueAnchorCap = MAX_ANCHORS;
export const studioCritiqueBannedPhrases = REWRITE_BANNED_PHRASES;
const critiqueText = teachingSkillSections('studio-critique-skill');
const STUDIO_LAYER0 = critiqueText('role');
const STUDIO_LAYER1 = critiqueText('protocol');
const ACTION_PROMPTS: Record<StudioCritiqueAction, string> = {
  layered_critique: critiqueText('layered_critique'),
  specimen_dissection: critiqueText('specimen_dissection'),
  reader_lens: critiqueText('reader_lens'),
  pressure_test: critiqueText('pressure_test'),
};

function safeText(value: unknown, label: string, maxLen = 600): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maxLen) throw new Error(`精修技能输出字段无效：${label}。`);
  return value.trim();
}

const LOCAL_REWRITE_MARKERS = [
  '改成', '改为', '改写', '写成', '换成', '替换', '建议', '不如写', '可以写', '重写', '表述为', '改用', '换作',
  '改作', '不妨写', '评分', '得分', '答案是', '参考答案', 'rewrite', 'replace', 'rephrase', 'insteadof', 'howabout',
];

function assertNotGhostwriting(text: string, span?: string): void {
  const lower = text.toLowerCase();
  if (REWRITE_BANNED_PHRASES.some(phrase => lower.includes(phrase))) throw new Error('不能全文代写，请指出具体问题，再提一个引导修改的问题。');
  if (span) {
    const plain = lower.normalize('NFKC').replace(/[\s\p{Cf}]/gu, '');
    const score = Array.from(plain).some((char, i, chars) => char === '分' && /\d/u.test(chars[i - 1] ?? ''));
    if (score || LOCAL_REWRITE_MARKERS.some(marker => plain.includes(marker)) || copiesSelection(span, text)) {
      throw new Error('请只问一个反例问题，不代写、复述或打分。');
    }
  }
  const trimmed = text.trim(), len = Array.from(trimmed).length;
  const paragraphs = trimmed.split(/\r?\n\s*\r?\n+/).filter(p => Array.from(p.trim()).length >= 20);
  if (paragraphs.length > 1 && len >= 80) throw new Error('单次局部建议不得超过 1 个自然段，禁止全文代写。');
}

export function anchoredSpan(span: unknown, context: unknown): string | null {
  if (typeof span !== 'string' || typeof context !== 'string' || context.length > 1600) return null;
  const selected = span.trim();
  const length = Array.from(selected).length;
  return length >= 10 && length <= 240 && context.includes(selected) ? selected : null;
}

// 只计算实际复用的字串，短选区仍可收到完整问题。合并相交的三字片段，避免改几个字就绕过上限。
function copiesSelection(span: string, question: string) {
  const normalize = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{Z}\s]/gu, '');
  const source = Array.from(normalize(span));
  const output = normalize(question);
  const copied = new Set<number>();
  for (let i = 0; i + 2 < source.length; i++) {
    if (output.includes(source.slice(i, i + 3).join(''))) copied.add(i).add(i + 1).add(i + 2);
  }
  return copied.size > source.length / 4;
}

function pressureQuestion(raw: Record<string, unknown>, input: StudioCritiqueSkillInput) {
  const span = anchoredSpan(input.selectedSpan, input.draftBody);
  const question = safeText(raw.counterexampleQuestion, 'counterexampleQuestion', 100);
  if (!span || Object.keys(raw).length !== 1 || !/^[^?？。！!；;\r\n「“"」”：:]+[?？]$/u.test(question)) {
    throw new Error('只问一个边界问题。');
  }
  assertNotGhostwriting(question, span);
  return question;
}

export function readerLensName({ readerLens = 'reviewer', projectKind }: StudioCritiqueSkillInput) {
  if (readerLens === 'future_maintainer') return projectKind === 'code' ? '半年后维护者' : '半年后的自己';
  return readerLens === 'reviewer' ? '审稿人' : '外行读者';
}

export function buildStudioCritiquePrompt({ now, ...payload }: StudioCritiqueSkillInput): ComposedPrompt {
  if (payload.action === 'pressure_test' && !anchoredSpan(payload.selectedSpan, payload.draftBody)) {
    throw new Error('请在原稿中选取 10–240 字。');
  }
  const data = payload.action === 'reader_lens' ? { ...payload, readerLensName: readerLensName(payload) } : payload;
  return composePromptLayers({
    layer0: STUDIO_LAYER0, layer1: STUDIO_LAYER1,
    layer2Cards: [{ id: `studio-critique-${payload.action}`, title: `精修动作：${payload.action}`, prompt: ACTION_PROMPTS[payload.action] }],
    ...(now !== undefined ? { date: now } : { includeDate: false }),
    dataBlocks: [{ label: 'studio_critique_input', content: JSON.stringify(data), cache: 'dynamic' }],
  });
}

export const studioCritiqueSkillSpec: BackgroundSkill<StudioCritiqueSkillInput, StudioCritiqueSkillOutput> = {
  recipe: 'studio-critique-skill',
  id: 'studio-critique', mode: 'foreground', autoRepairRounds: 1,
  buildPrompt: input => [
    ...buildStudioCritiquePrompt(input).systemMessages,
    { role: 'user', content: `请执行 ${input.action}，严格输出 JSON。` },
  ],
  parse(raw, _rawText, input) {
    if (input.action === 'pressure_test') {
      return { action: input.action, counterexampleQuestion: pressureQuestion(raw, input) };
    }
    if (input.action === 'layered_critique') {
      const layer = raw.layer === 'macro' || raw.layer === 'meso' || raw.layer === 'micro' ? raw.layer : input.critiqueLayer ?? 'macro';
      if (!Array.isArray(raw.annotations) || raw.annotations.length < 1 || raw.annotations.length > MAX_ANCHORS) {
        throw new Error(`每轮红笔批注请选 1–${MAX_ANCHORS} 处。`);
      }
      const annotations = raw.annotations.map((entry, idx) => {
        const rec = isRecord(entry) ? entry : {};
        const quote = safeText(rec.quote, `annotations[${idx}].quote`, 240);
        const observation = safeText(rec.observation, `annotations[${idx}].observation`, 280);
        const promptQuestion = safeText(rec.promptQuestion, `annotations[${idx}].promptQuestion`, 200);
        assertNotGhostwriting(`${observation} ${promptQuestion}`);
        return { id: safeText(rec.id ?? `a-${idx + 1}`, 'id', 48), quote, observation, promptQuestion };
      });
      assertNotGhostwriting(annotations.map(a => `${a.observation} ${a.promptQuestion}`).join(' '));
      const codeSandboxSummary = typeof raw.codeSandboxSummary === 'string' && raw.codeSandboxSummary.trim()
        ? raw.codeSandboxSummary.trim().slice(0, 320) : undefined;
      const readabilityNotes = Array.isArray(raw.readabilityNotes)
        ? raw.readabilityNotes.slice(0, 3).map((item, idx) => safeText(item, `readabilityNotes[${idx}]`, 200)) : undefined;
      return {
        action: 'layered_critique', layer, annotations,
        ...(codeSandboxSummary ? { codeSandboxSummary } : {}), ...(readabilityNotes ? { readabilityNotes } : {}),
      };
    }
    if (input.action === 'specimen_dissection') {
      return {
        action: 'specimen_dissection', structuralContrast: safeText(raw.structuralContrast, 'structuralContrast', 400),
        counterfactualPrompt: safeText(raw.counterfactualPrompt, 'counterfactualPrompt', 240),
      };
    }
    const note = safeText(raw.readerLensNote, 'readerLensNote', 500);
    return {
      action: 'reader_lens',
      readerLensNote: input.projectKind === 'code' ? note : note.replaceAll('半年后维护者', '半年后的自己'),
    };
  },
};

export async function runStudioCritiqueSkill(
  input: StudioCritiqueSkillInput,
  runtime: {
    readonly provider: TeachingProvider; readonly transport?: CompletionTransport;
    readonly requestId?: string; readonly signal?: AbortSignal;
  },
): Promise<StudioCritiqueSkillOutput> {
  return (await runBackgroundSkill(studioCritiqueSkillSpec, input, runtime)).output;
}
