import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Artifact, GraphNodeV2, InteractiveArtifactV2, MangekyoBridge } from '@mangekyo/contracts/presentation';
import { validateArtifact } from '@mangekyo/presentation-runtime';
import type { Session } from '../api.ts';
import { parseActivityEvent, upsertArtifactPreview } from '../stream-delta.ts';
import { assessmentMessage, decodeAssessment, sameAssessment } from './artifact-assessment.ts';
import { ArtifactView } from './ArtifactView.tsx';
import { CalcBindingStrip } from './CalcBindingBadge.tsx';
import { ConceptVisualStage } from './ConceptVisualStage.tsx';
import { evaluateMathExpr } from '@mangekyo/presentation-runtime/math-expr';
import {
  BASE_CANVAS_CSS,
  dispatchMicroCanvasLocked,
  dispatchMicroCanvasPatch,
  hydrateCanvasMarkupMath,
  MicroCanvasFrame,
  microCanvasFrameKey,
  renderCanvasMath,
} from './MicroCanvasFrame.tsx';
import {
  isPresetActive,
  layoutGraph,
  resolveFieldRefPoints,
  roundScrubValue,
  scrubStepFor,
  sliceAnnotatedParagraph,
} from './native-kit-layout.ts';
import { authorizeMounts,
  readSession,
  receiptSnapshot,
  refreshDraftBases,
  streamSnapshot } from './session-artifacts.ts';
import { formatCanvasStateSummary, TurnArtifactInteractionContext, TurnArtifacts } from './TurnArtifact.tsx';
import { InterleavedTurnBody } from '../shell/CompanionThreadParts.tsx';
import { resolveEffectiveVisualMode, syncVisualModeFromServer } from './visual-mode.ts';

const ULID_OBJ = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const noopBridge: MangekyoBridge = { getState: () => ({}), setState: () => {}, submit: () => {} };

const sampleV1: Artifact = {
  version: 1,
  id: 'ohm-demo',
  revision: 'r1',
  title: '欧姆定律演示',
  fallback: '电压越大电流越大',
  sections: [
    {
      id: 's1',
      title: '实验调节',
      layout: 'stack',
      nodes: [
        { id: 'voltage', kind: 'range', label: '电压', unit: 'V', values: [1, 2, 3], initial: 0 },
        { id: 'current', kind: 'curve', label: '电流曲线', source: 'voltage', unit: 'A', values: [0.5, 1.0, 1.5] },
        { id: 'note1', kind: 'note', label: '你的观察' },
        { id: 'submit1', kind: 'action', label: '提交验证', intent: 'submit', inputs: ['voltage', 'note1'] },
      ],
    },
  ],
};

const sampleV2: InteractiveArtifactV2 = {
  version: 2,
  id: 'demo-v2',
  revision: 'r1',
  title: '二次函数与概念图谱',
  fallback: '文字版回退说明',
  simpleSummary: '简洁纯文摘要内容',
  predictGate: { prompt: '猜一猜 a 增大时开口如何变化？', skippable: true, lockedLayerIds: ['verified'] },
  sections: [
    {
      id: 's1',
      title: '图像与对比',
      layout: 'stack',
      nodes: [
        {
          id: 'plot1',
          kind: 'plot',
          label: '抛物线 $y = a x^2$',
          axes: { xDomain: [-4, 4], yDomain: [-2, 10], xLabel: 'x', yLabel: 'y' },
          series: [
            { id: 'main', label: '主曲线', expr: 'a * x^2', tone: 'primary' },
            { id: 'verified', label: '标准参考', data: [[-2, 4], [0, 0], [2, 4],
              ], tone: 'positive',
            },
          ],
          sliders: [{ id: 'a', label: '系数 a', min: -2, max: 4, initial: 1, detents: [0, 1] }],
          presets: [{ id: 'p1', label: '标准开口', values: { a: 1 } }],
        },
        {
          id: 'g1',
          kind: 'graph',
          label: '因果图',
          layout: 'dag',
          invariants: ['能量守恒'],
          nodes: [{ id: 'n1', label: '合外力' }, { id: 'n2', label: '加速度' },
          ],
          edges: [{ from: 'n1', to: 'n2', label: '决定' }],
        },
        {
          id: 'ann1',
          kind: 'annotatedText',
          label: '批改样例',
          format: 'prose',
          paragraphs: ['因为速度为零所以加速度为零。'],
          segments: [{ spanId: 'sp1', text: '加速度为零', note: '最高点瞬时速度为零但重力加速度不为零。', highlightTone: 'negative' }],
        },
        {
          id: 'cmp1',
          kind: 'compare',
          label: '概念辨析',
          dimensions: [{ id: 'd1', label: '方向' }],
          items: [{ id: 'i1', label: '速度', cells: { d1: '切线方向' } }],
        },
        {
          id: 'tl1',
          kind: 'timeline',
          label: '实验步骤',
          events: [{ id: 'e1', marker: 'T1', title: '调零', detail: '校准传感器' }],
        },
        {
          id: 'chk1',
          kind: 'checklist',
          label: '自检清单',
          items: [{ id: 'c1', title: '单位已统一', checked: true }],
        },
        {
          id: 'pv1',
          kind: 'pivot_actions',
          label: '切换视角',
          actions: [{ id: 'a1', label: '能量视角', actionKind: 'follow_up_prompt', payload: { prompt: '改用能量守恒分析' } }],
        },
      ],
    },
  ],
};

describe('Presentation real component rendering', () => {
  it('guards invalid mounts and renders fallback text with CalcBindingStrip for malformed views', () => {
    const invalidHtml = renderToStaticMarkup(
      createElement(ArtifactView, { view: sampleV2, mount: null, onAction: () => {} }));
    expect(invalidHtml).toContain('此活动当前不可用');

    const fallbackHtml = renderToStaticMarkup(
      createElement(ArtifactView, {
        view: { invalid: true, fallback: '安全回退文案' },
        mount: { mountId: 'm_1', stateRev: 0 },
        calcBindings: [{
          handle: '@calc_a', artifactId: ULID_OBJ, artifactRev: 1,
          mediaKind: 'table_json', outputSha256: '1234567890abcdef',
          producer: 'python_calculation_sandbox', frozenAtIso: '2026-01-01T00:00:00Z',
        },
        ],
        calcVerification: {
          status: 'drifted_keep_frozen',
          preservedFrozen: true,
          entries: [{
            handle: '@calc_a', artifactId: ULID_OBJ, frozenRev: 1,
            frozenSha256: '1234567890abcdef', currentRev: 2,
            status: 'drifted_keep_frozen', reason: '已重算',
          },
          ],
        },
        onAction: () => {},
      }),
    );
    expect(fallbackHtml).toContain('安全回退文案');
    expect(fallbackHtml).toContain('@calc_a');
    expect(fallbackHtml).toContain('结果有变化，仍显示原来的版本');
  });

  it('renders GenUI v2 NativeKit nodes, predict gate, and simple visualMode collapse', () => {
    const richHtml = renderToStaticMarkup(
      createElement(ArtifactView, { view: sampleV2, mount: { mountId: 'm_v2', stateRev: 0 }, visualMode: 'rich', onAction: () => {} }),
    );
    expect(richHtml).toContain('二次函数与概念图谱');
    expect(richHtml).toContain('先猜再看');
    expect(richHtml).toContain('av-plot-svg');
    expect(richHtml).toContain('能量守恒');
    expect(richHtml).toContain('最高点瞬时速度为零');
    expect(richHtml).toContain('切线方向');
    expect(richHtml).toContain('调零');
    expect(richHtml).toContain('单位已统一');
    expect(richHtml).toContain('能量视角');

    const simpleHtml = renderToStaticMarkup(
      createElement(ArtifactView, { view: sampleV2, mount: { mountId: 'm_v2', stateRev: 0 }, visualMode: 'simple', onAction: () => {} }),
    );
    expect(simpleHtml).toContain('简洁纯文摘要内容');
    expect(simpleHtml).toContain('展开交互图解');
    expect(simpleHtml).not.toContain('av-plot-svg');
  });

  it('renders v1 artifact, ConceptVisualStage, CalcBindingStrip, and TurnArtifacts', () => {
    expect(validateArtifact(sampleV1).ok).toBe(true);
    const v1Html = renderToStaticMarkup(
      createElement(ArtifactView, { view: sampleV1, mount: { mountId: 'm_v1', stateRev: 0 }, onAction: () => {} }),
    );
    expect(v1Html).toContain('欧姆定律演示');
    expect(v1Html).toContain('电流曲线');
    expect(v1Html).toContain('提交验证');

    const stageHtml = renderToStaticMarkup(
      createElement(ConceptVisualStage, {
        object: { id: ULID_OBJ, rev: 1 },
        enhancement: { source: 'embedded-artifact', objectRef: { id: ULID_OBJ, rev: 1 }, artifact: sampleV2 },
      }),
    );
    expect(stageHtml).toContain('直觉演示 · 交互图解');
    expect(stageHtml).toContain('查看图解结论');

    const mismatchedStage = renderToStaticMarkup(
      createElement(ConceptVisualStage, {
        object: { id: ULID_OBJ, rev: 2 },
        enhancement: { source: 'embedded-artifact', objectRef: { id: ULID_OBJ, rev: 1 }, artifact: sampleV2 },
      }),
    );
    expect(mismatchedStage).toBe('');

    expect(renderToStaticMarkup(createElement(CalcBindingStrip, { bindings: [] }))).toBe('');

    const turnHtml = renderToStaticMarkup(
      createElement(TurnArtifacts, {
        live: false,
        mounts: [{
          version: 1, sessionId: 's1', turnId: 't1', mountId: 'm1', viewSeq: 1, stateRev: 0,
          view: sampleV1, unavailable: {}, saved: [], commandId: 'cmd1',
          submitted: true, predicting: false, prediction: null,
          assessment: {
            releaseRef: { id: 'r1', rev: 1 }, submissionRef: { id: 'sub1', rev: 1 },
            state: 'complete', score: { earned: 8, maximum: 10 }, outcomes: [],
          },
        },
        ],
      }),
    );
    expect(turnHtml).toContain('独立作答 · 交互练习');
    expect(turnHtml).toContain('正式得分');
    expect(turnHtml).toContain('8 / 10');
    expect(noopBridge.getState()).toEqual({});
  });

  it('renders MicroCanvasFrame via /sandbox/micro-canvas, cleanly offsets Graph edges/labels, and wires TurnArtifact callbacks', () => {
    const mcArtifact: InteractiveArtifactV2 = {
      version: 2,
      id: 'mc-ssr',
      revision: 'r1',
      title: '微画布与拓扑',
      fallback: '微画布文字摘要',
      capture: { slots: [{ id: 'ans', label: '结论', kind: 'text' }] },
      sections: [
        {
          id: 's1',
          title: '微画布与拓扑',
          layout: 'stack',
          nodes: [
            {
              kind: 'micro_canvas',
              id: 'mc1',
              label: '化学平衡实验',
              markup: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100"></svg>',
              height: 1100,
              fallback: '平衡摘要',
            },
            {
              kind: 'graph',
              id: 'g_edge',
              label: '浓度商与平衡常数',
              layout: 'dag',
              nodes: [
                { id: 'q', label: 'Q' },
                { id: 'k', label: 'K' },
              ],
              edges: [{ from: 'q', to: 'k', label: '小于' }],
            },
            {
              kind: 'pivot_actions',
              id: 'pv_mc',
              actions: [{ id: 'p1', label: '升温影响', actionKind: 'follow_up_prompt', payload: { prompt: '升温对平衡有何影响？' } }],
            },
          ],
        },
      ],
    };

    const html = renderToStaticMarkup(
      createElement(
        TurnArtifactInteractionContext.Provider,
        { value: { onPivotAction: () => {}, onBridgeStateChange: () => {}, onBridgeSubmit: () => {} } },
        createElement(TurnArtifacts, {
          live: false,
          apply: () => {},
          mounts: [
            {
              version: 1,
              sessionId: 's1',
              turnId: 't1',
              mountId: 'm_mc',
              viewSeq: 1,
              stateRev: 0,
              view: mcArtifact,
              unavailable: {},
              saved: [],
              commandId: null,
              submitted: false,
              predicting: false,
              prediction: null,
            },
          ],
        }),
      ),
    );
    expect(html).toContain('src="/sandbox/micro-canvas"');
    expect(html).toContain('sandbox="allow-scripts"');
    expect(html).not.toContain('allow-same-origin');
    expect(html).not.toContain('srcdoc=');
    expect(html).toContain('height:1100px');
    expect(html).toContain('提交当前交互作答');
    expect(html).toContain('升温影响');

    // Graph edge starts cleanly outside x=86+64 (x1=152) and ends before x=306-64 (x2=240), with label halo.
    const lineMatch = /<line x1="([\d.]+)" y1="([\d.]+)" x2="([\d.]+)" y2="([\d.]+)"/.exec(html);
    expect(lineMatch).toBeTruthy();
    expect(Number(lineMatch![1])).toBeGreaterThanOrEqual(152);
    expect(Number(lineMatch![3])).toBeLessThanOrEqual(240);
    expect(html).toContain('paint-order="stroke"');
    expect(html).toContain('stroke="var(--surface)"');
  });
});

describe('math-expr, artifact-assessment, and session-artifacts pure logic', () => {
  it('evaluates safe math expressions and rejects invalid or overflowing inputs', () => {
    expect(evaluateMathExpr('2 + 3 * 4', {})).toBe(14);
    expect(evaluateMathExpr('a * x^2 + 1', { a: 2, x: 3 })).toBe(19);
    expect(evaluateMathExpr('sin(pi / 2) + ln(e)', {})).toBeCloseTo(2, 6);
    expect(evaluateMathExpr('-x + abs(-5)', { x: 2 })).toBe(3);
    expect(Number.isNaN(evaluateMathExpr('1 / 0', {}))).toBe(true);
    expect(Number.isNaN(evaluateMathExpr('unknown(1)', {}))).toBe(true);
    expect(Number.isNaN(evaluateMathExpr('('.repeat(80) + '1' + ')'.repeat(80), {}))).toBe(true);
  });

  it('decodes assessments and reconciles session mount snapshots monotonically', () => {
    const a = decodeAssessment({
      releaseRef: { id: 'rel', rev: 1 },
      submissionRef: { id: 'sub', rev: 1 },
      state: 'complete',
      score: { earned: 9, maximum: 10 },
      result: { outcomes: [{ state: 'passed' }] },
    });
    expect(a?.score).toEqual({ earned: 9, maximum: 10 });
    expect(sameAssessment(a!, a!)).toBe(true);
    expect(assessmentMessage(a!)).toBe('正式得分　9 / 10');

    const rawSnapshot = {
      version: 1, sessionId: 'sess-1', turnId: 'turn-1', mountId: 'm_1',
      viewSeq: 1, stateRev: 0, view: sampleV1,
      unavailable: {}, saved: [], commandId: null, submitted: false, predicting: false, prediction: null,
    };
    const baseSession: Session = {
      id: 'sess-1', caseId: 'companion', status: 'pending',
      currentTurnId: 'turn-1', turns: [], artifacts: [rawSnapshot],
    };
    const mounted = readSession(baseSession);
    expect(mounted.mounts).toHaveLength(1);

    const streamed = streamSnapshot(mounted, { ...rawSnapshot, viewSeq: 2, stateRev: 1 });
    expect(streamed?.mounts[0]?.viewSeq).toBe(2);

    const afterReceipt = receiptSnapshot(streamed, streamed!.mounts[0]!, { ...rawSnapshot, viewSeq: 3, stateRev: 2 });
    expect(afterReceipt?.mounts[0]?.stateRev).toBe(2);

    const authorized = authorizeMounts(afterReceipt!, 'turn-1', new Map(), { mountPermissionsPartial: false }, new Set(['m_1']));
    expect(authorized.mounts).toHaveLength(0);
    expect(authorized.withdrawn.has('m_1')).toBe(true);

    const refreshed = refreshDraftBases(mounted, mounted, ['m_1'], afterReceipt!, new Set(['m_1']));
    expect(refreshed.mounts[0]?.stateRev).toBe(2);
  });
});

describe('GenUI 3.0 reactive bus, NativeKit 3.0, visualMode, streaming preview, and MicroCanvas patch', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('links document-level presets across sections to reactive {{key}} text, PlotNodeV2, fieldRef, and CompareTable', () => {
    const reactiveDoc: InteractiveArtifactV2 = {
      version: 2,
      id: 'refraction-doc',
      revision: 'r1',
      title: '折射与全反射实验室',
      fallback: '改变入射角观察折射角与全反射。',
      presets: [
        { id: 'normal', label: '常规折射', values: { theta1: 30, n: 1.5, dimension: 'angle' } },
        { id: 'critical', label: '临界角附近', values: { theta1: 42, n: 1.5, dimension: 'energy' } },
      ],
      sections: [
        {
          id: 'sec_intro',
          title: '实时读数',
          layout: 'stack',
          nodes: [{ kind: 'text', id: 'txt_live', text: '当前入射角为 {{theta1:.1f}}°，折射率 $n = {{n}}$。' }],
        },
        {
          id: 'sec_plot',
          title: '折射曲线',
          layout: 'stack',
          nodes: [
            {
              kind: 'plot',
              id: 'plot_ref',
              label: 'Snell 曲线',
              axes: { xDomain: [0, 90], yDomain: [0, 90], xLabel: '$\\theta_1$', yLabel: '$\\theta_2$' },
              series: [
                { id: 'calc_s', label: '数值模拟', fieldRef: '@calc_snell', tone: 'primary' },
                { id: 'linear', label: '线性参考', expr: 'theta1 * 0.5 + 0 * x', tone: 'accent' },
              ],
              sliders: [
                { id: 'theta1', label: '入射角', min: 0, max: 89, initial: 30, unit: '°', detents: [41.8] },
                { id: 'n', label: '折射率', min: 1, max: 2, initial: 1.5 },
              ],
              layers: [{ id: 'calc_s', label: 'Python 真实曲线', role: 'learner' }],
              predictSketch: { enabled: true, prompt: '先点 2-6 个点预测曲线' },
            },
          ],
        },
        {
          id: 'sec_cmp',
          title: '对照分析',
          layout: 'stack',
          nodes: [
            {
              kind: 'compare',
              id: 'cmp_ref',
              label: '不同视角对比',
              dimensions: [
                { id: 'angle', label: '角度关系' },
                { id: 'energy', label: '光强分配' },
              ],
              items: [{ id: 'glass', label: '玻璃 ($n={{n}}$)', cells: { angle: '入射角 {{theta1}}°', energy: '反射增强' } }],
            },
          ],
        },
      ],
    };

    const calcSnapshots = {
      '@calc_snell': {
        points: [
          [0, 0],
          [30, 19.5],
          [41.8, 90],
        ],
      },
    };

    const initialHtml = renderToStaticMarkup(
      createElement(ArtifactView, {
        view: reactiveDoc,
        mount: { mountId: 'm_react', stateRev: 0 },
        calcSnapshots,
        bridgeState: { dimension: 'angle' },
        onAction: () => {},
      }),
    );
    expect(initialHtml).toContain('av-doc-presets');
    expect(initialHtml).toContain('aria-pressed="true">常规折射</button>');
    expect(initialHtml).toContain('aria-pressed="false">临界角附近</button>');
    expect(initialHtml).toContain('30.0°');
    expect(initialHtml).toContain('av-plot-axes-overlay');
    expect(initialHtml).toContain('av-tick-label');
    expect(initialHtml).toContain('av-layer-bar');
    expect(initialHtml).toContain('av-sketch-bar');
    expect(initialHtml).toContain('aria-valuetext="30 °"');
    expect(initialHtml).toContain('入射角 30°');

    const presetAppliedHtml = renderToStaticMarkup(
      createElement(ArtifactView, {
        view: reactiveDoc,
        mount: { mountId: 'm_react', stateRev: 0 },
        calcSnapshots,
        bridgeState: { theta1: 42, n: 1.5, dimension: 'energy' },
        onAction: () => {},
      }),
    );
    expect(presetAppliedHtml).toContain('aria-pressed="true">临界角附近</button>');
    expect(presetAppliedHtml).toContain('42.0°');
    expect(presetAppliedHtml).toContain('aria-valuetext="42 °"');
    expect(presetAppliedHtml).toContain('入射角 42°');
    expect(presetAppliedHtml).toContain('<tr class="is-active">');

    expect(isPresetActive(reactiveDoc.presets![1]!, { theta1: 42, n: 1.5, dimension: 'energy' })).toBe(true);
    expect(resolveFieldRefPoints('@calc_snell', 'calc_s', calcSnapshots)).toHaveLength(3);
    expect(
      resolveFieldRefPoints('@calc_arr', 's', {
        '@calc_arr': [
          [0, 1],
          [2, 3],
        ],
      }),
    ).toEqual([
      [0, 1],
      [2, 3],
    ]);
    expect(
      resolveFieldRefPoints('@calc_ser', 's2', {
        '@calc_ser': {
          series: [
            {
              id: 's2',
              points: [
                [1, 2],
                [3, 4],
              ],
            },
          ],
        },
      }),
    ).toEqual([
      [1, 2],
      [3, 4],
    ]);
  });

  it('supports AnnotatedText scrubParam/offsets/variantField and Graph force cyclic layout + bindsObjectIds highlight', () => {
    const cyclicGraph: GraphNodeV2 = {
      kind: 'graph',
      id: 'g_cycle',
      label: '闭环反馈图',
      layout: 'force',
      nodes: [
        { id: 'n_a', label: '入射角变化', textSpanIds: ['sp_theta'], stateChannel: 'selectedNode' },
        { id: 'n_b', label: '折射角变化' },
        { id: 'n_c', label: '反射光强反馈' },
      ],
      edges: [
        { from: 'n_a', to: 'n_b', label: '引起' },
        { from: 'n_b', to: 'n_c', label: '增强' },
        { from: 'n_c', to: 'n_a', label: '闭环' },
      ],
    };

    const layout = layoutGraph(cyclicGraph);
    const pts = [...layout.coords.values()];
    expect(pts).toHaveLength(3);
    // Cyclic nodes spread cleanly in 2D space rather than collapsing onto a single x column (lv=0).
    const uniqueX = new Set(pts.map(p => Math.round(p.x)));
    const uniqueY = new Set(pts.map(p => Math.round(p.y)));
    expect(uniqueX.size).toBeGreaterThanOrEqual(2);
    expect(uniqueY.size).toBeGreaterThanOrEqual(2);

    const treeLayout = layoutGraph({ ...cyclicGraph, layout: 'tree', edges: [{ from: 'n_a', to: 'n_b' }] });
    expect(treeLayout.coords.get('n_a')!.y).toBeLessThan(treeLayout.coords.get('n_b')!.y);

    const doc: InteractiveArtifactV2 = {
      version: 2,
      id: 'linked-scrub',
      revision: 'r1',
      title: '行内拖参与图谱联动',
      fallback: '交互联动说明',
      sections: [
        {
          id: 's1',
          title: '正文与闭环图',
          layout: 'stack',
          nodes: [
            {
              kind: 'annotatedText',
              id: 'ann_scrub',
              label: '可调正文',
              format: 'prose',
              paragraphs: ['当入射角达到 42° 时进入临界状态。'],
              segments: [
                {
                  spanId: 'sp_theta',
                  start: 7,
                  end: 10,
                  text: '42°',
                  scrubParam: 'theta1',
                  bindsObjectIds: ['n_a'],
                  note: '可拖动微调入射角',
                },
                {
                  spanId: 'sp_mode',
                  text: '临界状态',
                  variantField: 'regime',
                  bindsObjectIds: ['n_c'],
                },
              ],
            },
            cyclicGraph,
          ],
        },
      ],
    };

    const html = renderToStaticMarkup(
      createElement(ArtifactView, {
        view: doc,
        mount: { mountId: 'm_scrub', stateRev: 0 },
        bridgeState: { theta1: 45, regime: '全反射状态', __highlightIds: ['n_a', 'sp_theta'] },
        onAction: () => {},
      }),
    );
    expect(html).toContain('av-scrub-pill is-highlighted');
    expect(html).toContain('data-scrub-param="theta1"');
    expect(html).toContain('aria-label="减小 theta1"');
    expect(html).toContain('aria-label="增大 theta1"');
    expect(html).toContain('aria-valuenow="45"');
    expect(html).toContain('45°');
    expect(html).toContain('全反射状态');
    expect(html).toContain('av-graph-node is-highlighted');
    expect(html).toContain('av-graph-ring');
    expect(html).toContain('data-layout="force"');

    const step = scrubStepFor(45);
    expect(roundScrubValue(45 + step, step)).toBe(46);
    const sliced = sliceAnnotatedParagraph('abcdef', 0, 0, 1, [{ spanId: 'x', start: 2, end: 4 }]);
    expect(sliced.map(p => [p.text, p.span?.spanId])).toEqual([
      ['ab', undefined],
      ['cd', 'x'],
      ['ef', undefined],
    ]);
  });

  it('enforces global simple visualMode over model rich visualMode and syncs from server', () => {
    const store = new Map<string, string>();
    const dispatched: Event[] = [];
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
    });
    vi.stubGlobal('window', {
      dispatchEvent: (ev: Event) => {
        dispatched.push(ev);
        return true;
      },
      addEventListener: () => {},
      removeEventListener: () => {},
    });

    expect(syncVisualModeFromServer('simple')).toBe('simple');
    expect(store.get('mangekyo:visual-mode')).toBe('simple');
    expect(dispatched).toHaveLength(1);
    expect(resolveEffectiveVisualMode(undefined, 'rich', 'simple')).toBe('simple');
    expect(resolveEffectiveVisualMode(undefined, 'rich', 'auto')).toBe('rich');
    expect(resolveEffectiveVisualMode('rich', 'simple', 'simple')).toBe('rich');

    const richModelDoc: InteractiveArtifactV2 = { ...sampleV2, visualMode: 'rich' };
    const html = renderToStaticMarkup(
      createElement(ArtifactView, {
        view: richModelDoc,
        mount: { mountId: 'm_simple_lock', stateRev: 0 },
        onAction: () => {},
      }),
    );
    expect(html).toContain('简洁纯文模式');
    expect(html).toContain('展开交互图解');
    expect(html).not.toContain('av-plot-svg');
  });

  it('parses and upserts artifact_preview activity events, decodes calcSnapshots, and formats compact canvas summary', () => {
    const validPreview = parseActivityEvent(
      JSON.stringify({
        turnId: 'turn-live',
        kind: 'artifact_preview',
        id: 'art-1',
        view: {
          version: 2,
          id: 'art-1',
          revision: 'r1',
          title: '流式活文档预览',
          fallback: '正在生成',
          streamingState: 'streaming',
          sections: [{ id: 's1', title: '概览', layout: 'stack', nodes: [{ kind: 'text', id: 't1', text: '核心规律' }] }],
        },
      }),
    );
    expect(validPreview?.kind).toBe('artifact_preview');
    if (validPreview?.kind === 'artifact_preview') {
      expect(validPreview.id).toBe('art-1');
      expect(validPreview.view.title).toBe('流式活文档预览');
      const updated = upsertArtifactPreview([{ id: 'art-1', view: validPreview.view }], {
        id: 'art-1',
        view: { ...validPreview.view, title: '流式活文档 v2' },
      });
      expect(updated).toHaveLength(1);
      expect(updated[0]!.view.title).toBe('流式活文档 v2');
    }

    const forbidden = parseActivityEvent(
      JSON.stringify({
        turnId: 'turn-live',
        kind: 'artifact_preview',
        id: 'bad-1',
        view: {
          version: 2,
          id: 'bad-1',
          title: '非法',
          assessment_contract: { secret: true },
          sections: [{ id: 's1', title: 's', layout: 'stack', nodes: [] }],
        },
      }),
    );
    expect(forbidden).toBeUndefined();

    const sessionWithCalc = readSession({
      id: 'sess-c',
      caseId: 'companion',
      status: 'pending',
      currentTurnId: 't1',
      turns: [],
      artifacts: [
        {
          version: 1,
          sessionId: 'sess-c',
          turnId: 't1',
          mountId: 'm_calc',
          viewSeq: 1,
          stateRev: 0,
          view: sampleV2,
          calcSnapshots: {
            '@calc_1': {
              points: [
                [0, 0],
                [1, 2],
              ],
            },
          },
          unavailable: {},
          saved: [],
          commandId: null,
          submitted: false,
          predicting: false,
          prediction: null,
        },
      ],
    });
    expect(sessionWithCalc.mounts[0]?.calcSnapshots).toEqual({
      '@calc_1': {
        points: [
          [0, 0],
          [1, 2],
        ],
      },
    });

    const summary = formatCanvasStateSummary({
      m1: { __hiddenLayers: ['verified'], __highlightIds: ['n1'], 'plot1:params': { a: 1 }, theta1: 41.8, n: 1.5 },
    });
    expect(summary).toBe('（当前交互画布状态：theta1=41.8, n=1.5）');
    expect(summary.length).toBeLessThanOrEqual(180);
    expect(formatCanvasStateSummary({ m1: { __hiddenLayers: ['verified'] } })).toBe('');
  });

  it('keeps MicroCanvasFrame iframe key stable per node.id and dispatches mangekyo:patch and mangekyo:locked', () => {
    const nodeV1 = {
      kind: 'micro_canvas' as const,
      id: 'mc_stable',
      label: '光学实验台',
      markup: '<svg id="s1"></svg>',
      style: '.box{color:red}',
      fallback: '文字回退',
    };
    const nodeV2 = {
      ...nodeV1,
      markup: '<svg id="s1"><circle r="10"/></svg>',
      style: '.box{color:green}',
    };

    expect(microCanvasFrameKey(nodeV1)).toBe('mc_stable');
    expect(microCanvasFrameKey(nodeV2)).toBe(microCanvasFrameKey(nodeV1));

    const posted: unknown[] = [];
    const fakeFrame = {
      postMessage: (msg: unknown) => {
        posted.push(msg);
      },
    };

    // Unchanged markup/style is a no-op; changed markup/style emits in-place mangekyo:patch.
    expect(
      dispatchMicroCanvasPatch(
        fakeFrame,
        'nonce-1',
        { bodyMarkup: nodeV1.markup, userStyle: nodeV1.style },
        { bodyMarkup: nodeV1.markup, userStyle: nodeV1.style },
      ),
    ).toBe(false);
    expect(
      dispatchMicroCanvasPatch(
        fakeFrame,
        'nonce-1',
        { bodyMarkup: nodeV1.markup, userStyle: nodeV1.style },
        { bodyMarkup: nodeV2.markup, userStyle: nodeV2.style },
      ),
    ).toBe(true);
    expect(posted[0]).toEqual({
      type: 'mangekyo:patch',
      nonce: 'nonce-1',
      baseCss: BASE_CANVAS_CSS,
      userStyle: nodeV2.style,
      bodyMarkup: nodeV2.markup,
    });

    expect(dispatchMicroCanvasLocked(fakeFrame, 'nonce-1', true)).toBe(true);
    expect(posted[1]).toEqual({ type: 'mangekyo:locked', nonce: 'nonce-1', locked: true });

    const html = renderToStaticMarkup(
      createElement(MicroCanvasFrame, { node: nodeV2, bridge: noopBridge, bridgeState: { theta1: 41.8 }, locked: true }),
    );
    expect(html).toContain('src="/sandbox/micro-canvas"');
    expect(html).toContain('sandbox="allow-scripts"');
  });

  it('MAN-235 keeps only allowlisted symbol attributes in both canvas math paths', () => {
    const tex = String.raw`a + \htmlData{sym=theta,sym-value=angle}{\theta}`;
    const html = renderCanvasMath(tex);
    expect(html).toContain('data-sym="theta"');
    expect(html).toContain('data-sym-value="angle"');
    expect(html).toContain('<math');
    expect(hydrateCanvasMarkupMath(`<div data-tex-block="${tex}"></div>`)).toContain('data-sym="theta"');
    for (const unsafe of [
      String.raw`\htmlData{sym=theta,other=extra}{x}`, String.raw`\htmlData{sym=bad key}{x}`,
      String.raw`\href{https://example.test/}{x}`, String.raw`\htmlStyle{color:red}{x}`,
    ]) expect(renderCanvasMath(unsafe)).not.toMatch(/ (?:data-sym|data-other|href|src)=|style="color:red"/);
    expect(BASE_CANVAS_CSS).not.toMatch(/@font-face|url\(/i);
  });

  it('MAN-63 renders sectionLayout tabs/split, badge/summary, KaTeX MathML hydration, and M3E micro-canvas kit styles', () => {
    const tabbedView: InteractiveArtifactV2 = {
      version: 2,
      id: 'man63-tabs',
      revision: 'r1',
      title: '递推求通项四招',
      fallback: '累加、累乘、作差与平移四招对照',
      sectionLayout: 'tabs',
      sections: [
        {
          id: 's-tree',
          title: '层次决策树',
          badge: 'L0→L2',
          summary: '按相邻项关系 3 秒识别路径',
          layout: 'stack',
          nodes: [{ kind: 'text', id: 't-tree', text: '把递推化为望远镜消项结构。' }],
        },
        {
          id: 's-diff',
          title: '作差边界',
          badge: 'n≥2',
          layout: 'stack',
          nodes: [{ kind: 'text', id: 't-diff', text: '先锁定 $a_1 = S_1$ 再作差。' }],
        },
      ],
    };
    const mount = { mountId: 'm-tabs', stateRev: 0 };
    const defaultHtml = renderToStaticMarkup(
      createElement(ArtifactView, { view: tabbedView, mount, onAction: () => undefined }),
    );
    expect(defaultHtml).toContain('role="tablist"');
    expect(defaultHtml).toContain('role="tab"');
    expect(defaultHtml).toContain('aria-selected="true"');
    expect(defaultHtml).toContain('L0→L2');
    expect(defaultHtml).toContain('按相邻项关系 3 秒识别路径');
    expect(defaultHtml).toContain('把递推化为望远镜消项结构');
    expect(defaultHtml).not.toContain('先锁定');

    const secondTabHtml = renderToStaticMarkup(
      createElement(ArtifactView, {
        view: tabbedView,
        mount,
        bridgeState: { __activeTab: 's-diff' },
        onAction: () => undefined,
      }),
    );
    expect(secondTabHtml).toContain('先锁定');
    expect(secondTabHtml).not.toContain('把递推化为望远镜消项结构');

    const splitHtml = renderToStaticMarkup(
      createElement(ArtifactView, {
        view: { ...tabbedView, id: 'man63-split', sectionLayout: 'split' },
        mount: { mountId: 'm-split', stateRev: 0 },
        onAction: () => undefined,
      }),
    );
    expect(splitHtml).toContain('av-sections-split');
    expect(splitHtml).toContain('把递推化为望远镜消项结构');
    expect(splitHtml).toContain('先锁定');

    // KaTeX MathML host pre-rendering inside micro-canvas markup (zero external asset URLs)
    const mathMl = renderCanvasMath('a_{n+1} - a_n = f(n)', false);
    expect(mathMl).toContain('<math xmlns="http://www.w3.org/1998/Math/MathML"');
    expect(mathMl).not.toMatch(/\b(?:src|href)=|url\(/i);
    const hydrated = hydrateCanvasMarkupMath(
      '<div class="mk-stack"><span data-tex="S_n - S_{n-1}"></span><div data-tex-block="c = \\frac{q}{1-p}"></div></div>',
    );
    expect(hydrated).toContain('<math');
    expect(hydrated).toContain('display="block"');
    expect(BASE_CANVAS_CSS).toContain('.mk-tabs');
    expect(BASE_CANVAS_CSS).toContain('.mk-tree-branches');
    expect(BASE_CANVAS_CSS).toContain('.mk-stepper');
    expect(BASE_CANVAS_CSS).toContain('.mk-split');
    expect(BASE_CANVAS_CSS).toContain('.mk-carousel');
    expect(BASE_CANVAS_CSS).toContain('.mk-hairline-list');
    expect(BASE_CANVAS_CSS).toContain('.mk-kpi-strip');
    expect(BASE_CANVAS_CSS).toContain('.mk-bar-row');
  });

  it('MAN-65 renders seamless single-canvas shell, streaming pill, script patch, and inline interleaved text -> canvas -> text', () => {
    const singleCanvasView: InteractiveArtifactV2 = {
      version: 2,
      id: 'qc-inline',
      revision: 'r1',
      title: '拖动滑块改变此刻的浓度商',
      fallback: '浓度商滑块摘要',
      streamingState: 'streaming',
      sections: [
        {
          id: 's1',
          title: '互动区',
          layout: 'stack',
          nodes: [
            {
              kind: 'micro_canvas',
              id: 'mc_qc',
              label: '对反应 A ⇌ B 拖动滑块',
              html: '<div class="mk-card"><div data-tex-block="Q_c = \\frac{[B]^b}{[A]^a}"></div></div>',
              fallback: '滑块文字摘要',
            },
          ],
        },
      ],
    };
    const canvasOnlyHtml = renderToStaticMarkup(
      createElement(ArtifactView, { view: singleCanvasView, mount: { mountId: 'preview_qc', stateRev: 0 }, onAction: () => {} }),
    );
    expect(canvasOnlyHtml).toContain('av-sheet--canvas-only');
    expect(canvasOnlyHtml).toContain('av-mc-stream-pill');
    expect(canvasOnlyHtml).not.toContain('av-streaming-foot');
    expect(canvasOnlyHtml).not.toContain('<h3>互动区</h3>');
    expect(canvasOnlyHtml).not.toContain('av-mc-head');

    // Script arriving on final patch is forwarded in-place via mangekyo:patch.
    const posted: unknown[] = [];
    const fakeFrame = { postMessage: (msg: unknown) => posted.push(msg) };
    expect(
      dispatchMicroCanvasPatch(
        fakeFrame,
        'nonce-2',
        { bodyMarkup: '<div>a</div>', userStyle: '', userScript: '' },
        { bodyMarkup: '<div>a</div>', userStyle: '', userScript: 'window.MangekyoBridge.setState({ ready: 1 });' },
      ),
    ).toBe(true);
    expect(posted[0]).toMatchObject({
      type: 'mangekyo:patch',
      nonce: 'nonce-2',
      userScript: 'window.MangekyoBridge.setState({ ready: 1 });',
    });

    // InterleavedTurnBody places the demo micro_canvas strictly BETWEEN opening formula lead and trailing comparison text.
    const interleavedHtml = renderToStaticMarkup(
      createElement(InterleavedTurnBody, {
        message: '先看浓度商的定义：\n\n$$Q_c = \\frac{[B]^b}{[A]^a}$$\n\n### 三种关系对照\n\n当 $Q_c < K_c$ 时向正反应方向进行。',
        mounts: [],
        previews: [{ id: 'tool_1', view: singleCanvasView }],
        streaming: true,
        live: true,
      }),
    );
    const introPos = interleavedHtml.indexOf('先看浓度商的定义');
    const iframePos = interleavedHtml.indexOf('src="/sandbox/micro-canvas"');
    const tailPos = interleavedHtml.indexOf('三种关系对照');
    expect(introPos).toBeGreaterThan(-1);
    expect(iframePos).toBeGreaterThan(introPos);
    expect(tailPos).toBeGreaterThan(iframePos);
  });
});
