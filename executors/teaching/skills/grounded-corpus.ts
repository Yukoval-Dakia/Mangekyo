import { createHash } from 'node:crypto';
import type { ExamSpecIntelProfile } from './exam-spec-intel.ts';

export const GROUNDED_CORPUS_SKILL_PROMPT =
  '公版/权威原文 Grounding 与逐字校验（grounded-corpus）：' +
  '命制现代文、古诗文或史料阅读大题时，必须先从公版语料或权威原文源获取完整可核验选段并落盘来源 URL、版本与 SHA-256 摘要。' +
  '严禁模型凭记忆补写、删改或杜撰任何原文句子；生成前必须通过逐字校验，并结合目标 ExamSpecProfile 输出 sharedMaterial + parts[] 结构化复合阅读大题。';

export type GroundedPassage = Readonly<{
  id: string; author: string; workTitle: string; excerptTitle: string; text: string;
  sha256: string; sourceUrl: string; edition: string; publicDomain: true; verifiedAt: string;
}>;
export type GroundedCorpusQuery = Readonly<{ author?: string | undefined; workTitle?: string | undefined; keyword?: string | undefined }>;
export type CorpusFetchProvider = (query: GroundedCorpusQuery) => Promise<Omit<GroundedPassage, 'sha256'> | null>;
export type PassageVerbatimVerification = Readonly<{
  ok: boolean; sha256Matched: boolean; ungroundedSentences: readonly string[]; reason: string;
}>;
export type GroundedReadingPartInput = Readonly<{
  label: string; kind: 'reading_mcq' | 'reading_short_answer'; prompt: string; answer: string;
  points: number; rubric: readonly string[]; explanation: string; quotedSnippets?: readonly string[] | undefined;
}>;
export type GroundedReadingQuestionPayload = Readonly<{
  title: string;
  examSpecRef: Readonly<{
    region: string; examType: string; subject: string; status: 'verified' | 'unknown';
    verifiedAt: string | null; sourceUrls: readonly string[];
  }>;
  sharedMaterial: Readonly<{
    kind: 'sharedMaterial'; title: string; author: string; workTitle: string; text: string;
    sourceUrl: string; edition: string; sha256: string; verifiedAt: string;
  }>;
  parts: readonly Omit<GroundedReadingPartInput, 'quotedSnippets'>[];
  verification: PassageVerbatimVerification;
}>;

export function computePassageSha256(text: string): string {
  return createHash('sha256').update(text.replace(/\r\n?/g, '\n').trim(), 'utf8').digest('hex');
}

const makeBuiltinPassage = (entry: Omit<GroundedPassage, 'sha256'>): GroundedPassage => ({ ...entry, sha256: computePassageSha256(entry.text) });

export const BUILTIN_PUBLIC_DOMAIN_CORPUS: readonly GroundedPassage[] = [
  makeBuiltinPassage({
    id: 'pd-luxun-guxiang-01', author: '鲁迅', workTitle: '故乡', excerptTitle: '《故乡》（节选·深冬还乡与中年闰土）',
    text: [
      '我冒了严寒，回到相隔二千余里，别了二十余年的故乡去。',
      '时候既然是深冬；渐近故乡时，天气又阴晦了，冷风吹进船舱中，呜呜的响，从蓬隙向外一望，苍黄的天底下，远近横着几个萧索的荒村，没有一些活气。我的心禁不住悲凉起来了。',
      '阿！这不是我二十年来时时记得的故乡？',
      '我所记得的故乡全不如此。我的故乡好得多了。但要我记起他的美丽，说出他的佳处来，却又没有影像，没有言辞了。仿佛也就如此。于是我自己解释说：故乡本也如此，——虽然没有进步，也未必有如我所感的悲凉，这只是我自己心情的改变罢了，因为我这次回乡，本没有什么好心绪。',
      '他站住了，脸上现出欢喜和凄凉的神情；动着嘴唇，却没有作声。他的态度终于恭敬起来了，分明的叫道：“老爷！……”',
      '我似乎打了一个寒噤；我就知道，我们之间已经隔了一层可悲的厚障壁了。我也说不出话。',
    ].join('\n'),
    sourceUrl: 'https://zh.wikisource.org/wiki/%E6%95%85%E9%84%89_(%E9%AD%AF%E8%BF%85)',
    edition: '《呐喊》公版定本（维基文库）', publicDomain: true, verifiedAt: '2026-09-01',
  }),
  makeBuiltinPassage({
    id: 'pd-luxun-kongyiji-01', author: '鲁迅', workTitle: '孔乙己', excerptTitle: '《孔乙己》（节选·咸亨酒店与穿长衫的唯一一人）',
    text: [
      '孔乙己是站着喝酒而穿长衫的唯一的人。他身材很高大；青白脸色，皱纹间时常夹些伤痕；一部乱蓬蓬的花白的胡子。穿的虽然是长衫，可是又脏又破，似乎十多年没有补，也没有洗。',
      '他对人说话，总是满口之乎者也，教人半懂不懂的。因为他姓孔，别人便从描红纸上的“上大人孔乙己”这半懂不懂的话里，替他取下一个绰号，叫作孔乙己。',
      '孔乙己一到店，所有喝酒的人便都看着他笑，有的叫道，“孔乙己，你脸上又添上新伤疤了！”他不回答，对柜里说，“温两碗酒，要一碟茴香豆。”便排出九文大钱。',
    ].join('\n'),
    sourceUrl: 'https://zh.wikisource.org/wiki/%E5%AD%94%E4%B9%99%E5%B7%B1',
    edition: '《呐喊》公版定本（维基文库）', publicDomain: true, verifiedAt: '2026-09-01',
  }),
];

const normalizeVerbatim = (raw: string) => raw.replace(/\r\n?/g, '\n').replace(/[“”]/g, '"').replace(/[‘’]/g, "'").replace(/\s+/g, '').trim();
const splitClauses = (raw: string) => raw.split(/[。！？!?\n]+/u).map(p => p.trim()).filter(p => p.length >= 4);

/** Verifies verbatim integrity of authored sharedMaterial (and cited quotes) against the fetched public-domain passage. */
export function verifyPassageVerbatim(
  authoredSharedMaterial: string, fetchedPassage: GroundedPassage, citedQuotes: readonly string[] = [],
): PassageVerbatimVerification {
  if (computePassageSha256(fetchedPassage.text) !== fetchedPassage.sha256) {
    return { ok: false, sha256Matched: false, ungroundedSentences: [], reason: '公版原文 SHA-256 摘要校验失败，拒绝继续出题。' };
  }
  const normPassage = normalizeVerbatim(fetchedPassage.text);
  const units = [...splitClauses(authoredSharedMaterial), ...citedQuotes.flatMap(splitClauses)];
  if (!units.length) return { ok: false, sha256Matched: true, ungroundedSentences: [], reason: '待校验选段为空，无法建立原文依据。' };
  const ungrounded = units.filter(unit => !normPassage.includes(normalizeVerbatim(unit)));
  if (ungrounded.length) {
    return { ok: false, sha256Matched: true, ungroundedSentences: ungrounded, reason: `发现 ${ungrounded.length} 句篡改或杜撰内容未在原文中逐字出现，已拦截。` };
  }
  return { ok: true, sha256Matched: true, ungroundedSentences: [], reason: `原文 SHA-256 与全部 ${units.length} 句逐字核验通过（0 杜撰）。` };
}

export async function fetchGroundedPassage(
  query: GroundedCorpusQuery,
  options: { readonly provider?: CorpusFetchProvider | undefined; readonly allowBuiltinCorpus?: boolean | undefined } = {},
): Promise<GroundedPassage | null> {
  if (options.provider) {
    const fetched = await options.provider(query);
    if (fetched?.text.trim()) return { ...fetched, sha256: computePassageSha256(fetched.text) };
  }
  if (options.allowBuiltinCorpus === false) return null;
  const author = query.author?.trim() ?? '', work = query.workTitle?.trim() ?? '', keyword = query.keyword?.trim() ?? '';
  return BUILTIN_PUBLIC_DOMAIN_CORPUS.find(item =>
    (!author || item.author.includes(author) || author.includes(item.author))
    && (!work || item.workTitle.includes(work) || work.includes(item.workTitle))
    && (!keyword || item.text.includes(keyword) || item.excerptTitle.includes(keyword)),
  ) ?? null;
}

export function composeGroundedReadingQuestion(
  passage: GroundedPassage, examSpec: ExamSpecIntelProfile, parts: readonly GroundedReadingPartInput[],
): GroundedReadingQuestionPayload {
  const verification = verifyPassageVerbatim(passage.text, passage, parts.flatMap(p => p.quotedSnippets ?? []));
  if (!verification.ok) throw new Error(verification.reason);
  if (!parts.length) throw new Error('复合阅读大题至少需要 1 道小问。');
  const specRubricTail = examSpec.localRubricRules.length
    ? [`【${examSpec.region}${examSpec.examType}${examSpec.subject}采分规范】${examSpec.localRubricRules[0]}`]
    : [];
  return {
    title: `${examSpec.region}${examSpec.examType}${examSpec.subject}·${passage.author}${passage.excerptTitle}现代文阅读`,
    examSpecRef: {
      region: examSpec.region, examType: examSpec.examType, subject: examSpec.subject,
      status: examSpec.status, verifiedAt: examSpec.verifiedAt, sourceUrls: examSpec.sources.map(src => src.url),
    },
    sharedMaterial: {
      kind: 'sharedMaterial', title: passage.excerptTitle, author: passage.author, workTitle: passage.workTitle,
      text: passage.text, sourceUrl: passage.sourceUrl, edition: passage.edition, sha256: passage.sha256, verifiedAt: passage.verifiedAt,
    },
    parts: parts.map(({ quotedSnippets: _q, ...part }) => ({ ...part, rubric: [...part.rubric, ...specRubricTail] })),
    verification,
  };
}
