import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  INK_LAYER_OPTIONS,
  PaperOverlay,
  projectHotspotMarkers,
  resolveInkLayerStack,
  type PaperInkSlot,
  type PaperOverlayPage,
  type PaperStrokeHotspot,
} from './paper-overlay.tsx';

const sampleSlot: PaperInkSlot = {
  itemId: 'q1',
  slotId: 'answer',
  number: '1',
  index: 1,
  slotKind: 'diagram_overlay',
  bbox: [0.1, 0.2, 0.9, 0.6],
  cleanRef: '/api/papers/return-pdf/SRC1?slot=0&layer=clean',
  inkMaskRef: '/api/papers/return-pdf/SRC1?slot=0&layer=ink',
  redInkRef: '/api/papers/return-pdf/SRC1?slot=0&layer=red',
  compositeOverlayRef: '/api/papers/return-pdf/SRC1?slot=0&layer=overlay',
};

const sampleHotspots: readonly PaperStrokeHotspot[] = [
  { itemId: 'q1', slotId: 'answer', kind: 'pause', durationMs: 4200, x: 0.5, y: 0.25, count: 1, bbox: [0.1, 0.2, 0.9, 0.6] },
  { itemId: 'q1', slotId: 'answer', kind: 'erase', durationMs: 1300, x: 0.75, y: 0.5, count: 3, bbox: [0.1, 0.2, 0.9, 0.6] },
];

describe('PaperOverlay four-layer ink stack and stroke hotspot projection', () => {
  it('resolves all five layer modes with clamped opacity and multiply blend', () => {
    expect(INK_LAYER_OPTIONS.map(o => o.label)).toEqual(['原卷底图', '黑笔首做', '红笔订正', '红黑叠层', '过程热区']);

    expect(resolveInkLayerStack(sampleSlot, 'clean', 0.5)).toEqual([
      { key: 'clean', src: sampleSlot.cleanRef, alt: '1 题原卷底图', opacity: 1 },
    ]);

    expect(resolveInkLayerStack(sampleSlot, 'ink', 0.8)).toEqual([
      { key: 'clean', src: sampleSlot.cleanRef, alt: '1 题原卷底图', opacity: 0.3 },
      { key: 'ink', src: sampleSlot.inkMaskRef, alt: '1 题黑笔首做', opacity: 0.8, blendMode: 'multiply' },
    ]);

    expect(resolveInkLayerStack(sampleSlot, 'red', 0.05)).toEqual([
      { key: 'clean', src: sampleSlot.cleanRef, alt: '1 题原卷底图', opacity: 0.3 },
      { key: 'red', src: sampleSlot.redInkRef, alt: '1 题红笔订正', opacity: 0.15, blendMode: 'multiply' },
    ]);

    expect(resolveInkLayerStack(sampleSlot, 'overlay', 1)).toEqual([
      { key: 'clean', src: sampleSlot.cleanRef, alt: '1 题原卷底图', opacity: 0.3 },
      { key: 'overlay', src: sampleSlot.compositeOverlayRef, alt: '1 题红黑叠层', opacity: 1, blendMode: 'multiply' },
    ]);

    const hotspotsStack = resolveInkLayerStack(sampleSlot, 'hotspots', 1);
    expect(hotspotsStack.map(l => l.key)).toEqual(['clean', 'ink', 'red']);
    expect(hotspotsStack[1]?.opacity).toBe(0.85);
  });

  it('projects hotspot markers onto slot coordinates and full-page bbox coordinates', () => {
    const slotMarkers = projectHotspotMarkers(sampleHotspots, { itemId: 'q1', slotId: 'answer' });
    expect(slotMarkers).toMatchObject([
      { kind: 'pause', label: '停顿 4.2s', left: '50%', top: '25%' },
      { kind: 'erase', label: '擦除 3 次', left: '75%', top: '50%' },
    ]);

    const pageMarkers = projectHotspotMarkers(sampleHotspots, 'page');
    // x=0.5 inside [0.1, 0.9] -> 0.5 (50%); y=0.25 inside [0.2, 0.6] -> 0.3 (30%)
    expect(pageMarkers).toMatchObject([
      { kind: 'pause', label: '停顿 4.2s', left: '50%', top: '30%' },
      { kind: 'erase', label: '擦除 3 次', left: '70%', top: '40%' },
    ]);

    expect(projectHotspotMarkers(sampleHotspots, { itemId: 'q2', slotId: 'answer' })).toEqual([]);
  });

  it('defaults to first-pass ink with a two-state correction switch and visible hotspots', () => {
    const page: PaperOverlayPage = {
      sourceId: 'SRC1',
      page: 1,
      width: 595,
      height: 842,
      state: 'ready',
      feedback: '书写过程在局部有较长停顿和反复擦改，复盘时可优先回看这些热区的思路衔接。',
      slots: [sampleSlot],
      passes: [
        { kind: 'black', sha256: 'a'.repeat(64), recordedAt: '2026-12-07T08:00:00.000Z' },
        { kind: 'red', sha256: 'b'.repeat(64), recordedAt: '2026-12-08T09:30:00.000Z' },
      ],
      strokeHotspots: sampleHotspots,
      assessment: {
        steps: [],
        grader_audit: [],
        clarification: [],
        processSignals: ['hesitation_hotspot', 'erase_rework'],
      },
    };
    const html = renderToStaticMarkup(createElement(PaperOverlay, {
      page,
      busy: false,
      image: () => '/api/capture/papers/ISS1/process/image?sourceId=SRC1&page=1',
      selectReading: () => {},
    }));
    expect(html).toContain('黑红订正对照');
    expect(html).toContain('看首做原迹');
    expect(html).toContain('叠看红笔订正');
    expect(html).not.toContain('四层墨水回看切换条');
    expect(html).not.toContain('墨水透明度');
    expect(html).toContain(sampleSlot.cleanRef!.replaceAll('&', '&amp;'));
    expect(html).toContain(sampleSlot.inkMaskRef.replaceAll('&', '&amp;'));
    expect(html).not.toContain(sampleSlot.compositeOverlayRef!.replaceAll('&', '&amp;'));
    expect(html).toContain('停顿 4.2s');
    expect(html).toContain('擦除 3 次');
  });
});
