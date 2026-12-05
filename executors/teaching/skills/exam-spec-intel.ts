import { assertPublicUrl } from '@mangekyo/executor-connectors';

export const EXAM_SPEC_INTEL_SKILL_PROMPT =
  '外部教研情报与地区考纲规范（exam-spec-intel）：' +
  '在按特定地区与考试类型（如浙江学考/选考语文、物理等）规划复习或命制阅读大题前，优先读取或检索已核验的 ExamSpecProfile。' +
  '严禁向外部检索发送任何学习者个人信息、账号 ID、错题记录或分数；只允许发送纯公开考纲查询词。' +
  '若未检索到官方/教育考试院等权威来源，必须诚实返回 status="unknown"，严禁模型凭记忆编造考纲边界或分值配比。';

export type ExamIntelAuthorityTier =
  | 'official_syllabus'
  | 'provincial_exam'
  | 'local_textbook'
  | 'coaching_handout'
  | 'community';

export type ExamIntelSource = {
  readonly url: string;
  readonly title: string;
  readonly verifiedAt: string;
  readonly authorityTier: ExamIntelAuthorityTier;
  readonly excerpt?: string | undefined;
};

export type ExamIntelQuestionSlot = {
  readonly kind: string;
  readonly label: string;
  readonly count: number;
  readonly points: number;
  readonly weightRatio?: number | undefined;
};

export type ExamSpecIntelProfile = {
  readonly region: string;
  readonly examType: string;
  readonly subject: string;
  readonly status: 'verified' | 'unknown';
  readonly syllabusInScope: readonly string[];
  readonly syllabusExcluded: readonly string[];
  readonly questionStructure: readonly ExamIntelQuestionSlot[];
  readonly promptConventions: readonly string[];
  readonly localRubricRules: readonly string[];
  readonly sources: readonly ExamIntelSource[];
  readonly verifiedAt: string | null;
};

export type ExternalSearchHit = {
  readonly url: string;
  readonly title: string;
  readonly snippet: string;
  readonly publishedAt?: string | undefined;
  readonly syllabusInScope?: readonly string[] | undefined;
  readonly syllabusExcluded?: readonly string[] | undefined;
  readonly questionStructure?: readonly ExamIntelQuestionSlot[] | undefined;
  readonly promptConventions?: readonly string[] | undefined;
  readonly localRubricRules?: readonly string[] | undefined;
};

export type ExternalSearchProvider = (sanitizedQuery: string) => Promise<readonly ExternalSearchHit[]>;

export type ExamSpecIntelQuery = {
  readonly region: string;
  readonly examType: string;
  readonly subject: string;
  readonly extraKeywords?: string | undefined;
};

export type ExamSpecIntelResult = {
  readonly sanitizedQuery: string;
  readonly profile: ExamSpecIntelProfile;
  readonly sourceKind: 'external_search' | 'builtin_registry' | 'unknown';
};

const AUTHORITATIVE_DOMAINS: readonly { readonly suffix: string; readonly tier: ExamIntelAuthorityTier }[] = [
  { suffix: 'moe.gov.cn', tier: 'official_syllabus' },
  { suffix: 'neea.edu.cn', tier: 'official_syllabus' },
  { suffix: 'zjzs.net', tier: 'official_syllabus' },
  { suffix: 'gov.cn', tier: 'provincial_exam' },
  { suffix: 'edu.cn', tier: 'provincial_exam' },
  { suffix: 'pep.com.cn', tier: 'local_textbook' },
];

const PII_PATTERNS: readonly RegExp[] = [
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gu,
  /\b(?:\+?86[-\s]?)?1[3-9]\d{9}\b/gu,
  /\b[0-9A-HJKMNP-TV-Z]{26}\b/gu,
  /\b(?:learner|user|student|uid|account)[_:-]?[A-Za-z0-9_-]{3,}\b/giu,
  /(?:学生|考生|姓名|本人|我考了|得分|年级排名|学号)[：:\s]*[^\s，,。；;]{1,24}/gu,
];

/**
 * Strips any learner PII, identifiers, emails, phone numbers, ULIDs, or personal
 * score fragments before issuing an outbound public syllabus query.
 */
export function sanitizePublicQuery(raw: string): string {
  let clean = raw.replace(/\p{Cc}|\p{Cf}/gu, ' ');
  for (const pattern of PII_PATTERNS) {
    clean = clean.replace(pattern, ' ');
  }
  return clean.replace(/\s+/gu, ' ').trim().slice(0, 120);
}

function classifyAuthorityTier(url: string): ExamIntelAuthorityTier | null {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    for (const entry of AUTHORITATIVE_DOMAINS) {
      if (host === entry.suffix || host.endsWith(`.${entry.suffix}`)) {
        return entry.tier;
      }
    }
    return null;
  } catch {
    return null;
  }
}

const BUILTIN_PROFILES: readonly ExamSpecIntelProfile[] = [
  {
    region: '浙江',
    examType: '学考/选考',
    subject: '语文',
    status: 'verified',
    syllabusInScope: [
      '现代文阅读（文学类文本·小说与散文）',
      '信息类文本阅读',
      '古诗文阅读与名篇默写',
      '语言文字运用',
      '写作',
    ],
    syllabusExcluded: [
      '旧考纲语言文字运用病句纯概念背诵',
      '纯文学史年份填空',
      '超出统编高中语文必修与选择性必修的偏怪字音辨析',
    ],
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
      '脱离原文空泛贴标签最多给 1 分',
      '客观题严格紧扣原文细节，禁止篡改或凭空补写原文句子',
    ],
    sources: [
      {
        url: 'https://www.zjzs.net/moban/index/index.html',
        title: '浙江省教育考试院·普通高中学业水平考试暨高考语文命题与评价规范',
        verifiedAt: '2026-09-01',
        authorityTier: 'official_syllabus',
      },
      {
        url: 'http://www.moe.gov.cn/srcsite/A26/s8001/202006/t20200603_462199.html',
        title: '教育部·普通高中语文课程标准（2017年版2020年修订）',
        verifiedAt: '2026-09-01',
        authorityTier: 'official_syllabus',
      },
    ],
    verifiedAt: '2026-09-01',
  },
];

function matchBuiltin(query: ExamSpecIntelQuery): ExamSpecIntelProfile | null {
  const norm = (s: string) => s.toLowerCase().replace(/\s+/gu, '');
  const r = norm(query.region);
  const s = norm(query.subject);
  const e = norm(query.examType);
  for (const item of BUILTIN_PROFILES) {
    const regionOk = norm(item.region) === r || r.includes(norm(item.region));
    const subjectOk = norm(item.subject) === s;
    const examOk = !e || norm(item.examType).includes(e) || e.includes(norm(item.examType))
      || (norm(item.examType).includes('学考') && e.includes('学考'))
      || (norm(item.examType).includes('选考') && e.includes('选考'));
    if (regionOk && subjectOk && examOk) return item;
  }
  return null;
}

/**
 * Resolves a structured ExamSpecProfile using a sanitized public query.
 * Returns honest `status: 'unknown'` when no authoritative syllabus evidence is found.
 */
export async function resolveExamSpecIntel(
  query: ExamSpecIntelQuery,
  options: {
    readonly searchProvider?: ExternalSearchProvider | undefined;
    readonly allowBuiltinRegistry?: boolean | undefined;
    readonly nowIso?: string | undefined;
  } = {},
): Promise<ExamSpecIntelResult> {
  const rawQuery = [query.region, query.examType, query.subject, '最新考纲 题型结构 采分规范', query.extraKeywords ?? '']
    .filter(Boolean)
    .join(' ');
  const sanitizedQuery = sanitizePublicQuery(rawQuery);
  const verifiedDate = (options.nowIso ?? new Date().toISOString()).slice(0, 10);

  if (options.searchProvider) {
    const hits = await options.searchProvider(sanitizedQuery);
    const verifiedSources: ExamIntelSource[] = [];
    const inScope: string[] = [];
    const excluded: string[] = [];
    const structure: ExamIntelQuestionSlot[] = [];
    const conventions: string[] = [];
    const rubrics: string[] = [];

    for (const hit of hits) {
      const tier = classifyAuthorityTier(hit.url);
      if (!tier) continue;
      try {
        await assertPublicUrl(hit.url);
      } catch {
        continue;
      }
      verifiedSources.push({
        url: hit.url,
        title: hit.title.trim() || hit.url,
        verifiedAt: hit.publishedAt?.slice(0, 10) || verifiedDate,
        authorityTier: tier,
        ...(hit.snippet.trim() ? { excerpt: hit.snippet.trim().slice(0, 240) } : {}),
      });
      if (hit.syllabusInScope) inScope.push(...hit.syllabusInScope);
      if (hit.syllabusExcluded) excluded.push(...hit.syllabusExcluded);
      if (hit.questionStructure) structure.push(...hit.questionStructure);
      if (hit.promptConventions) conventions.push(...hit.promptConventions);
      if (hit.localRubricRules) rubrics.push(...hit.localRubricRules);
    }

    if (verifiedSources.length > 0) {
      return {
        sanitizedQuery,
        sourceKind: 'external_search',
        profile: {
          region: query.region.trim(),
          examType: query.examType.trim(),
          subject: query.subject.trim(),
          status: 'verified',
          syllabusInScope: [...new Set(inScope)],
          syllabusExcluded: [...new Set(excluded)],
          questionStructure: structure,
          promptConventions: [...new Set(conventions)],
          localRubricRules: [...new Set(rubrics)],
          sources: verifiedSources,
          verifiedAt: verifiedDate,
        },
      };
    }
  }

  if (options.allowBuiltinRegistry !== false) {
    const builtin = matchBuiltin(query);
    if (builtin) {
      return { sanitizedQuery, sourceKind: 'builtin_registry', profile: builtin };
    }
  }

  return {
    sanitizedQuery,
    sourceKind: 'unknown',
    profile: {
      region: query.region.trim(),
      examType: query.examType.trim(),
      subject: query.subject.trim(),
      status: 'unknown',
      syllabusInScope: [],
      syllabusExcluded: [],
      questionStructure: [],
      promptConventions: [],
      localRubricRules: [],
      sources: [],
      verifiedAt: null,
    },
  };
}
