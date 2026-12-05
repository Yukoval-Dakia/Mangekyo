import { choice, list, record, requireIso, text } from './parse.ts';

export const studioProjectType = 'content.studioProject' as const;
export const STUDIO_PROJECT_EXCLUDED_FROM_COGNITION = true as const;
export const MAX_PRESSURE_TEST_QUESTIONS = 2;
export const MAX_ANCHOR_ANNOTATIONS_PER_ROUND = 3;
export const MAX_REWRITE_RATIO = 0.25;
export const MAX_REWRITE_PARAGRAPHS = 1;
export const MIN_VOICE_HABIT_WORKS = 2;

export const studioProjectKinds = ['essay', 'code', 'research', 'project'] as const;
export type StudioProjectKind = (typeof studioProjectKinds)[number];

export const studioStages = ['brief', 'spine', 'draft'] as const;
export type StudioStage = (typeof studioStages)[number];

export const critiqueLayers = ['macro', 'meso', 'micro'] as const;
export type CritiqueLayer = (typeof critiqueLayers)[number];

export const readerLenses = ['reviewer', 'layperson', 'future_maintainer'] as const;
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

export type RewriteGuardResult = {
  readonly allowed: boolean;
  readonly ratio: number;
  readonly reason?: string;
};

const FULL_REWRITE_MARKERS = [
  '以下是为您重写',
  '修改后的完整版本',
  '完整改写稿',
  'here is the rewritten',
  'full rewritten version',
] as const;

export function isStudioProjectExcludedFromCognition(fact: {
  readonly type?: string;
  readonly value?: unknown;
}): boolean {
  if (fact.type === studioProjectType) return true;
  if (fact.value && typeof fact.value === 'object' && !Array.isArray(fact.value)) {
    const rec = fact.value as Record<string, unknown>;
    if (rec.excludeFromCognition === true) return true;
  }
  return false;
}

export function createStudioProject(input: {
  readonly id: string;
  readonly title: string;
  readonly kind: StudioProjectKind;
  readonly goal: string;
  readonly audience?: string;
  readonly constraints?: readonly string[];
  readonly nowIso: string;
}): StudioProject {
  const id = text(input.id, '作品标识').trim();
  const title = text(input.title, '作品标题').trim();
  const kind = choice(input.kind, studioProjectKinds, '作品类型');
  const goal = text(input.goal, '开题目标').trim();
  const audience = input.audience?.trim() ? text(input.audience, '目标读者').trim() : '同行读者';
  const constraints = (input.constraints ?? []).map(item => text(item, '约束条件').trim());
  const now = requireIso(input.nowIso, '创建时间');
  return {
    id,
    title,
    kind,
    excludeFromCognition: STUDIO_PROJECT_EXCLUDED_FROM_COGNITION,
    purpose: ['storage', 'teaching'],
    stage: 'brief',
    brief: { goal, audience, constraints, pressureTestQuestions: [] },
    spine: null,
    drafts: [],
    specimens: [],
    activeLens: null,
    portfolioSaved: false,
    createdAt: now,
    updatedAt: now,
  };
}

export function recordPressureTestChallenge(
  project: StudioProject,
  question: string,
  nowIso: string,
): StudioProject {
  if (project.stage !== 'brief') {
    throw new Error('仅在开题简报阶段可进行定骨前压测。');
  }
  if (project.brief.pressureTestQuestions.length >= MAX_PRESSURE_TEST_QUESTIONS) {
    throw new Error(`定骨前定向压测最多 ${MAX_PRESSURE_TEST_QUESTIONS} 刀。`);
  }
  const cleanQuestion = text(question, '压测问题').trim();
  const updatedAt = requireIso(nowIso, '更新时间');
  return {
    ...project,
    brief: {
      ...project.brief,
      pressureTestQuestions: [...project.brief.pressureTestQuestions, cleanQuestion],
    },
    updatedAt,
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
  const thesisOrGoal = text(input.thesisOrGoal, '核心论点或模块目标').trim();
  const structureNodes = input.structureNodes.map(node => text(node, '结构节点').trim());
  if (structureNodes.length < 2) {
    throw new Error('v0-spine 至少需要 2 个结构节点或模块边界。');
  }
  const counterTensions = (input.counterTensions ?? []).map(item => text(item, '反方张力').trim());
  const lockedAt = requireIso(input.nowIso, '定骨时间');
  return {
    ...project,
    stage: project.drafts.length > 0 ? 'draft' : 'spine',
    spine: {
      thesisOrGoal,
      structureNodes,
      counterTensions,
      pinned: true,
      sticky: true,
      lockedAt,
    },
    updatedAt: lockedAt,
  };
}

export function appendDraftRevision(
  project: StudioProject,
  input: {
    readonly body: string;
    readonly nowIso: string;
    readonly codeSandbox?: CodeSandboxSplit;
  },
): StudioProject {
  if (!project.spine?.pinned) {
    throw new Error('写正文或敲代码前，请先锁定 pinned v0-spine 基线。');
  }
  const body = text(input.body, '作品草稿');
  const createdAt = requireIso(input.nowIso, '修订时间');
  const version = project.drafts.length;
  const revision: StudioDraftRevision = {
    version,
    body,
    createdAt,
    annotations: [],
    ...(input.codeSandbox ? { codeSandbox: input.codeSandbox } : {}),
  };
  return {
    ...project,
    stage: 'draft',
    drafts: [...project.drafts, revision],
    updatedAt: createdAt,
  };
}

function normalizeTokens(input: string): readonly string[] {
  return input
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * Rejects ghostwriting / full-text rewrites that exceed 1 paragraph or replace >25%
 * of the learner's draft, or emit whole-draft rewrite wrappers.
 */
export function noFullRewriteGuard(draftBody: string, feedbackText: string): RewriteGuardResult {
  const cleanDraft = draftBody.trim();
  const cleanFeedback = feedbackText.trim();
  if (!cleanDraft || !cleanFeedback) {
    return { allowed: true, ratio: 0 };
  }
  const lowerFeedback = cleanFeedback.toLowerCase();
  if (FULL_REWRITE_MARKERS.some(marker => lowerFeedback.includes(marker))) {
    return {
      allowed: false,
      ratio: 1,
      reason: '默认禁止全文代写；请改为锚点诊断与反问。',
    };
  }
  const draftTokens = normalizeTokens(cleanDraft);
  const feedbackTokens = normalizeTokens(cleanFeedback);
  const draftChars = Array.from(cleanDraft).length;
  const feedbackChars = Array.from(cleanFeedback).length;
  const charRatio = draftChars > 0 ? feedbackChars / draftChars : 0;
  const substantiveParagraphs = cleanFeedback.split(/\r?\n\s*\r?\n+/).filter(p => Array.from(p.trim()).length >= 20);
  if (substantiveParagraphs.length > MAX_REWRITE_PARAGRAPHS && feedbackChars >= 80) {
    return {
      allowed: false,
      ratio: Number(Math.min(1, charRatio).toFixed(3)),
      reason: '单次局部建议不得超过 1 个自然段，禁止全文代写。',
    };
  }

  let overlap = 0;
  if (draftTokens.length > 0) {
    const draftSet = new Set(draftTokens);
    for (const token of feedbackTokens) {
      if (draftSet.has(token)) overlap += 1;
    }
  }
  const tokenOverlapRatio = draftTokens.length > 0 ? overlap / draftTokens.length : 0;
  const effectiveRatio = Math.min(1, Math.max(tokenOverlapRatio, charRatio));

  if (effectiveRatio > MAX_REWRITE_RATIO && feedbackChars >= 60) {
    return {
      allowed: false,
      ratio: Number(effectiveRatio.toFixed(3)),
      reason: '单条或单轮反馈改写比例超过 25% 上限，禁止替学习者全文代写。',
    };
  }
  return { allowed: true, ratio: Number(effectiveRatio.toFixed(3)) };
}

export function allowedNextCritiqueLayers(project: StudioProject): readonly CritiqueLayer[] {
  const seen = new Set<CritiqueLayer>();
  for (const draft of project.drafts) {
    if (draft.critiqueLayer) seen.add(draft.critiqueLayer);
    for (const note of draft.annotations) seen.add(note.layer);
  }
  if (!seen.has('macro')) return ['macro'];
  if (!seen.has('meso')) return ['macro', 'meso'];
  return ['macro', 'meso', 'micro'];
}

export function applyLayeredCritique(
  project: StudioProject,
  input: {
    readonly layer: CritiqueLayer;
    readonly annotations: readonly StudioAnchorAnnotation[];
    readonly nowIso: string;
  },
): StudioProject {
  if (project.drafts.length === 0) {
    throw new Error('尚无草稿版本，无法附加分层红笔批注。');
  }
  const layer = choice(input.layer, critiqueLayers, '精修层级');
  const allowed = allowedNextCritiqueLayers(project);
  if (!allowed.includes(layer)) {
    throw new Error(`分层红笔须遵循 Macro → Meso → Micro 顺序，当前可选：${allowed.join(' / ')}。`);
  }
  if (input.annotations.length < 1 || input.annotations.length > MAX_ANCHOR_ANNOTATIONS_PER_ROUND) {
    throw new Error(`每轮红笔硬顶 1–${MAX_ANCHOR_ANNOTATIONS_PER_ROUND} 处最高杠杆锚点批注。`);
  }
  const latest = project.drafts[project.drafts.length - 1]!;
  const combinedFeedback = input.annotations.map(item => `${item.observation} ${item.promptQuestion}`).join('\n');
  const combinedGuard = noFullRewriteGuard(latest.body, combinedFeedback);
  if (!combinedGuard.allowed) {
    throw new Error(combinedGuard.reason ?? '禁止全文代写。');
  }
  const normalized: StudioAnchorAnnotation[] = input.annotations.map((item, idx) => {
    const id = text(item.id || `anchor-${layer}-${idx + 1}`, '锚点标识').trim();
    const quote = text(item.quote, '锚点摘录').trim();
    const observation = text(item.observation, '诊断观察').trim();
    const promptQuestion = text(item.promptQuestion, '精修追问').trim();
    const guard = noFullRewriteGuard(latest.body, `${observation} ${promptQuestion}`);
    if (!guard.allowed) {
      throw new Error(guard.reason ?? '禁止全文代写。');
    }
    return {
      id,
      layer,
      quote,
      observation,
      promptQuestion,
      ...(item.lineRange ? { lineRange: item.lineRange } : {}),
    };
  });
  const updatedDraft: StudioDraftRevision = {
    ...latest,
    critiqueLayer: layer,
    annotations: normalized,
  };
  return {
    ...project,
    drafts: [...project.drafts.slice(0, -1), updatedDraft],
    updatedAt: requireIso(input.nowIso, '批注时间'),
  };
}

export function computeDraftRevisionDiff(
  fromDraft: StudioDraftRevision,
  toDraft: StudioDraftRevision,
): DraftRevisionDiff {
  const prevLines = fromDraft.body.split(/\r?\n/);
  const nextLines = toDraft.body.split(/\r?\n/);
  const prevSet = new Set(prevLines);
  const nextSet = new Set(nextLines);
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

export function attachMentorSpecimen(
  project: StudioProject,
  specimen: MentorSpecimenDissection,
  nowIso: string,
): StudioProject {
  if (specimen.tag !== 'mentor_specimen') {
    throw new Error('大师范本解剖必须携带 mentor_specimen 标注。');
  }
  const clean: MentorSpecimenDissection = {
    specimenId: text(specimen.specimenId, '范本标识').trim(),
    specimenTitle: text(specimen.specimenTitle, '范本标题').trim(),
    mentorExcerpt: text(specimen.mentorExcerpt, '大师切面').trim(),
    learnerStuckExcerpt: text(specimen.learnerStuckExcerpt, '卡点段落').trim(),
    structuralContrast: text(specimen.structuralContrast, '结构对比').trim(),
    counterfactualPrompt: text(specimen.counterfactualPrompt, '反事实追问').trim(),
    tag: 'mentor_specimen',
  };
  return {
    ...project,
    specimens: [...project.specimens, clean],
    updatedAt: requireIso(nowIso, '更新时间'),
  };
}

export function setReaderLens(
  project: StudioProject,
  lens: ReaderLens | null,
  nowIso: string,
): StudioProject {
  const activeLens = lens === null ? null : choice(lens, readerLenses, '读者透镜');
  return {
    ...project,
    activeLens,
    updatedAt: requireIso(nowIso, '更新时间'),
  };
}

export function markPortfolioSaved(project: StudioProject, nowIso: string): StudioProject {
  if (project.drafts.length === 0) {
    throw new Error('至少完成一稿后才能沉淀至个人作品集。');
  }
  return {
    ...project,
    portfolioSaved: true,
    updatedAt: requireIso(nowIso, '沉淀时间'),
  };
}

/**
 * Voice guardrails only record a personal writing/coding habit after it is observed
 * across >= 2 independent works; never fabricates a mastery score.
 */
export function recordVoiceHabit(
  existing: readonly VoiceHabitRecord[],
  candidate: Omit<VoiceHabitRecord, 'evidenceProjectIds'> & {
    readonly evidenceProjectIds: readonly string[];
  },
): readonly VoiceHabitRecord[] {
  const uniqueProjects = [...new Set(candidate.evidenceProjectIds.map(id => text(id, '作品标识').trim()))];
  if (uniqueProjects.length < MIN_VOICE_HABIT_WORKS) {
    throw new Error(`声音护栏习气须跨 ≥${MIN_VOICE_HABIT_WORKS} 件独立作品才可记录。`);
  }
  const entry: VoiceHabitRecord = {
    id: text(candidate.id, '习气标识').trim(),
    trait: text(candidate.trait, '表达习气').trim(),
    guardrailNote: text(candidate.guardrailNote, '声音护栏说明').trim(),
    evidenceProjectIds: uniqueProjects,
    observedAt: requireIso(candidate.observedAt, '记录时间'),
  };
  return [...existing.filter(item => item.id !== entry.id), entry];
}

export function buildStudioSummaryMarkdown(project: StudioProject): string {
  const lines = [
    `### ${project.title} (${project.kind})`,
    `- 阶段：\`${project.stage}\` · 版本数：${project.drafts.length} · 认知隔离：零污染`,
    `- 目标：${project.brief.goal}`,
  ];
  if (project.spine) {
    lines.push(`- **v0-spine (pinned)**：${project.spine.thesisOrGoal}`);
  }
  const latest = project.drafts[project.drafts.length - 1];
  if (latest?.annotations.length) {
    lines.push(`- 最近一层红笔（${latest.critiqueLayer ?? 'macro'}）：${latest.annotations.length} 处锚点`);
  }
  return lines.join('\n');
}

export function applyStudioProjectAction(
  current: StudioProject | undefined,
  input: Record<string, unknown>,
  nowIso: string,
  fallbackId: string,
): StudioProject {
  const op = String(input.op ?? 'create');
  if (op === 'create') {
    const id = typeof input.id === 'string' && input.id.trim() ? input.id.trim() : fallbackId;
    return createStudioProject({
      id,
      title: String(input.title ?? ''),
      kind: (input.kind as StudioProjectKind) ?? 'essay',
      goal: String(input.goal ?? ''),
      ...(typeof input.audience === 'string' ? { audience: input.audience } : {}),
      constraints: Array.isArray(input.constraints) ? input.constraints.map(String) : [],
      nowIso,
    });
  }
  if (!current) {
    throw new Error('未找到目标作品。');
  }
  if (op === 'pressure_test') {
    return recordPressureTestChallenge(current, String(input.question ?? ''), nowIso);
  }
  if (op === 'lock_spine') {
    return lockStudioSpine(current, {
      thesisOrGoal: String(input.thesisOrGoal ?? ''),
      structureNodes: Array.isArray(input.structureNodes) ? input.structureNodes.map(String) : [],
      counterTensions: Array.isArray(input.counterTensions) ? input.counterTensions.map(String) : [],
      nowIso,
    });
  }
  if (op === 'draft') {
    return appendDraftRevision(current, { body: String(input.body ?? ''), nowIso });
  }
  if (op === 'critique') {
    return applyLayeredCritique(current, {
      layer: (input.layer as CritiqueLayer) ?? 'macro',
      annotations: Array.isArray(input.annotations) ? (input.annotations as StudioAnchorAnnotation[]) : [],
      nowIso,
    });
  }
  if (op === 'specimen') {
    return attachMentorSpecimen(current, input.specimen as MentorSpecimenDissection, nowIso);
  }
  if (op === 'lens') {
    return setReaderLens(current, (input.lens as ReaderLens | null) ?? null, nowIso);
  }
  if (op === 'portfolio') {
    return markPortfolioSaved(current, nowIso);
  }
  throw new Error(`未知作品操作：${op}。`);
}

export function parseStudioProject(value: unknown): StudioProject {
  const raw = record(value);
  const kind = choice(raw.kind, studioProjectKinds, '作品类型');
  const stage = choice(raw.stage, studioStages, '作品阶段');
  if (raw.excludeFromCognition !== true) {
    throw new Error('开放作品必须声明 excludeFromCognition: true。');
  }
  const briefRaw = record(raw.brief);
  const brief: StudioBrief = {
    goal: text(briefRaw.goal, '开题目标'),
    audience: text(briefRaw.audience, '目标读者'),
    constraints: list(briefRaw.constraints).map(item => text(item, '约束条件')),
    pressureTestQuestions: list(briefRaw.pressureTestQuestions).map(item => text(item, '压测问题')),
  };
  if (brief.pressureTestQuestions.length > MAX_PRESSURE_TEST_QUESTIONS) {
    throw new Error('开题压测问题超过上限。');
  }
  const spineRaw = raw.spine === null || raw.spine === undefined ? null : record(raw.spine);
  const spine: StudioSpine | null = spineRaw
    ? {
        thesisOrGoal: text(spineRaw.thesisOrGoal, '核心论点'),
        structureNodes: list(spineRaw.structureNodes).map(item => text(item, '结构节点')),
        counterTensions: list(spineRaw.counterTensions).map(item => text(item, '反方张力')),
        pinned: true,
        sticky: true,
        lockedAt: requireIso(spineRaw.lockedAt, '定骨时间'),
      }
    : null;
  const drafts = list(raw.drafts).map((item, idx) => {
    const draftRec = record(item);
    const annotations = list(draftRec.annotations).map(note => {
      const noteRec = record(note);
      return {
        id: text(noteRec.id, '锚点标识'),
        layer: choice(noteRec.layer, critiqueLayers, '批注层级'),
        quote: text(noteRec.quote, '锚点摘录'),
        observation: text(noteRec.observation, '诊断观察'),
        promptQuestion: text(noteRec.promptQuestion, '精修追问'),
      };
    });
    return {
      version: typeof draftRec.version === 'number' ? draftRec.version : idx,
      body: text(draftRec.body, '草稿正文'),
      createdAt: requireIso(draftRec.createdAt, '草稿时间'),
      ...(draftRec.critiqueLayer !== undefined
        ? { critiqueLayer: choice(draftRec.critiqueLayer, critiqueLayers, '批注层级') }
        : {}),
      annotations,
    };
  });
  return {
    id: text(raw.id, '作品标识'),
    title: text(raw.title, '作品标题'),
    kind,
    excludeFromCognition: true,
    purpose: ['storage', 'teaching'],
    stage,
    brief,
    spine,
    drafts,
    specimens: Array.isArray(raw.specimens) ? (raw.specimens as readonly MentorSpecimenDissection[]) : [],
    activeLens: raw.activeLens === null || raw.activeLens === undefined
      ? null
      : choice(raw.activeLens, readerLenses, '读者透镜'),
    portfolioSaved: raw.portfolioSaved === true,
    createdAt: requireIso(raw.createdAt, '创建时间'),
    updatedAt: requireIso(raw.updatedAt, '更新时间'),
  };
}
