// @vitest-environment happy-dom
import { connectSim } from '../__tests__/sim-harness.ts';
import { afterEach, expect, it, vi } from 'vitest';
import { validateMkxSource } from '@mangekyo/presentation-runtime/mkx';
import { clickElement, flushMicrotasks, mountComponent, pressKey, type MountedHarness } from '../__tests__/dom-harness.ts';
import { ClassroomHandoutPane } from '../ClassroomHandoutPane.tsx';
import MathText from '../math-text.tsx';
import { ExamMinefieldPanel } from './ExamMinefieldPanel.tsx';
import { TextbookWorkspace } from './TextbookWorkspace.tsx';
import { blockSource, BodyView } from './blocks.tsx';
import { tocEntryText } from './outline.ts';
import { normalizeTextbookBlockForSpeech } from './textbook-speech.ts';
import type { Page } from './contract.ts';

const title = '电磁感应与动量';
const prose = '给右杆一个初速度。<Sym id="v">右杆速度</Sym> 为 <SymVal id="v" fallback="待定"/> 米每秒，左杆为 <SymVal id="u" fallback="待定"/> 米每秒。';
const formula = String.raw`I=\frac{BL}{R}(\sym{v}{v_1}-v_2)`;
const fallback = '右杆减速，左杆加速，两杆的速度和不变。';
const source = `<State name="v" initial={6}/>
<Card surface="card" pad="md">
<Stage viewBox="0 0 120 80">
  <Line x1={0} y1={25} x2={100} y2={25}/>
  <Drag state="v" axis="x" bounds={[0,100]} sym="v"><Circle cx={v} cy={25} r={5}/></Drag>
</Stage>
</Card>
<Sim width={320} height={180} controls bind={["v","u"]}>
function onReset(s, sim) {
  s.v = 6;
  s.reading = 6;
  s.u = 0;
  s.left = 40;
  s.right = 120;
  sim.setState({ v: s.v, u: s.u });
}
function onStep(dt, s, sim) {
  if (sim.sym.v !== s.reading) s.v = sim.sym.v;
  const relative = s.v - s.u;
  const impulse = relative * (1 - Math.exp(-2 * dt)) / 2;
  s.v -= impulse;
  s.u += impulse;
  s.left += 8 * dt * s.u;
  s.right += 8 * dt * s.v;
  if (s.right > 300) {
    s.right -= 140;
    s.left -= 140;
  }
  s.reading = Math.round(s.v * 100) / 100;
  sim.setState({ v: s.reading, u: Math.round(s.u * 100) / 100 });
}
function onDraw(ctx, s, sim, theme) {
  ctx.fillStyle = theme.primary;
  ctx.fillRect(0, 40, sim.width, 2);
  ctx.fillRect(0, 130, sim.width, 2);
  ctx.fillRect(s.left, 30, 6, 112);
  ctx.fillRect(s.right, 30, 6, 112);
  ctx.fillRect(s.left, 80, 5 * s.u, 3);
  ctx.fillRect(s.right, 80, 5 * s.v, 3);
}
</Sim>`;
const fence = ['```mkx fallback="' + fallback + '"', source, '```'].join('\n');
const reply = [
  '## ' + title, prose, '两根质量各为 1 kg 的导体杆横跨光滑水平平行导轨，磁场垂直轨道平面向里。',
  '取 B = 1 T，杆长 L = 1 m，回路总电阻 R = 1 Ω，不计自感。左杆初速为零，右杆初速为 6 m/s。',
  '### 先预测，再运行', '拖动圆点看速度读数。启动双杆演示，观察两根杆上速度条的长度差如何变化。', fence,
  '### 从电流看加速度', '回路面积变化率取决于速度差。选顺时针电流为负，法拉第定律给出', '$$\n' + formula + '\n$$',
  '右杆受到向左的安培力，左杆受到大小相等、方向相反的力。相加得到速度和保持为 6，相减得到速度差每秒按指数衰减。',
  String.raw`$$v_1 = 3 + 3e^{-2t},\qquad v_2 = 3 - 3e^{-2t}$$`,
  '### 两种推导互相核对', '| 方法 | 不变量或损耗 | 预测 |', '| --- | --- | --- |',
  '| 动量 | 水平合外力为零 | 最终共同速度 3 m/s |', '| 能量 | 初动能 18 J，末动能 9 J | 焦耳热 9 J |',
  '再把电流平方乘以电阻对时间积分，得到同样的热量。若两杆一开始就同速，回路的磁通量会改变吗？',
].join('\n\n');
const diagram = { kind: 'mkx', title: '双杆实验', source, fallback } as const;
const view = {
  version: 2, id: 'rail_old', revision: 'r1', title: '导轨模型', fallback: '忽略摩擦。',
  sections: [{ id: 's1', title: '磁场', layout: 'stack', nodes: [{ kind: 'text', id: 'n1', text: '历史导轨图解' }] }],
};
const page: Page = {
  id: 'pg-rods', rev: 1, title, purpose: ['storage'], accessEpoch: 'ep-1',
  blocks: [
    { id: 'prose', parentId: null, body: { kind: 'text', text: prose } },
    { id: 'formula', parentId: null, body: { kind: 'formula', latex: formula } },
    { id: 'legacy', parentId: null, body: { kind: 'interaction', view } },
    { id: 'lab', parentId: null, body: diagram },
    { id: 'fenced', parentId: null, body: { kind: 'text', text: fence } },
    { id: 'q', parentId: null, body: { kind: 'text', text: '> [!example] 末速度\n> 两杆最后同速吗？\n> [!step]\n> 先列系统动量守恒式' } },
  ],
};

let mounted: MountedHarness | undefined;
afterEach(async () => {
  await mounted?.unmount();
  mounted = undefined;
  localStorage.removeItem('mangekyo:visual-mode');
  location.hash = '';
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('measures a complete companion reply including the two-rod simulation and derivation', () => {
  expect(validateMkxSource(source)).toMatchObject({ ok: true });
  const bytes = new TextEncoder().encode(source).length;
  expect({ length: reply.length, remaining: 12_000 - reply.length, bytes }).toMatchInlineSnapshot(`
    {
      "bytes": 1172,
      "length": 1853,
      "remaining": 10147,
    }
  `);
  expect(reply.length).toBeLessThan(12_000);
  for (const block of page.blocks.slice(3, 5)) {
    for (const text of [blockSource(block), tocEntryText(block.body).title, JSON.stringify(normalizeTextbookBlockForSpeech(block))]) {
      expect(text).toContain('右杆减速');
      expect(text).not.toMatch(/mkx|<Sim|<Stage|onStep/);
    }
  }
});

it('includes the standalone summary in exam review without mounting a simulation', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({})));
  mounted = await mountComponent(<ExamMinefieldPanel page={{ ...page, blocks: [page.blocks[3]!] }} />);
  expect(mounted.container.textContent).toContain(fallback);
  expect(mounted.container.textContent).not.toMatch(/<Stage|<Sim|onStep/);
  expect(mounted.container.querySelector('iframe')).toBeNull();
});

async function render(surface: '教材' | '讲义') {
  const fetchMock = vi.fn(async (url: RequestInfo | URL) =>
    Response.json(String(url).endsWith('/pg-rods') ? { ...page, kind: 'textbook' } : { proposals: [], patterns: [] }));
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('IntersectionObserver', class {
    observe() {}
    disconnect() {}
  });
  location.hash = '#textbook=pg-rods';
  mounted = await mountComponent(surface === '教材' ? <TextbookWorkspace pages={[{ id: page.id, title }]} /> : (
    <ClassroomHandoutPane
      room={{
        id: 'rods', rev: 1, topic: title, minutes: 20, status: 'active', sessionId: 'rods-1', steps: [], activeStepId: null,
        handout: { version: 2, rev: 1, blocks: [
          { id: 'prose', kind: 'explanation', title, markdown: prose, status: 'presented' },
          { id: 'formula', kind: 'explanation', title, markdown: '$$\n' + formula + '\n$$', status: 'presented' },
          { id: 'legacy', kind: 'artifact', title: view.title, view, status: 'presented' },
          { id: 'lab', ...diagram, status: 'presented' },
          { id: 'extra', kind: 'explanation', title, markdown: fence, status: 'presented' },
          { id: 'q', title, kind: 'question', status: 'presented', questionRef: { id: 'q1', rev: 1, source: 'inline' },
            snapshot: { prompt: '两杆最后同速吗？', kind: 'short-answer' } },
        ] },
      }}
      focusedBlockId={null} onFocusBlock={vi.fn()} onRoomUpdated={vi.fn()} onArchive={async () => false} archiving={false}
    />
  ));
  await flushMicrotasks();
  return { root: mounted.container, fetchMock };
}

for (const surface of ['教材', '讲义'] as const) {
  it(surface + ' · V2 与 V4 共存，正文、公式、拖拽及双杆仿真共享页内视图态', async () => {
    const { root, fetchMock } = await render(surface);
    expect(root.textContent).toContain('历史导轨图解');
    expect(root.textContent).toContain('两杆最后同速吗？');
    expect(root.textContent).not.toMatch(/先列系统动量守恒式|<Sim|<Stage|onStep/);
    const { sent, frames, raw } = await connectSim(root.querySelector('iframe')!);
    expect(raw.fillRect).toHaveBeenCalledWith(120, 30, 6, 112);
    const value = root.querySelector('[data-sym-value="v"]')!;
    const drag = root.querySelector('svg [data-sym="v"]')!;
    const math = root.querySelector('.katex [data-sym="v"]')!;
    const word = root.querySelector('[data-sym="v"]')!;
    const before = fetchMock.mock.calls.length;
    await clickElement(math);
    expect(word.getAttribute('data-sym-active')).toBe('true');
    expect(drag.getAttribute('data-sym-active')).toBe('true');
    await clickElement(word);
    expect(math.hasAttribute('data-sym-active')).toBe(false);
    await pressKey(drag, 'ArrowRight');
    expect(value.textContent).toBe('7');
    expect(sent).toHaveBeenCalledWith(expect.objectContaining({ action: 'state', patch: { v: 7 } }), '*');
    await frames(1, 10);
    const speed = Number(value.textContent);
    expect(speed).toBeGreaterThan(6);
    expect(speed).toBeLessThan(7);
    expect(Number(drag.getAttribute('aria-valuenow'))).toBe(speed);
    expect(Number(root.querySelector('[data-sym-value="u"]')?.textContent) + speed).toBeCloseTo(7);
    expect(fetchMock.mock.calls.length).toBe(before);
    if (surface === '教材') {
      await clickElement(root.querySelector('.tb-step-controls button')!);
      expect(root.textContent).toContain('先列系统动量守恒式');
    }
  });

  it(surface + ' · 精简模式只读摘要', async () => {
    localStorage.setItem('mangekyo:visual-mode', 'simple');
    const { root } = await render(surface);
    expect(root.querySelector('iframe, svg [data-sym]')).toBeNull();
    expect(root.textContent).toContain(fallback);
    expect(root.textContent).not.toMatch(/<Sim|<Stage|onStep/);
  });
}

it('MAN-310 renders marks and ink in Markdown tables while keeping fallbacks free of directives', async () => {
  const text = [
    ':mark[易错]{kind=trap} :ink[符号]{tone=warn} :note[仅指大小]',
    '', '| 甲 | 乙 |', '| --- | --- |', '| :mark[光滑]{kind=condition} | :ink[速度]{tone=accent} |',
  ].join('\n');
  const body = { kind: 'text', text } as const;
  mounted = await mountComponent(<BodyView body={body} />);
  const root = mounted.container;
  expect(root.querySelector('mark[data-hl-kind="trap"]')?.textContent).toBe('易错');
  expect(root.querySelector('.mk-ink[data-ink-tone="warn"]')?.textContent).toBe('符号');
  expect(root.querySelector('td mark')?.textContent).toBe('光滑');
  expect(root.querySelector('td .mk-ink')?.textContent).toBe('速度');
  expect(root.querySelector('a')).toBeNull();
  const block = { ...page.blocks[0]!, body };
  for (const s of [blockSource(block), tocEntryText(body).title, JSON.stringify(normalizeTextbookBlockForSpeech(block))]) {
    expect(s).toContain('易错');
    expect(s).not.toMatch(/:mark|:ink|:note|kind=|tone=/);
  }
  await mounted.rerender(<BodyView body={{ kind: 'text', text: ':note[<img onerror=alert(1)>]' }} />);
  expect(root.querySelector('img, .mk-note-toggle')).toBeNull();
});

it('MAN-310 suppresses unfinished tails and keeps punctuation adjacent to a mark', async () => {
  mounted = await mountComponent(<MathText text="已知!:mark[方向]{kind=key}，随后:ink[未完" streaming />);
  expect(mounted.container.textContent).toBe('已知!方向，随后');
  expect(mounted.container.querySelector('mark')?.textContent).toBe('方向');
  expect(mounted.container.querySelector('img, a')).toBeNull();
});

it('MAN-310 keeps author notes readable without controls in simple mode', async () => {
  localStorage.setItem('mangekyo:visual-mode', 'simple');
  const text = ':mark[方向]{kind=key}与:ink[速度]{tone=accent}:note[相对地面]';
  mounted = await mountComponent(<BodyView body={{ kind: 'text', text }} />);
  expect(mounted.container.textContent).toBe('方向与速度（相对地面）');
  expect(mounted.container.querySelector('mark, .mk-ink, .mk-note-toggle')).toBeNull();
});
