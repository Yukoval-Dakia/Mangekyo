// @vitest-environment happy-dom
import { useEffect, useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import type { Turn } from '../api';
import { clickElement, mountComponent } from '../__tests__/dom-harness';
import MathText from '../math-text';
import { OPEN_REFERENCE_EVENT, type ReferenceRequest } from './AppShell';
import { resolveTurnCitations } from './inline-citations';
import { ReferenceWorkslot } from './ReferenceWorkslot';

const id = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const turn: Turn = {
  action: 'companion_reply', model: 'test', rationale: '', reads: [], evidenceIds: [],
  message: `还记得上个月那道分数题吗？[[cite:${id}]]`,
  workspaceBasis: [{ id, rev: 1, epoch: '0', type: 'activity.studyTurn', kind: 'memory', title: '过往学习' }],
};

function WorkslotHarness() {
  const [request, setRequest] = useState<ReferenceRequest>();
  useEffect(() => {
    const open = (event: Event) => setRequest((event as CustomEvent<ReferenceRequest>).detail);
    window.addEventListener(OPEN_REFERENCE_EVENT, open);
    return () => window.removeEventListener(OPEN_REFERENCE_EVENT, open);
  }, []);
  const noop = () => {};
  return (
    <>
      <MathText text={turn.message} citations={resolveTurnCitations(turn).byId} />
      <ReferenceWorkslot open={Boolean(request)} request={request} onClose={() => setRequest(undefined)}
        onNavigate={noop} onNavigateOriginal={noop} onReturnNavigate={noop} />
    </>
  );
}

afterEach(() => vi.unstubAllGlobals());

it('MAN-128 从微上标打开干净的原话，在原位暂不带入', async () => {
  const excerpt = '分母就像披萨被切成的份数';
  const fetcher = vi.fn(async (_url: string, init?: RequestInit) => init?.method === 'POST'
    ? Response.json({ status: 'held' })
    : Response.json({ hidden: false, excerpt, id, evidence_refs: ['ignored'] }));
  vi.stubGlobal('fetch', fetcher);
  const view = await mountComponent(<WorkslotHarness />);
  try {
    expect(view.container.textContent).toContain('还记得上个月那道分数题吗？');
    const marker = view.container.querySelector('.mk-cite-badge--recall');
    expect(marker?.textContent).toBe('1');
    await clickElement(marker!);
    await vi.waitFor(() => expect(document.querySelector('.reference-passage')?.textContent).toBe(excerpt));
    expect(fetcher.mock.calls[0]?.[0]).toBe(`/api/bus/resolve?view=recall&id=${id}&rev=1&epoch=0`);
    const panel = document.querySelector('.reference-workslot')!;
    expect(panel.textContent).not.toContain(id);
    expect(panel.textContent).not.toContain('evidence_refs');
    const forget = [...panel.querySelectorAll('button')].find(button => button.textContent?.trim() === '别再提这条');
    await clickElement(forget!);
    const [url, post] = fetcher.mock.calls[1]!;
    expect(url).toBe(`/api/memory/claims/${id}`);
    expect(JSON.parse(String(post?.body))).toEqual({ action: 'hold', requestId: expect.any(String) });
    expect(panel.textContent).toContain('已收起这条记忆');
    expect(panel.textContent).not.toContain(excerpt);
  } finally {
    await view.unmount();
  }
});
