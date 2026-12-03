import { learningToolError } from './tool-error.ts';
import { createHash } from 'node:crypto';
import { remoteToolDefinition, type RemoteTool } from './mcp-tools.ts';
import type { ToolDefinition } from './learning-tools.ts';

const maximumQuery = 500, maximumMatches = 3, minSemanticScore = 0.28, rrfK = 60, maxVectorCache = 512;

export type EmbedToolTexts = (
  texts: readonly string[],
  inputType: 'query' | 'document',
) => Promise<readonly (readonly number[] | undefined)[] | null>;

export const findTools = {
  type: 'function',
  function: {
    name: 'find_tools',
    description: '按任务关键词或准确名称查找本轮已授权的按需工具。匹配工具的参数定义将加入本轮后续请求并保持可用。',
    parameters: { type: 'object', properties: { query: { type: 'string', minLength: 1, maxLength: maximumQuery } }, required: ['query'], additionalProperties: false },
  },
};

const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
const normalize = (text: string) => text.normalize('NFKC').toLowerCase();
const hasHan = /\p{Script=Han}/u;
const wireName = /^mcp_[a-z0-9_-]*_[a-f0-9]{12}$/;

const SYNONYM_GROUPS: readonly (readonly string[])[] = [
  ['搜索', '检索', '联网', '网页', '查找', 'search', 'web', 'exa', 'internet', 'lookup'],
  ['笔记', '文档', '页面', 'notion', 'page', 'doc', 'docs', 'note', 'notes'],
  ['计算', '验算', '代码', '程序', 'python', 'calc', 'calculation', 'math', 'code', 'compute'],
  ['记忆', '偏好', '记住', 'memory', 'belief', 'preference', 'remember'],
  ['教材', '讲义', '课本', 'textbook', 'page', 'lesson'],
  ['题目', '出题', '练习', '试卷', 'question', 'paper', 'quiz', 'exercise'],
  ['图谱', '概念', '关系', '知识边', 'graph', 'concept', 'edge', 'relation'],
  ['日程', '考试', '计划', '日历', 'schedule', 'exam', 'plan', 'calendar'],
];

const SYNONYM_MAP = new Map<string, Set<string>>();
const HAN_SYNONYMS: string[] = [];
for (const group of SYNONYM_GROUPS) {
  for (const raw of group) {
    const key = normalize(raw);
    const peers = SYNONYM_MAP.get(key) ?? new Set<string>();
    SYNONYM_MAP.set(key, peers);
    for (const peer of group) { const p = normalize(peer); if (p !== key) peers.add(p); }
    if (hasHan.test(key)) HAN_SYNONYMS.push(key);
  }
}

const vectorCache = new Map<string, readonly number[]>();
function rememberVector(key: string, vector: readonly number[]) {
  if (vectorCache.size >= maxVectorCache && !vectorCache.has(key)) {
    const oldest = vectorCache.keys().next().value;
    if (oldest !== undefined) vectorCache.delete(oldest);
  }
  vectorCache.set(key, vector);
}

const words = (text: string) => new Set(
  Array.from(segmenter.segment(normalize(text.replace(/([a-z0-9])([A-Z])/g, '$1 $2')).replace(/[^\p{L}\p{N}]+/gu, ' ')))
    .filter(({ isWordLike, segment }) => isWordLike && segment.length >= 2)
    .map(({ segment }) => segment),
);

const paramKeys = (schema: unknown) => {
  const props = schema && typeof schema === 'object' ? (schema as { properties?: Record<string, unknown> }).properties : undefined;
  return props && typeof props === 'object' ? Object.keys(props).join(' ') : '';
};

function expandTerms(exactQuery: string, rawQuery: string) {
  const weights = new Map<string, number>();
  for (const term of [...(exactQuery.match(/\p{Script=Han}{2,}/gu) ?? []), ...words(rawQuery)]) weights.set(term, 1);
  for (const term of [...weights.keys()]) {
    for (const peer of SYNONYM_MAP.get(term) ?? []) if (!weights.has(peer)) weights.set(peer, 0.65);
  }
  for (const han of HAN_SYNONYMS) {
    if (!exactQuery.includes(han)) continue;
    if (!weights.has(han)) weights.set(han, 0.9);
    for (const peer of SYNONYM_MAP.get(han) ?? []) if (!weights.has(peer)) weights.set(peer, 0.65);
  }
  return weights;
}

function cosine(a: readonly number[], b: readonly number[]) {
  if (!a.length || a.length !== b.length) return 0;
  let dot = 0, normA = 0, normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]!, y = b[i]!;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  return normA > 0 && normB > 0 ? dot / Math.sqrt(normA * normB) : 0;
}

export function studyToolDiscovery(
  remotes: ReadonlyMap<string, RemoteTool>,
  local: readonly ToolDefinition[] = [],
  options?: { embedTexts?: EmbedToolTexts },
) {
  const makeEntry = (
    descriptor: { name: string; declarationVersion: string; schemaRef: string },
    definition: ToolDefinition, originalName: string, nameSrc: string, description: string, schema: unknown, embedText: string,
  ) => {
    const nameWords = words(nameSrc), paramWords = words(paramKeys(schema)), descriptionWords = words(description);
    const allWords = new Set([...nameWords, ...paramWords, ...descriptionWords]);
    return {
      descriptor, definition, originalName: normalize(originalName), nameWords, paramWords, descriptionWords,
      descriptionText: normalize(description), allWords, docLen: Math.max(1, allWords.size), embedText,
    };
  };
  const catalog = Array.from(remotes, ([name, remote]) => {
    const { server, tool } = remote;
    const declarationVersion = createHash('sha256').update(JSON.stringify([server.url, tool])).digest('hex');
    const pKeys = paramKeys(tool.inputSchema);
    return makeEntry(
      { name, declarationVersion, schemaRef: 'mcp:' + name + '@' + declarationVersion },
      remoteToolDefinition(name, remote), tool.name, tool.name + ' ' + server.id, tool.description, tool.inputSchema,
      `${tool.name} (${server.id}): ${tool.description}${pKeys ? ' [' + pKeys + ']' : ''}`,
    );
  });
  for (const definition of local) {
    const { name, description, parameters } = definition.function;
    const declarationVersion = createHash('sha256').update(JSON.stringify(definition)).digest('hex');
    const pKeys = paramKeys(parameters);
    catalog.push(makeEntry(
      { name, declarationVersion, schemaRef: 'local:' + name + '@' + declarationVersion },
      definition, name, name, description, parameters,
      `${name}: ${description}${pKeys ? ' [' + pKeys + ']' : ''}`,
    ));
  }
  const df = new Map<string, number>();
  let totalDocLen = 0;
  for (const entry of catalog) {
    totalDocLen += entry.docLen;
    for (const word of entry.allWords) df.set(word, (df.get(word) ?? 0) + 1);
  }
  const docCount = Math.max(1, catalog.length), avgDl = totalDocLen / docCount;
  const idf = (term: string) => Math.log(1 + (docCount - (df.get(term) ?? 0) + 0.5) / ((df.get(term) ?? 0) + 0.5));
  const discovered = new Map<string, ToolDefinition>();
  type Entry = (typeof catalog)[number];
  type Scored = { entry: Entry; exact: boolean; name: string[]; description: string[]; score: number; semScore: number };
  const byName = (a: Entry, b: Entry) => a.descriptor.name < b.descriptor.name ? -1 : a.descriptor.name > b.descriptor.name ? 1 : 0;
  const badQuery = () => ({ content: JSON.stringify(learningToolError('invalid_args', 'query', '查询需填写任务关键词或准确工具名，最多 500 个字符。')), summary: '查找工具 · 参数错误' });

  const scoreLexical = (rawQuery: string) => {
    const exactQuery = normalize(rawQuery.trim()), exactWireName = wireName.test(exactQuery);
    const weighted = exactWireName ? new Map<string, number>() : expandTerms(exactQuery, rawQuery);
    const ranked: Scored[] = catalog.map(entry => {
      const exact = exactWireName ? exactQuery === normalize(entry.descriptor.name) : exactQuery === entry.originalName;
      const name: string[] = [], description: string[] = [];
      let score = 0;
      if (!exactWireName) {
        const norm = 0.5 + 0.5 * (entry.docLen / avgDl);
        for (const [term, qWeight] of weighted) {
          const inName = entry.nameWords.has(term), inParam = entry.paramWords.has(term);
          const inDesc = entry.descriptionWords.has(term) || (hasHan.test(term) && entry.descriptionText.includes(term));
          const tf = (inName ? 3 : 0) + (inParam ? 1.5 : 0) + (inDesc ? 1 : 0);
          if (tf <= 0) continue;
          (inName ? name : description).push(term);
          score += qWeight * idf(term) * ((tf * 2.2) / (tf + 1.2 * norm));
        }
      }
      return { entry, exact, name, description, score, semScore: 0 };
    });
    return { hasExact: ranked.some(m => m.exact), ranked };
  };

  const format = (matches: readonly Scored[]) => {
    const items = matches.slice(0, maximumMatches).map(({ entry, exact, name, description }) => {
      const { descriptor, definition } = entry;
      discovered.set(descriptor.schemaRef, definition);
      const match = exact ? { by: 'name' as const }
        : name.length || description.length ? { by: 'keywords' as const, name: name.slice(0, 4), description: description.slice(0, 4) }
          : { by: 'semantic' as const };
      return { ...descriptor, match };
    });
    return {
      content: JSON.stringify({ items, message: items.length ? '匹配工具已加入本轮可用工具列表，请按返回的 name 和参数定义调用。' : '本轮没有匹配的已授权工具。可换用更具体的任务词或准确工具名，也可用当前工具继续。' }),
      summary: '查找工具 · ' + (items.length ? items.length + ' 项匹配' : '无匹配'),
    };
  };

  return {
    find(query: unknown) {
      if (typeof query !== 'string' || query.length > maximumQuery || !query.trim()) return badQuery();
      const { hasExact, ranked } = scoreLexical(query);
      return format(ranked.filter(m => (hasExact ? m.exact : m.score > 0)).sort((a, b) => b.score - a.score || byName(a.entry, b.entry)));
    },
    async findAsync(query: unknown) {
      if (typeof query !== 'string' || query.length > maximumQuery || !query.trim()) return badQuery();
      const { hasExact, ranked } = scoreLexical(query);
      const lexRanked = ranked.filter(m => (hasExact ? m.exact : m.score > 0)).sort((a, b) => b.score - a.score || byName(a.entry, b.entry));
      if (hasExact || !options?.embedTexts || !catalog.length) return format(lexRanked);
      try {
        const missing = catalog.filter(e => !vectorCache.has(e.descriptor.declarationVersion));
        if (missing.length) {
          const vecs = await options.embedTexts(missing.map(e => e.embedText), 'document');
          vecs?.forEach((vec, i) => { if (vec?.length) rememberVector(missing[i]!.descriptor.declarationVersion, vec); });
        }
        const qVec = (await options.embedTexts([query.trim()], 'query'))?.[0];
        if (!qVec?.length) return format(lexRanked);
        for (const item of ranked) {
          const docVec = vectorCache.get(item.entry.descriptor.declarationVersion);
          item.semScore = docVec ? cosine(qVec, docVec) : 0;
        }
        const semRanked = ranked.filter(m => m.semScore >= minSemanticScore).sort((a, b) => b.semScore - a.semScore || byName(a.entry, b.entry));
        if (!semRanked.length) return format(lexRanked);
        const lexRank = new Map(lexRanked.map((m, i) => [m.entry.descriptor.schemaRef, i + 1]));
        const semRank = new Map(semRanked.map((m, i) => [m.entry.descriptor.schemaRef, i + 1]));
        const rrf = (m: Scored) => {
          const lr = lexRank.get(m.entry.descriptor.schemaRef), sr = semRank.get(m.entry.descriptor.schemaRef);
          return (lr ? 1 / (rrfK + lr) : 0) + (sr ? 1 / (rrfK + sr) : 0);
        };
        return format(ranked.filter(m => lexRank.has(m.entry.descriptor.schemaRef) || semRank.has(m.entry.descriptor.schemaRef))
          .sort((a, b) => rrf(b) - rrf(a) || b.score - a.score || b.semScore - a.semScore || byName(a.entry, b.entry)));
      } catch {
        return format(lexRanked);
      }
    },
    takeDefinitions: () => [...discovered].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, definition]) => definition),
  };
}
