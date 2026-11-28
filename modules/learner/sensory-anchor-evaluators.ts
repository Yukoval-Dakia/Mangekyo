/**
 * A7 (Owner-pardoned N3.3 Lean Edition): 0-LLM deterministic evaluators for 3 lightweight 2D sensory anchors.
 *
 * Cuts text co-occurrence guessing by evaluating structured non-verbal states:
 * 1. `precipitate_timeline`: dual-frame chemistry color/phase progression (e.g. FeSO4+NaOH: white -> gray_green -> red_brown).
 * 2. `reagent_protocol`: ordered reagent addition + heating toggle (e.g. Fehling water-bath vs Biuret room-temp).
 * 3. `vector_dial_2d`: 2D angular direction dial with configurable tolerance (physics force/field/velocity vectors).
 *
 * Iron law: exploration mode (`mode: 'explore'`) NEVER writes observed mastery; only silent-first
 * formal submissions (`mode: 'formal'`) yield `memory_discrimination` / `confuses_with` facet signals.
 */

export type SensoryEvalMode = 'explore' | 'formal';

export type PrecipitateTimelineSpec = {
  readonly kind: 'precipitate_timeline';
  readonly itemId: string;
  readonly expectedFrames: readonly string[]; // e.g. ['white', 'gray_green', 'red_brown']
  readonly confusableMap?: Readonly<Record<string, string>>; // swatch key -> confusable concept/label
};

export type ReagentProtocolSpec = {
  readonly kind: 'reagent_protocol';
  readonly itemId: string;
  readonly expectedOrder: readonly string[];
  readonly requiresHeating: boolean;
  readonly orderMatters: boolean;
};

export type VectorDial2DSpec = {
  readonly kind: 'vector_dial_2d';
  readonly itemId: string;
  readonly expectedAngleDeg: number; // [0, 360)
  readonly toleranceDeg: number; // e.g. 15
};

export type SensoryAnchorSpec = PrecipitateTimelineSpec | ReagentProtocolSpec | VectorDial2DSpec;

export type SensoryAnchorSubmission =
  | { readonly kind: 'precipitate_timeline'; readonly frames: readonly string[] }
  | { readonly kind: 'reagent_protocol'; readonly order: readonly string[]; readonly heated: boolean }
  | { readonly kind: 'vector_dial_2d'; readonly angleDeg: number };

export type SensoryFacetResult = {
  readonly facet: string;
  readonly passed: boolean;
  readonly detail: string;
};

export type SensoryEvaluationOutcome = {
  readonly itemId: string;
  readonly kind: SensoryAnchorSpec['kind'];
  readonly mode: SensoryEvalMode;
  readonly matched: boolean;
  readonly scoreNorm: number;
  readonly facets: readonly SensoryFacetResult[];
  readonly confusionSignal?: string;
  readonly evidenceTarget: 'draft_only' | 'memory_discrimination';
  readonly writesObserved: boolean;
};

function normAngle(deg: number): number {
  const m = deg % 360;
  return m < 0 ? m + 360 : m;
}

function angularDistanceDeg(a: number, b: number): number {
  const diff = Math.abs(normAngle(a) - normAngle(b));
  return Math.min(diff, 360 - diff);
}

export function evaluateSensoryAnchor(
  spec: SensoryAnchorSpec,
  submission: SensoryAnchorSubmission,
  mode: SensoryEvalMode,
): SensoryEvaluationOutcome {
  if (spec.kind !== submission.kind) {
    throw new Error(`Sensory anchor kind mismatch: expected ${spec.kind}, got ${submission.kind}`);
  }
  const formal = mode === 'formal';
  const base = {
    itemId: spec.itemId,
    kind: spec.kind,
    mode,
    evidenceTarget: formal ? ('memory_discrimination' as const) : ('draft_only' as const),
    writesObserved: formal,
  };

  if (spec.kind === 'precipitate_timeline' && submission.kind === 'precipitate_timeline') {
    const expected = spec.expectedFrames;
    const facets: SensoryFacetResult[] = expected.map((exp, idx) => {
      const got = submission.frames[idx] ?? '';
      const ok = got === exp;
      return { facet: `frame_${idx + 1}`, passed: ok, detail: ok ? '色态一致' : `第 ${idx + 1} 帧色态偏差` };
    });
    const hits = facets.filter(f => f.passed).length;
    const matched = hits === expected.length && submission.frames.length === expected.length;
    const scoreNorm = expected.length ? Number((hits / expected.length).toFixed(6)) : 0;
    const wrongFrame = submission.frames.find((got, idx) => got && got !== expected[idx]);
    const confusionSignal = !matched && wrongFrame ? spec.confusableMap?.[wrongFrame] : undefined;
    return {
      ...base,
      matched,
      scoreNorm,
      facets,
      ...(confusionSignal ? { confusionSignal } : {}),
    };
  }

  if (spec.kind === 'reagent_protocol' && submission.kind === 'reagent_protocol') {
    const orderOk = spec.orderMatters
      ? submission.order.length === spec.expectedOrder.length &&
        submission.order.every((r, i) => r === spec.expectedOrder[i])
      : submission.order.length === spec.expectedOrder.length &&
        [...submission.order].sort().join('|') === [...spec.expectedOrder].sort().join('|');
    const heatOk = submission.heated === spec.requiresHeating;
    const facets: SensoryFacetResult[] = [
      { facet: 'reagent_order', passed: orderOk, detail: orderOk ? '试剂顺序正确' : '试剂种类或先后顺序有误' },
      { facet: 'heating_condition', passed: heatOk, detail: heatOk ? '加热条件正确' : '水浴/常温条件判断相反' },
    ];
    const scoreNorm = ((orderOk ? 1 : 0) + (heatOk ? 1 : 0)) / 2;
    return {
      ...base,
      matched: orderOk && heatOk,
      scoreNorm,
      facets,
      ...(!heatOk ? { confusionSignal: 'heating_condition_inversion' } : {}),
    };
  }

  if (spec.kind === 'vector_dial_2d' && submission.kind === 'vector_dial_2d') {
    if (!Number.isFinite(submission.angleDeg)) throw new Error('Invalid angleDeg');
    const tol = Math.max(0, Math.min(90, spec.toleranceDeg));
    const delta = angularDistanceDeg(submission.angleDeg, spec.expectedAngleDeg);
    const matched = delta <= tol;
    const opposite = Math.abs(delta - 180) <= Math.max(tol, 20);
    const facets: SensoryFacetResult[] = [
      {
        facet: 'vector_direction',
        passed: matched,
        detail: matched ? `方向命中（误差 ${delta.toFixed(1)}°）` : opposite ? '方向完全反向（差约 180°）' : `方向偏离 ${delta.toFixed(1)}°`,
      },
    ];
    return {
      ...base,
      matched,
      scoreNorm: matched ? 1 : 0,
      facets,
      ...(opposite ? { confusionSignal: 'vector_sign_inversion' } : {}),
    };
  }

  throw new Error('Unsupported sensory anchor evaluation');
}
