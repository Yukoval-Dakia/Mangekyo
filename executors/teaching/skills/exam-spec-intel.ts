import { assertPublicUrl } from '@mangekyo/executor-connectors';

export const EXAM_SPEC_INTEL_SKILL_PROMPT =
  '外部教研情报与考纲规范（exam-spec-intel）：' +
  '按地区与考试类型规划复习或命制阅读大题前，优先检索已核验的 ExamSpecProfile。' +
  '严禁向外发送任何学习者个人信息、账号 ID、错题或分数，仅发送纯公开考纲查询词。' +
  '未检索到权威来源时必须诚实返回 status="unknown"，严禁凭记忆编造考纲边界或分值配比。';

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

const AUTHORITATIVE_DOMAINS: readonly (readonly [string, ExamIntelAuthorityTier])[] = [
  ['moe.gov.cn', 'official_syllabus'],
  ['neea.edu.cn', 'official_syllabus'],
  ['gov.cn', 'provincial_exam'],
  ['edu.cn', 'provincial_exam'],
  ['pep.com.cn', 'local_textbook'],
];

const PII_PATTERNS: readonly RegExp[] = [
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gu,
  /\b(?:\+?86[-\s]?)?1[3-9]\d{9}\b/gu,
  /\b[0-9A-HJKMNP-TV-Z]{26}\b/gu,
  /\b(?:learner|user|student|uid|account)[_:-]?[A-Za-z0-9_-]{3,}\b/giu,
  /(?:学生|考生|姓名|本人|我考了|得分|年级排名|学号)[：:\s]*[^\s，,。；;]{1,24}/gu,
];

/** Strip learner PII, identifiers, emails, phone numbers, ULIDs, and scores before public search. */
export function sanitizePublicQuery(raw: string): string {
  let clean = raw.replace(/\p{Cc}|\p{Cf}/gu, ' ');
  for (const pattern of PII_PATTERNS) clean = clean.replace(pattern, ' ');
  return clean.replace(/\s+/gu, ' ').trim().slice(0, 120);
}

function classifyAuthorityTier(url: string): ExamIntelAuthorityTier | null {
  try {
    const host = new URL(url).hostname.toLowerCase();
    for (const [suffix, tier] of AUTHORITATIVE_DOMAINS) {
      if (host === suffix || host.endsWith(`.${suffix}`)) return tier;
    }
    return null;
  } catch {
    return null;
  }
}

function matchRegistry(query: ExamSpecIntelQuery, profiles: readonly ExamSpecIntelProfile[]): ExamSpecIntelProfile | null {
  const norm = (s: string) => s.toLowerCase().replace(/\s+/gu, '');
  const r = norm(query.region);
  const s = norm(query.subject);
  const e = norm(query.examType);
  return profiles.find(item => {
    const regionOk = norm(item.region) === r || r.includes(norm(item.region));
    const subjectOk = norm(item.subject) === s;
    const examOk = !e || norm(item.examType).includes(e) || e.includes(norm(item.examType));
    return regionOk && subjectOk && examOk;
  }) ?? null;
}

/**
 * Resolve a structured ExamSpecProfile via sanitized public search or caller-supplied registry.
 * Returns honest `status: 'unknown'` when no authoritative syllabus evidence is found.
 */
export async function resolveExamSpecIntel(
  query: ExamSpecIntelQuery,
  options: {
    readonly searchProvider?: ExternalSearchProvider | undefined;
    readonly registry?: readonly ExamSpecIntelProfile[] | undefined;
    readonly allowBuiltinRegistry?: boolean | undefined;
    readonly nowIso?: string | undefined;
  } = {},
): Promise<ExamSpecIntelResult> {
  const sanitizedQuery = sanitizePublicQuery(
    [query.region, query.examType, query.subject, '最新考纲 题型结构 采分规范', query.extraKeywords ?? '']
      .filter(Boolean)
      .join(' '),
  );
  const verifiedDate = (options.nowIso ?? new Date().toISOString()).slice(0, 10);

  if (options.searchProvider) {
    const verifiedSources: ExamIntelSource[] = [];
    const inScope: string[] = [];
    const excluded: string[] = [];
    const structure: ExamIntelQuestionSlot[] = [];
    const conventions: string[] = [];
    const rubrics: string[] = [];

    for (const hit of await options.searchProvider(sanitizedQuery)) {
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

  if (options.allowBuiltinRegistry !== false && options.registry?.length) {
    const matched = matchRegistry(query, options.registry);
    if (matched) return { sanitizedQuery, sourceKind: 'builtin_registry', profile: matched };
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
