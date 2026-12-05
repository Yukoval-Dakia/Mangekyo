import {
  composePromptLayers,
  runStructuredSkill,
  type ComposedPrompt,
  type StructuredSkillSpec,
} from '@mangekyo/executor-agent-platform';
import type { CompletionTransport, TeachingProvider } from '@mangekyo/executor-llm-transport';

export type StudioCritiqueAction =
  | 'pressure_test'
  | 'layered_critique'
  | 'specimen_dissection'
  | 'reader_lens';

export type StudioCritiqueSkillInput = {
  readonly action: StudioCritiqueAction;
  readonly projectKind: 'essay' | 'code' | 'research' | 'project';
  readonly title: string;
  readonly briefGoal: string;
  readonly spineSummary?: string;
  readonly draftBody?: string;
  readonly critiqueLayer?: 'macro' | 'meso' | 'micro';
  readonly readerLens?: 'reviewer' | 'layperson' | 'future_maintainer';
  readonly mentorExcerpt?: string;
  readonly learnerStuckExcerpt?: string;
  readonly codeSandboxReport?: {
    readonly passed: number;
    readonly total: number;
    readonly failedCases: readonly string[];
  };
  readonly now?: Date | string;
};

export type StudioCritiqueSkillOutput = {
  readonly action: StudioCritiqueAction;
  readonly pressureTestQuestions?: readonly string[];
  readonly layer?: 'macro' | 'meso' | 'micro';
  readonly annotations?: readonly {
    readonly id: string;
    readonly quote: string;
    readonly observation: string;
    readonly promptQuestion: string;
  }[];
  readonly codeSandboxSummary?: string;
  readonly readabilityNotes?: readonly string[];
  readonly structuralContrast?: string;
  readonly counterfactualPrompt?: string;
  readonly readerLensNote?: string;
};

const MAX_ANCHORS = 3;
const REWRITE_BANNED_PHRASES = [
  '以下是为您重写',
  '修改后的完整版本',
  '完整改写稿',
  'here is the rewritten',
] as const;

const STUDIO_LAYER0_CONSTITUTION = [
  '你是万花筒开放作品精修工作室的同侪编辑与结构教练。',
  '严禁替学习者全文代写、严禁洗成模板腔，所有反馈必须保留学习者的个人声音。',
  '分层红笔严格按 Macro（结构/立意/边界）→ Meso（段间逻辑/模块耦合）→ Micro（字句/命名）推进。',
  '每轮红笔硬顶最多 3 处最高杠杆锚点批注，每处只给精确摘录 + 诊断观察 + 1 个反问，不给整段改写。',
  '编程项目必须把单测运行结果（事实）与可读性/边界点评（判断）分栏输出。',
].join('\n');

const STUDIO_LAYER1_RHYTHM = [
  '输出必须是严格合法的 JSON 对象，不加多余解释文本。',
  '开题压测最多提出 2 个直击要害的问题，帮助学习者锁定 pinned v0-spine。',
  '读者透镜只能由单一同伴以指定视角转述，不切人格、不评分数。',
].join('\n');

function safeText(value: unknown, label: string, maxLen = 600): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maxLen) {
    throw new Error(`精修技能输出字段无效：${label}。`);
  }
  return value.trim();
}

function assertNotGhostwriting(draftBody: string | undefined, text: string): void {
  const lower = text.toLowerCase();
  if (REWRITE_BANNED_PHRASES.some(phrase => lower.includes(phrase))) {
    throw new Error('检测到全文代写倾向，请改为锚点诊断与反问。');
  }
  const trimmed = text.trim();
  const paragraphs = trimmed.split(/\r?\n\s*\r?\n+/).filter(p => Array.from(p.trim()).length >= 20);
  if (paragraphs.length > 1 && Array.from(trimmed).length >= 80) {
    throw new Error('单次局部建议不得超过 1 个自然段，禁止全文代写。');
  }
  if (draftBody && Array.from(draftBody.trim()).length >= 80 && Array.from(trimmed).length >= 60 && Array.from(trimmed).length > Array.from(draftBody.trim()).length * 0.25) {
    throw new Error('单轮或单条批注超过原稿 25% 上限，请压缩为简短锚点观察与追问（或仅走 L2 局部 Diff）。');
  }
}

export function buildStudioCritiquePrompt(input: StudioCritiqueSkillInput): ComposedPrompt {
  const dynamicPayload = JSON.stringify({
    action: input.action,
    projectKind: input.projectKind,
    title: input.title,
    briefGoal: input.briefGoal,
    ...(input.spineSummary ? { spineSummary: input.spineSummary } : {}),
    ...(input.draftBody ? { draftBody: input.draftBody } : {}),
    ...(input.critiqueLayer ? { critiqueLayer: input.critiqueLayer } : {}),
    ...(input.readerLens ? { readerLens: input.readerLens } : {}),
    ...(input.mentorExcerpt ? { mentorExcerpt: input.mentorExcerpt } : {}),
    ...(input.learnerStuckExcerpt ? { learnerStuckExcerpt: input.learnerStuckExcerpt } : {}),
    ...(input.codeSandboxReport ? { codeSandboxReport: input.codeSandboxReport } : {}),
  });
  return composePromptLayers({
    layer0: STUDIO_LAYER0_CONSTITUTION,
    layer1: STUDIO_LAYER1_RHYTHM,
    layer2Cards: [
      {
        id: `studio-critique-${input.action}`,
        title: `精修动作：${input.action}`,
        prompt:
          input.action === 'pressure_test'
            ? '返回 JSON: {"pressureTestQuestions": string[]}（1-2条定向压测问题）。'
            : input.action === 'layered_critique'
              ? '返回 JSON: {"layer":"macro|meso|micro","annotations":[{"id","quote","observation","promptQuestion"}],"codeSandboxSummary"?:string,"readabilityNotes"?:string[]}（annotations 最多 3 条，严禁全文改写）。'
              : input.action === 'specimen_dissection'
                ? '返回 JSON: {"structuralContrast":string,"counterfactualPrompt":string}（双栏反事实结构解剖）。'
                : '返回 JSON: {"readerLensNote":string}（按指定读者透镜用单一同伴口吻转述读后感）。',
      },
    ],
    ...(input.now !== undefined ? { date: input.now } : { includeDate: false }),
    dataBlocks: [{ label: 'studio_critique_input', content: dynamicPayload, cache: 'dynamic' }],
  });
}

export const studioCritiqueSkillSpec: StructuredSkillSpec<
  StudioCritiqueSkillInput,
  StudioCritiqueSkillOutput
> = {
  id: 'studio-critique',
  mode: 'foreground',
  autoRepairRounds: 1,
  buildPrompt(input) {
    const composed = buildStudioCritiquePrompt(input);
    return [
      ...composed.systemMessages.map(msg => ({ role: 'system' as const, content: msg.content })),
      { role: 'user', content: `请执行 ${input.action}，严格输出 JSON。` },
    ];
  },
  parse(raw, _rawText, input) {
    if (input.action === 'pressure_test') {
      if (!Array.isArray(raw.pressureTestQuestions) || raw.pressureTestQuestions.length < 1 || raw.pressureTestQuestions.length > 2) {
        throw new Error('开题压测必须返回 1–2 个问题。');
      }
      return {
        action: 'pressure_test',
        pressureTestQuestions: raw.pressureTestQuestions.map((q, idx) => safeText(q, `pressureTestQuestions[${idx}]`, 240)),
      };
    }
    if (input.action === 'layered_critique') {
      const layer = raw.layer === 'macro' || raw.layer === 'meso' || raw.layer === 'micro'
        ? raw.layer
        : input.critiqueLayer ?? 'macro';
      if (!Array.isArray(raw.annotations) || raw.annotations.length < 1 || raw.annotations.length > MAX_ANCHORS) {
        throw new Error(`分层红笔必须返回 1–${MAX_ANCHORS} 条锚点批注。`);
      }
      const annotations = raw.annotations.map((entry, idx) => {
        const rec = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>;
        const quote = safeText(rec.quote, `annotations[${idx}].quote`, 240);
        const observation = safeText(rec.observation, `annotations[${idx}].observation`, 280);
        const promptQuestion = safeText(rec.promptQuestion, `annotations[${idx}].promptQuestion`, 200);
        assertNotGhostwriting(input.draftBody, `${observation} ${promptQuestion}`);
        return { id: safeText(rec.id ?? `a-${idx + 1}`, 'id', 48), quote, observation, promptQuestion };
      });
      assertNotGhostwriting(input.draftBody, annotations.map(a => `${a.observation} ${a.promptQuestion}`).join(' '));
      const codeSandboxSummary = typeof raw.codeSandboxSummary === 'string' && raw.codeSandboxSummary.trim()
        ? raw.codeSandboxSummary.trim().slice(0, 320)
        : undefined;
      const readabilityNotes = Array.isArray(raw.readabilityNotes)
        ? raw.readabilityNotes.slice(0, 3).map((item, idx) => safeText(item, `readabilityNotes[${idx}]`, 200))
        : undefined;
      return {
        action: 'layered_critique',
        layer,
        annotations,
        ...(codeSandboxSummary ? { codeSandboxSummary } : {}),
        ...(readabilityNotes ? { readabilityNotes } : {}),
      };
    }
    if (input.action === 'specimen_dissection') {
      return {
        action: 'specimen_dissection',
        structuralContrast: safeText(raw.structuralContrast, 'structuralContrast', 400),
        counterfactualPrompt: safeText(raw.counterfactualPrompt, 'counterfactualPrompt', 240),
      };
    }
    return {
      action: 'reader_lens',
      readerLensNote: safeText(raw.readerLensNote, 'readerLensNote', 500),
    };
  },
};

export async function runStudioCritiqueSkill(
  input: StudioCritiqueSkillInput,
  runtime: {
    readonly provider: TeachingProvider;
    readonly transport?: CompletionTransport;
    readonly requestId?: string;
    readonly signal?: AbortSignal;
  },
): Promise<StudioCritiqueSkillOutput> {
  const result = await runStructuredSkill(studioCritiqueSkillSpec, input, {
    provider: runtime.provider,
    ...(runtime.transport ? { transport: runtime.transport } : {}),
    ...(runtime.requestId ? { requestId: runtime.requestId } : {}),
    ...(runtime.signal ? { signal: runtime.signal } : {}),
    stream: false,
  });
  return result.output;
}
