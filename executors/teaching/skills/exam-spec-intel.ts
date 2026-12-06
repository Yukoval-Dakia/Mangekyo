import { assertPublicUrl } from '@mangekyo/executor-connectors';

export const EXAM_SPEC_INTEL_SKILL_PROMPT =
  '外部教研情报与考纲规范（exam-spec-intel）：' +
  '按地区与考试类型规划复习或命制阅读大题前，优先检索已核验的 ExamSpecProfile。' +
  '严禁向外发送任何学习者个人信息、账号 ID、错题或分数，仅发送纯公开考纲查询词。' +
  '未检索到权威来源时必须诚实返回 status="unknown"，严禁凭记忆编造考纲边界或分值配比。';

export type ExamIntelAuthorityTier = 'official_syllabus' | 'provincial_exam' | 'local_textbook' | 'coaching_handout' | 'community';
export type ExamIntelSource = Readonly<{
  url: string;
  title: string;
  verifiedAt: string;
  authorityTier: ExamIntelAuthorityTier;
  excerpt?: string | undefined;
}>;
export type ExamIntelQuestionSlot = Readonly<{
  kind: string;
  label: string;
  count: number;
  points: number;
  weightRatio?: number | undefined;
}>;
export type ExamSpecIntelProfile = Readonly<{
  region: string;
  examType: string;
  subject: string;
  status: 'verified' | 'unknown';
  syllabusInScope: readonly string[];
  syllabusExcluded: readonly string[];
  questionStructure: readonly ExamIntelQuestionSlot[];
  promptConventions: readonly string[];
  localRubricRules: readonly string[];
  sources: readonly ExamIntelSource[];
  verifiedAt: string | null;
}>;
export type ExternalSearchHit = Readonly<{
  url: string;
  title: string;
  snippet: string;
  publishedAt?: string | undefined;
  syllabusInScope?: readonly string[] | undefined;
  syllabusExcluded?: readonly string[] | undefined;
  questionStructure?: readonly ExamIntelQuestionSlot[] | undefined;
  promptConventions?: readonly string[] | undefined;
  localRubricRules?: readonly string[] | undefined;
}>;
export type ExternalSearchProvider = (sanitizedQuery: string) => Promise<readonly ExternalSearchHit[]>;
export type ExamSpecIntelQuery = Readonly<{ region: string; examType: string; subject: string; extraKeywords?: string | undefined }>;
export type ExamSpecIntelResult = Readonly<{
  sanitizedQuery: string;
  profile: ExamSpecIntelProfile;
  sourceKind: 'external_search' | 'builtin_registry' | 'unknown';
}>;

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
    return AUTHORITATIVE_DOMAINS.find(([suffix]) => host === suffix || host.endsWith(`.${suffix}`))?.[1] ?? null;
  } catch {
    return null;
  }
}

function matchRegistry(query: ExamSpecIntelQuery, profiles: readonly ExamSpecIntelProfile[]): ExamSpecIntelProfile | null {
  const norm = (s: string) => s.toLowerCase().replace(/\s+/gu, '');
  const r = norm(query.region),
    s = norm(query.subject),
    e = norm(query.examType);
  return (
    profiles.find(
      item =>
        (norm(item.region) === r || r.includes(norm(item.region))) &&
        norm(item.subject) === s &&
        (!e || norm(item.examType).includes(e) || e.includes(norm(item.examType))),
    ) ?? null
  );
}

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
    [query.region, query.examType, query.subject, '最新考纲 题型结构 采分规范', query.extraKeywords ?? ''].filter(Boolean).join(' '),
  );
  const verifiedDate = (options.nowIso ?? new Date().toISOString()).slice(0, 10);
  const base = { region: query.region.trim(), examType: query.examType.trim(), subject: query.subject.trim() };

  if (options.searchProvider) {
    const sources: ExamIntelSource[] = [],
      hits: ExternalSearchHit[] = [];
    for (const hit of await options.searchProvider(sanitizedQuery)) {
      const tier = classifyAuthorityTier(hit.url);
      if (!tier) continue;
      try {
        await assertPublicUrl(hit.url);
      } catch {
        continue;
      }
      hits.push(hit);
      sources.push({
        url: hit.url,
        title: hit.title.trim() || hit.url,
        verifiedAt: hit.publishedAt?.slice(0, 10) || verifiedDate,
        authorityTier: tier,
        ...(hit.snippet.trim() ? { excerpt: hit.snippet.trim().slice(0, 240) } : {}),
      });
    }
    if (sources.length) {
      const uniq = (pick: (h: ExternalSearchHit) => readonly string[] | undefined) => [...new Set(hits.flatMap(h => pick(h) ?? []))];
      return {
        sanitizedQuery,
        sourceKind: 'external_search',
        profile: {
          ...base,
          status: 'verified',
          sources,
          verifiedAt: verifiedDate,
          syllabusInScope: uniq(h => h.syllabusInScope),
          syllabusExcluded: uniq(h => h.syllabusExcluded),
          questionStructure: hits.flatMap(h => h.questionStructure ?? []),
          promptConventions: uniq(h => h.promptConventions),
          localRubricRules: uniq(h => h.localRubricRules),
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
      ...base,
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
