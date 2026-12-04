import type {
  CanonicalEvidenceSliceV1, CanonicalEvidenceSliceV2, EvidenceEventV1, EvidenceEventV2,
  MasteryBeliefV2, RankedProbeV6, StoppingSignalV6,
} from '@mangekyo/kernel';
import wireSchema from './schema.json' with { type: 'json' };

type Schema = {
  readonly $ref?: string;
  readonly type?: string;
  readonly additionalProperties?: boolean;
  readonly required?: readonly string[];
  readonly properties?: Readonly<Record<string, Schema>>;
  readonly items?: Schema;
  readonly anyOf?: readonly Schema[];
  readonly not?: Schema;
  readonly const?: boolean | string | number | null;
  readonly enum?: readonly string[];
  readonly minimum?: number;
  readonly maximum?: number;
  readonly exclusiveMinimum?: number;
  readonly minLength?: number;
  readonly maxItems?: number;
  readonly pattern?: string;
  readonly format?: string;
};

const definitions: Readonly<Record<string, Schema>> = wireSchema.$defs;
const derivers: Readonly<Record<string, string>> = wireSchema['x-derivers'];
const regexCache = new Map<string, RegExp>();
const UTC_TS_RE = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.(\d{1,3}))?Z$/;
const DAYS_IN_MONTH = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

export function getMethodVersion(deriver: string): string | undefined {
  return Object.hasOwn(derivers, deriver) ? derivers[deriver] : undefined;
}

function getRegex(pattern: string): RegExp {
  let compiled = regexCache.get(pattern);
  if (!compiled) {
    compiled = new RegExp(pattern, 'u');
    regexCache.set(pattern, compiled);
  }
  return compiled;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isUtcTimestamp(value: unknown, tsCache?: Map<string, boolean>): boolean {
  if (typeof value !== 'string') return false;
  if (tsCache) {
    const cached = tsCache.get(value);
    if (cached !== undefined) return cached;
  }
  const m = UTC_TS_RE.exec(value);
  let ok = false;
  if (m) {
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    if (y !== 0 && mo >= 1 && mo <= 12) {
      const maxD = mo === 2 && (y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0)) ? 29 : DAYS_IN_MONTH[mo]!;
      ok = d >= 1 && d <= maxD && Number(m[4]) <= 23 && Number(m[5]) <= 59 && Number(m[6]) <= 59;
    }
  }
  tsCache?.set(value, ok);
  return ok;
}

function matches(schema: Schema, value: unknown, tsCache?: Map<string, boolean>): boolean {
  if (schema.$ref) {
    const target = definitions[schema.$ref.slice('#/$defs/'.length)];
    return target !== undefined && matches(target, value, tsCache);
  }
  if (schema.const !== undefined) return value === schema.const;
  if (schema.not && matches(schema.not, value, tsCache)) return false;
  if (schema.anyOf) {
    let ok = false;
    for (let i = 0; i < schema.anyOf.length; i++) {
      if (matches(schema.anyOf[i]!, value, tsCache)) {
        ok = true;
        break;
      }
    }
    if (!ok) return false;
    if (!schema.type) return true;
  }
  if (schema.enum) return typeof value === 'string' && schema.enum.includes(value);
  switch (schema.type) {
    case 'object': {
      if (!isPlainObject(value)) return false;
      const properties = schema.properties ?? {};
      const required = schema.required;
      if (required) {
        for (let i = 0; i < required.length; i++) {
          if (!Object.hasOwn(value, required[i]!)) return false;
        }
      }
      const allowExtra = schema.additionalProperties !== false;
      for (const key in value) {
        if (!Object.hasOwn(value, key)) continue;
        const property = Object.hasOwn(properties, key) ? properties[key] : undefined;
        if (property) {
          if (!matches(property, value[key], tsCache)) return false;
        } else if (!allowExtra) {
          return false;
        }
      }
      if (schema === definitions.examScore && Number(value.earned) > Number(value.maximum)) return false;
      if (schema === definitions.itemPacing && Number(value.position) > Number(value.item_count)) return false;
      return true;
    }
    case 'array': {
      if (!Array.isArray(value)) return false;
      if (schema.maxItems !== undefined && value.length > schema.maxItems) return false;
      const itemSchema = schema.items;
      if (!itemSchema) return value.length === 0;
      for (let i = 0; i < value.length; i++) {
        if (!matches(itemSchema, value[i], tsCache)) return false;
      }
      return true;
    }
    case 'null':
      return value === null;
    case 'boolean':
      return typeof value === 'boolean';
    case 'string':
      return typeof value === 'string' &&
        (schema.minLength === undefined || value.length >= schema.minLength) &&
        (schema.pattern === undefined || getRegex(schema.pattern).test(value)) &&
        (schema.format !== 'date-time' || isUtcTimestamp(value, tsCache));
    case 'integer':
    case 'number':
      return typeof value === 'number' && Number.isFinite(value) &&
        (schema.type !== 'integer' || Number.isInteger(value)) &&
        (schema.minimum === undefined || value >= schema.minimum) &&
        (schema.maximum === undefined || value <= schema.maximum) &&
        (schema.exclusiveMinimum === undefined || value > schema.exclusiveMinimum);
    default:
      return false;
  }
}

function isValidSliceBase(value: unknown, requireV2: boolean): boolean {
  if (!matches(definitions.input!, value, new Map<string, boolean>())) return false;
  const slice = value as Record<string, unknown>;
  const isV2 = slice.schema_version === 'v2';
  if (requireV2 && !isV2) return false;
  if (!isV2) return true;
  if (!Object.hasOwn(slice, 'authorization')) return false;
  const events = slice.events as readonly Record<string, unknown>[];
  for (let i = 0; i < events.length; i++) {
    const ev = events[i]!;
    if (!Object.hasOwn(ev, 'fact_ref') || !Object.hasOwn(ev, 'attribution_status')) return false;
  }
  return true;
}

export type CognitionMethod = 'cognition@6.1' | 'cognition@6' | 'cognition@4';
export type CognitionDeriver = 'learner/cognition@6.1' | 'learner/cognition@6' | 'learner/cognition@4';
export type PriorBundleMeta = {
  readonly version: string;
  readonly status: 'verified_file' | 'builtin_safe' | 'fallback_builtin_safe';
  readonly content_hash?: string;
  readonly fallback_reason?: string;
};
type Novelty = EvidenceEventV1['item_novelty'];
type EvidenceRef = Pick<EvidenceEventV1, 'ref' | 'rev'>;

type UnknownUncertainty = { readonly kind: 'unknown'; readonly reason: string; readonly needed: string };
type Interval = { readonly kind: 'interval'; readonly low: number; readonly high: number };
type StateDimension = {
  readonly concept_id: string;
  readonly representation: string | null;
  readonly context: string | null;
  readonly method: string | null;
  readonly item_novelty: Novelty;
  readonly evidence_refs: readonly EvidenceRef[];
} & (
  | { readonly state: 'unknown'; readonly uncertainty: UnknownUncertainty }
  | {
    readonly state: 'known';
    readonly uncertainty: Interval;
    readonly mastery_prob: number;
    readonly r_now: number;
    readonly stability_days: number;
    readonly difficulty: number;
    readonly effective_evidence: number;
    readonly interval_days: readonly number[];
    readonly last_at: string;
    readonly crossing_at?: string;
  }
);

export type CognitionResult = {
  readonly method_version: CognitionMethod;
  readonly state: 'known' | 'unknown';
  readonly state_vector: readonly StateDimension[];
  readonly uncertainty: UnknownUncertainty | Interval;
  readonly r_now?: number;
  readonly crossing_at?: string;
  readonly ranked_candidates: readonly { readonly ref: string; readonly info_gain: number; readonly est_min: number;
    readonly reason_code: string; readonly evidence_refs?: readonly EvidenceRef[] }[];
  readonly anomalies: readonly { readonly type: string; readonly refs: readonly string[];
    readonly evidence_refs?: readonly EvidenceRef[]; readonly error_stage?: EvidenceEventV1['error_stage'] }[];
  readonly artifacts?: readonly string[];
  readonly beliefs_v2?: readonly MasteryBeliefV2[];
  readonly prior_bundle?: PriorBundleMeta;
  readonly stu_mu?: number;
  readonly ranked_probes?: readonly RankedProbeV6[];
  readonly stopping_signal?: StoppingSignalV6;
};

export type ItemPacingEvidence = {
  readonly attempt_ref: { readonly id: string; readonly rev: number };
  readonly paper_key: string; readonly item_id: string; readonly position: number; readonly item_count: number;
  readonly estimated_duration_ms?: number;
} & ({ readonly skipped: true; readonly returned?: true } | { readonly skipped?: never; readonly returned?: never })
  & ({ readonly scale_key: string; readonly score: { readonly earned: number; readonly maximum: number } }
    | { readonly scale_key?: never; readonly score?: never });
type EvidenceEventV2Extras = Partial<Pick<EvidenceEventV2, 'fact_ref' | 'item_id' | 'criteria' | 'attribution_status' | 'item_model'>>;
type WireOutcome = EvidenceEventV1['outcome'] | 'partial';
type WireEventBase = Omit<EvidenceEventV1, 'outcome'> & { readonly outcome: WireOutcome } & EvidenceEventV2Extras;
export type WireEvent = (WireEventBase & { readonly exam_pacing_item?: never }) |
  (Omit<WireEventBase, 'help_level' | 'concept_ids' | 'outcome' | 'exam_pacing'> & {
    readonly help_level: 'unknown'; readonly concept_ids: readonly []; readonly claim_ids: readonly []; readonly outcome: 'unknown';
    readonly exam_pacing_item: ItemPacingEvidence; readonly exam_pacing?: never; readonly score_norm?: never;
  });
type WireOmission = CanonicalEvidenceSliceV1['omissions'] extends readonly (infer T)[] | undefined
  ? T & { readonly item_id?: string }
  : never;
type WireSliceV2Extras = Partial<Pick<CanonicalEvidenceSliceV2, 'schema_version' | 'authorization' | 'concept_graph'>>;
export type WireSlice = Omit<CanonicalEvidenceSliceV1, 'events' | 'omissions'> & WireSliceV2Extras & {
  readonly events: readonly WireEvent[];
  readonly omissions?: readonly WireOmission[];
};

export function isCanonicalEvidenceSlice(value: unknown): value is WireSlice {
  return isValidSliceBase(value, false);
}

export function isCanonicalEvidenceSliceV2(value: unknown): value is CanonicalEvidenceSliceV2 {
  return isValidSliceBase(value, true);
}

function isValidParameterBounds(bounds: unknown): boolean {
  if (!isPlainObject(bounds)) return false;
  for (const key in bounds) {
    if (!Object.hasOwn(bounds, key)) continue;
    const pair = bounds[key];
    if (!Array.isArray(pair) || pair.length !== 2 ||
        typeof pair[0] !== 'number' || typeof pair[1] !== 'number' ||
        !Number.isFinite(pair[0]) || !Number.isFinite(pair[1]) || pair[0] > pair[1]) return false;
  }
  return true;
}

function isValidCognitionV4Semantics(result: CognitionResult): boolean {
  if (!Array.isArray(result.beliefs_v2) || result.prior_bundle === undefined) return false;
  const stateByKc = new Map<string, MasteryBeliefV2['state']>();
  let observedCount = 0;
  for (let i = 0; i < result.beliefs_v2.length; i++) {
    const belief = result.beliefs_v2[i]!;
    if (stateByKc.has(belief.kc_id)) return false;
    stateByKc.set(belief.kc_id, belief.state);
    if (belief.parameter_fit && !isValidParameterBounds(belief.parameter_fit.parameter_bounds)) return false;
    if (belief.state === 'observed' || belief.state === 'prior_belief') {
      if (belief.interval.length !== 2) return false;
      const [low, high] = belief.interval;
      if (low > belief.probability + 1e-9 || belief.probability > high + 1e-9) return false;
    }
    if (belief.state === 'observed') observedCount += 1;
  }
  let knownRowCount = 0;
  for (let i = 0; i < result.state_vector.length; i++) {
    const row = result.state_vector[i]!;
    if (row.state === 'known') {
      if (stateByKc.get(row.concept_id) !== 'observed') return false;
      if (row.uncertainty.low > row.uncertainty.high) return false;
      knownRowCount += 1;
    }
  }
  if (result.state === 'known' && (observedCount === 0 || knownRowCount === 0)) return false;
  if (result.state === 'unknown' && knownRowCount > 0) return false;
  return true;
}

export function isCognitionResult(value: unknown): value is CognitionResult {
  if (!matches(wireSchema.$defs.output, value, new Map<string, boolean>())) return false;
  return isValidCognitionV4Semantics(value as CognitionResult);
}
