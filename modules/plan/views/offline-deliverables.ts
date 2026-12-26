import type { TodayC5MistakeCrystal } from './today-c5-signals.ts';

export type OfflineReviewTopic = {
  readonly id: string; readonly title: string; readonly summary?: string;
  readonly tag?: '薄弱概念' | '已稳要点' | '自留口诀';
};

export type PocketCheatSheetItem = {
  readonly id: string; readonly code: string; readonly title: string; readonly detail: string;
  readonly tag: NonNullable<OfflineReviewTopic['tag']> | '学习回看' | '错因结晶' | '避坑雷区' | '学法备忘' | '考前防雷';
};
export type PocketCheatSheetPanel = { readonly panelIndex: 1 | 2 | 3; readonly heading: string; readonly items: readonly PocketCheatSheetItem[] };
export type PocketCheatSheetData = {
  readonly title: string; readonly generatedDate: string; readonly goalText: string | null; readonly totalItems: number;
  readonly panels: readonly [PocketCheatSheetPanel, PocketCheatSheetPanel, PocketCheatSheetPanel];
};
export type ExamTaperPocketTopics = {
  readonly pocketTopics?: readonly string[];
  readonly pocketConceptIds?: readonly (string | null)[];
};
export type PocketCardMark = { readonly code: string; readonly topic: string; readonly mark: 'checked' | 'flagged' };
export type PocketCardReconcileResult = {
  readonly stabilizedTopics: readonly { readonly code: string; readonly topic: string }[];
  readonly flaggedFollowUps: readonly { readonly code: string; readonly topic: string; readonly noteTitle: string; readonly noteMarkdown: string }[];
  readonly ackMarkdown: string | null; readonly summary: string;
};
export type PocketCheatSheetInput = {
  readonly ownWordsByConcept?: Readonly<Record<string, string>>;
  readonly day: string; readonly goalText?: string | null; readonly mistakeCrystals?: readonly TodayC5MistakeCrystal[];
  readonly reviewTopics?: readonly OfflineReviewTopic[];
  readonly minefields?: readonly { readonly id: string; readonly title: string; readonly detail: string }[];
  readonly playbookTips?: readonly string[]; readonly examTaperTopics?: ExamTaperPocketTopics | null;
};
export type CommuteAudioSegment = {
  readonly segmentId: string; readonly kind: 'intro' | 'crystal_walkthrough' | 'closing'; readonly title: string;
  readonly spokenText: string; readonly estimatedSec: number; readonly sourceFactId?: string; readonly conceptId?: string;
  readonly retrievalCue?: {
    readonly promptText: string;
    readonly pauseSec: number;
    readonly revealText: string;
    /** 有私人回响时，云端朗读和离线保存只可使用这份原判据。 */
    readonly narrationText?: string;
  };
};
export type CommuteAudioBriefing = {
  readonly version: 'commute-audio@2'; readonly mode: 'calm_spoken_briefing'; readonly zeroPressure: true;
  readonly totalEstimatedSec: number; readonly totalChars: number; readonly segments: readonly CommuteAudioSegment[];
  readonly mediaSession: { readonly title: string; readonly artist: string; readonly album: string; readonly bookmarkActionLabel: string };
};
export type CommuteAudioInput = {
  readonly ownWordsByConcept?: Readonly<Record<string, string>>;
  readonly day: string; readonly now?: string; readonly timeZone?: string; readonly goalText?: string | null;
  readonly mistakeCrystals?: readonly TodayC5MistakeCrystal[];
  readonly reviewTopics?: readonly OfflineReviewTopic[];
  readonly examTaperTopics?: ExamTaperPocketTopics | null;
};

const LATEX_WORDS: Readonly<Record<string, string>> = {
  alpha: '阿尔法', beta: '贝塔', gamma: '伽马', delta: '德尔塔', Delta: '德尔塔', theta: '西塔',
  lambda: '拉姆达', mu: '缪', omega: '欧米伽', Omega: '欧米伽', pi: '派', sigma: '西格玛',
  Sigma: '求和', sum: '求和', infty: '无穷大', le: '小于等于', leq: '小于等于', ge: '大于等于',
  geq: '大于等于', ne: '不等于', neq: '不等于', approx: '约等于', equiv: '恒等于', Rightarrow: '推出',
  rightarrow: '趋向于', to: '趋向于', leftrightarrow: '等价于', times: '乘以', cdot: '乘以', div: '除以',
  pm: '正负', in: '属于', subset: '包含于', subseteq: '包含于', cup: '并', cap: '交', int: '积分',
  lim: '极限', sin: '正弦', cos: '余弦', tan: '正切', ln: '自然对数', log: '对数',
};
const DIGIT_ZH = '零一二三四五六七八九';

/** Deterministic zero-LaTeX spoken-Chinese rewriter: never leaves raw $, \, or ^ for TTS. */
export function verbalizeToSpokenChinese(raw: string): string {
  let out = raw
    .replace(/\$\$([\s\S]*?)\$\$|\$([^$]+?)\$|\\\[([\s\S]*?)\\\]|\\\(([\s\S]*?)\\\)/g, (_m, a, b, c, d) => ` ${a ?? b ?? c ?? d} `)
    .replace(/\\(?:text|mathrm|mathbf|mathit|operatorname|boldsymbol)\{([^{}]*)\}/g, '$1')
    .replace(/([a-zA-Z])''\s*(?:\([^()]*\))?/g, '$1 的二阶导数')
    .replace(/([a-zA-Z])'\s*(?:\([^()]*\))?/g, '$1 的一阶导数');
  for (let pass = 0; pass < 3; pass++) {
    out = out
      .replace(/\\(?:d|t)?frac\{([^{}]+)\}\{([^{}]+)\}/g, '$2 分之 $1')
      .replace(/\\sqrt\[([^\]]+)\]\{([^{}]+)\}/g, '$1 次根号 $2')
      .replace(/\\sqrt\{([^{}]+)\}/g, '根号 $1');
  }
  return out
    .replace(/\\([a-zA-Z]+)\b/g, (_m, name: string) => (Object.hasOwn(LATEX_WORDS, name) ? ` ${LATEX_WORDS[name]} ` : ' '))
    .replace(/\\[,;:! ]/g, ' ')
    .replace(/\^\{\s*-\s*([^{}]+)\}|\^(-\d+)/g, (_m, a, b) => ` 的负 ${a ?? b} 次方`)
    .replace(/\^\{\s*2\s*\}|\^2(?![0-9])/g, '的平方')
    .replace(/\^\{\s*3\s*\}|\^3(?![0-9])/g, '的立方')
    .replace(/\^\{([^{}]+)\}|\^([a-zA-Z0-9]+)/g, (_m, a, b) => `的 ${a ?? b} 次方`)
    .replace(/_\{([0-9])\}|_([0-9])(?![0-9])/g, (_m, a, b) => ` ${DIGIT_ZH[Number(a ?? b)] ?? a ?? b}`)
    .replace(/_\{([^{}]+)\}|_([a-zA-Z0-9]+)/g, (_m, a, b) => ` 下标 ${a ?? b}`)
    .replace(/[$\\^{}`*_#]/g, ' ')
    .replace(/<=|≤/g, ' 小于等于 ')
    .replace(/>=|≥/g, ' 大于等于 ')
    .replace(/!=|≠/g, ' 不等于 ')
    .replace(/->|→/g, ' 推导出 ')
    .replace(/\s+/g, ' ')
    .trim();
}

function episodePrefix(day: string, seed: string): string {
  let hash = 5381;
  for (let i = 0; i < seed.length; i++) hash = ((hash << 5) + hash + seed.charCodeAt(i)) >>> 0;
  return `${day}:${hash.toString(36).slice(0, 6)}`;
}

const uniqueTrimmed = (items?: readonly string[]) =>
  [...new Set((items ?? []).map(s => s.trim()).filter(Boolean))];

const withoutEnding = (text: string) => text.trim().replace(/[。！？.!?；;，,：:\s]+$/u, '');
const textKey = (text: string) => withoutEnding(text.normalize('NFC')).replace(/\s+/gu, ' ');

/** One question can contribute the same rule to several concepts. Keep its first titled source intact. */
export function distinctMistakeCrystals(crystals: readonly TodayC5MistakeCrystal[] = []) {
  const byRule = new Map<string, TodayC5MistakeCrystal>();
  for (const crystal of crystals) {
    const key = textKey(crystal.rule);
    if (!key) continue;
    const first = byRule.get(key);
    if (!first || (!first.conceptTitle?.trim() && crystal.conceptTitle?.trim())) byRule.set(key, crystal);
  }
  return [...byRule.values()];
}

function takeawayEchoes(words: PocketCheatSheetInput['ownWordsByConcept']) {
  const used = new Set<string>();
  return (id?: string) => {
    if (!id || !words || !Object.hasOwn(words, id) || used.has(id)) return '';
    const phrase = spokenPhrase(words[id] ?? '');
    if (!phrase) return '';
    used.add(id);
    return `你上次自己记了一句：${phrase}。`;
  };
}

type ReviewPoint = OfflineReviewTopic & { readonly sourceFactId?: string };

// Keep the planner's concept binding. A paper label alone cannot identify a concept.
function examPoints(input: CommuteAudioInput): ReviewPoint[] {
  const exam = input.examTaperTopics;
  const topics = exam?.pocketTopics?.slice(0, 3) ?? [];
  if (!topics.length) return [];
  const seen = new Set<string>();
  const specific: ReviewPoint[] = [];
  for (const [i, title] of topics.entries()) {
    const id = exam?.pocketConceptIds?.[i];
    if (!id) continue;
    const crystal = input.mistakeCrystals?.find(c => c.conceptId === id && c.rule.trim() && !seen.has(textKey(c.rule)));
    const own = input.ownWordsByConcept?.[id]?.trim();
    if (crystal) {
      specific.push({ id, title, summary: crystal.rule, sourceFactId: crystal.factId });
      seen.add(textKey(crystal.rule));
    } else if (own && !seen.has(textKey(own))) {
      specific.push({ id, title, tag: '自留口诀' });
      seen.add(textKey(own));
    }
  }
  if (specific.length) return specific;
  return [{ id: (topics.length === 1 && exam?.pocketConceptIds?.[0]) || 'taper-pocket-1',
    title: uniqueTrimmed(topics).join('、'), summary: '回想一个熟悉的例子，看看哪些前提不能省略。' }];
}

function reviewPoints(input: CommuteAudioInput): ReviewPoint[] {
  const points: ReviewPoint[] = [];
  const grouped = new Map<string, number>();
  for (const t of input.reviewTopics ?? []) {
    if (!t.title.trim()) continue;
    const summary = t.summary?.trim();
    const key = summary ? textKey(summary) : t.tag ?? '';
    const index = input.ownWordsByConcept?.[t.id] ? undefined : grouped.get(key);
    if (index !== undefined) {
      const first = points[index]!;
      points[index] = { ...first, title: uniqueTrimmed([first.title, t.title]).join('、') };
    } else {
      if (points.length === 3) break;
      if (!input.ownWordsByConcept?.[t.id]) grouped.set(key, points.length);
      points.push(t);
    }
  }
  return points;
}

export function buildPocketCheatSheetData(input: PocketCheatSheetInput): PocketCheatSheetData {
  type RawItem = Omit<PocketCheatSheetItem, 'code'> & { conceptId?: string | undefined };
  const dedupe = (items: readonly RawItem[], byDetail = false) => {
    const titles = new Set<string>();
    const details = new Set<string>();
    return items.filter(item => {
      const title = textKey(item.title);
      const detail = textKey(item.detail);
      if (titles.has(title) || (byDetail && details.has(detail))) return false;
      if (title) titles.add(title);
      if (byDetail && detail) details.add(detail);
      return true;
    });
  };
  const exam = examPoints(input);
  const p1Raw = dedupe(distinctMistakeCrystals(input.mistakeCrystals)
    .filter(c => !exam.some(t => t.sourceFactId && t.sourceFactId === c.factId)).map(c => ({
    id: c.factId, conceptId: c.conceptId, title: c.conceptTitle?.trim().slice(0, 48) ?? '',
    detail: c.rule.trim().slice(0, 140), tag: '错因结晶',
  })), true).slice(0, 3).map((item, i) => ({
    ...item, id: item.id || `crystal-${i + 1}`, title: item.title || `错因 #${i + 1}`,
  }));
  const p2Raw = dedupe(reviewPoints(input).map(c => ({
    id: c.id, conceptId: c.id, title: c.title.trim().slice(0, 48), tag: c.tag ?? '学习回看',
    detail: (c.summary?.trim() || (c.tag === '已稳要点' ? '回想一个熟悉的例子，按自己的节奏看一眼就好。'
      : c.tag === '自留口诀' ? '这是你给自己留的提醒。'
      : c.tag === '薄弱概念' ? '留意定义的适用条件和容易混淆的边界。'
      : '按自己的节奏回看这一条要点即可。')).slice(0, 140),
  }))).slice(0, 3);
  const pocketRaw: RawItem[] = exam.map(t => ({
    id: t.sourceFactId ?? t.id, conceptId: t.id, title: t.title.slice(0, 48),
    detail: (t.summary ?? '回想一下自己留下的口诀。').slice(0, 140), tag: '考前防雷',
  }));
  const p3Raw = dedupe([
    ...pocketRaw,
    ...(input.minefields ?? []).map(m => ({
      id: m.id, title: m.title.trim().slice(0, 48), detail: m.detail.trim().slice(0, 140), tag: '避坑雷区' as const,
    })),
    ...uniqueTrimmed(input.playbookTips)
      .map((t, i) => ({ id: `tip-${i + 1}`, title: `考前备忘 #${i + 1}`, detail: t.slice(0, 140), tag: '学法备忘' as const })),
  ]).slice(0, 3);
  let seq = 0;
  const echoFor = takeawayEchoes(input.ownWordsByConcept);
  const stamp = (items: readonly RawItem[]): PocketCheatSheetItem[] =>
    items.map(({ conceptId, ...item }) => {
      const echo = echoFor(conceptId);
      if (echo) {
        const base = spokenPhrase(item.detail);
        const budget = Math.max(60, 159 - echo.length);
        item.detail = (base.length > budget ? base.slice(0, budget) + '…' : base + '。') + echo;
      }
      return { ...item, code: `PK-${String(++seq).padStart(2, '0')}` };
    });
  const reserved = new Set(exam.map(t => t.id));
  const other = (items: RawItem[]) => items.map(item =>
    item.conceptId && reserved.has(item.conceptId) ? { ...item, conceptId: undefined } : item);
  const [p1, p2, p3] = [stamp(other(p1Raw)), stamp(other(p2Raw)), stamp(p3Raw)];
  return {
    title: '一页三折口袋急救卡',
    generatedDate: input.day,
    goalText: input.goalText?.trim() || null,
    totalItems: p1.length + p2.length + p3.length,
    panels: [
      { panelIndex: 1, heading: '第一折 · 高频错因结晶', items: p1 },
      { panelIndex: 2, heading: '第二折 · 概念回看', items: p2 },
      { panelIndex: 3, heading: '第三折 · 避坑雷区与学法', items: p3 },
    ],
  };
}

export function parsePocketCardMarks(input: unknown): PocketCardMark[] {
  if (!Array.isArray(input) || !input.length || input.length > 24) throw new Error('请至少提供 1 条口袋卡勾选标记（最多 24 条）。');
  return input.map(raw => {
    const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
    if (!r || typeof r.topic !== 'string' || (r.mark !== 'checked' && r.mark !== 'flagged')) throw new Error('防雷卡的勾选内容格式无效。');
    return { code: typeof r.code === 'string' ? r.code : '', topic: r.topic, mark: r.mark };
  });
}

export function reconcilePocketCardMarks(marks: readonly PocketCardMark[]): PocketCardReconcileResult {
  const deduped = new Map<string, PocketCardMark>();
  for (const item of marks) {
    const topic = item.topic.trim().slice(0, 120);
    const code = item.code.trim().toUpperCase().slice(0, 16);
    if (!topic || (item.mark !== 'checked' && item.mark !== 'flagged')) continue;
    deduped.set(code || topic, { code, topic, mark: item.mark });
  }
  const stabilizedTopics: { readonly code: string; readonly topic: string }[] = [];
  const flaggedFollowUps: PocketCardReconcileResult['flaggedFollowUps'][number][] = [];
  for (const entry of deduped.values()) {
    if (entry.mark === 'checked') {
      stabilizedTopics.push({ code: entry.code, topic: entry.topic });
    } else {
      const label = entry.code ? `${entry.code} ${entry.topic}` : entry.topic;
      flaggedFollowUps.push({
        code: entry.code, topic: entry.topic,
        noteTitle: `口袋卡待复盘 · ${label}`.slice(0, 200),
        noteMarkdown: `来自离线口袋折叠卡回传标记（${entry.code || '未编号'} · [?] 待复盘）：\n\n- 主题：${entry.topic}\n- 下一步：回到书桌后先口述适用前提，再补做 1 道同型变式确认稳固。`,
      });
    }
  }
  const ackMarkdown = stabilizedTopics.length
    ? `来自离线口袋折叠卡回传标记（[✓] 稳了）：\n\n${stabilizedTopics.map(t => `- ${t.code ? `${t.code} ` : ''}${t.topic}`).join('\n')}`
    : null;
  const summary = !stabilizedTopics.length && !flaggedFollowUps.length
    ? '本次未勾选任何口袋卡标记。'
    : stabilizedTopics.length && flaggedFollowUps.length
      ? `已确认 ${stabilizedTopics.length} 项已稳要点，并将 ${flaggedFollowUps.length} 项待复盘条目写入整理夹。`
      : stabilizedTopics.length
        ? `已确认 ${stabilizedTopics.length} 项口袋卡要点稳固。`
        : `已将 ${flaggedFollowUps.length} 项待复盘条目写入整理夹。`;
  return { stabilizedTopics, flaggedFollowUps, ackMarkdown, summary };
}

const escapeHtml = (s: string) =>
  s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');

type PrintMarker = { count: number; runs: readonly { start: number; row: number; length: number }[] };

function pocketChecks(marker?: PrintMarker) {
  if (marker?.count !== 25) return '<div>□ 稳了　□ 待复盘</div>';
  // PK3 的二维码与两格共用同一坐标系，文本换行、打印缩放均不会挪动勾选区。
  const path = marker.runs.map(({ start, row, length }) => `M${start} ${row}h${length}v1h-${length}z`).join('');
  return `<svg class="checks" viewBox="-4 -4 78 33" xmlns="http://www.w3.org/2000/svg">
    <path d="${escapeHtml(path)}" shape-rendering="crispEdges"/>
    <g fill="none" stroke="black" stroke-width="1">
      <rect x="30" y="0" width="10" height="10"/><rect x="30" y="15" width="10" height="10"/>
    </g>
    <text x="44" y="7" font-size="6">稳了</text><text x="44" y="22" font-size="6">待复盘</text>
  </svg>`;
}

export function renderPocketCheatSheetHtml(data: PocketCheatSheetData, options?: {
  readonly autoPrint?: boolean; readonly version?: string; readonly markers?: ReadonlyMap<string, PrintMarker>;
}) {
  const edition = options?.version ? ' · 版次 ' + escapeHtml(options.version.slice(0, 10)) : '';
  let seq = 0;
  const card = (i: PocketCheatSheetItem) => {
    const code = escapeHtml(i.code || `PK-${String(++seq).padStart(2, '0')}`);
    return [
      `<article class="card" data-code="${code}"><div class="meta"><span class="code">${code}</span>`,
      `<span class="tag">${escapeHtml(i.tag)}</span></div>`,
      `<div class="line"><h3>${escapeHtml(i.title)}</h3>${pocketChecks(options?.markers?.get(i.code))}</div>`,
      `<p>${escapeHtml(i.detail)}</p></article>`,
    ].join('');
  };
  const cols = data.panels
    .map((panel, idx) => {
      const body = panel.items.length ? panel.items.map(card).join('') : '<p class="empty">这一折暂无待提醒项，保持当前节奏即可。</p>';
      return `<section class="panel${idx < 2 ? ' fold-guide' : ''}"><h2>${escapeHtml(panel.heading)}</h2>${body}</section>`;
    })
    .join('');
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8" /><link rel="icon" href="data:," /><title>${escapeHtml(data.title)} · ${escapeHtml(data.generatedDate)}</title>
<style>
@page { size: A4 landscape; margin: 6mm; }
* { box-sizing: border-box; }
body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Noto Sans SC", sans-serif; color: #111827; background: #fff; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
.screen-only { margin: 0 2mm 3mm; padding: 2mm 3mm; border-radius: 2mm; background: #f8fafc; border: 1px solid #cbd5e1; font-size: 9pt; color: #334155; }
@media print { .screen-only { display: none; } }
.sheet { position: relative; padding: 3mm 4mm; }
.fiducial { position: absolute; width: 5mm; height: 5mm; border-color: #0f172a; border-style: solid; border-width: 0; }
.fiducial.tl { top: 0; left: 0; border-top-width: 1.6pt; border-left-width: 1.6pt; }
.fiducial.tr { top: 0; right: 0; border-top-width: 1.6pt; border-right-width: 1.6pt; }
.fiducial.bl { bottom: 0; left: 0; border-bottom-width: 1.6pt; border-left-width: 1.6pt; }
.fiducial.br { bottom: 0; right: 0; border-bottom-width: 1.6pt; border-right-width: 1.6pt; }
header { display: flex; justify-content: space-between; align-items: baseline; padding: 0 2mm 3mm; border-bottom: 1px solid #cbd5e1; margin-bottom: 3mm; }
header h1 { margin: 0; font-size: 13pt; } header span { font-size: 9pt; color: #475569; }
main { display: grid; grid-template-columns: repeat(3, 1fr); min-height: 170mm; }
.panel { padding: 2mm 4mm; display: flex; flex-direction: column; gap: 3mm; }
.fold-guide { border-right: 1px dashed #94a3b8; }
.panel h2 { margin: 0 0 1mm; font-size: 10.5pt; color: #0f172a; border-bottom: 1px solid #e2e8f0; padding-bottom: 1.5mm; }
.card { border: 1px solid #cbd5e1; border-radius: 3mm; padding: 1.5mm 2mm; break-inside: avoid; overflow-wrap: anywhere; }
.meta { display: flex; justify-content: space-between; align-items: center; gap: 2mm; margin-bottom: 1mm; }
.code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 8pt; font-weight: 700; color: #0f172a; letter-spacing: 0.04em; }
.tag { display: inline-block; font-size: 7.5pt; color: #334155; background: #f1f5f9; border-radius: 2mm; padding: 0.5mm 2mm; }
.card h3 { margin: 0 0 1mm; font-size: 9.5pt; } .card p { margin: 0; font-size: 8.5pt; line-height: 1.45; color: #334155; }
.line { display: flex; align-items: center; justify-content: space-between; gap: 1mm; }
.checks { width: 39mm; height: 16.5mm; flex: none; }
.empty { font-size: 8.5pt; color: #64748b; margin: 4mm 0; }
</style></head><body>
<div class="screen-only">按 ⌘P / Ctrl+P 打印为 A4 横向三折口袋卡 · 用深色笔涂满一格，拍回核对后保存</div>
<div class="sheet" data-alignment="pocket-v3"><i class="fiducial tl"></i><i class="fiducial tr"></i><i class="fiducial bl"></i><i class="fiducial br"></i>
<header><h1>${escapeHtml(data.title)}</h1>
<span>${escapeHtml(data.generatedDate)}${edition}${data.goalText ? ` · ${escapeHtml(data.goalText)}` : ''} · 沿虚线三折即成口袋卡</span></header>
<main>${cols}</main></div></body></html>`;
}

function spokenLine(raw: string) {
  return verbalizeToSpokenChinese(raw).replace(/([。！？.!?；;])(?:\s*[。！？.!?；;])+/gu, '$1');
}

const spokenPhrase = (raw: string) => withoutEnding(spokenLine(raw));

function spokenPoint(raw: string) {
  return spokenPhrase(raw)
    .replace(/=/g, '等于')
    .replace(/>/g, '大于')
    .replace(/</g, '小于')
    .replace(/\+/g, '加')
    .replace(/-/g, '减')
    .split(/[。！？!?；;\n]/, 1)[0]!.trim();
}

function retrievalCue(question: string, point: string, echo = '') {
  const narrationText = `${spokenPhrase(point)}。`;
  return {
    promptText: `${spokenPhrase(question)}？`,
    pauseSec: 4,
    revealText: narrationText + echo,
    ...(echo && { narrationText }),
  };
}

const makeSegment = (
  segmentId: string, kind: CommuteAudioSegment['kind'], title: string, rawText: string,
  extra?: Pick<CommuteAudioSegment, 'sourceFactId' | 'conceptId' | 'retrievalCue'>,
): CommuteAudioSegment => {
  const spokenText = spokenLine(rawText);
  return { segmentId, kind, title, spokenText, estimatedSec: Math.max(15, Math.round(spokenText.length / 3.4)), ...extra };
};

export function buildCommuteAudioBriefing(input: CommuteAudioInput): CommuteAudioBriefing {
  const echoFor = takeawayEchoes(input.ownWordsByConcept);
  const goalPhrase = input.goalText ? `围绕你当前的目标「${spokenPhrase(input.goalText)}」` : '顺着你最近的学习节奏';
  const pocket = examPoints(input);
  const crystals = pocket.length ? [] : distinctMistakeCrystals(input.mistakeCrystals).slice(0, 3);
  const mergedTopics = pocket.length ? pocket : reviewPoints(input).filter(t => !crystals.some(c => c.conceptId === t.id));
  const seed = [
    input.day, input.goalText ?? '',
    crystals.map(c => c.factId || c.rule).join(','),
    mergedTopics.map(t => [t.id, t.sourceFactId, t.title, t.summary].join(':')).join(','),
  ].join('|');
  const episode = episodePrefix(input.day, seed);
  const walkthroughs: CommuteAudioSegment[] = [];

  for (const [idx, c] of crystals.entries()) {
    const rule = spokenPhrase(c.rule);
    const point = spokenPoint(rule);
    const concept = spokenPoint(c.conceptTitle ?? '');
    const topic = concept ? `说到「${concept}」` : `想想最近第 ${idx + 1} 个易错点`;
    const title = concept ? `错因串讲 · ${concept}` : `错因串讲 ${idx + 1}`;
    const lead = concept ? `说到「${concept}」，要留意这一步` : '回看这条提醒';
    walkthroughs.push(makeSegment(
      `${episode}:seg-crystal-${idx + 1}`, 'crystal_walkthrough', title,
      `第 ${idx + 1} 段，${lead}。${rule}。`,
      {
        ...(c.conceptId && { conceptId: c.conceptId }),
        ...(c.factId ? { sourceFactId: c.factId } : {}),
        retrievalCue: retrievalCue(
          `${topic}，哪一步最容易漏掉`, point || '先把题目给的条件和结论需要的前提逐一对上', echoFor(c.conceptId),
        ),
      },
    ));
  }
  for (const [idx, t] of mergedTopics.slice(0, Math.max(0, 4 - walkthroughs.length)).entries()) {
    const cleanTitle = spokenPhrase(t.title);
    const topic = spokenPoint(t.title) || '这个知识点';
    const echo = echoFor(t.id);
    const summary = spokenPhrase(t.summary ?? '') || (echo ? '想一想自己上次留的口诀'
      : t.tag === '已稳要点' ? '回忆一个熟悉的例子' : '任选一点，想想它成立需要哪些前提');
    walkthroughs.push(makeSegment(
      `${episode}:seg-topic-${idx + 1}`, 'crystal_walkthrough',
      `${'tag' in t && t.tag ? t.tag : '思路串讲'} · ${cleanTitle.slice(0, 18)}`,
      `回看「${cleanTitle}」。${summary}。`,
      {
        conceptId: t.id,
        ...(t.sourceFactId && { sourceFactId: t.sourceFactId }),
        retrievalCue: retrievalCue(`说到「${topic}」，你想提醒自己什么`, spokenPoint(summary), echo),
      },
    ));
  }
  const roughSec = walkthroughs.reduce((sum, seg) => sum + seg.estimatedSec, 0) + 120;
  let greeting = '';
  if (input.now && input.timeZone) {
    try {
      const hour = Number(
        new Intl.DateTimeFormat('en-CA', { timeZone: input.timeZone, hour: '2-digit', hourCycle: 'h23' })
          .formatToParts(new Date(input.now)).find(p => p.type === 'hour')?.value ?? '',
      );
      if (Number.isFinite(hour)) greeting = `${hour < 5 ? '夜深了' : hour < 12 ? '早上好' : hour < 18 ? '下午好' : '晚上好'}，`;
    } catch { /* ignore invalid timeZone */ }
  }
  const compose = (mins: number): CommuteAudioSegment[] => !walkthroughs.length
    ? [makeSegment(`${episode}:seg-rest`, 'intro', '安静休息', '这次没有可串讲的内容，可以安心休息。')]
    : [
    makeSegment(`${episode}:seg-intro`, 'intro', '开场定调 · 只听不考',
      `${greeting}今天只听不考，不用急着抢答，也不用打开屏幕。接下来大约 ${mins} 分钟，我们${goalPhrase}，轻松串一遍最值得留心的几个转折点。听到哪里觉得有启发，按一下耳机切歌键或者点一下记一下这里，回桌前再展开看就行。`),
    ...walkthroughs,
    makeSegment(`${episode}:seg-closing`, 'closing', '温和收尾',
      `今天约 ${mins} 分钟的通勤串讲就到这里。如果有保存成功的书签，可以回整理夹查看。路上休息一会儿吧。`),
  ];
  let minutes = Math.max(2, Math.round(roughSec / 60));
  let segments = compose(minutes);
  for (let pass = 0; pass < 3; pass++) {
    const settled = Math.max(1, Math.round(segments.reduce((s, seg) => s + seg.estimatedSec, 0) / 60));
    if (settled === minutes) break;
    minutes = settled;
    segments = compose(minutes);
  }
  return {
    version: 'commute-audio@2', mode: 'calm_spoken_briefing', zeroPressure: true,
    totalEstimatedSec: segments.reduce((s, seg) => s + seg.estimatedSec, 0),
    totalChars: segments.reduce((s, seg) => s + seg.spokenText.length, 0),
    segments,
    mediaSession: {
      title: walkthroughs.length ? `约 ${minutes} 分钟通勤串讲 · ${input.day}` : `安静休息 · ${input.day}`, artist: 'Mangekyō 私人教研团',
      album: '只听不考 · 通勤简报', bookmarkActionLabel: '记一下这里',
    },
  };
}
