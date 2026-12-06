import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Artifact, InteractiveArtifactV2, MangekyoBridge } from '@mangekyo/contracts/presentation';
import { validateArtifact } from '@mangekyo/contracts/presentation';
import type { Session } from '../api.ts';
import { assessmentMessage, decodeAssessment, sameAssessment } from './artifact-assessment.ts';
import { ArtifactView } from './ArtifactView.tsx';
import { CalcBindingStrip } from './CalcBindingBadge.tsx';
import { ConceptVisualStage } from './ConceptVisualStage.tsx';
import { evaluateMathExpr } from './math-expr.ts';
import {
  authorizeMounts,
  readSession,
  receiptSnapshot,
  refreshDraftBases,
  streamSnapshot,
} from './session-artifacts.ts';
import { TurnArtifacts } from './TurnArtifact.tsx';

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
            { id: 'verified', label: '标准参考', data: [[-2, 4], [0, 0], [2, 4]], tone: 'positive' },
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
          nodes: [{ id: 'n1', label: '合外力' }, { id: 'n2', label: '加速度' }],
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
      createElement(ArtifactView, { view: sampleV2, mount: null, onAction: () => {} }),
    );
    expect(invalidHtml).toContain('此活动当前不可用');

    const fallbackHtml = renderToStaticMarkup(
      createElement(ArtifactView, {
        view: { invalid: true, fallback: '安全回退文案' },
        mount: { mountId: 'm_1', stateRev: 0 },
        calcBindings: [{
          handle: '@calc_a', artifactId: ULID_OBJ, artifactRev: 1,
          mediaKind: 'table_json', outputSha256: '1234567890abcdef',
          producer: 'python_calculation_sandbox', frozenAtIso: '2026-01-01T00:00:00Z',
        }],
        calcVerification: {
          status: 'drifted_keep_frozen',
          preservedFrozen: true,
          entries: [{
            handle: '@calc_a', artifactId: ULID_OBJ, frozenRev: 1,
            frozenSha256: '1234567890abcdef', currentRev: 2,
            status: 'drifted_keep_frozen', reason: '已重算',
          }],
        },
        onAction: () => {},
      }),
    );
    expect(fallbackHtml).toContain('安全回退文案');
    expect(fallbackHtml).toContain('@calc_a');
    expect(fallbackHtml).toContain('已漂移，保留原冻结版本');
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
        }],
      }),
    );
    expect(turnHtml).toContain('独立作答 · 交互练习');
    expect(turnHtml).toContain('正式得分');
    expect(turnHtml).toContain('8 / 10');
    expect(noopBridge.getState()).toEqual({});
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
