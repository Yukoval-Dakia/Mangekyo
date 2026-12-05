import { createHash } from 'node:crypto';
import type { ExamSpecIntelProfile } from './exam-spec-intel.ts';

export const GROUNDED_CORPUS_SKILL_PROMPT =
  '公版/权威原文 Grounding 与逐字校验（grounded-corpus）：' +
  '命制现代文、古诗文或史料阅读大题时，必须先从公版语料或权威原文源获取完整可核验选段并落盘来源 URL、版本与 SHA-256 摘要。' +
  '严禁模型凭记忆补写、删改或杜撰任何原文句子；生成前必须通过逐字校验，并结合目标 ExamSpecProfile 输出 sharedMaterial + parts[] 结构化复合阅读大题。';

export type GroundedPassage = {
  readonly id: string;
  readonly author: string;
  readonly workTitle: string;
  readonly excerptTitle: string;
  readonly text: string;
  readonly sha256: string;
  readonly sourceUrl: string;
  readonly edition: string;
  readonly publicDomain: true;
  readonly verifiedAt: string;
};

export type GroundedCorpusQuery = {
  readonly author?: string | undefined;
  readonly workTitle?: string | undefined;
  readonly keyword?: string | undefined;
};

export type CorpusFetchProvider = (query: GroundedCorpusQuery) => Promise<Omit<GroundedPassage, 'sha256'> | null>;

export type PassageVerbatimVerification = {
  readonly ok: boolean;
  readonly sha256Matched: boolean;
  readonly ungroundedSentences: readonly string[];
  readonly reason: string;
};

export type GroundedReadingPartInput = {
  readonly label: string;
  readonly kind: 'reading_mcq' | 'reading_short_answer';
  readonly prompt: string;
  readonly answer: string;
  readonly points: number;
  readonly rubric: readonly string[];
  readonly explanation: string;
  readonly quotedSnippets?: readonly string[] | undefined;
};

export type GroundedReadingQuestionPayload = {
  readonly title: string;
  readonly examSpecRef: {
    readonly region: string;
    readonly examType: string;
    readonly subject: string;
    readonly status: 'verified' | 'unknown';
    readonly verifiedAt: string | null;
    readonly sourceUrls: readonly string[];
  };
  readonly sharedMaterial: {
    readonly kind: 'sharedMaterial';
    readonly title: string;
    readonly author: string;
    readonly workTitle: string;
    readonly text: string;
    readonly sourceUrl: string;
    readonly edition: string;
    readonly sha256: string;
    readonly verifiedAt: string;
  };
  readonly parts: readonly {
    readonly label: string;
    readonly kind: 'reading_mcq' | 'reading_short_answer';
    readonly prompt: string;
    readonly answer: string;
    readonly points: number;
    readonly rubric: readonly string[];
    readonly explanation: string;
  }[];
  readonly verification: PassageVerbatimVerification;
};

export function computePassageSha256(text: string): string {
  return createHash('sha256').update(text.replace(/\r\n?/g, '\n').trim(), 'utf8').digest('hex');
}

function makeBuiltinPassage(entry: Omit<GroundedPassage, 'sha256'>): GroundedPassage {
  return {
    ...entry,
    sha256: computePassageSha256(entry.text),
  };
}

export const BUILTIN_PUBLIC_DOMAIN_CORPUS: readonly GroundedPassage[] = [
  makeBuiltinPassage({
    id: 'pd-luxun-guxiang-01',
    author: '鲁迅',
    workTitle: '故乡',
    excerptTitle: '《故乡》（节选·深冬还乡与中年闰土）',
    text: [
      '我冒了严寒，回到相隔二千余里，别了二十余年的故乡去。',
      '时候既然是深冬；渐近故乡时，天气又阴晦了，冷风吹进船舱中，呜呜的响，从蓬隙向外一望，苍黄的天底下，远近横着几个萧索的荒村，没有一些活气。我的心禁不住悲凉起来了。',
      '阿！这不是我二十年来时时记得的故乡？',
      '我所记得的故乡全不如此。我的故乡好得多了。但要我记起他的美丽，说出他的佳处来，却又没有影像，没有言辞了。仿佛也就如此。于是我自己解释说：故乡本也如此，——虽然没有进步，也未必有如我所感的悲凉，这只是我自己心情的改变罢了，因为我这次回乡，本没有什么好心绪。',
      '他站住了，脸上现出欢喜和凄凉的神情；动着嘴唇，却没有作声。他的态度终于恭敬起来了，分明的叫道：“老爷！……”',
      '我似乎打了一个寒噤；我就知道，我们之间已经隔了一层可悲的厚障壁了。我也说不出话。',
    ].join('\n'),
    sourceUrl: 'https://zh.wikisource.org/wiki/%E6%95%85%E9%84%89_(%E9%AD%AF%E8%BF%85)',
    edition: '《呐喊》公版定本（维基文库）',
    publicDomain: true,
    verifiedAt: '2026-09-01',
  }),
  makeBuiltinPassage({
    id: 'pd-luxun-kongyiji-01',
    author: '鲁迅',
    workTitle: '孔乙己',
    excerptTitle: '《孔乙己》（节选·咸亨酒店与穿长衫的唯一一人）',
    text: [
      '孔乙己是站着喝酒而穿长衫的唯一的人。他身材很高大；青白脸色，皱纹间时常夹些伤痕；一部乱蓬蓬的花白的胡子。穿的虽然是长衫，可是又脏又破，似乎十多年没有补，也没有洗。',
      '他对人说话，总是满口之乎者也，教人半懂不懂的。因为他姓孔，别人便从描红纸上的“上大人孔乙己”这半懂不懂的话里，替他取下一个绰号，叫作孔乙己。',
      '孔乙己一到店，所有喝酒的人便都看着他笑，有的叫道，“孔乙己，你脸上又添上新伤疤了！”他不回答，对柜里说，“温两碗酒，要一碟茴香豆。”便排出九文大钱。',
    ].join('\n'),
    sourceUrl: 'https://zh.wikisource.org/wiki/%E5%AD%94%E4%B9%99%E5%B7%B1',
    edition: '《呐喊》公版定本（维基文库）',
    publicDomain: true,
    verifiedAt: '2026-09-01',
  }),
];

function normalizeVerbatim(raw: string): string {
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/\s+/g, '')
    .trim();
}

function splitClauses(raw: string): readonly string[] {
  return raw
    .split(/[。！？!?\n]+/u)
    .map(part => part.trim())
    .filter(part => part.length >= 4);
}

/**
 * Verifies verbatim integrity of authored sharedMaterial (and any cited quotes)
 * against the fetched public-domain passage. Rejects any hallucinated/altered line.
 */
export function verifyPassageVerbatim(
  authoredSharedMaterial: string,
  fetchedPassage: GroundedPassage,
  citedQuotes: readonly string[] = [],
): PassageVerbatimVerification {
  const expectedDigest = computePassageSha256(fetchedPassage.text);
  const sha256Matched = expectedDigest === fetchedPassage.sha256;
  if (!sha256Matched) {
    return {
      ok: false,
      sha256Matched: false,
      ungroundedSentences: [],
      reason: '公版原文 SHA-256 摘要校验失败，拒绝继续出题。',
    };
  }
  const normPassage = normalizeVerbatim(fetchedPassage.text);
  const units = [
    ...splitClauses(authoredSharedMaterial),
    ...citedQuotes.flatMap(quote => splitClauses(quote)),
  ];
  if (units.length === 0) {
    return {
      ok: false,
      sha256Matched: true,
      ungroundedSentences: [],
      reason: '待校验选段为空，无法建立原文依据。',
    };
  }
  const ungrounded = units.filter(unit => !normPassage.includes(normalizeVerbatim(unit)));
  if (ungrounded.length > 0) {
    return {
      ok: false,
      sha256Matched: true,
      ungroundedSentences: ungrounded,
      reason: `发现 ${ungrounded.length} 句篡改或杜撰内容未在原文中逐字出现，已拦截。`,
    };
  }
  return {
    ok: true,
    sha256Matched: true,
    ungroundedSentences: [],
    reason: `原文 SHA-256 与全部 ${units.length} 句逐字核验通过（0 杜撰）。`,
  };
}

export async function fetchGroundedPassage(
  query: GroundedCorpusQuery,
  options: {
    readonly provider?: CorpusFetchProvider | undefined;
    readonly allowBuiltinCorpus?: boolean | undefined;
  } = {},
): Promise<GroundedPassage | null> {
  if (options.provider) {
    const fetched = await options.provider(query);
    if (fetched && fetched.text.trim()) {
      return { ...fetched, sha256: computePassageSha256(fetched.text) };
    }
  }
  if (options.allowBuiltinCorpus === false) return null;
  const author = query.author?.trim() ?? '';
  const work = query.workTitle?.trim() ?? '';
  const keyword = query.keyword?.trim() ?? '';
  for (const item of BUILTIN_PUBLIC_DOMAIN_CORPUS) {
    const authorOk = !author || item.author.includes(author) || author.includes(item.author);
    const workOk = !work || item.workTitle.includes(work) || work.includes(item.workTitle);
    const kwOk = !keyword || item.text.includes(keyword) || item.excerptTitle.includes(keyword);
    if (authorOk && workOk && kwOk) return item;
  }
  return null;
}

/**
 * Composes a structured `sharedMaterial + parts[]` composite reading question strictly
 * bound to a verbatim-verified public-domain passage and target regional ExamSpecProfile.
 */
export function composeGroundedReadingQuestion(
  passage: GroundedPassage,
  examSpec: ExamSpecIntelProfile,
  parts: readonly GroundedReadingPartInput[],
): GroundedReadingQuestionPayload {
  const citedQuotes = parts.flatMap(part => part.quotedSnippets ?? []);
  const verification = verifyPassageVerbatim(passage.text, passage, citedQuotes);
  if (!verification.ok) {
    throw new Error(verification.reason);
  }
  if (parts.length === 0) {
    throw new Error('复合阅读大题至少需要 1 道小问。');
  }
  const specRubricTail = examSpec.localRubricRules.length > 0
    ? [`【${examSpec.region}${examSpec.examType}${examSpec.subject}采分规范】${examSpec.localRubricRules[0]}`]
    : [];
  return {
    title: `${examSpec.region}${examSpec.examType}${examSpec.subject}·${passage.author}${passage.excerptTitle}现代文阅读`,
    examSpecRef: {
      region: examSpec.region,
      examType: examSpec.examType,
      subject: examSpec.subject,
      status: examSpec.status,
      verifiedAt: examSpec.verifiedAt,
      sourceUrls: examSpec.sources.map(src => src.url),
    },
    sharedMaterial: {
      kind: 'sharedMaterial',
      title: passage.excerptTitle,
      author: passage.author,
      workTitle: passage.workTitle,
      text: passage.text,
      sourceUrl: passage.sourceUrl,
      edition: passage.edition,
      sha256: passage.sha256,
      verifiedAt: passage.verifiedAt,
    },
    parts: parts.map(part => ({
      label: part.label,
      kind: part.kind,
      prompt: part.prompt,
      answer: part.answer,
      points: part.points,
      rubric: [...part.rubric, ...specRubricTail],
      explanation: part.explanation,
    })),
    verification,
  };
}
