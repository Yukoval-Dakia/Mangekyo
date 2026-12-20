export type StudioProjectKind = 'essay' | 'code' | 'research' | 'project';
export type ReaderLens = 'reviewer' | 'layperson' | 'future_maintainer';
export type StudioDegradedCode =
  | 'not_configured'
  | 'not_authorized'
  | 'temporarily_unavailable'
  | 'rewrite_guard'
  | 'unknown';

export type StudioKindMeta = {
  readonly value: StudioProjectKind;
  readonly label: string;
  readonly defaultGoal: string;
  readonly defaultAudience: string;
  readonly titlePlaceholder: string;
  readonly goalPlaceholder: string;
  readonly briefTalkPrompt: string;
  readonly spineHint: string;
  readonly spinePlaceholder: string;
  readonly draftPlaceholder: string;
  readonly spineLabel: string;
  readonly draftLabel: string;
  readonly remoteSpineLabel: string;
  readonly lensLabels: Readonly<Record<ReaderLens, string>>;
};

export const STUDIO_KINDS: readonly StudioKindMeta[] = [
  {
    value: 'essay',
    label: '写作',
    defaultGoal: '聚焦核心论点与结构张力',
    defaultAudience: '同行读者',
    titlePlaceholder: '给这篇写作作品起个标题',
    goalPlaceholder: '写清想说透的核心问题或表达目标',
    briefTalkPrompt: '请和我做一次开题压力测试，换个角度问问我的写作想法。一次只问一题，我可以跳过。',
    spineHint: '先写一行核心论点，再分行写至少两个结构要点。锁定主干后就能提交初稿。',
    spinePlaceholder: '首行写核心论点，再分行列出至少两个结构要点。',
    draftPlaceholder: '在此打磨正文草稿…',
    spineLabel: '作品主干',
    draftLabel: '作品草稿内容',
    remoteSpineLabel: '已锁定的主干',
    lensLabels: { reviewer: '审稿人', layperson: '外行读者', future_maintainer: '半年后的自己' },
  },
  {
    value: 'code',
    label: '代码',
    defaultGoal: '厘清模块边界、关键逻辑与可维护性',
    defaultAudience: '协作者与半年后维护者',
    titlePlaceholder: '给这个代码作品起个名称',
    goalPlaceholder: '写清要解决的问题、输入输出或模块边界',
    briefTalkPrompt: '请和我做一次开题压力测试，追问模块边界、输入输出与潜在风险。一次只问一题，我可以跳过。',
    spineHint: '先写一行模块目标，再分行写至少两个关键模块或边界条件。锁定主干后就能提交代码草稿。',
    spinePlaceholder: '首行写模块目标，再分行列出至少两个关键模块或边界条件。',
    draftPlaceholder: '在此撰写或打磨代码与实现草稿…',
    spineLabel: '模块主干',
    draftLabel: '代码草稿内容',
    remoteSpineLabel: '已锁定的模块主干',
    lensLabels: { reviewer: '代码评审者', layperson: '初次接手者', future_maintainer: '半年后维护者' },
  },
  {
    value: 'research',
    label: '研究',
    defaultGoal: '明确研究问题、证据链与结论边界',
    defaultAudience: '同行评审者',
    titlePlaceholder: '给这份研究作品起个标题',
    goalPlaceholder: '写清研究问题、验证路径或结论边界',
    briefTalkPrompt: '请和我做一次开题压力测试，追问研究问题、方法假设与反例。一次只问一题，我可以跳过。',
    spineHint: '先写一行核心研究问题或假设，再分行写至少两个论证或验证环节。锁定主干后就能提交初稿。',
    spinePlaceholder: '首行写核心研究问题或假设，再分行列出至少两个论证或验证环节。',
    draftPlaceholder: '在此撰写或打磨研究草稿…',
    spineLabel: '研究主干',
    draftLabel: '研究草稿内容',
    remoteSpineLabel: '已锁定的研究主干',
    lensLabels: { reviewer: '同行评审', layperson: '跨领域读者', future_maintainer: '半年后的自己' },
  },
  {
    value: 'project',
    label: '项目',
    defaultGoal: '明确交付目标、核心环节与验收标准',
    defaultAudience: '使用者与协作者',
    titlePlaceholder: '给这个项目作品起个名称',
    goalPlaceholder: '写清项目交付目标、核心约束或验收标准',
    briefTalkPrompt: '请和我做一次开题压力测试，追问项目目标、关键环节与取舍。一次只问一题，我可以跳过。',
    spineHint: '先写一行项目总目标，再分行写至少两个核心环节或里程碑。锁定主干后就能提交初稿。',
    spinePlaceholder: '首行写项目总目标，再分行列出至少两个核心环节或里程碑。',
    draftPlaceholder: '在此撰写或打磨项目方案与草稿…',
    spineLabel: '项目主干',
    draftLabel: '项目草稿内容',
    remoteSpineLabel: '已锁定的项目主干',
    lensLabels: { reviewer: '评审者', layperson: '初次使用者', future_maintainer: '半年后的自己' },
  },
];

const KIND_BY_VALUE: Readonly<Record<StudioProjectKind, StudioKindMeta>> = {
  essay: STUDIO_KINDS[0]!,
  code: STUDIO_KINDS[1]!,
  research: STUDIO_KINDS[2]!,
  project: STUDIO_KINDS[3]!,
};

export const STUDIO_KIND_OPTIONS = STUDIO_KINDS.map(({ value, label }) => ({ value, label }));

export function kindMeta(kind?: StudioProjectKind): StudioKindMeta {
  return (kind && KIND_BY_VALUE[kind]) || KIND_BY_VALUE.essay;
}

export function lensLabel(lens: ReaderLens, kind?: StudioProjectKind): string {
  return kindMeta(kind).lensLabels[lens];
}

export type DegradedGuidance = {
  readonly explanation: string;
  readonly settingsAction?: { readonly label: string; readonly href: string };
  readonly retryLabel: string;
};

export function degradedGuidance(code?: StudioDegradedCode, serverReason?: string): DegradedGuidance {
  const custom = serverReason?.trim();
  if (code === 'not_configured') {
    return {
      explanation: custom || '尚未配置可用的教学模型，本次先提供本地基础检查。',
      settingsAction: { label: '前往模型设置', href: '/me?section=models' },
      retryLabel: '配置后重试',
    };
  }
  if (code === 'not_authorized') {
    return {
      explanation: custom || '当前模型尚未获准访问学习记录，未发送原稿；本次先提供本地基础检查。',
      settingsAction: { label: '前往授权模型', href: '/me?section=models' },
      retryLabel: '授权后重试',
    };
  }
  if (code === 'temporarily_unavailable') {
    return {
      explanation: custom || '模型精评暂时不可用，本次先提供本地基础检查。',
      retryLabel: '重试模型检查',
    };
  }
  if (code === 'rewrite_guard') {
    return {
      explanation: custom || '模型输出触发了防代写与原稿核对保护，本次先提供本地基础检查。',
      retryLabel: '重试模型检查',
    };
  }
  return {
    explanation: custom || '暂时未能确认模型精评未能完成的原因，本次先提供本地基础检查。',
    retryLabel: '重新检查',
  };
}

export function inferCritiqueSource(draft: {
  readonly critiqueSource?: 'llm' | 'fallback';
  readonly annotations: readonly { readonly id: string }[];
}): 'llm' | 'fallback' | 'saved' {
  if (draft.critiqueSource === 'llm' || draft.critiqueSource === 'fallback') return draft.critiqueSource;
  if (draft.annotations.length > 0 && draft.annotations.every(a => a.id.startsWith('fallback-'))) {
    return 'fallback';
  }
  return 'saved';
}
