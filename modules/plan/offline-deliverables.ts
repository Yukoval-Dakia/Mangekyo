import type { TodayC5MistakeCrystal } from './today-c5-signals.ts';

export type PocketCheatSheetItem = {
  readonly id: string;
  readonly title: string;
  readonly detail: string;
  readonly tag: '错因结晶' | '薄弱概念' | '避坑雷区' | '学法备忘';
};

export type PocketCheatSheetPanel = {
  readonly panelIndex: 1 | 2 | 3;
  readonly heading: string;
  readonly items: readonly PocketCheatSheetItem[];
};

export type PocketCheatSheetData = {
  readonly title: string;
  readonly generatedDate: string;
  readonly goalText: string | null;
  readonly totalItems: number;
  readonly panels: readonly [PocketCheatSheetPanel, PocketCheatSheetPanel, PocketCheatSheetPanel];
};

export type PocketCheatSheetInput = {
  readonly day: string;
  readonly goalText?: string | null;
  readonly mistakeCrystals?: readonly TodayC5MistakeCrystal[];
  readonly weakConcepts?: readonly { readonly id: string; readonly title: string; readonly note?: string }[];
  readonly minefields?: readonly { readonly id: string; readonly title: string; readonly detail: string }[];
  readonly playbookTips?: readonly string[];
};

export type CommuteAudioSegment = {
  readonly segmentId: string;
  readonly kind: 'intro' | 'crystal_walkthrough' | 'closing';
  readonly title: string;
  readonly spokenText: string;
  readonly estimatedSec: number;
  readonly sourceFactId?: string;
  readonly conceptId?: string;
};

export type CommuteAudioBriefing = {
  readonly version: 'commute-audio@2';
  readonly mode: 'calm_spoken_briefing';
  readonly zeroPressure: true;
  readonly totalEstimatedSec: number;
  readonly totalChars: number;
  readonly segments: readonly CommuteAudioSegment[];
  readonly mediaSession: {
    readonly title: string;
    readonly artist: string;
    readonly album: string;
    readonly bookmarkActionLabel: string;
  };
};

export type CommuteAudioInput = {
  readonly day: string;
  readonly goalText?: string | null;
  readonly mistakeCrystals?: readonly TodayC5MistakeCrystal[];
  readonly weakTopics?: readonly { readonly id: string; readonly title: string; readonly summary?: string }[];
  readonly activeTopic?: string | null;
};

const LATEX_SYMBOLS: readonly [RegExp, string][] = [
  [/\\alpha\b/g, '阿尔法'], [/\\beta\b/g, '贝塔'], [/\\gamma\b/g, '伽马'], [/\\delta\b/g, '德尔塔'],
  [/\\Delta\b/g, '德尔塔'], [/\\theta\b/g, '西塔'], [/\\lambda\b/g, '拉姆达'], [/\\mu\b/g, '缪'],
  [/\\omega\b/g, '欧米伽'], [/\\Omega\b/g, '欧米伽'], [/\\pi\b/g, '派'], [/\\sigma\b/g, '西格玛'],
  [/\\Sigma\b/g, '求和'], [/\\infty\b/g, '无穷大'], [/\\leq?\b/g, '小于等于'], [/\\geq?\b/g, '大于等于'],
  [/\\neq?\b/g, '不等于'], [/\\approx\b/g, '约等于'], [/\\equiv\b/g, '恒等于'],
  [/\\Rightarrow\b/g, '推出'], [/\\rightarrow\b|\\to\b/g, '趋向于'], [/\\leftrightarrow\b/g, '等价于'],
  [/\\times\b|\\cdot\b/g, '乘以'], [/\\div\b/g, '除以'], [/\\pm\b/g, '正负'],
  [/\\in\b/g, '属于'], [/\\subset\b|\\subseteq\b/g, '包含于'], [/\\cup\b/g, '并'], [/\\cap\b/g, '交'],
  [/\\int\b/g, '积分'], [/\\sum\b/g, '求和'], [/\\lim\b/g, '极限'],
  [/\\sin\b/g, '正弦'], [/\\cos\b/g, '余弦'], [/\\tan\b/g, '正切'],
  [/\\ln\b/g, '自然对数'], [/\\log\b/g, '对数'],
  [/\\(?:left|right|quad|qquad|displaystyle|limits)\b/g, ' '],
];

const DIGIT_ZH: Record<string, string> = { '0': '零', '1': '一', '2': '二', '3': '三', '4': '四', '5': '五', '6': '六', '7': '七', '8': '八', '9': '九' };

/** Deterministic zero-LaTeX spoken-Chinese rewriter: never leaves raw $, \, or ^ for TTS. */
export function verbalizeToSpokenChinese(raw: string): string {
  let out = raw
    .replace(/\$\$([\s\S]*?)\$\$/g, ' $1 ')
    .replace(/\$([^$]+?)\$/g, ' $1 ')
    .replace(/\\\[([\s\S]*?)\\\]/g, ' $1 ')
    .replace(/\\\(([\s\S]*?)\\\)/g, ' $1 ');

  out = out.replace(/\\(?:text|mathrm|mathbf|mathit|operatorname|boldsymbol)\{([^{}]*)\}/g, '$1');
  // Derivatives first: $f'(x)$ → "f 的一阶导数", $f''(x)$ → "f 的二阶导数".
  out = out
    .replace(/([a-zA-Z])''\s*(?:\(([^()]*)\))?/g, (_m, f: string) => `${f} 的二阶导数`)
    .replace(/([a-zA-Z])'\s*(?:\(([^()]*)\))?/g, (_m, f: string) => `${f} 的一阶导数`);
  for (let pass = 0; pass < 3; pass++) {
    // Natural spoken Chinese: \frac{a}{b} reads "b 分之 a".
    out = out.replace(/\\(?:d|t)?frac\{([^{}]+)\}\{([^{}]+)\}/g, '$2 分之 $1');
    out = out.replace(/\\sqrt\[([^\]]+)\]\{([^{}]+)\}/g, '$1 次根号 $2');
    out = out.replace(/\\sqrt\{([^{}]+)\}/g, '根号 $1');
  }
  for (const [pattern, replacement] of LATEX_SYMBOLS) {
    out = out.replace(pattern, ` ${replacement} `);
  }
  // Strip any remaining LaTeX command names cleanly.
  out = out.replace(/\\[a-zA-Z]+/g, ' ').replace(/\\[,;:! ]/g, ' ');
  // Exponents & subscripts. Negative integer powers name the sign explicitly:
  // 10^{-3} → "10 的负 3 次方".
  out = out
    .replace(/\^\{\s*-\s*([^{}]+)\}/g, ' 的负 $1 次方')
    .replace(/\^(-\d+)/g, ' 的负 $1 次方')
    .replace(/\^\{\s*2\s*\}|\^2(?![0-9])/g, '的平方')
    .replace(/\^\{\s*3\s*\}|\^3(?![0-9])/g, '的立方')
    .replace(/\^\{([^{}]+)\}/g, '的 $1 次方')
    .replace(/\^([a-zA-Z0-9]+)/g, '的 $1 次方')
    .replace(/_\{([0-9])\}|_([0-9])(?![0-9])/g, (_, a: string | undefined, b: string | undefined) => ` ${DIGIT_ZH[a ?? b ?? ''] ?? (a ?? b ?? '')}`)
    .replace(/_\{([^{}]+)\}/g, ' 下标 $1')
    .replace(/_([a-zA-Z0-9]+)/g, ' 下标 $1');
  // Strip leftover raw symbols/markdown markers so TTS never reads them aloud.
  out = out
    .replace(/[$\\^{}`*_#]/g, ' ')
    .replace(/<=|≤/g, ' 小于等于 ')
    .replace(/>=|≥/g, ' 大于等于 ')
    .replace(/!=|≠/g, ' 不等于 ')
    .replace(/->|→/g, ' 推导出 ')
    .replace(/\s+/g, ' ')
    .trim();
  return out;
}

/** Short stable digest for episode-scoped commute segment ids. */
export function commuteEpisodeDigest(text: string): string {
  let hash = 5381;
  for (let i = 0; i < text.length; i++) hash = ((hash << 5) + hash + text.charCodeAt(i)) >>> 0;
  return hash.toString(36).slice(0, 6);
}

/** Segment ids are episode-scoped (`${day}:${digest}:seg-…`) so yesterday's
 * 「记一下这里」 bookmarks never collide with or drift onto today's segments. */
export function commuteEpisodePrefix(day: string, seed: string): string {
  return `${day}:${commuteEpisodeDigest(seed)}`;
}

export function buildPocketCheatSheetData(input: PocketCheatSheetInput): PocketCheatSheetData {
  const panel1Items: PocketCheatSheetItem[] = (input.mistakeCrystals ?? [])
    .filter((c) => c.rule.trim().length > 0)
    .slice(0, 3)
    .map((c, idx) => ({
      id: c.factId || `crystal-${idx + 1}`,
      title: `错因 #${idx + 1}`,
      detail: c.rule.trim().slice(0, 140),
      tag: '错因结晶' as const,
    }));

  const panel2Items: PocketCheatSheetItem[] = (input.weakConcepts ?? [])
    .filter((c) => c.title.trim().length > 0)
    .slice(0, 3)
    .map((c) => ({
      id: c.id,
      title: c.title.trim().slice(0, 48),
      detail: (c.note?.trim() || '先回忆核心定义、前提条件和一条最简反例。').slice(0, 140),
      tag: '薄弱概念' as const,
    }));

  const panel3Items: PocketCheatSheetItem[] = [
    ...(input.minefields ?? []).map((m) => ({
      id: m.id,
      title: m.title.trim().slice(0, 48),
      detail: m.detail.trim().slice(0, 140),
      tag: '避坑雷区' as const,
    })),
    ...(input.playbookTips ?? [])
      .filter((tip) => tip.trim().length > 0)
      .map((tip, idx) => ({
        id: `tip-${idx + 1}`,
        title: `考前备忘 #${idx + 1}`,
        detail: tip.trim().slice(0, 140),
        tag: '学法备忘' as const,
      })),
  ].slice(0, 3);

  const panels: readonly [PocketCheatSheetPanel, PocketCheatSheetPanel, PocketCheatSheetPanel] = [
    { panelIndex: 1, heading: '第一折 · 高频错因结晶', items: panel1Items },
    { panelIndex: 2, heading: '第二折 · 薄弱概念速查', items: panel2Items },
    { panelIndex: 3, heading: '第三折 · 避坑雷区与学法', items: panel3Items },
  ];

  return {
    title: '一页三折口袋急救卡',
    generatedDate: input.day,
    goalText: input.goalText?.trim() || null,
    totalItems: panel1Items.length + panel2Items.length + panel3Items.length,
    panels,
  };
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function renderPocketCheatSheetHtml(
  data: PocketCheatSheetData,
  _options?: { readonly autoPrint?: boolean },
): string {
  const cols = data.panels
    .map((panel, idx) => {
      const cards = panel.items.length
        ? panel.items
            .map(
              (item) =>
                `<article class="card"><div class="tag">${escapeHtml(item.tag)}</div><h3>${escapeHtml(item.title)}</h3><p>${escapeHtml(item.detail)}</p></article>`,
            )
            .join('')
        : '<p class="empty">这一折暂无待提醒项，保持当前节奏即可。</p>';
      return `<section class="panel${idx < 2 ? ' fold-guide' : ''}"><h2>${escapeHtml(panel.heading)}</h2>${cards}</section>`;
    })
    .join('');

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<link rel="icon" href="data:," />
<title>${escapeHtml(data.title)} · ${escapeHtml(data.generatedDate)}</title>
<style>
@page { size: A4 landscape; margin: 6mm; }
* { box-sizing: border-box; }
body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Noto Sans SC", sans-serif; color: #111827; background: #fff; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
.screen-only { margin: 0 2mm 3mm; padding: 2mm 3mm; border-radius: 2mm; background: #f8fafc; border: 1px solid #cbd5e1; font-size: 9pt; color: #334155; }
@media print { .screen-only { display: none; } }
header { display: flex; justify-content: space-between; align-items: baseline; padding: 0 2mm 3mm; border-bottom: 1px solid #cbd5e1; margin-bottom: 3mm; }
header h1 { margin: 0; font-size: 13pt; }
header span { font-size: 9pt; color: #475569; }
main { display: grid; grid-template-columns: repeat(3, 1fr); min-height: 175mm; }
.panel { padding: 2mm 4mm; display: flex; flex-direction: column; gap: 3mm; }
.fold-guide { border-right: 1px dashed #94a3b8; }
.panel h2 { margin: 0 0 1mm; font-size: 10.5pt; color: #0f172a; border-bottom: 1px solid #e2e8f0; padding-bottom: 1.5mm; }
.card { border: 1px solid #cbd5e1; border-radius: 3mm; padding: 2.5mm 3mm; break-inside: avoid; }
.tag { display: inline-block; font-size: 7.5pt; color: #334155; background: #f1f5f9; border-radius: 2mm; padding: 0.5mm 2mm; margin-bottom: 1mm; }
.card h3 { margin: 0 0 1mm; font-size: 9.5pt; }
.card p { margin: 0; font-size: 8.5pt; line-height: 1.45; color: #334155; }
.empty { font-size: 8.5pt; color: #64748b; margin: 4mm 0; }
</style>
</head>
<body>
<div class="screen-only">按 ⌘P / Ctrl+P 打印为 A4 横向三折口袋卡</div>
<header>
  <h1>${escapeHtml(data.title)}</h1>
  <span>${escapeHtml(data.generatedDate)}${data.goalText ? ` · ${escapeHtml(data.goalText)}` : ''} · 沿虚线三折即成口袋卡</span>
</header>
<main>${cols}</main>
</body>
</html>`;
}

function estimateSpokenSeconds(text: string): number {
  return Math.max(15, Math.round(text.length / 3.4));
}

export function buildCommuteAudioBriefing(input: CommuteAudioInput): CommuteAudioBriefing {
  const goalPhrase = input.goalText ? `围绕你当前的目标「${verbalizeToSpokenChinese(input.goalText)}」` : '顺着你最近的学习节奏';
  const introText = verbalizeToSpokenChinese(
    `早上好，今天只听不考，不用急着抢答，也不用打开屏幕。接下来大约五分钟，我们${goalPhrase}，轻松串一遍最值得留心的几个转折点。听到哪里觉得有启发，按一下耳机切歌键或者点一下记一下这里，回桌前再展开看就行。`,
  );

  const episodeSeed = `${input.day}|${input.goalText ?? ''}|${(input.mistakeCrystals ?? []).map((c) => c.factId ?? c.rule).join(',')}|${(input.weakTopics ?? []).map((t) => t.id).join(',')}`;
  const episode = commuteEpisodePrefix(input.day, episodeSeed);
  const walkthroughs: CommuteAudioSegment[] = [];
  for (const [idx, crystal] of (input.mistakeCrystals ?? []).slice(0, 3).entries()) {
    const cleanRule = verbalizeToSpokenChinese(crystal.rule);
    const spokenText = verbalizeToSpokenChinese(
      `第 ${idx + 1} 段，错因提醒与思路串讲。最近你在这一类题里反复踩过一个细小转折：${cleanRule}。在路上不用背完整推导，只要记住一个画面：下次读题看到这个触发条件，先停半秒把前提写稳，再往下迈第一步，就能把最容易白丢的那几分稳稳拿回来。`,
    );
    walkthroughs.push({
      segmentId: `${episode}:seg-crystal-${idx + 1}`,
      kind: 'crystal_walkthrough',
      title: `错因串讲 ${idx + 1}`,
      spokenText,
      estimatedSec: estimateSpokenSeconds(spokenText),
      ...(crystal.factId ? { sourceFactId: crystal.factId } : {}),
    });
  }

  const remainingSlots = Math.max(0, 4 - walkthroughs.length);
  for (const [idx, topic] of (input.weakTopics ?? []).slice(0, remainingSlots).entries()) {
    const cleanTitle = verbalizeToSpokenChinese(topic.title);
    const cleanSummary = topic.summary ? verbalizeToSpokenChinese(topic.summary) : '先回想它最核心的前提条件，再想想一个最容易混淆的边界例子';
    const spokenText = verbalizeToSpokenChinese(
      `下一段，轻温习「${cleanTitle}」。${cleanSummary}。不用强迫自己默背所有公式，只要在脑海里把它的因果顺序顺一遍：条件怎么进、结论怎么出、哪一步最容易漏条件，就算完成一次很漂亮的通勤预热。`,
    );
    walkthroughs.push({
      segmentId: `${episode}:seg-topic-${idx + 1}`,
      kind: 'crystal_walkthrough',
      title: `思路串讲 · ${cleanTitle.slice(0, 18)}`,
      spokenText,
      estimatedSec: estimateSpokenSeconds(spokenText),
      conceptId: topic.id,
    });
  }

  if (!walkthroughs.length) {
    const focus = verbalizeToSpokenChinese(input.activeTopic || '今天要上的那一节课');
    const spokenText = verbalizeToSpokenChinese(
      `今天没有积压的急迫错题，我们轻松给「${focus}」做个预热。上课时只要盯住两件事：第一，老师在引入新概念时反复强调的适用条件；第二，第一道例题从已知条件跨向结论的关键转折。带着这两个问题进教室，听课效率就会高很多。`,
    );
    walkthroughs.push({
      segmentId: `${episode}:seg-topic-1`,
      kind: 'crystal_walkthrough',
      title: '今日课前轻预热',
      spokenText,
      estimatedSec: estimateSpokenSeconds(spokenText),
    });
  }

  const closingText = verbalizeToSpokenChinese(
    '好啦，今天的五分钟通勤串讲就到这里。刚才记下来的标记已经安静躺在你的整理夹里，路上放空一会儿，到了教室或书桌前按自己的节奏慢慢开始就行。',
  );

  const segments: CommuteAudioSegment[] = [
    {
      segmentId: `${episode}:seg-intro`,
      kind: 'intro',
      title: '开场定调 · 只听不考',
      spokenText: introText,
      estimatedSec: estimateSpokenSeconds(introText),
    },
    ...walkthroughs,
    {
      segmentId: `${episode}:seg-closing`,
      kind: 'closing',
      title: '温和收尾',
      spokenText: closingText,
      estimatedSec: estimateSpokenSeconds(closingText),
    },
  ];

  const totalChars = segments.reduce((sum, seg) => sum + seg.spokenText.length, 0);
  const totalEstimatedSec = segments.reduce((sum, seg) => sum + seg.estimatedSec, 0);

  return {
    version: 'commute-audio@2',
    mode: 'calm_spoken_briefing',
    zeroPressure: true,
    totalEstimatedSec,
    totalChars,
    segments,
    mediaSession: {
      title: `5 分钟通勤串讲 · ${input.day}`,
      artist: 'Mangekyō 私人教研团',
      album: '只听不考 · 通勤简报',
      bookmarkActionLabel: '记一下这里',
    },
  };
}
