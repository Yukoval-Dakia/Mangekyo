// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clickElement, flushMicrotasks, mountComponent } from '../__tests__/dom-harness.ts';
import { isProposalExpired, proposalCreatedAtMs, ProposalDetails } from './ProposalReview.tsx';

const ULID_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
function ulidFor(ms: number): string {
  let time = '';
  let v = ms;
  for (let i = 0; i < 10; i += 1) {
    time = ULID_ALPHABET[v % 32] + time;
    v = Math.floor(v / 32);
  }
  return time + 'X'.repeat(16);
}
const FRESH_ID = ulidFor(Date.now() - 60_000);
const STALE_ID = ulidFor(Date.now() - 30 * 86_400_000);
const PAGE_ID = ulidFor(Date.now() - 3_600_000);

function jsonResponse(body: unknown) {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

const textBlock = (id: string, text: string) => ({ id, parentId: null, body: { kind: 'text', text } });

function proposalPayload(items: { key: string; before: string; after: string }[], status = 'proposed') {
  return {
    proposalId: FRESH_ID,
    base: { id: PAGE_ID, rev: 3 },
    status,
    blockIds: [],
    result: null,
    items: items.map(item => ({
      edit: { kind: 'rewrite', blockId: item.key },
      state: 'ready',
      before: { block: textBlock(item.key, item.before), siblingIndex: 0 },
      after: { block: textBlock(item.key, item.after), siblingIndex: 0 },
    })),
  };
}

function stubProposalApi(body: unknown) {
  vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(body)));
}

describe('MAN-113 ProposalReview inline tap diff', () => {
  beforeEach(() => {
    window.location.hash = '';
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('keeps diagrams private until explicitly compared and sends the accepted revision token on undo', async () => {
    const position = (title: string, value: number) => ({
      block: { id: 'lab', parentId: null, body: {
        kind: 'mkx', title, fallback: '速度为' + value,
        source: ['<Stage>', `<Circle cx={${value}} cy={5} r={3}/>`, '</Stage>'].join('\n'),
      } }, siblingIndex: 0,
    });
    const data = {
      ...proposalPayload([]),
      items: [{ edit: { kind: 'rewrite', blockId: 'lab' }, sticky: true, state: 'ready',
        before: position('旧导轨', 6), after: position('新导轨', 4) }],
    };
    const posts: unknown[] = [];
    const fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') posts.push(JSON.parse(String(init.body)));
      if (!posts.length) return jsonResponse(data);
      if (String(url).endsWith('/undo')) return jsonResponse({ status: 'reverted', ref: { id: PAGE_ID, rev: 5 } });
      return jsonResponse({ ...data, status: 'applied', result: { id: PAGE_ID, rev: 4, undo_token: 'undo-rev4' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    const view = await mountComponent(<ProposalDetails id={PAGE_ID} rev={3} proposalId={FRESH_ID} />);
    const root = view.container;
    await clickElement(root.querySelector('.m3e-disclosure-trigger')!);
    await flushMicrotasks();
    expect(root.textContent).toMatch(/手写保护.*旧导轨[\s\S]*速度为6.*新导轨[\s\S]*速度为4/);
    expect(root.textContent).not.toContain('<Stage>');
    await clickElement(root.querySelector('.proposal-source summary')!);
    await flushMicrotasks();
    expect(root.querySelector('code del')?.textContent).toContain('cx={6}');
    expect(root.querySelector('code ins')?.textContent).toContain('cx={4}');
    expect(root.querySelector('code circle')).toBeNull();
    expect(root.querySelector('code')?.textContent).not.toContain('"source"');
    const click = (label: string) => clickElement([...root.querySelectorAll('button')].find(b => b.textContent === label)!);
    await click('采纳这一处');
    await flushMicrotasks(8);
    expect(root.textContent).toContain('撤回本次采纳');
    await click('撤回本次采纳');
    await flushMicrotasks(8);
    expect(root.textContent).toContain('已撤回');
    expect(posts).toEqual([{ blockIds: ['lab'] }, { undo_token: 'undo-rev4' }]);
    await view.unmount();
  });

  it('decodes plausible ULID timestamps and treats hashes or future timestamps as unknown', () => {
    const now = Date.now();
    expect(proposalCreatedAtMs(ulidFor(now - 60_000))).toBe(now - 60_000);
    expect(proposalCreatedAtMs('ZZZZZZZZZZZZZZZZZZZZZZZZZZ')).toBeNull();
    expect(proposalCreatedAtMs(ulidFor(now + 10 * 86_400_000))).toBeNull();
    expect(isProposalExpired(STALE_ID, null, now)).toBe(true);
    expect(isProposalExpired(FRESH_ID, null, now)).toBe(false);
    expect(isProposalExpired('not-a-ulid', null, now)).toBe(false);
    expect(isProposalExpired('not-a-ulid', now - 20 * 86_400_000, now)).toBe(true);
  });

  it('renders in-place two-line diff with exactly one expanded item, dots for the rest, and no checkbox wall or jargon', async () => {
    stubProposalApi(proposalPayload([
      { key: 'blk-first', before: '旧表述一', after: '新表述一' },
      { key: 'blk-second', before: '旧表述二', after: '新表述二' },
    ]));
    const view = await mountComponent(<ProposalDetails id={PAGE_ID} rev={3} proposalId={FRESH_ID} />);
    await flushMicrotasks(4);

    const trigger = view.container.querySelector('.m3e-disclosure-trigger');
    expect(trigger).not.toBeNull();
    await clickElement(trigger!);
    await flushMicrotasks(6);

    expect(view.container.querySelectorAll('input[type="checkbox"]')).toHaveLength(0);
    expect(view.container.querySelectorAll('.proposal-item')).toHaveLength(1);
    expect(view.container.querySelectorAll('.proposal-dot')).toHaveLength(2);
    const text = view.container.textContent ?? '';
    expect(text).toContain('采纳这一处');
    expect(text).toContain('保留我的原样');
    expect(text).not.toContain('blk-');
    expect(text).not.toContain('父块');
    expect(text).not.toContain('接受选中的');
    expect(text).not.toContain('拒绝全部建议');
    await view.unmount();
  });

  it('switches the expanded item when tapping a faint dot, never expanding two at once', async () => {
    stubProposalApi(proposalPayload([
      { key: 'blk-a', before: '原文甲', after: '建议甲' },
      { key: 'blk-b', before: '原文乙', after: '建议乙' },
      { key: 'blk-c', before: '原文丙', after: '建议丙' },
    ]));
    const view = await mountComponent(<ProposalDetails id={PAGE_ID} rev={3} proposalId={FRESH_ID} />);
    await flushMicrotasks(4);
    await clickElement(view.container.querySelector('.m3e-disclosure-trigger')!);
    await flushMicrotasks(6);

    expect(view.container.textContent).toContain('建议甲');
    expect(view.container.textContent).not.toContain('建议乙');
    const dots = view.container.querySelectorAll('.proposal-dot');
    expect(dots).toHaveLength(3);
    await clickElement(dots[1]!);
    await flushMicrotasks(4);
    expect(view.container.querySelectorAll('.proposal-item')).toHaveLength(1);
    expect(view.container.textContent).toContain('建议乙');
    expect(view.container.textContent).not.toContain('建议甲');
    await view.unmount();
  });

  it('keeps both tap actions per item and auto-submits only the accepted keys once every item is decided', async () => {
    const posts: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') {
        posts.push(String(JSON.parse(String(init.body)).blockIds));
        return jsonResponse({ ...proposalPayload([{ key: 'blk-a', before: '甲', after: '乙' }], 'applied'), result: { id: PAGE_ID, rev: 4 } });
      }
      return jsonResponse(proposalPayload([
        { key: 'blk-a', before: '原文甲', after: '建议甲' },
        { key: 'blk-b', before: '原文乙', after: '建议乙' },
      ]));
    }));
    const view = await mountComponent(<ProposalDetails id={PAGE_ID} rev={3} proposalId={FRESH_ID} />);
    await flushMicrotasks(4);
    await clickElement(view.container.querySelector('.m3e-disclosure-trigger')!);
    await flushMicrotasks(6);

    const accept = [...view.container.querySelectorAll('button')].find(b => b.textContent === '采纳这一处');
    expect(accept).toBeTruthy();
    await clickElement(accept!);
    await flushMicrotasks(4);
    expect(posts).toHaveLength(0);
    const keep = [...view.container.querySelectorAll('button')].find(b => b.textContent === '保留我的原样');
    await clickElement(keep!);
    await flushMicrotasks(8);
    expect(posts).toHaveLength(1);
    expect(posts[0]).toBe('blk-a');
    await view.unmount();
  });

  it('hides stale proposals older than 14 days entirely', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({})));
    const view = await mountComponent(<ProposalDetails id={PAGE_ID} rev={3} proposalId={STALE_ID} />);
    await flushMicrotasks(4);
    expect(view.container.textContent?.trim() ?? '').toBe('');
    await view.unmount();
  });

  it('renders applied proposals read-only with no tap actions', async () => {
    stubProposalApi({ ...proposalPayload([{ key: 'blk-a', before: '原文甲', after: '建议甲' }], 'applied'), result: { id: PAGE_ID, rev: 4 } });
    const view = await mountComponent(<ProposalDetails id={PAGE_ID} rev={3} proposalId={FRESH_ID} />);
    await flushMicrotasks(4);
    await clickElement(view.container.querySelector('.m3e-disclosure-trigger')!);
    await flushMicrotasks(6);
    expect(view.container.textContent).not.toContain('采纳这一处');
    expect(view.container.textContent).not.toContain('保留我的原样');
    expect(view.container.textContent).toContain('已应用');
    await view.unmount();
  });
});
