import { factId, type FactId } from '@mangekyo/kernel';
import {
  choice,
  compact,
  dedupeStrings,
  fields,
  finiteNumber,
  list,
  normalizeTextKey,
  opt,
  positiveInt,
  record,
  requireIso,
  text,
} from './views/parse.ts';

export const AUTHORITY_TIERS = ['official_syllabus', 'provincial_exam', 'local_textbook', 'coaching_handout', 'community'] as const;
export type AuthorityTier = (typeof AUTHORITY_TIERS)[number];
export const AUTHORITY_TIER_RANK: Readonly<Record<AuthorityTier, number>> = {
  official_syllabus: 5,
  provincial_exam: 4,
  local_textbook: 3,
  coaching_handout: 2,
  community: 1,
};

export type ExamSpecSource = {
  readonly url: string;
  readonly title: string;
  readonly verifiedAt: string;
  readonly authorityTier: AuthorityTier;
  readonly excerpt?: string | undefined;
};
export type ExamQuestionSlot = {
  readonly kind: string;
  readonly label: string;
  readonly count: number;
  readonly points: number;
  readonly weightRatio?: number | undefined;
};
export type ExamSpecProfile = {
  readonly disciplineId?: FactId | undefined;
  readonly region: string;
  readonly examType: string;
  readonly subject: string;
  readonly status: 'verified' | 'unknown';
  readonly syllabusInScope: readonly string[];
  readonly syllabusExcluded: readonly string[];
  readonly questionStructure: readonly ExamQuestionSlot[];
  readonly promptConventions: readonly string[];
  readonly localRubricRules: readonly string[];
  readonly sources: readonly ExamSpecSource[];
  readonly verifiedAt: string | null;
  readonly staleAfterDays?: number | undefined;
};
export type ExamSpecFreshness = {
  readonly status: 'fresh' | 'stale' | 'unknown';
  readonly ageDays: number | null;
  readonly warning: string | null;
};
export type OutOfSyllabusMatch = { readonly outOfSyllabus: boolean; readonly matchedRule: string | null; readonly reason: string | null };

const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const HTTP_URL_PATTERN = /^https?:\/\/[^\s/$.?#].[^\s]*$/i;
const DEFAULT_STALE_DAYS = 180;

function parseDateOrIso(value: unknown, label: string): string {
  const raw = text(value, label).trim();
  requireIso(DATE_ONLY_PATTERN.test(raw) ? `${raw}T00:00:00Z` : raw, label);
  return raw;
}

const parseStringList = (value: unknown, label: string) => list(value).map(entry => text(entry, label).trim());

function parseExamSpecSource(input: unknown): ExamSpecSource {
  const v = record(input);
  fields(v, 'url', 'title', 'verifiedAt', 'authorityTier', 'excerpt');
  const url = text(v.url, '权威来源 URL').trim();
  if (!HTTP_URL_PATTERN.test(url)) throw new Error('权威来源 URL必须是合法的 http(s) 公开链接。');
  return compact({
    url,
    title: text(v.title, '来源标题').trim(),
    verifiedAt: parseDateOrIso(v.verifiedAt, '来源核验日期'),
    authorityTier: choice(v.authorityTier, AUTHORITY_TIERS, '来源权威层级'),
    excerpt: opt(v.excerpt, x => text(x, '来源摘录').trim()),
  });
}

function parseQuestionSlot(input: unknown): ExamQuestionSlot {
  const v = record(input);
  fields(v, 'kind', 'label', 'count', 'points', 'weightRatio');
  const points = finiteNumber(v.points, '分值');
  if (points <= 0) throw new Error('分值必须为正数。');
  const weightRatio = opt(v.weightRatio, x => {
    const ratio = finiteNumber(x, '题型分值占比');
    if (ratio <= 0 || ratio > 1) throw new Error('题型分值占比必须在 (0, 1] 区间内。');
    return ratio;
  });
  return compact({
    kind: text(v.kind, '题型标识').trim(),
    label: text(v.label, '题型名称').trim(),
    count: positiveInt(v.count, '题量'),
    points,
    weightRatio,
  });
}

export function parseExamSpecProfile(input: unknown): ExamSpecProfile {
  const v = record(input);
  fields(
    v,
    'disciplineId',
    'region',
    'examType',
    'subject',
    'status',
    'syllabusInScope',
    'syllabusExcluded',
    'questionStructure',
    'promptConventions',
    'localRubricRules',
    'sources',
    'verifiedAt',
    'staleAfterDays',
  );
  const status = choice(v.status, ['verified', 'unknown'] as const, '考纲核验状态');
  const sources = list(v.sources).map(parseExamSpecSource);
  const verifiedAt = v.verifiedAt == null ? null : parseDateOrIso(v.verifiedAt, '考纲核验时间');
  if (status === 'verified' && (!sources.length || verifiedAt === null)) {
    throw new Error('已核验考纲档案必须包含至少 1 条权威来源 URL 与核验日期，禁止无据编造。');
  }
  return compact({
    disciplineId: opt(v.disciplineId, x => factId(text(x, '学科标识'))),
    region: text(v.region, '考试地区').trim(),
    examType: text(v.examType, '考试类型').trim(),
    subject: text(v.subject, '学科名称').trim(),
    status,
    syllabusInScope: parseStringList(v.syllabusInScope, '考纲范围内条目'),
    syllabusExcluded: parseStringList(v.syllabusExcluded, '考纲排除条目'),
    questionStructure: list(v.questionStructure).map(parseQuestionSlot),
    promptConventions: parseStringList(v.promptConventions, '典型设问口径'),
    localRubricRules: parseStringList(v.localRubricRules, '本地阅卷采分规则'),
    sources,
    verifiedAt,
    staleAfterDays: opt(v.staleAfterDays, x => positiveInt(x, '保鲜周期天数')),
  });
}

export const createUnknownExamSpec = (input: {
  readonly region: string;
  readonly examType: string;
  readonly subject: string;
  readonly disciplineId?: FactId | undefined;
}): ExamSpecProfile =>
  parseExamSpecProfile({
    ...compact({ disciplineId: input.disciplineId }),
    region: input.region,
    examType: input.examType,
    subject: input.subject,
    status: 'unknown',
    syllabusInScope: [],
    syllabusExcluded: [],
    questionStructure: [],
    promptConventions: [],
    localRubricRules: [],
    sources: [],
    verifiedAt: null,
  });

const highestAuthorityRank = (spec: ExamSpecProfile) =>
  spec.sources.reduce((best, s) => Math.max(best, AUTHORITY_TIER_RANK[s.authorityTier]), 0);

/** Reconciles ExamSpecProfile candidates using provenance hierarchy. */
export function reconcileExamSpecSources(candidates: readonly ExamSpecProfile[]): ExamSpecProfile {
  if (!candidates.length) throw new Error('至少需要 1 份考纲候选档案才能进行多源合并。');
  const verified = candidates.filter(c => c.status === 'verified' && c.sources.length > 0);
  if (!verified.length) return candidates[0]!;
  const ordered = [...verified].sort(
    (a, b) => highestAuthorityRank(b) - highestAuthorityRank(a) || (b.verifiedAt ?? '').localeCompare(a.verifiedAt ?? ''),
  );
  const primary = ordered[0]!;
  const excludedSet = new Set(primary.syllabusExcluded.map(item => item.toLowerCase()));
  const sourceByUrl = new Map<string, ExamSpecSource>();
  for (const src of ordered.flatMap(item => item.sources)) {
    const prev = sourceByUrl.get(src.url);
    if (!prev || AUTHORITY_TIER_RANK[src.authorityTier] > AUTHORITY_TIER_RANK[prev.authorityTier]) sourceByUrl.set(src.url, src);
  }
  const mergeList = (pick: (s: ExamSpecProfile) => readonly string[], exclude?: Set<string>) =>
    dedupeStrings(
      ordered.flatMap(pick).filter(t => !exclude?.has(t.toLowerCase())),
      true,
    );
  return {
    ...primary,
    syllabusInScope: mergeList(i => i.syllabusInScope, excludedSet),
    syllabusExcluded: mergeList(i => i.syllabusExcluded),
    promptConventions: mergeList(i => i.promptConventions),
    localRubricRules: mergeList(i => i.localRubricRules),
    sources: [...sourceByUrl.values()].sort((a, b) => AUTHORITY_TIER_RANK[b.authorityTier] - AUTHORITY_TIER_RANK[a.authorityTier]),
  };
}

export function assessExamSpecFreshness(spec: ExamSpecProfile, nowIso: string, maxAgeDays?: number): ExamSpecFreshness {
  if (spec.status !== 'verified' || !spec.verifiedAt) {
    return { status: 'unknown', ageDays: null, warning: '未检索到权威地区考纲依据，当前档案处于 unknown 状态，请勿将其视作官方规范。' };
  }
  const nowMs = Date.parse(nowIso);
  const verifiedMs = Date.parse(DATE_ONLY_PATTERN.test(spec.verifiedAt) ? `${spec.verifiedAt}T00:00:00Z` : spec.verifiedAt);
  if (!Number.isFinite(nowMs) || !Number.isFinite(verifiedMs))
    return { status: 'unknown', ageDays: null, warning: '核验时间无法解析，请重新核验考纲。' };
  const threshold = maxAgeDays ?? spec.staleAfterDays ?? DEFAULT_STALE_DAYS;
  const ageDays = Math.max(0, Math.floor((nowMs - verifiedMs) / 86_400_000));
  return ageDays > threshold
    ? {
        status: 'stale',
        ageDays,
        warning: `该考纲档案上次核验已距今 ${ageDays} 天（超过 ${threshold} 天保鲜期），建议复核最新省考试院公告。`,
      }
    : { status: 'fresh', ageDays, warning: null };
}

export function isTopicOutOfSyllabus(
  spec: ExamSpecProfile | null | undefined,
  topicTags: readonly string[],
  stemText = '',
): OutOfSyllabusMatch {
  if (!spec || spec.status !== 'verified' || !spec.syllabusExcluded.length)
    return { outOfSyllabus: false, matchedRule: null, reason: null };
  const normalizedTags = topicTags.map(normalizeTextKey).filter(Boolean);
  const normalizedStem = normalizeTextKey(stemText);
  const matchedRule = spec.syllabusExcluded.find(rule => {
    const n = normalizeTextKey(rule);
    return Boolean(n) && (normalizedTags.some(t => t.includes(n) || n.includes(t)) || normalizedStem.includes(n));
  });
  return matchedRule
    ? { outOfSyllabus: true, matchedRule, reason: `命中「${spec.region}${spec.examType}${spec.subject}」已删/排除考纲项：${matchedRule}` }
    : { outOfSyllabus: false, matchedRule: null, reason: null };
}

export const BUILTIN_EXAM_SPEC_PROFILES: readonly ExamSpecProfile[] = [
  parseExamSpecProfile({
    region: '浙江',
    examType: '学考/选考',
    subject: '语文',
    status: 'verified',
    verifiedAt: '2026-09-01',
    staleAfterDays: 365,
    syllabusInScope: ['现代文阅读（文学类文本·小说与散文）', '信息类文本阅读', '古诗文阅读与名篇默写', '语言文字运用', '写作'],
    syllabusExcluded: ['旧考纲语言文字运用病句纯概念背诵', '纯文学史年份填空', '超出统编高中语文必修与选择性必修的偏怪字音辨析'],
    questionStructure: [
      { kind: 'reading_mcq', label: '现代文阅读客观理解题', count: 2, points: 6, weightRatio: 0.35 },
      { kind: 'reading_short_answer', label: '现代文阅读赏析与意蕴简答题', count: 2, points: 10, weightRatio: 0.65 },
    ],
    promptConventions: [
      '下列对文本相关内容和艺术特色的分析鉴赏，不正确的一项是',
      '结合全文，简要分析文中画线句/典型细节的表达效果与深层意蕴',
      '联系人物处境与叙事视角，探究作者情感态度的复杂性',
    ],
    localRubricRules: [
      '简答题实行分点采分（通常 2 分一点），须「手法/特征 + 文本原句依据 + 人物/主题效果」三要素齐全',
      '脱离原文空泛贴标签（如仅写「批判封建礼教」无文本细节支撑）最多给 1 分',
      '客观题严格紧扣原文细节，禁止篡改或凭空补写原文句子',
    ],
    sources: [
      {
        url: 'https://www.zjzs.net/moban/index/index.html',
        title: '浙江省教育考试院·普通高中学业水平考试暨高考语文命题与评价规范',
        verifiedAt: '2026-09-01',
        authorityTier: 'official_syllabus',
        excerpt: '依据普通高中语文课程标准（2017年版2020年修订），注重情境化整文本阅读与分点文本实证采分。',
      },
      {
        url: 'http://www.moe.gov.cn/srcsite/A26/s8001/202006/t20200603_462199.html',
        title: '教育部·普通高中语文课程标准（2017年版2020年修订）',
        verifiedAt: '2026-09-01',
        authorityTier: 'official_syllabus',
      },
    ],
  }),
  parseExamSpecProfile({
    region: '浙江',
    examType: '选考',
    subject: '物理',
    status: 'verified',
    verifiedAt: '2026-09-01',
    staleAfterDays: 365,
    syllabusInScope: ['牛顿运动定律与曲线运动', '能量守恒与动量守恒', '静电场与恒定电流', '磁场与电磁感应', '力学与电学实验'],
    syllabusExcluded: ['旧考纲纯几何光学厚透镜公式推导', '大学普通物理刚体转动惯量定量计算', '非惯性系科里奥利力定量求解'],
    questionStructure: [
      { kind: 'single_choice', label: '选择题 I', count: 13, points: 39, weightRatio: 0.39 },
      { kind: 'multi_choice', label: '选择题 II（不定项）', count: 2, points: 6, weightRatio: 0.06 },
      { kind: 'experiment_and_calc', label: '非选择题（实验与计算）', count: 5, points: 55, weightRatio: 0.55 },
    ],
    promptConventions: ['在图示情境中，求滑块通过最高点时对轨道的压力大小', '若仅改变某一边界参数，定量分析运动轨迹与临界条件'],
    localRubricRules: ['计算题按原始物理规律方程分步给分，只写最终数值无列式不得全分', '不定项选择少选得部分分，错选或多选得 0 分'],
    sources: [
      {
        url: 'https://www.zjzs.net/moban/index/index.html',
        title: '浙江省教育考试院·普通高校招生选考科目物理考试说明与评分细则',
        verifiedAt: '2026-09-01',
        authorityTier: 'official_syllabus',
      },
    ],
  }),
];

export function findBuiltinExamSpec(region: string, examType: string, subject: string): ExamSpecProfile | null {
  const normRegion = normalizeTextKey(region);
  const normExam = normalizeTextKey(examType);
  const normSubject = normalizeTextKey(subject);
  return (
    BUILTIN_EXAM_SPEC_PROFILES.find(spec => {
      const specRegion = normalizeTextKey(spec.region);
      const specExam = normalizeTextKey(spec.examType);
      const regionMatch = specRegion === normRegion || normRegion.includes(specRegion);
      const examMatch =
        !normExam ||
        specExam.includes(normExam) ||
        normExam.includes(specExam) ||
        (specExam.includes('学考') && normExam.includes('学考')) ||
        (specExam.includes('选考') && normExam.includes('选考'));
      return regionMatch && normalizeTextKey(spec.subject) === normSubject && examMatch;
    }) ?? null
  );
}
