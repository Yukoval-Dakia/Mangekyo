// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clickElement, flushMicrotasks, mountComponent } from '../__tests__/dom-harness.ts';
import {
  clearPendingCompanionBacktrace, clearPendingScratchAsk, OPEN_DESK_LENS_EVENT, type OpenDeskLensDetail,
} from '../shell/desk-lens-events.ts';
import { PaperOverlay, type PaperInkSlot, type PaperOverlayPage } from './paper-overlay.tsx';
import { PaperOverlayReview } from './paper-overlay-review.tsx';

const slot: PaperInkSlot = {
  itemId: 'q1', slotId: 'answer', number: '1', cleanRef: '/clean.webp',
  inkMaskRef: '/black.webp', redInkRef: '/red.webp', compositeOverlayRef: '/overlay.webp',
};
const firstCrop = { bbox: [20, 20, 180, 80] as const };
const secondCrop = { bbox: [20, 100, 260, 160] as const };

function makePage(): PaperOverlayPage {
  return {
    sourceId: 'source-1', page: 3, width: 600, height: 800, state: 'ready', feedback: null,
    slots: [slot],
    assessment: {
      steps: [
        { id: 'step-1', question: 1, text: '设加速度为 a', track: 'student_work', evidenceCropRef: firstCrop },
        { id: 'step-2', question: 1, text: 'F = ma', track: 'student_work', evidenceCropRef: secondCrop },
      ],
      grader_audit: [{ index: 1, kind: 'missing_step', step: 1, patch: '补出受力方向', evidenceCropRef: secondCrop }],
      redCorrectionAlignment: [{
        stepId: 'step-2', status: 'answer_only', note: '红笔补出了最终结果，但第 2 步受力方向尚未改写',
      }],
      clarification: [],
    },
  };
}

const image = (stepId?: string) => `/api/paper/image?stepId=${stepId ?? 'page'}`;
type SelectReading = (id: string, choice: 'first' | 'second' | 'insufficient-evidence') => void | Promise<void>;
const overlay = (page: PaperOverlayPage, selectReading: SelectReading = () => {}) =>
  <PaperOverlay page={page} image={image} selectReading={selectReading} busy={false} />;

describe('MAN-106 原卷一步定焦与黑红订正对照', () => {
  afterEach(() => {
    clearPendingCompanionBacktrace();
    clearPendingScratchAsk();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('无题位的拍照页也能切换黑红，保留易错提醒、考前自查及原有复盘选择', async () => {
    const page = makePage();
    const review = { realExam: true, choices: { previous: 'first' }, examAt: 123 };
    const payload = {
      revision: 3, runId: 'run', review,
      postmortem: { complete: true, layers: [], tailItems: [12], tailReason: 'no_time', contracts: [], reconciled: [] },
      execution_fingerprint: {
        counts: [{ type: 'carryover', papers: 2, check: '回看前一步' }],
        preExamChecks: [{ type: 'carryover', papers: 2, check: '回看前一步' }],
      },
    };
    const writes: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') writes.push(JSON.parse(String(init.body)));
      const clarification = [{
        id: 'reading', state: writes.length ? 'insufficient-evidence' : 'optional', alternatives: ['0.5', '0.8'],
        changesConclusion: true, downstreamResolves: false, evidenceCropRef: firstCrop,
      }];
      const assessment = { ...page.assessment, clarification };
      const saved = writes.at(-1) as { review: typeof review } | undefined;
      return Response.json({
        ...payload, revision: 3 + writes.length, review: saved?.review ?? review, pages: [{ ...page, slots: [], assessment }],
      });
    }));
    const element = <PaperOverlayReview path="/materials/one/paper-process" />;
    const view = await mountComponent(element);
    try {
      await flushMicrotasks();
      expect(view.container.textContent).toContain('个人易错提醒');
      expect(view.container.textContent).toContain('考前自查');
      expect(view.container.querySelector('form, input[type="datetime-local"]')).toBeNull();
      const photo = view.container.querySelector('.paper-process-photo img')!;
      expect(photo.getAttribute('src')).toContain('layer=ink');
      await clickElement(view.container.querySelector('[aria-label="黑红订正对照"] button:last-child')!);
      expect(photo.getAttribute('src')).not.toContain('layer=ink');
      await clickElement(view.container.querySelector('[data-clarification-id] button:last-child')!);
      expect(writes).toEqual([{ revision: 3, review: { ...review, choices: { previous: 'first', reading: 'insufficient-evidence' } } }]);
      const tail = view.container.querySelectorAll('.paper-process-review [role="radio"]');
      expect(tail[0]?.getAttribute('aria-checked')).toBe('true');
      await clickElement(tail[1]!);
      expect(writes[1]).toEqual({
        revision: 4, review: { ...review, choices: { previous: 'first', reading: 'insufficient-evidence' }, tailReason: 'calculation' },
      });
      await view.rerender(<div />);
      await view.rerender(element);
      await flushMicrotasks();
      expect(view.container.textContent).toContain('考前自查');
      expect(view.container.querySelector('[data-clarification-id]')).toBeNull();
    } finally {
      await view.unmount();
    }
  });

  it('默认看首做原迹、定焦首个走偏步骤，并原位显示黑红对照', async () => {
    const view = await mountComponent(overlay(makePage()));
    try {
      const group = view.container.querySelector('[role="group"][aria-label="黑红订正对照"]')!;
      const choices = group.querySelectorAll('button');
      expect(choices).toHaveLength(2);
      expect(choices[0]?.textContent).toBe('看首做原迹');
      expect(choices[0]?.getAttribute('aria-pressed')).toBe('true');
      expect(choices[1]?.textContent).toBe('叠看红笔订正');
      expect(view.container.querySelector('[data-ink-layer-viewer="ink"]')).not.toBeNull();
      expect(view.container.querySelector('[data-first-divergence="true"]')?.getAttribute('data-step-id')).toBe('step-2');
      const note = view.container.querySelector('[data-correction-status="answer_only"]');
      expect(note?.textContent).toBe('红笔补出了最终结果，但第 2 步受力方向尚未改写');
      expect(note?.closest('.paper-process-photo')).not.toBeNull();

      await clickElement(choices[1]!);
      expect(view.container.querySelector('[data-ink-layer-viewer="overlay"]')).not.toBeNull();
      expect(choices[1]?.getAttribute('aria-pressed')).toBe('true');
    } finally {
      await view.unmount();
    }
  });

  it('同框多步按题内序号定位，明确的执行偏差优先于采分提示', async () => {
    const page = makePage();
    const steps = page.assessment.steps.map(step => ({ ...step, evidenceCropRef: secondCrop }));
    const assessment = { ...page.assessment, steps, redCorrectionAlignment: [] };
    const view = await mountComponent(overlay({ ...page, assessment }));
    try {
      const focused = () => [...view.container.querySelectorAll('[data-first-divergence]')].map(el => el.getAttribute('data-step-id'));
      expect(focused()).toEqual(['step-2']);
      const slip = { ...steps[0]!, id: 'step-3', track: 'execution', question: 2, evidenceCropRef: firstCrop };
      await view.rerender(overlay({ ...page, assessment: { ...assessment, steps: [...steps, slip] } }));
      expect(focused()).toEqual(['step-3']);
      await view.rerender(overlay({ ...page, assessment: { ...assessment, grader_audit: [] } }));
      expect(focused()).toEqual([]);
    } finally {
      await view.unmount();
    }
  });

  it('只在结论受影响且后续不能消解时悬浮提问，并成功后不再复问', async () => {
    const base = makePage();
    const optional = {
      alternatives: ['向左', '向右'] as const, state: 'optional' as const, evidenceCropRef: secondCrop,
    };
    const page: PaperOverlayPage = {
      ...base,
      assessment: {
        ...base.assessment,
        clarification: [
          { ...optional, id: 'answered', state: 'first', changesConclusion: true, downstreamResolves: false },
          { ...optional, id: 'reading-1', changesConclusion: true, downstreamResolves: false },
          { ...optional, id: 'not-consequential', changesConclusion: false, downstreamResolves: false },
          { ...optional, id: 'already-resolved', changesConclusion: true, downstreamResolves: true },
        ],
      },
    };
    const selectReading = vi.fn();
    const view = await mountComponent(overlay(page, selectReading));
    try {
      expect(view.container.querySelectorAll('[data-clarification-id]')).toHaveLength(1);
      const capsule = view.container.querySelector('[data-clarification-id="reading-1"]')!;
      expect(capsule.closest('.paper-process-photo')).not.toBeNull();
      const radios = capsule.querySelectorAll('[data-capture="prompt"] [role="radio"]');
      expect([...radios].map(node => node.textContent)).toEqual(['向左', '向右', '保持未知']);
      expect(capsule.textContent).toContain('保持未知');
      await clickElement(capsule.querySelector('button')!);
      expect(selectReading).toHaveBeenCalledWith('reading-1', 'first');
      expect(view.container.querySelector('[data-clarification-id="reading-1"]')).toBeNull();
      await view.rerender(overlay(page, selectReading));
      expect(view.container.querySelector('[data-clarification-id="reading-1"]')).toBeNull();
    } finally {
      await view.unmount();
    }
  });

  it('失败保存时恢复胶囊，并阻止同一处并发点选', async () => {
    const request = Promise.withResolvers<void>();
    const selectReading = vi.fn(() => request.promise);
    const page: PaperOverlayPage = {
      ...makePage(),
      assessment: {
        ...makePage().assessment,
        clarification: [{
          id: 'reading-1', alternatives: ['向左', '向右'], state: 'optional', evidenceCropRef: secondCrop,
          changesConclusion: true, downstreamResolves: false,
        }],
      },
    };
    const view = await mountComponent(overlay(page, selectReading));
    try {
      const capsule = view.container.querySelector('[data-clarification-id="reading-1"]')!;
      const first = capsule.querySelector('button')!;
      await act(async () => {
        first.click();
        capsule.querySelectorAll('button')[1]!.click();
      });
      expect(view.container.querySelector('[data-clarification-id="reading-1"]')).toBeNull();
      expect(selectReading).toHaveBeenCalledTimes(1);
      await act(async () => request.reject(new Error('保存失败')));
      expect(view.container.querySelector('[data-clarification-id="reading-1"]')).not.toBeNull();
    } finally {
      await view.unmount();
    }
  });

  it('点击原卷步骤直连同伴，通过图像上下文传递局部裁图与步骤信息，失败时回退文本上下文', async () => {
    const events: OpenDeskLensDetail[] = [];
    const listener = (event: Event) => events.push((event as CustomEvent<OpenDeskLensDetail>).detail);
    window.addEventListener(OPEN_DESK_LENS_EVENT, listener);
    const pngBytes = new Uint8Array([137, 80, 78, 71]);
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('step-2')) {
        return new Response(pngBytes, { status: 200, headers: { 'content-type': 'image/png' } });
      }
      return new Response(null, { status: 404 });
    }));
    const view = await mountComponent(overlay(makePage()));
    try {
      await clickElement(view.container.querySelector('[data-step-id="step-2"]')!);
      await flushMicrotasks(8);
      expect(events).toHaveLength(1);
      expect(events[0]?.slot).toBe('companion');
      expect(events[0]?.scratchAsk?.mimeType).toBe('image/png');
      expect(events[0]?.scratchAsk?.imageDataUrl).toMatch(/^data:image\/png;base64,/);
      expect(events[0]?.scratchAsk?.userBubble).toContain('原卷上下文：第 3 页，第 1 题');
      expect(events[0]?.scratchAsk?.userBubble).toContain('F = ma');
      expect(events[0]?.scratchAsk?.bounds).toEqual({ x: 20, y: 100, width: 240, height: 60 });

      await clickElement(view.container.querySelector('[data-step-id="step-1"]')!);
      await flushMicrotasks(8);
      expect(events).toHaveLength(2);
      expect(events[1]?.scratchAsk).toBeUndefined();
      expect(events[1]?.backtrace?.anchorText).toBe('设加速度为 a');
      expect(events[1]?.backtrace?.summary).toBe('原卷上下文：第 3 页，第 1 题');
    } finally {
      await view.unmount();
      window.removeEventListener(OPEN_DESK_LENS_EVENT, listener);
    }
  });
});
