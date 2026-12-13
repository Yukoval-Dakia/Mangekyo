import { stripMkxToFallback } from '@mangekyo/presentation-runtime/mkx';
import { cloudAudioPlayer } from '../shared/cloud-tts';
import type { Block, Body } from './contract.ts';

export type SpeechQueueItem = {
  readonly blockId: string;
  readonly segmentIndex: number;
  readonly stepIndex?: number;
  readonly text: string;
};

export type SpeechBlock = Pick<Block, 'id' | 'body'> & { readonly spokenLead?: string | undefined };

export type SpeechPolicy = { readonly purpose?: 'turn_only' | undefined; readonly cacheAudio: boolean };
export type SpeechGate =
  | { readonly ok: true; readonly policy: SpeechPolicy }
  | { readonly ok: false; readonly message: string };

export type SpeechStatus = 'idle' | 'playing' | 'interrupted';
export type SpeechPlayback = { readonly ok: boolean; readonly message?: string | undefined };
export type SpeechStartOptions = { readonly cacheScope: string; readonly policy: SpeechPolicy };

export type SpeechTransport = {
  play(
    text: string,
    options: SpeechStartOptions & {
      readonly signal: AbortSignal;
      readonly onEnded: (completed: boolean) => void;
    },
  ): Promise<SpeechPlayback>;
  prefetch(text: string, options: SpeechStartOptions): void;
  stop(): void;
};

export type SpeechHooks = {
  onActive(item: SpeechQueueItem | null): void;
  onStatus(status: SpeechStatus): void;
  onError(message: string): void;
};

const SEGMENT_LIMIT = 220;
const FORMULA_LIMIT = 120;
const LOOKAHEAD_MS = 400;

const PIN_RE = /\[pin:[^\]]*\]/gu;
const COMMENT_RE = /<!--[\s\S]*?-->/gu;
const FENCE_RE = /```[\s\S]*?```/gu;
const INLINE_CODE_RE = /`([^`\n]+)`/gu;
const IMAGE_RE = /!\[([^\]]*)\]\([^)]*\)/gu;
const LINK_RE = /\[([^\]]+)\]\([^)]*\)/gu;
const URL_RE = /https?:\/\/[^\s，。！？；：、）】》」』]+/gu;
const CHECK_RE = /^[ \t]*[-*+][ \t]+\[[ xX✓]\][ \t]*/gmu;
const HEADING_RE = /^[ \t]*#{1,6}[ \t]+/gmu;
const QUOTE_RE = /^[ \t]*>[ \t]?/gmu;
const LIST_RE = /^[ \t]*(?:[-*+•]|\d+[.)、])[ \t]+/gmu;
const EMPHASIS_RE = /\*\*|__|~~/gu;
const STEP_MARK_RE = /^[ \t]*---step---[ \t]*(.*)$/u;
const SENTENCE_SPLIT_RE = /(?<=[。！？；])|\n+/u;
const INLINE_MATH_RE = /\$([^$\n]+)\$/gu;
const PAREN_MATH_RE = /\\\(([^\n]+?)\\\)/gu;
const MATRIX_RE = /\\(?:begin|end)\{(?:array|matrix|pmatrix|bmatrix|vmatrix|Vmatrix|cases|aligned|align|gathered)\}/u;

const LATEX_WORDS: Readonly<Record<string, string>> = {
  alpha: '阿尔法', beta: '贝塔', gamma: '伽马', delta: '德尔塔', Delta: '德尔塔', epsilon: '伊普西龙',
  varepsilon: '伊普西龙', zeta: '泽塔', eta: '伊塔', theta: '西塔', Theta: '西塔', lambda: '拉姆达',
  Lambda: '拉姆达', mu: '缪', nu: '纽', xi: '克西', pi: '派', Pi: '派', rho: '柔', sigma: '西格玛',
  Sigma: '西格玛', tau: '陶', phi: '斐', Phi: '斐', varphi: '斐', chi: '卡', psi: '普西', Psi: '普西',
  omega: '欧米伽', Omega: '欧米伽', le: '小于等于', leq: '小于等于', ge: '大于等于', geq: '大于等于',
  ne: '不等于', neq: '不等于', approx: '约等于', to: '趋近于', rightarrow: '趋近于', Rightarrow: '推出',
  times: '乘', cdot: '点乘', pm: '正负', mp: '负正', infty: '无穷', sum: '求和', prod: '连乘', int: '积分',
  in: '属于', notin: '不属于', subset: '包含于', cup: '并集', cap: '交集', partial: '偏', nabla: '纳布拉',
  angle: '角', triangle: '三角形', percent: '百分之', circ: '度', degree: '度', because: '因为', therefore: '所以',
  cdots: '省略', ldots: '省略', dots: '省略', quad: ' ', qquad: ' ', text: '', mathrm: '', operatorname: '',
  left: '', right: '', big: '', Big: '', bigg: '', Bigg: '',
};

const WRAPPED_COMMAND_RE = /\\(?:text|mathrm|operatorname)\s*\{([^{}]*)\}/gu;
const SQRT_RE = /\\sqrt\s*(?:\[([^\]]*)\])?\s*\{([^{}]*)\}/gu;
const FRAC_RE = /\\[dt]?frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/gu;
const POWER_BRACE_RE = /\^\s*\{([^{}]*)\}/gu;
const POWER_WORD_RE = /\^\s*([0-9]+|[a-zA-Z])/gu;
const SUB_BRACE_RE = /_\s*\{([^{}]*)\}/gu;
const SUB_WORD_RE = /_\s*([0-9a-zA-Z]+)/gu;
const LATEX_COMMAND_RE = /\\([a-zA-Z]+)/gu;

const collapse = (text: string) => text.replace(/[ \t]+/gu, ' ').replace(/ *\n */gu, '\n').replace(/\n{2,}/gu, '\n').trim();
const charCount = (text: string) => Array.from(text).length;

export function speakLatex(input: string): string {
  let text = input.replace(WRAPPED_COMMAND_RE, '$1').replace(/\\%/gu, '百分之');
  for (let pass = 0; pass < 3; pass += 1) {
    text = text.replace(FRAC_RE, (_match, numerator: string, denominator: string) => `${denominator}分之${numerator}`);
  }
  text = text.replace(SQRT_RE, (_match, index: string | undefined, radicand: string) => index ? `${index}次根号${radicand}` : `根号${radicand}`);
  text = text.replace(POWER_BRACE_RE, (_match, exponent: string) => `的${exponent}次方`);
  text = text.replace(POWER_WORD_RE, (_match, exponent: string) => exponent === '2' ? '的平方' : exponent === '3' ? '的立方' : `的${exponent}次方`);
  text = text.replace(SUB_BRACE_RE, (_match, index: string) => `下标${index}`);
  text = text.replace(SUB_WORD_RE, (_match, index: string) => `下标${index}`);
  text = text.replace(LATEX_COMMAND_RE, (_match, name: string) => LATEX_WORDS[name] ?? '');
  return collapse(text.replace(/[{}]/gu, ' ').replace(/\\\\/gu, ' ').replace(/\\[a-zA-Z]+/gu, ' '));
}

function formulaSpeech(latex: string): string {
  if (latex.length > FORMULA_LIMIT || MATRIX_RE.test(latex)) return '请先看屏幕中央的这条关键公式';
  const spoken = speakLatex(latex);
  return spoken || '请先看屏幕中央的这条关键公式';
}

function inlineMath(text: string): string {
  return text
    .replace(INLINE_MATH_RE, (_match, tex: string) => ` ${speakLatex(tex)} `)
    .replace(PAREN_MATH_RE, (_match, tex: string) => ` ${speakLatex(tex)} `);
}

function normalizeMarkdown(raw: string): string {
  return collapse(inlineMath(raw
    .replace(FENCE_RE, '\n代码示例，请先看屏幕上的这段代码。\n')
    .replace(COMMENT_RE, '')
    .replace(PIN_RE, '')
    .replace(IMAGE_RE, '$1')
    .replace(LINK_RE, '$1')
    .replace(URL_RE, '链接')
    .replace(INLINE_CODE_RE, '$1')
    .replace(CHECK_RE, '')
    .replace(HEADING_RE, '')
    .replace(QUOTE_RE, '')
    .replace(LIST_RE, '')
    .replace(EMPHASIS_RE, '')));
}

type SpeechUnit = { readonly text: string; readonly stepIndex?: number };

function textUnits(raw: string): SpeechUnit[] {
  const groups: { title: string; lines: string[] }[] = [{ title: '', lines: [] }];
  for (const line of raw.split(/\r?\n/u)) {
    const mark = line.match(STEP_MARK_RE);
    if (mark) groups.push({ title: (mark[1] ?? '').trim(), lines: [] });
    else groups.at(-1)!.lines.push(line);
  }
  const spoken = groups
    .map(group => normalizeMarkdown([group.title, ...group.lines].join('\n')))
    .filter(Boolean);
  return groups.length === 1 ? spoken.map(text => ({ text })) : spoken.map((text, stepIndex) => ({ text, stepIndex }));
}

function bodyUnits(body: Body): SpeechUnit[] {
  if (body.kind === 'text') return textUnits(stripMkxToFallback(body.text));
  if (body.kind === 'mkx') return [{ text: stripMkxToFallback(body.fallback) }];
  if (body.kind === 'formula') return [{ text: formulaSpeech(stripMkxToFallback(body.latex)) }];
  if (body.kind === 'table') {
    const columns = body.rows.reduce((widest, row) => Math.max(widest, row.length), 0);
    return [{ text: `这是一张表格，共 ${body.rows.length} 行 ${columns} 列，请看屏幕。` }];
  }
  if (body.kind === 'image') return [{ text: body.alt.trim() ? `插图：${stripMkxToFallback(body.alt).trim()}。` : '这里有一张插图，请看一眼。' }];
  if (body.kind === 'list') return [{ text: '这里是一个列表，请按屏幕上的顺序阅读。' }];
  if (body.kind === 'interaction') return [{ text: '互动实验：请跟着屏幕上的步骤动手试一遍。', stepIndex: 0 }];
  if (body.kind === 'reference') return [{ text: '这一段附有出处，可以在屏幕上展开核对。' }];
  return [{ text: '这里还有关联的题目或旧作，可以在屏幕上展开。' }];
}

function hardSplit(text: string, limit: number): string[] {
  const chars = Array.from(text);
  if (chars.length <= limit) return [text];
  const parts: string[] = [];
  for (let index = 0; index < chars.length; index += limit) parts.push(chars.slice(index, index + limit).join(''));
  return parts;
}

export function segmentSpeechText(input: string, limit = SEGMENT_LIMIT): string[] {
  const text = collapse(input);
  if (!text) return [];
  if (charCount(text) <= limit) return [text];
  const pieces = text.split(SENTENCE_SPLIT_RE).map(part => part.trim()).filter(Boolean);
  const segments: string[] = [];
  let buffer = '';
  for (const piece of pieces) {
    for (const chunk of hardSplit(piece, limit)) {
      if (charCount(buffer + chunk) <= limit) buffer += chunk;
      else {
        if (buffer) segments.push(buffer);
        buffer = chunk;
      }
    }
  }
  if (buffer) segments.push(buffer);
  return segments;
}

export function normalizeTextbookBlockForSpeech(block: SpeechBlock): SpeechQueueItem[] {
  const lead = typeof block.spokenLead === 'string' ? stripMkxToFallback(block.spokenLead).trim() : '';
  const units = lead ? [{ text: lead }] : bodyUnits(block.body);
  const items: SpeechQueueItem[] = [];
  for (const unit of units) {
    for (const text of segmentSpeechText(unit.text)) {
      items.push({
        blockId: block.id,
        segmentIndex: items.length,
        text,
        ...(unit.stepIndex === undefined ? {} : { stepIndex: unit.stepIndex }),
      });
    }
  }
  return items;
}

export function textbookSpeechGate(purposes?: readonly string[]): SpeechGate {
  if (purposes?.some(purpose => purpose === 'turn_only' || purpose === 'ephemeral_24h')) {
    return { ok: true, policy: { purpose: 'turn_only', cacheAudio: false } };
  }
  if (!purposes?.some(purpose => purpose === 'teaching' || purpose === 'all')) {
    return { ok: false, message: '这页教材目前只保存在本机，还没有开放朗读。可在「我 → 偏好与隐私」开启伴学后再听。' };
  }
  return { ok: true, policy: { cacheAudio: true } };
}

function speechFailureMessage(message?: string): string {
  if (/(?:尚未配置|未配置|没有配置|尚未启用|未启用|已停用|tts_unconfigured|tts_disabled|api\s?key|鉴权未通过)/iu.test(message ?? ''))
    return '尚未配置云端语音：前往「我 → 偏好与隐私 → 云端语音」完成配置后即可开启伴读。';
  return message?.trim() || '云端语音暂时不可用，已切为静音文字跟读。';
}

export function createCloudSpeechTransport(): SpeechTransport {
  return {
    async play(text, { cacheScope, policy, signal, onEnded }) {
      const result = await cloudAudioPlayer.play(text, {
        cacheScope,
        signal,
        onEnded,
        ...(policy.purpose ? { purpose: policy.purpose } : {}),
      });
      return result.ok ? { ok: true } : { ok: false, message: result.message };
    },
    prefetch(text, { cacheScope, policy }) {
      if (!policy.cacheAudio) return;
      cloudAudioPlayer.prefetch(text, { cacheScope });
    },
    stop() {
      cloudAudioPlayer.stop();
    },
  };
}

export class TextbookSpeechSession {
  private items: readonly SpeechQueueItem[] = [];
  private index = 0;
  private options: SpeechStartOptions | null = null;
  private controller: AbortController | null = null;
  private lookahead: ReturnType<typeof setTimeout> | null = null;
  private statusValue: SpeechStatus = 'idle';
  private activeValue: SpeechQueueItem | null = null;

  constructor(private readonly transport: SpeechTransport, private readonly hooks: SpeechHooks) {}

  get status(): SpeechStatus {
    return this.statusValue;
  }

  start(items: readonly SpeechQueueItem[], options: SpeechStartOptions): void {
    this.hush();
    this.items = items;
    this.index = 0;
    this.options = options;
    if (!items.length) {
      this.setStatus('idle');
      return;
    }
    this.controller = new AbortController();
    this.setStatus('playing');
    void this.playCurrent(this.controller);
  }

  interrupt(): SpeechQueueItem | null {
    const at = this.activeValue ?? this.items[this.index] ?? null;
    const wasPlaying = this.statusValue === 'playing';
    this.hush();
    if (at) {
      this.activeValue = at;
      this.hooks.onActive(at);
    }
    if (wasPlaying) this.setStatus('interrupted');
    return at;
  }

  resume(): void {
    if (this.statusValue !== 'interrupted' || !this.options || !this.items.length) return;
    this.controller = new AbortController();
    this.setStatus('playing');
    void this.playCurrent(this.controller);
  }

  stop(): void {
    this.hush();
    this.items = [];
    this.options = null;
    this.index = 0;
    this.activeValue = null;
    this.hooks.onActive(null);
    this.setStatus('idle');
  }

  private hush(): void {
    this.controller?.abort();
    this.controller = null;
    this.clearLookahead();
    this.transport.stop();
  }

  private clearLookahead(): void {
    if (this.lookahead) clearTimeout(this.lookahead);
    this.lookahead = null;
  }

  private setStatus(status: SpeechStatus): void {
    if (this.statusValue === status) return;
    this.statusValue = status;
    this.hooks.onStatus(status);
  }

  private async playCurrent(controller: AbortController): Promise<void> {
    const item = this.items[this.index];
    const options = this.options;
    if (!item || !options) return;
    const ended = Promise.withResolvers<boolean>();
    let result: SpeechPlayback;
    try {
      result = await this.transport.play(item.text, { ...options, signal: controller.signal, onEnded: completed => ended.resolve(completed) });
    } catch (error) {
      result = { ok: false, message: error instanceof Error ? error.message : '语音暂时不可用。' };
    }
    if (controller.signal.aborted) return;
    if (!result.ok) {
      this.fail(result.message);
      return;
    }
    this.activeValue = item;
    this.hooks.onActive(item);
    this.scheduleLookahead();
    const completed = await ended.promise;
    if (controller.signal.aborted) return;
    if (!completed) {
      this.fail('语音已中断，已切为静音文字跟读。');
      return;
    }
    this.index += 1;
    if (this.index >= this.items.length) {
      this.activeValue = null;
      this.controller = null;
      this.hooks.onActive(null);
      this.setStatus('idle');
      return;
    }
    void this.playCurrent(controller);
  }

  private scheduleLookahead(): void {
    this.clearLookahead();
    const next = this.items[this.index + 1];
    const options = this.options;
    if (!next || !options || !options.policy.cacheAudio) return;
    this.lookahead = setTimeout(() => {
      this.lookahead = null;
      this.transport.prefetch(next.text, options);
    }, LOOKAHEAD_MS);
  }

  private fail(message?: string): void {
    this.stop();
    this.hooks.onError(speechFailureMessage(message));
  }
}

const canvasNonces = new WeakMap<Window, string>();

export function trackCanvasSpeechSteps(): () => void {
  const onMessage = (event: MessageEvent) => {
    if (event.origin !== 'null' || !event.source) return;
    const data = event.data as { type?: unknown; nonce?: unknown } | null;
    if (!data || data.type !== 'mangekyo:ready' || typeof data.nonce !== 'string') return;
    if (typeof (event.source as Window).postMessage === 'function') canvasNonces.set(event.source as Window, data.nonce);
  };
  window.addEventListener('message', onMessage);
  return () => window.removeEventListener('message', onMessage);
}

export function syncCanvasSpeechStep(article: HTMLElement | null, stepIndex?: number): void {
  if (!article || stepIndex === undefined) return;
  const frame = article.querySelector<HTMLIFrameElement>('iframe.av-mc-frame');
  const target = frame?.contentWindow;
  const nonce = target ? canvasNonces.get(target) : undefined;
  if (!target || !nonce) return;
  target.postMessage({ type: 'mangekyo:state', nonce, state: { stepIndex, step: stepIndex } }, '*');
}
