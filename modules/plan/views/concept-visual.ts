import type { Artifact, Drawing, FactRef, InteractiveSectionV1, ViewNode } from '@mangekyo/kernel';

export type ConceptFormulaCard = { readonly id: string; readonly title: string; readonly latex: string; readonly condition: string };
export type ConceptComparison = { readonly wrong: string; readonly correct: string };
export type ConceptVisualObjectRef = Pick<FactRef, 'id' | 'rev'>;
export type ConceptVisualEnhancement = {
  readonly template: 'magnetic-circular-motion' | 'derivative-monotonicity' | 'acid-base-titration';
  readonly source: 'builtin-reference';
  readonly objectRef: ConceptVisualObjectRef;
  readonly guidance: string;
  readonly formulas: readonly ConceptFormulaCard[];
  readonly comparison: ConceptComparison;
  readonly artifact: Artifact;
  readonly response?: ScalarResponse;
};

type RangeNode = Extract<ViewNode, { kind: 'range' }>;
type SceneObject = Exclude<Drawing, { kind: 'stepTarget' }>;
type ScalarFrame = { readouts: string[]; objects: SceneObject[] };
type ScalarResponse = { sceneId: string; ranges: string[]; frames: ScalarFrame[] };
type Rectangle = Extract<Drawing, { kind: 'rect' }>;
type Palette = Rectangle['fill'];
type BoundNum = Rectangle['height'];

function scalarResponseStage(sceneId: string, controls: readonly RangeNode[], sample: (values: Map<string, number>) => ScalarFrame): ScalarResponse {
  const combinations = controls.reduce<number[][]>((rows, c) => rows.flatMap(row => c.values.map(v => [...row, v])), [[]]);
  return {
    sceneId,
    ranges: controls.map(c => c.id),
    frames: combinations.map(row => sample(new Map(controls.map((c, idx) => [c.id, row[idx]!])))),
  };
}

const range = (id: string, label: string, unit: string, values: readonly number[], initial: number): RangeNode =>
  ({ kind: 'range', id, label, unit, values: [...values], initial });
const reading = (id: string, x: number, y: number, source: string): SceneObject => ({ kind: 'reading', id, x, y, source });
const label = (id: string, x: number, y: number, text: string): SceneObject => ({ kind: 'label', id, x, y, text });
const rect = (id: string, x: BoundNum, y: BoundNum, width: number, height: BoundNum, fill: Palette, stroke: Palette): SceneObject =>
  ({ kind: 'rect', id, x, y, width, height, fill, stroke });
const artifact = (id: string, title: string, fallback: string, sections: InteractiveSectionV1[]): Artifact =>
  ({ version: 1, id, revision: 'wave-c-r1', title, fallback, sections });
const section = (id: string, title: string, layout: InteractiveSectionV1['layout'], nodes: ViewNode[]): InteractiveSectionV1 =>
  ({ id, title, layout, nodes });
const text = (id: string, value: string): ViewNode => ({ kind: 'text', id, text: value });
const scene = (id: string, labelText: string, description: string, width: number, height: number, objects: SceneObject[]): ViewNode =>
  ({ kind: 'scene', id, label: labelText, description, width, height, objects });
const curve = (id: string, labelText: string, source: string, unit: string, values: readonly number[]): ViewNode =>
  ({ kind: 'curve', id, label: labelText, source, unit, values: [...values] });

const circle = (id: string, cx: number, cy: number, radius: number, stroke: Palette): SceneObject => ({
  kind: 'polygon', id, fill: 'none', stroke,
  points: Array.from({ length: 24 }, (_, idx) => {
    const angle = (Math.PI * 2 * idx) / 24;
    return { x: Math.round((cx + Math.cos(angle) * radius) * 100) / 100, y: Math.round((cy + Math.sin(angle) * radius) * 100) / 100 };
  }),
});

const magneticControls = [
  range('velocity', '速度 v', '×10⁶ m/s', [1, 1.5, 2, 2.5, 3], 2),
  range('field', '磁感应强度 B', 'T', [0.4, 0.5, 0.6, 0.8], 1),
  range('charge-mass', '比荷 |q|/m', '×10⁸ C/kg', [0.75, 1, 1.25, 1.5], 1),
];
const magneticResponse = scalarResponseStage('orbit-scene', magneticControls, values => {
  const scale = values.get('field')! * values.get('charge-mass')!;
  const radius = (10 * values.get('velocity')!) / scale;
  const period = (20 * Math.PI) / scale;
  return {
    readouts: [`轨道半径 r · ${radius.toFixed(1)} mm`, `周期 T · ${period.toFixed(1)} ns`],
    objects: [circle('orbit-path', 110, 98, radius * 0.78, 'liquid')],
  };
});

const derivativePosition = [-2, -1.5, -1, -0.5, 0, 0.5, 1, 1.5, 2] as const;
const derivativeXPosition = [40, 75, 110, 145, 180, 215, 250, 285, 320] as const;
const derivativeCurveY = [50, 102.5, 140, 162.5, 170, 162.5, 140, 102.5, 50] as const;
const derivativeValues = [-4, -3, -2, -1, 0, 1, 2, 3, 4] as const;
const derivativeControl = range('tangent-x', '切点 x₀', 'x', derivativePosition, 4);
const derivativeResponse = scalarResponseStage('derivative-scene', [derivativeControl], values => {
  const x = values.get('tangent-x')!;
  const cx = 180 + 70 * x;
  const cy = 170 - 30 * x * x;
  const slopeOffset = (60 * x * 22) / 70;
  return {
    readouts: [`切线斜率 f′(x₀) · ${2 * x}`, x === 0 ? '极小值点' : x < 0 ? '所在区间 · 递减' : '所在区间 · 递增'],
    objects: [
      { kind: 'line', id: 'tangent', points: [{ x: cx - 22, y: cy + slopeOffset }, { x: cx + 22, y: cy - slopeOffset }], stroke: 'liquid' },
      rect('tangent-point', cx - 2, cy - 2, 4, 4, 'ink', 'none'),
      ...(x === 0 ? [] : [rect('active-zone', x < 0 ? 40 : 180, 176, 140, 8, 'liquid', 'none')]),
    ],
  };
});

const titrationVolume = Array.from({ length: 31 }, (_, idx) => idx);
const titrationPh = [
  1, 1.03, 1.07, 1.1, 1.14, 1.18, 1.21, 1.25, 1.29, 1.33, 1.37, 1.41, 1.45, 1.5, 1.55,
  1.6, 1.66, 1.72, 1.79, 1.87, 1.95, 2.06, 2.19, 2.38, 2.69, 7, 11.29, 11.59, 11.75, 11.87, 11.96,
] as const;

type BuiltinTemplate = Omit<ConceptVisualEnhancement, 'source' | 'objectRef'>;

const TEMPLATES: Readonly<Record<ConceptVisualEnhancement['template'], () => BuiltinTemplate>> = {
  'magnetic-circular-motion': () => ({
    template: 'magnetic-circular-motion',
    guidance: '先只拖动速度，再改变磁场或比荷，比较半径与周期的变化。',
    formulas: [
      { id: 'ampere-force', title: '安培力', latex: 'F=BIL\\sin\\theta', condition: '适用于匀强磁场中的直导线，θ 为电流与磁场的夹角。' },
      { id: 'lorentz-force', title: '洛伦兹力', latex: 'F=|q|vB\\sin\\theta', condition: 'θ 为粒子速度与磁场的夹角。' },
      { id: 'radius', title: '圆周半径', latex: 'r=\\frac{mv}{|q|B}', condition: '粒子垂直进入匀强磁场，忽略其他力。' },
      { id: 'period', title: '圆周周期', latex: 'T=\\frac{2\\pi m}{|q|B}', condition: '固定比荷与磁场时，周期与速度无关。' },
    ],
    comparison: {
      wrong: '把安培力 $F=BIL$ 与洛伦兹力 $F=qvB$ 混用，或以为速度越大周期越短。',
      correct: '安培力是载流导线中大量电荷受力的宏观表现；圆周运动中 $v$ 同时决定 $r$，代入后 $T$ 与 $v$ 无关。',
    },
    artifact: artifact(
      'concept-visual-magnetic-circular-motion',
      '匀强磁场中的圆周运动',
      '洛伦兹力提供向心力。固定磁感应强度和比荷时，速度越大，轨道半径越大，周期保持恒定。',
      [
        section('controls', '调节参数', 'columns', magneticControls),
        section('orbit', '观察截面', 'stack', [
          scene('orbit-scene', '垂直于磁场的轨道截面', '固定磁场与比荷，只拖动速度，观察半径与周期。', 300, 196, [
            rect('center', 108, 96, 4, 4, 'ink', 'none'),
            rect('scale-bar', 205, 134, 39, 2, 'ink', 'none'),
            rect('scale-start', 205, 130, 1, 10, 'ink', 'none'),
            rect('scale-end', 243, 130, 1, 10, 'ink', 'none'),
            label('scale-label', 204, 158, '50 mm'),
            label('velocity-label', 200, 44, '当前速度'),
            reading('velocity-readout', 200, 65, 'velocity'),
          ]),
        ]),
      ],
    ),
    response: magneticResponse,
  }),
  'derivative-monotonicity': () => ({
    template: 'derivative-monotonicity',
    guidance: '拖动切点，比较导数符号、切线倾斜方向和函数增减。',
    formulas: [
      { id: 'derivative-definition', title: '导数定义', latex: "f'(x_0)=\\lim_{\\Delta x\\to 0}\\frac{f(x_0+\\Delta x)-f(x_0)}{\\Delta x}", condition: '极限存在时，函数在 x₀ 可导。' },
      { id: 'monotonicity-rule', title: '单调性判据', latex: "f'(x)>0\\Rightarrow f\\nearrow,\\quad f'(x)<0\\Rightarrow f\\searrow", condition: '在区间内逐点成立；单点符号不能判定整个区间。' },
    ],
    comparison: {
      wrong: "把 $f'(x_0)=0$ 直接当成极值点，或用某一点导数符号替代区间判据。",
      correct: "先看区间内符号；$f'(x_0)=0$ 只是候选，还必须检查左右符号是否改变。",
    },
    artifact: artifact(
      'concept-visual-derivative-monotonicity',
      '导数符号与函数单调性',
      'f′(x₀) 是切线斜率；f′(x)>0 的区间函数单调递增，f′(x)<0 的区间函数单调递减，f′(x₀)=0 只是候选点。',
      [
        section('control', '拖动切点 x₀', 'columns', [derivativeControl]),
        section('graph', '切点位置与导数读数', 'stack', [
          scene('derivative-scene', '抛物线 f(x)=x² 与切点标尺', '左侧导数为负、函数下降；右侧导数为正、函数上升；顶点处导数为零。', 360, 220, [
            { kind: 'line', id: 'parabola-line', points: derivativeXPosition.map((x, idx) => ({ x, y: derivativeCurveY[idx]! })), stroke: 'ink' },
            rect('decreasing-zone', 40, 176, 140, 8, 'muted', 'none'),
            rect('increasing-zone', 180, 176, 140, 8, 'muted', 'none'),
            label('decreasing-label', 48, 202, 'f′<0 递减'),
            label('increasing-label', 236, 202, 'f′>0 递增'),
            reading('slope-readout', 40, 28, 'tangent-x'),
            label('slope-readout-label', 80, 28, '当前 x₀'),
          ]),
        ]),
        section('response', '导数函数 f′(x)=2x', 'columns', [curve('derivative-curve', 'f′(x₀) 随切点变化', 'tangent-x', 'f′(x₀)', derivativeValues)]),
        section('notes', '判据边界', 'stack', [text('derivative-note', '符号判据看的是区间，不是单点：x₀=0 处 f′=0，但左右符号由负转正，函数在顶点取得极小值。')]),
      ],
    ),
    response: derivativeResponse,
  }),
  'acid-base-titration': () => ({
    template: 'acid-base-titration',
    guidance: '拖动体积，重点观察等当点前后少量滴定剂引起的 pH 突跃。',
    formulas: [
      { id: 'neutralization', title: '中和计量', latex: '\\mathrm{H^+ + OH^- \\rightarrow H_2O},\\quad c_aV_a=c_bV_b', condition: '强酸强碱且均为一元时的等当计量关系。' },
      { id: 'excess-acid', title: '等当点前', latex: 'c(\\mathrm{H^+})=\\frac{c_aV_a-c_bV_b}{V_a+V_b}', condition: '忽略体积收缩与活度，适用于课堂估算。' },
    ],
    comparison: {
      wrong: '把指示剂终点等同为等当点，或把 25 mL 处的突跃误解成误差。',
      correct: '终点由指示剂变色决定；等当点由化学计量决定。突跃是强酸强碱滴定的本质特征。',
    },
    artifact: artifact(
      'concept-visual-acid-base-titration',
      '强酸强碱滴定曲线',
      '向 25.0 mL 0.100 mol/L 强酸中滴入同浓度强碱；等当点 25.0 mL 附近 pH 发生突跃，等当点不等于指示剂终点。',
      [
        section('control', '拖动滴入体积 V', 'columns', [range('volume', '滴入 NaOH 体积 V', 'mL', titrationVolume, 0)]),
        section('bench', '滴定管与烧杯读数', 'stack', [
          scene('titration-scene', '滴定装置与液面读数', '液面高度只作体积读数刻度，不代表指示剂颜色；突跃由右侧 pH 曲线显示。', 360, 220, [
            rect('burette-frame', 72, 26, 34, 158, 'none', 'ink'),
            rect('burette-liquid', 76, { source: 'volume', values: titrationVolume.map(v => 30 + 4 * v) }, 26, { source: 'volume', values: titrationVolume.map(v => 120 - 4 * v) }, 'liquid', 'none'),
            rect('beaker-frame', 188, 92, 106, 92, 'none', 'ink'),
            rect('beaker-liquid', 194, 136, 94, 42, 'liquid', 'none'),
            label('burette-label', 48, 18, '滴定管'),
            label('beaker-label', 188, 204, '烧杯内酸液'),
            reading('volume-readout', 306, 70, 'volume'),
            label('volume-readout-label', 306, 92, '当前体积'),
          ]),
        ]),
        section('response', 'pH 曲线与突跃', 'stack', [curve('ph-curve', 'pH 随滴入体积变化 · 24–26 mL 突跃', 'volume', 'pH', titrationPh)]),
        section('notes', '判读边界', 'stack', [
          text('jump-note', '25.0 mL 附近少量碱液就让 pH 从酸性跳到碱性，这就是突跃；选择指示剂看变色范围是否落在突跃内。'),
          text('endpoint-note', '等当点是 n(H⁺)=n(OH⁻) 的化学计量点；指示剂终点是观察到变色的实验点，二者接近但不等同。'),
        ]),
      ],
    ),
  }),
};

const hasAll = (haystack: string, needles: readonly string[]) => needles.every(needle => haystack.includes(needle));

export function conceptVisualEnhancementFor(input: ConceptVisualObjectRef & {
  readonly title: string;
  readonly text: string;
}): ConceptVisualEnhancement | undefined {
  if (!input.id || !Number.isSafeInteger(input.rev) || input.rev < 1) return undefined;
  const h = `${input.title}\n${input.text}`.toLowerCase();
  const key: ConceptVisualEnhancement['template'] | undefined =
    hasAll(h, ['洛伦兹', '圆周']) || hasAll(h, ['磁场', '半径', '周期']) ? 'magnetic-circular-motion'
      : hasAll(h, ['导数', '单调']) ? 'derivative-monotonicity'
      : h.includes('滴定') && (h.includes('酸碱') || h.includes('ph')) ? 'acid-base-titration'
      : undefined;
  return key ? { ...TEMPLATES[key](), source: 'builtin-reference', objectRef: Object.freeze({ id: input.id, rev: input.rev }) } : undefined;
}
