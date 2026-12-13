import { describe, expect, it, vi } from 'vitest';
import type { Block } from './contract.ts';
import {
  TextbookSpeechSession,
  normalizeTextbookBlockForSpeech,
  segmentSpeechText,
  speakLatex,
  textbookSpeechGate,
  type SpeechQueueItem,
  type SpeechStartOptions,
  type SpeechTransport,
} from './textbook-speech.ts';

const text = (id: string, value: string): Block => ({ id, parentId: null, body: { kind: 'text', text: value } });
const joined = (block: Block) => normalizeTextbookBlockForSpeech(block).map(item => item.text).join(' ');

describe('MAN-98 LaTeX 中文口语化', () => {
  it('reads fractions, roots, powers, greek letters and relations aloud', () => {
    expect(speakLatex('\\frac{a}{b}')).toBe('b分之a');
    expect(speakLatex('x^2')).toBe('x的平方');
    expect(speakLatex('x^{n+1}')).toBe('x的n+1次方');
    expect(speakLatex('\\sqrt{3}')).toBe('根号3');
    expect(speakLatex('\\sqrt[3]{8}')).toBe('3次根号8');
    expect(speakLatex('v_0')).toBe('v下标0');
    expect(speakLatex('\\alpha + \\beta \\le \\Delta')).toBe('阿尔法 + 贝塔 小于等于 德尔塔');
    expect(speakLatex('\\Phi \\omega \\pi \\theta')).toBe('斐 欧米伽 派 西塔');
    expect(speakLatex('a \\ne b \\approx c \\to d \\ge e')).toBe('a 不等于 b 约等于 c 趋近于 d 大于等于 e');
  });

  it('keeps plain prose untouched and drops unknown formatting commands', () => {
    expect(speakLatex('动量守恒')).toBe('动量守恒');
    expect(speakLatex('\\mathbf{p} = m v')).not.toContain('\\');
  });
});

describe('MAN-98 块级确定性口语清洗', () => {
  it('strips pins, calc bindings, markdown markers and long URLs', () => {
    const block = text('b1', '[pin:先判外力] ## 动量守恒\n<!-- calcBinding:abc -->\n- **要点**：见 https://example.com/a/very/long/path?with=query\n> 引用：闭合力为零。');
    const spoken = joined(block);
    expect(spoken).not.toContain('pin:');
    expect(spoken).not.toContain('calcBinding');
    expect(spoken).not.toContain('**');
    expect(spoken).not.toContain('https://');
    expect(spoken).not.toContain('- ');
    expect(spoken).toContain('动量守恒');
    expect(spoken).toContain('要点');
    expect(spoken).toContain('链接');
    expect(spoken).toContain('引用：闭合力为零。');
  });

  it('turns fenced code into a single structural lead instead of reading code', () => {
    const block = text('b2', '先看下面这段：\n```js\nconst a = 1;\nconsole.log(a);\n```\n然后继续推导。');
    const items = normalizeTextbookBlockForSpeech(block);
    expect(items).toHaveLength(1);
    const [spoken] = items.map(item => item.text);
    expect(spoken).toContain('代码示例');
    expect(spoken).not.toContain('const');
    expect(spoken).not.toContain('console.log');
    expect(spoken).toContain('然后继续推导');
  });

  it('speaks inline math instead of raw dollar syntax', () => {
    const spoken = joined(text('b3', '由 $\\frac{a}{b}$ 与 $\\sqrt{2}$ 可得。'));
    expect(spoken).toContain('b分之a');
    expect(spoken).toContain('根号2');
    expect(spoken).not.toContain('$');
  });

  it('gates oversized formulas and matrices behind a screen prompt', () => {
    const long = joined({ id: 'f1', parentId: null, body: { kind: 'formula', latex: `x = ${'a_1 + '.repeat(24)}b` } });
    expect(long).toBe('请先看屏幕中央的这条关键公式');
    const matrix = joined({ id: 'f2', parentId: null, body: { kind: 'formula', latex: '\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}' } });
    expect(matrix).toBe('请先看屏幕中央的这条关键公式');
    const short = joined({ id: 'f3', parentId: null, body: { kind: 'formula', latex: 'F = m a' } });
    expect(short).toBe('F = m a');
  });

  it('splits long prose at sentence ends into ordered segments of at most 220 characters', () => {
    const sentence = '动量守恒的条件是系统所受合外力为零。';
    const raw = sentence.repeat(20);
    const items = normalizeTextbookBlockForSpeech(text('b4', raw));
    expect(items.length).toBeGreaterThan(1);
    expect(items.every(item => Array.from(item.text).length <= 220)).toBe(true);
    expect(items.map(item => item.segmentIndex)).toEqual(items.map((_, index) => index));
    expect(items.every(item => item.blockId === 'b4')).toBe(true);
    expect(items.every(item => item.text.endsWith('。'))).toBe(true);
    expect(items.map(item => item.text).join('')).toBe(raw);
  });

  it('hard-splits a sentence that alone exceeds the segment budget', () => {
    const segments = segmentSpeechText('量'.repeat(500));
    expect(segments).toHaveLength(3);
    expect(segments.every(segment => Array.from(segment).length <= 220)).toBe(true);
  });

  it('prefers a server-prebuilt spokenLead without any local rewriting', () => {
    const items = normalizeTextbookBlockForSpeech({ id: 'b5', body: { kind: 'formula', latex: 'x^2' }, spokenLead: '先听这个导语。' });
    expect(items).toEqual([{ blockId: 'b5', segmentIndex: 0, text: '先听这个导语。' }]);
  });

  it('keeps per-step segments for guided derivations', () => {
    const block = text('b6', '第一步先受力分析。\n---step--- 第二步再列方程。\n');
    const items = normalizeTextbookBlockForSpeech(block);
    expect(items.map(item => item.stepIndex)).toEqual([0, 1]);
    expect(items[1]?.text).toBe('第二步再列方程。');
  });

  it('anchors interactive blocks to the first canvas step', () => {
    const items = normalizeTextbookBlockForSpeech({
      id: 'b7', body: { kind: 'interaction', view: { kind: 'micro_canvas', id: 'sim' } },
    });
    expect(items[0]?.text).toContain('互动实验');
    expect(items[0]?.stepIndex).toBe(0);
  });
});

describe('MAN-98 D06 用途守卫', () => {
  it('refuses TTS for storage-only pages with a warm hint', () => {
    const gate = textbookSpeechGate(['storage']);
    expect(gate.ok).toBe(false);
    expect(gate.ok ? '' : gate.message).toContain('本机');
    expect(gate.ok ? '' : gate.message).toContain('偏好与隐私');
    expect(textbookSpeechGate(undefined).ok).toBe(false);
  });

  it('forces in-memory streaming without cache for turn_only and ephemeral_24h', () => {
    for (const purpose of ['turn_only', 'ephemeral_24h']) {
      const gate = textbookSpeechGate(['storage', purpose]);
      expect(gate).toEqual({ ok: true, policy: { purpose: 'turn_only', cacheAudio: false } });
    }
  });

  it('allows cached playback for teaching pages', () => {
    expect(textbookSpeechGate(['storage', 'teaching'])).toEqual({ ok: true, policy: { cacheAudio: true } });
    expect(textbookSpeechGate(['all'])).toEqual({ ok: true, policy: { cacheAudio: true } });
  });
});

function fakeTransport() {
  const plays: { text: string; options: SpeechStartOptions & { signal: AbortSignal; onEnded: (completed: boolean) => void } }[] = [];
  const prefetches: string[] = [];
  let stopCalls = 0;
  const abortedAt: number[] = [];
  const transport: SpeechTransport = {
    play(playText, options) {
      plays.push({ text: playText, options });
      options.signal.addEventListener('abort', () => abortedAt.push(performance.now()), { once: true });
      return Promise.resolve({ ok: true });
    },
    prefetch(prefetchText) {
      prefetches.push(prefetchText);
    },
    stop() {
      stopCalls += 1;
    },
  };
  return { transport, plays, prefetches, aborted: abortedAt, stops: () => stopCalls };
}

const options: SpeechStartOptions = { cacheScope: 'tb:page-1', policy: { cacheAudio: true } };
const items: SpeechQueueItem[] = [
  { blockId: 'b1', segmentIndex: 0, text: '第一段。' },
  { blockId: 'b1', segmentIndex: 1, text: '第二段。' },
  { blockId: 'b2', segmentIndex: 0, text: '第三段。' },
];

describe('MAN-98 块队列状态机与瞬时插话', () => {
  it('resolves the active anchor in the same microtask as playback start and warms only the next unit after 400ms', async () => {
    vi.useFakeTimers();
    try {
      const { transport, plays, prefetches } = fakeTransport();
      const active: (SpeechQueueItem | null)[] = [];
      const session = new TextbookSpeechSession(transport, {
        onActive: item => active.push(item), onStatus: () => {}, onError: () => {},
      });
      session.start(items, options);
      await vi.advanceTimersByTimeAsync(0);
      expect(active.at(-1)).toEqual(items[0]);
      expect(plays).toHaveLength(1);
      expect(prefetches).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(399);
      expect(prefetches).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(prefetches).toEqual(['第二段。']);
      session.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('aborts current speech and stops the player within the same click turn', async () => {
    const { transport, plays, aborted, stops } = fakeTransport();
    const statuses: string[] = [];
    const session = new TextbookSpeechSession(transport, { onActive: () => {}, onStatus: s => statuses.push(s), onError: () => {} });
    session.start(items, options);
    await Promise.resolve();
    expect(plays[0]?.options.signal.aborted).toBe(false);
    const startedAt = performance.now();
    const interrupted = session.interrupt();
    expect(interrupted).toEqual(items[0]);
    expect(plays[0]?.options.signal.aborted).toBe(true);
    expect(aborted.at(-1)! - startedAt).toBeLessThan(20);
    expect(stops()).toBeGreaterThan(0);
    expect(statuses).toEqual(['playing', 'interrupted']);
    expect(session.status).toBe('interrupted');
    session.stop();
    expect(session.status).toBe('idle');
  });

  it('advances only after a completed unit and never prefetches the whole book', async () => {
    const { transport, plays, prefetches } = fakeTransport();
    const active: (SpeechQueueItem | null)[] = [];
    const session = new TextbookSpeechSession(transport, { onActive: item => active.push(item), onStatus: () => {}, onError: () => {} });
    session.start(items, options);
    await Promise.resolve();
    plays[0]!.options.onEnded(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(plays[1]?.text).toBe('第二段。');
    expect(active.at(-1)).toEqual(items[1]);
    expect(prefetches.length).toBeLessThanOrEqual(1);
    session.stop();
  });

  it('falls back silently and reports once when a unit is cut off', async () => {
    const { transport, plays } = fakeTransport();
    const errors: string[] = [];
    const session = new TextbookSpeechSession(transport, { onActive: () => {}, onStatus: () => {}, onError: m => errors.push(m) });
    session.start(items, options);
    await Promise.resolve();
    plays[0]!.options.onEnded(false);
    await Promise.resolve();
    await Promise.resolve();
    expect(errors).toEqual(['语音已中断，已切为静音文字跟读。']);
    expect(session.status).toBe('idle');
    expect(plays).toHaveLength(1);
  });

  it('never caches audio in turn_only sessions and skips lookahead warm-up', async () => {
    vi.useFakeTimers();
    try {
      const { transport, plays, prefetches } = fakeTransport();
      const session = new TextbookSpeechSession(transport, { onActive: () => {}, onStatus: () => {}, onError: () => {} });
      session.start(items, { cacheScope: 'tb:page-1', policy: { purpose: 'turn_only', cacheAudio: false } });
      await vi.advanceTimersByTimeAsync(500);
      expect(plays[0]?.options.policy).toEqual({ purpose: 'turn_only', cacheAudio: false });
      expect(prefetches).toHaveLength(0);
      session.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

it('MAN-134 guides missing cloud speech to 偏好与隐私 without a browser fallback', async () => {
  const errors: string[] = [];
  const { transport } = fakeTransport();
  transport.play = () => Promise.resolve({ ok: false, message: '尚未配置云端语音合成服务，请前往「我 → 设置」配置。' });
  const session = new TextbookSpeechSession(transport, { onActive: () => {}, onStatus: () => {}, onError: m => errors.push(m) });
  session.start(items, options);
  await Promise.resolve();
  await Promise.resolve();
  expect(errors).toEqual(['尚未配置云端语音：前往「我 → 偏好与隐私 → 云端语音」完成配置后即可开启伴读。']);
});

it('MAN-134 keeps transient cloud speech failures distinct from missing configuration', async () => {
  const errors: string[] = [];
  const { transport } = fakeTransport();
  transport.play = () => Promise.resolve({ ok: false, message: '语音服务请求较多，请稍后再试。' });
  const session = new TextbookSpeechSession(transport, { onActive: () => {}, onStatus: () => {}, onError: m => errors.push(m) });
  session.start(items, options);
  await Promise.resolve();
  await Promise.resolve();
  expect(errors).toEqual(['语音服务请求较多，请稍后再试。']);
});

it('MAN-310 reads text, note meanings and diagram summaries without markup', () => {
  const source = ':mark[条件]{kind=condition}是:ink[光滑]{tone=accent}。:note[无摩擦]';
  for (const speech of [
    joined(text('a', source)),
    joined({ id: 'b', parentId: null, body: { kind: 'mkx', source: '<Stack/>', fallback: source } }),
  ]) {
    expect(speech).toContain('条件是光滑');
    expect(speech).toContain('无摩擦');
    expect(speech).not.toMatch(/:note|:mark|:ink|tone=|kind=/);
  }
});
