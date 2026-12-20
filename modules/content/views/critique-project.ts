import { factId, stableId } from '@mangekyo/kernel';
import {
  choice, compact, isPlainObject, jsonDeepEqual, list, opt, record, requireIso, text, ulidPattern,
} from './parse.ts';

export const studioProjectType = 'content.studioProject' as const;
export const studioProjectId = (id: string) => factId(ulidPattern.test(id) ? id : stableId(studioProjectType, id));
export const voiceHabitId = (id: string) => factId(stableId('content.voiceHabit', id));
export const STUDIO_PROJECT_EXCLUDED_FROM_COGNITION = true as const;
export const MAX_PRESSURE_TEST_QUESTIONS = 2;
export const MAX_ANCHOR_ANNOTATIONS_PER_ROUND = 3;
export const MAX_REWRITE_PARAGRAPHS = 1;
export const MIN_VOICE_HABIT_WORKS = 2;
export const studioProjectKinds = ['essay', 'code', 'research', 'project'] as const;
export const studioStages = ['brief', 'spine', 'draft'] as const;
export const critiqueLayers = ['macro', 'meso', 'micro'] as const;
export const critiqueSources = ['llm', 'fallback'] as const;
export const readerLenses = ['reviewer', 'layperson', 'future_maintainer'] as const;

export type StudioProjectKind = (typeof studioProjectKinds)[number];
export type StudioStage = (typeof studioStages)[number];
export type CritiqueLayer = (typeof critiqueLayers)[number];
export type CritiqueSource = (typeof critiqueSources)[number];
export type ReaderLens = (typeof readerLenses)[number];
export type StudioBrief = {
  readonly goal: string;
  readonly audience: string;
  readonly constraints: readonly string[];
  readonly pressureTestQuestions: readonly string[];
};
export type StudioSpine = {
  readonly thesisOrGoal: string;
  readonly structureNodes: readonly string[];
  readonly counterTensions: readonly string[];
  readonly pinned: true;
  readonly sticky: true;
  readonly lockedAt: string;
};
export type StudioAnchorAnnotation = {
  readonly id: string;
  readonly layer: CritiqueLayer;
  readonly quote: string;
  readonly observation: string;
  readonly promptQuestion: string;
  readonly lineRange?: readonly [number, number];
};
export type CodeSandboxSplit = {
  readonly passed: number;
  readonly total: number;
  readonly failedCases: readonly string[];
  readonly readabilityNotes: readonly string[];
};
export type StudioDraftRevision = {
  readonly version: number;
  readonly body: string;
  readonly createdAt: string;
  readonly critiqueLayer?: CritiqueLayer;
  readonly critiqueSource?: CritiqueSource;
  readonly annotations: readonly StudioAnchorAnnotation[];
  readonly codeSandbox?: CodeSandboxSplit;
};
export type MentorSpecimenDissection = {
  readonly specimenId: string;
  readonly specimenTitle: string;
  readonly mentorExcerpt: string;
  readonly learnerStuckExcerpt: string;
  readonly structuralContrast: string;
  readonly counterfactualPrompt: string;
  readonly tag: 'mentor_specimen';
};
export type VoiceHabitRecord = {
  readonly id: string;
  readonly trait: string;
  readonly guardrailNote: string;
  readonly evidenceProjectIds: readonly string[];
  readonly observedAt: string;
};
export type StudioProject = {
  readonly id: string;
  readonly title: string;
  readonly kind: StudioProjectKind;
  readonly excludeFromCognition: true;
  readonly purpose: readonly ['storage', 'teaching'];
  readonly stage: StudioStage;
  readonly brief: StudioBrief;
  readonly spine: StudioSpine | null;
  readonly drafts: readonly StudioDraftRevision[];
  readonly specimens: readonly MentorSpecimenDissection[];
  readonly activeLens: ReaderLens | null;
  readonly portfolioSaved: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
};
export type DraftRevisionDiff = {
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly added: readonly string[];
  readonly removed: readonly string[];
  readonly unchangedCount: number;
  readonly summary: string;
};
export type RewriteGuardResult = { readonly allowed: boolean; readonly ratio: number; readonly reason?: string };

const FULL_REWRITE_MARKERS = [
  '以下是为您重写', '修改后的完整版本', '完整改写稿', 'here is the rewritten', 'full rewritten version',
] as const;
const trimmed = (value: unknown, label: string) => text(value, label).trim();
const trimmedList = (items: readonly unknown[], label: string) => items.map(item => trimmed(item, label));
export const isStudioProjectExcludedFromCognition = (fact: { readonly type?: string; readonly value?: unknown }): boolean =>
  fact.type === studioProjectType || (isPlainObject(fact.value) && fact.value.excludeFromCognition === true);

export function createStudioProject(input: {
  readonly id: string;
  readonly title: string;
  readonly kind: StudioProjectKind;
  readonly goal: string;
  readonly audience?: string;
  readonly constraints?: readonly string[];
  readonly nowIso: string;
}): StudioProject {
  const now = requireIso(input.nowIso, '创建时间');
  return {
    id: trimmed(input.id, '作品标识'),
    title: trimmed(input.title, '作品标题'),
    kind: choice(input.kind, studioProjectKinds, '作品类型'),
    excludeFromCognition: STUDIO_PROJECT_EXCLUDED_FROM_COGNITION,
    purpose: ['storage', 'teaching'],
    stage: 'brief',
    brief: {
      goal: trimmed(input.goal, '开题目标'),
      audience: input.audience?.trim() ? trimmed(input.audience, '目标读者') : '同行读者',
      constraints: trimmedList(input.constraints ?? [], '约束条件'),
      pressureTestQuestions: [],
    },
    spine: null,
    drafts: [],
    specimens: [],
    activeLens: null,
    portfolioSaved: false,
    createdAt: now,
    updatedAt: now,
  };
}

export function lockStudioSpine(
  project: StudioProject,
  input: {
    readonly thesisOrGoal: string;
    readonly structureNodes: readonly string[];
    readonly counterTensions?: readonly string[];
    readonly nowIso: string;
  },
): StudioProject {
  const structureNodes = trimmedList(input.structureNodes, '结构节点');
  if (structureNodes.length < 2) throw new Error('v0-spine 至少需要 2 个结构节点或模块边界。');
  const lockedAt = requireIso(input.nowIso, '定骨时间');
  return {
    ...project,
    stage: project.drafts.length > 0 ? 'draft' : 'spine',
    updatedAt: lockedAt,
    spine: {
      thesisOrGoal: trimmed(input.thesisOrGoal, '核心论点或模块目标'),
      structureNodes,
      counterTensions: trimmedList(input.counterTensions ?? [], '反方张力'),
      pinned: true,
      sticky: true,
      lockedAt,
    },
  };
}

export function isUnchangedDraftSubmission(
  project: StudioProject,
  body: unknown,
  codeSandbox?: CodeSandboxSplit,
): boolean {
  const latest = project.drafts.at(-1);
  if (!latest || typeof body !== 'string') return false;
  return latest.body === body && jsonDeepEqual(latest.codeSandbox ?? null, codeSandbox ?? null);
}

export function appendDraftRevision(
  project: StudioProject,
  input: {
    readonly body: string;
    readonly nowIso: string;
    readonly codeSandbox?: CodeSandboxSplit;
  },
): StudioProject {
  if (!project.spine?.pinned) throw new Error('写正文或敲代码前，请先锁定 pinned v0-spine 基线。');
  const createdAt = requireIso(input.nowIso, '修订时间');
  const body = text(input.body, '作品草稿');
  if (isUnchangedDraftSubmission(project, body, input.codeSandbox)) return project;
  const rev: StudioDraftRevision = {
    version: project.drafts.length,
    body,
    createdAt,
    annotations: [],
    ...compact({ codeSandbox: input.codeSandbox }),
  };
  return { ...project, stage: 'draft', drafts: [...project.drafts, rev], updatedAt: createdAt };
}

export function noFullRewriteGuard(draftBody: string, feedbackText: string): RewriteGuardResult {
  const [cleanDraft, cleanFeedback] = [draftBody.trim(), feedbackText.trim()];
  if (!cleanDraft || !cleanFeedback) return { allowed: true, ratio: 0 };
  if (FULL_REWRITE_MARKERS.some(marker => cleanFeedback.toLowerCase().includes(marker)))
    return { allowed: false, ratio: 1, reason: '不能全文代写，请指出具体问题，再提一个引导修改的问题。' };
  const [draftChars, feedbackChars] = [Array.from(cleanDraft).length, Array.from(cleanFeedback).length];
  const charRatio = draftChars > 0 ? feedbackChars / draftChars : 0;
  if (
    cleanFeedback.split(/\r?\n\s*\r?\n+/).filter(p => Array.from(p.trim()).length >= 20).length > MAX_REWRITE_PARAGRAPHS &&
    feedbackChars >= 80
  ) {
    return { allowed: false, ratio: Number(Math.min(1, charRatio).toFixed(3)), reason: '单次局部建议不得超过 1 个自然段，禁止全文代写。' };
  }
  const copied = cleanFeedback.includes(cleanDraft);
  return copied
    ? { allowed: false, ratio: 1, reason: '请只摘录需要讨论的句段，避免整篇复制原稿。' }
    : { allowed: true, ratio: Number(Math.min(1, charRatio).toFixed(3)) };
}

export function allowedNextCritiqueLayers(project: StudioProject): readonly CritiqueLayer[] {
  const seen = new Set(project.drafts.flatMap(d => [...(d.critiqueLayer ? [d.critiqueLayer] : []), ...d.annotations.map(n => n.layer)]));
  // 同一稿只保留最近一轮批注。已通过的层级也证明此前的层级已完成。
  if (seen.has('meso') || seen.has('micro')) return critiqueLayers;
  return seen.has('macro') ? ['macro', 'meso'] : ['macro'];
}

export function critiqueOrderMessage(allowed: readonly CritiqueLayer[]) {
  const choices = allowed.map(key => LAYER_LABELS[key]).join('、');
  return `红笔批注按「结构 → 段落 → 字句」的顺序进行，这一轮可以选${choices}。`;
}

export function applyLayeredCritique(
  project: StudioProject,
  input: {
    readonly layer: CritiqueLayer;
    readonly annotations: readonly StudioAnchorAnnotation[];
    readonly critiqueSource?: CritiqueSource;
    readonly nowIso: string;
  },
): StudioProject {
  if (!project.drafts.length) throw new Error('请先保存草稿，再请求红笔批注。');
  const layer = choice(input.layer, critiqueLayers, '精修层级');
  const critiqueSource = opt(input.critiqueSource, s => choice(s, critiqueSources, '批注来源'));
  const allowed = allowedNextCritiqueLayers(project);
  if (!allowed.includes(layer)) throw new Error(critiqueOrderMessage(allowed));
  if (input.annotations.length < 1 || input.annotations.length > MAX_ANCHOR_ANNOTATIONS_PER_ROUND)
    throw new Error(`每轮红笔批注请选 1–${MAX_ANCHOR_ANNOTATIONS_PER_ROUND} 处。`);
  const { critiqueSource: _prevSource, ...latest } = project.drafts.at(-1)!;
  const checkGuard = (feedback: string) => {
    const res = noFullRewriteGuard(latest.body, feedback);
    if (!res.allowed) throw new Error(res.reason ?? '禁止全文代写。');
  };
  checkGuard(input.annotations.map(item => `${item.observation} ${item.promptQuestion}`).join('\n'));
  const normalized: StudioAnchorAnnotation[] = input.annotations.map((item, idx) => {
    const [observation, promptQuestion] = [trimmed(item.observation, '诊断观察'), trimmed(item.promptQuestion, '精修追问')];
    checkGuard(`${observation} ${promptQuestion}`);
    return {
      id: trimmed(item.id || `anchor-${layer}-${idx + 1}`, '批注编号'),
      layer,
      quote: trimmed(item.quote, '批注原文'),
      observation,
      promptQuestion,
      ...compact({ lineRange: item.lineRange }),
    };
  });
  return {
    ...project,
    drafts: [
      ...project.drafts.slice(0, -1),
      { ...latest, critiqueLayer: layer, ...compact({ critiqueSource }), annotations: normalized },
    ],
    updatedAt: requireIso(input.nowIso, '批注时间'),
  };
}

export function computeDraftRevisionDiff(fromDraft: StudioDraftRevision, toDraft: StudioDraftRevision): DraftRevisionDiff {
  const [prevLines, nextLines] = [fromDraft.body.split(/\r?\n/), toDraft.body.split(/\r?\n/)];
  const [prevSet, nextSet] = [new Set(prevLines), new Set(nextLines)];
  const added = nextLines.filter(line => line.trim().length > 0 && !prevSet.has(line));
  const removed = prevLines.filter(line => line.trim().length > 0 && !nextSet.has(line));
  const unchangedCount = nextLines.filter(line => prevSet.has(line)).length;
  return {
    fromVersion: fromDraft.version,
    toVersion: toDraft.version,
    added,
    removed,
    unchangedCount,
    summary: `v${fromDraft.version} → v${toDraft.version}：新增 ${added.length} 行，删改 ${removed.length} 行，保留 ${unchangedCount} 行。`,
  };
}

export function attachMentorSpecimen(project: StudioProject, specimen: MentorSpecimenDissection, nowIso: string): StudioProject {
  if (specimen.tag !== 'mentor_specimen') throw new Error('大师范本解剖必须携带 mentor_specimen 标注。');
  return {
    ...project,
    updatedAt: requireIso(nowIso, '更新时间'),
    specimens: [
      ...project.specimens,
      {
        specimenId: trimmed(specimen.specimenId, '范本标识'),
        specimenTitle: trimmed(specimen.specimenTitle, '范本标题'),
        mentorExcerpt: trimmed(specimen.mentorExcerpt, '大师切面'),
        learnerStuckExcerpt: trimmed(specimen.learnerStuckExcerpt, '卡点段落'),
        structuralContrast: trimmed(specimen.structuralContrast, '结构对比'),
        counterfactualPrompt: trimmed(specimen.counterfactualPrompt, '反事实追问'),
        tag: 'mentor_specimen',
      },
    ],
  };
}

export const setReaderLens = (project: StudioProject, lens: ReaderLens | null, nowIso: string): StudioProject => ({
  ...project,
  activeLens: lens === null ? null : choice(lens, readerLenses, '读者视角'),
  updatedAt: requireIso(nowIso, '更新时间'),
});

export function markPortfolioSaved(project: StudioProject, nowIso: string): StudioProject {
  if (!project.drafts.length) throw new Error('至少完成一稿后才能沉淀至个人作品集。');
  return { ...project, portfolioSaved: true, updatedAt: requireIso(nowIso, '沉淀时间') };
}

export function recordVoiceHabit(
  existing: readonly VoiceHabitRecord[],
  candidate: Omit<VoiceHabitRecord, 'evidenceProjectIds'> & { readonly evidenceProjectIds: readonly string[] },
): readonly VoiceHabitRecord[] {
  const uniqueProjects = [...new Set(trimmedList(candidate.evidenceProjectIds, '作品标识'))];
  if (uniqueProjects.length < MIN_VOICE_HABIT_WORKS) throw new Error(`声音护栏习气须跨 ≥${MIN_VOICE_HABIT_WORKS} 件独立作品才可记录。`);
  const entry: VoiceHabitRecord = {
    id: trimmed(candidate.id, '习气标识'),
    trait: trimmed(candidate.trait, '表达习气'),
    guardrailNote: trimmed(candidate.guardrailNote, '声音护栏说明'),
    evidenceProjectIds: uniqueProjects,
    observedAt: requireIso(candidate.observedAt, '记录时间'),
  };
  return [...existing.filter(item => item.id !== entry.id), entry];
}

const KIND_LABELS: Record<StudioProjectKind, string> = { essay: '作文与论述', code: '编程项目', research: '研究报告', project: '综合作品' };
const STAGE_LABELS: Record<StudioStage, string> = { brief: '开题简报', spine: '已定主干', draft: '正文打磨' };
const LAYER_LABELS: Record<CritiqueLayer, string> = { macro: '结构', meso: '段落', micro: '字句' };

export function buildStudioSummaryMarkdown(project: StudioProject): string {
  const latest = project.drafts.at(-1);
  return [
    `### ${project.title} · ${KIND_LABELS[project.kind] ?? '作品'}`,
    `- 阶段：${STAGE_LABELS[project.stage] ?? project.stage} · 已保存 ${project.drafts.length} 版 · 独立创作，不计入复习考核`,
    `- 目标：${project.brief.goal}`,
    project.spine ? `- **已定主干**：${project.spine.thesisOrGoal}` : '',
    latest?.annotations.length ? `- 最近一轮红笔批注（${LAYER_LABELS[latest.critiqueLayer ?? 'macro']}）：${latest.annotations.length} 处` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

export function applyStudioProjectAction(
  current: StudioProject | undefined,
  input: Record<string, unknown>,
  nowIso: string,
  fallbackId: string,
): StudioProject {
  const op = String(input.op ?? 'create');
  const toStrings = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);
  if (op === 'create') {
    return createStudioProject({
      id: typeof input.id === 'string' && input.id.trim() ? input.id.trim() : fallbackId,
      title: String(input.title ?? ''),
      kind: (input.kind as StudioProjectKind) ?? 'essay',
      goal: String(input.goal ?? ''),
      constraints: toStrings(input.constraints),
      nowIso,
      ...compact({ audience: typeof input.audience === 'string' ? input.audience : undefined }),
    });
  }
  if (!current) throw new Error('未找到目标作品。');
  switch (op) {
    case 'lock_spine':
      return lockStudioSpine(current, {
        thesisOrGoal: String(input.thesisOrGoal ?? ''),
        structureNodes: toStrings(input.structureNodes),
        counterTensions: toStrings(input.counterTensions),
        nowIso,
      });
    case 'draft':
      return appendDraftRevision(current, { body: typeof input.body === 'string' ? input.body : '', nowIso });
    case 'critique':
      return applyLayeredCritique(current, {
        layer: (input.layer as CritiqueLayer) ?? 'macro',
        annotations: Array.isArray(input.annotations) ? (input.annotations as StudioAnchorAnnotation[]) : [],
        ...compact({ critiqueSource: opt(input.critiqueSource, s => choice(s, critiqueSources, '批注来源')) }),
        nowIso,
      });
    case 'specimen':
      return attachMentorSpecimen(current, input.specimen as MentorSpecimenDissection, nowIso);
    case 'lens':
      return setReaderLens(current, (input.lens as ReaderLens | null) ?? null, nowIso);
    case 'portfolio':
      return markPortfolioSaved(current, nowIso);
    default:
      throw new Error(`未知作品操作：${op}。`);
  }
}

export function parseStudioProject(value: unknown): StudioProject {
  const raw = record(value);
  if (raw.excludeFromCognition !== true) throw new Error('开放作品必须声明 excludeFromCognition: true。');
  const textList = (items: unknown, label: string) => list(items).map(item => text(item, label));
  const briefRaw = record(raw.brief);
  const pressureTestQuestions = textList(briefRaw.pressureTestQuestions, '压测问题');
  if (pressureTestQuestions.length > MAX_PRESSURE_TEST_QUESTIONS) throw new Error('开题压测问题超过上限。');
  const spineRaw = raw.spine == null ? null : record(raw.spine);
  const drafts: StudioDraftRevision[] = list(raw.drafts).map((item, idx) => {
    const d = record(item);
    return {
      version: typeof d.version === 'number' ? d.version : idx,
      body: text(d.body, '草稿正文'),
      createdAt: requireIso(d.createdAt, '草稿时间'),
      annotations: list(d.annotations).map(note => {
        const n = record(note);
        return {
          id: text(n.id, '批注编号'),
          layer: choice(n.layer, critiqueLayers, '批注层级'),
          quote: text(n.quote, '批注原文'),
          observation: text(n.observation, '诊断观察'),
          promptQuestion: text(n.promptQuestion, '精修追问'),
        };
      }),
      ...compact({
        critiqueLayer: opt(d.critiqueLayer, l => choice(l, critiqueLayers, '批注层级')),
        critiqueSource: opt(d.critiqueSource, s => choice(s, critiqueSources, '批注来源')),
      }),
    };
  });
  return {
    id: text(raw.id, '作品标识'),
    title: text(raw.title, '作品标题'),
    kind: choice(raw.kind, studioProjectKinds, '作品类型'),
    excludeFromCognition: true,
    purpose: ['storage', 'teaching'],
    stage: choice(raw.stage, studioStages, '作品阶段'),
    brief: {
      goal: text(briefRaw.goal, '开题目标'),
      audience: text(briefRaw.audience, '目标读者'),
      constraints: textList(briefRaw.constraints, '约束条件'),
      pressureTestQuestions,
    },
    spine: spineRaw
      ? {
          thesisOrGoal: text(spineRaw.thesisOrGoal, '核心论点'),
          structureNodes: textList(spineRaw.structureNodes, '结构节点'),
          counterTensions: textList(spineRaw.counterTensions, '反方张力'),
          pinned: true,
          sticky: true,
          lockedAt: requireIso(spineRaw.lockedAt, '定骨时间'),
        }
      : null,
    drafts,
    specimens: Array.isArray(raw.specimens) ? (raw.specimens as readonly MentorSpecimenDissection[]) : [],
    activeLens: raw.activeLens == null ? null : choice(raw.activeLens, readerLenses, '读者视角'),
    portfolioSaved: raw.portfolioSaved === true,
    createdAt: requireIso(raw.createdAt, '创建时间'),
    updatedAt: requireIso(raw.updatedAt, '更新时间'),
  };
}
