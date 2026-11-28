import type {
  CanonicalEvidenceSliceV1, CanonicalEvidenceSliceV2, EvidenceEventV1, EvidenceEventV2, MasteryBeliefV2,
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
  readonly const?: boolean;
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

export function getMethodVersion(deriver: string): string | undefined {
  return Object.hasOwn(derivers, deriver) ? derivers[deriver] : undefined;
}

function isUtcTimestamp(value: string): boolean {
  const parts = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,3}))?Z$/.exec(value);
  if (!parts || parts[0] !== value || value.startsWith('0000')) return false;
  const normalized = `${parts[1]}.${(parts[2] ?? '').padEnd(3, '0')}Z`;
  const parsed = new Date(normalized);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString() === normalized;
}

function matches(schema: Schema, value: unknown): boolean {
  if (schema.$ref) {
    const target = definitions[schema.$ref.slice('#/$defs/'.length)];
    return target !== undefined && matches(target, value);
  }
  if (schema.const !== undefined) return value === schema.const;
  if (schema.not && matches(schema.not, value)) return false;
  if (schema.anyOf) {
    if (!schema.anyOf.some(branch => matches(branch, value))) return false;
    if (!schema.type) return true;
  }
  if (schema.enum) return typeof value === 'string' && schema.enum.includes(value);
  switch (schema.type) {
    case 'object': {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
      const proto: unknown = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) return false;
      const record = value as Record<string, unknown>;
      const properties = schema.properties ?? {};
      return (schema.required ?? []).every(key => Object.hasOwn(record, key)) &&
        Object.entries(record).every(([key, field]) => {
          const property = Object.hasOwn(properties, key) ? properties[key] : undefined;
          return property ? matches(property, field) : schema.additionalProperties !== false;
        }) && (schema !== definitions.examScore || Number(record.earned) <= Number(record.maximum)) &&
        (schema !== definitions.itemPacing || Number(record.position) <= Number(record.item_count));
    }
    case 'array':
      return Array.isArray(value) && (schema.maxItems === undefined || value.length <= schema.maxItems) && [...value].every(item => schema.items !== undefined && matches(schema.items, item));
    case 'null':
      return value === null;
    case 'boolean':
      return typeof value === 'boolean';
    case 'string':
      return typeof value === 'string' &&
        (schema.minLength === undefined || value.length >= schema.minLength) &&
        (schema.pattern === undefined || new RegExp(schema.pattern, 'u').test(value)) &&
        (schema.format !== 'date-time' || isUtcTimestamp(value));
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

export type CognitionMethod = 'cognition@4' | 'cognition@3' | 'cognition@2' | 'cognition@1' | 'dimensioned-retention@1';
export type CognitionDeriver = 'learner/cognition@4' | 'learner/cognition@3' | 'learner/cognition@2' | 'learner/cognition@1' | 'learner/retention-forecast@1';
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
};

export type InformationGainResult = {
  readonly method_version: 'plan/information-gain@1';
  readonly ranked_candidates: readonly {
    readonly ref: string;
    readonly est_min: number;
    readonly info_gain: number;
    readonly reason_code: 'probe-unknown' | 'reduce-uncertainty';
    readonly uncertainty: UnknownUncertainty | Interval;
  }[];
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
  if (!matches(wireSchema.$defs.input, value)) return false;
  return (value as { schema_version?: unknown }).schema_version === 'v2' ? isCanonicalEvidenceSliceV2(value) : true;
}
export function isCanonicalEvidenceSliceV2(value: unknown): value is CanonicalEvidenceSliceV2 {
  if (!matches(wireSchema.$defs.input, value) || typeof value !== 'object' || value === null) return false;
  const slice = value as {
    schema_version?: unknown;
    authorization?: unknown;
    events?: readonly { fact_ref?: unknown; attribution_status?: unknown }[];
  };
  return slice.schema_version === 'v2' &&
    slice.authorization !== undefined &&
    Array.isArray(slice.events) &&
    slice.events.every(event => event.fact_ref !== undefined && event.attribution_status !== undefined);
}

// The result may only reference the exact pool in the frozen request.
export function isInformationGainResult(value: unknown, input: WireSlice): value is InformationGainResult {
  if (!matches(wireSchema.$defs.informationGainResult, value)) return false;
  const unavailable = new Set([
    ...input.constraints.locks,
    ...(input.omissions ?? []).map(({ ref }) => ref.id),
    ...input.events.filter(event => Date.parse(event.occurred_at) <= Date.parse(input.as_of_at)).map(event => event.ref),
  ]);
  const pool = new Map(input.candidate_pool.map(candidate => [candidate.ref, candidate]));
  if (pool.size !== input.candidate_pool.length) return false;
  const eligible = new Map([...pool].filter(([ref, candidate]) => !unavailable.has(ref) && candidate.concept_ids.length > 0));
  for (const { ref, est_min, uncertainty } of (value as InformationGainResult).ranked_candidates) {
    const candidate = eligible.get(ref);
    if (!candidate || candidate.est_min !== est_min ||
        (uncertainty.kind === 'interval' && uncertainty.low > uncertainty.high)) return false;
    eligible.delete(ref);
  }
  return eligible.size === 0;
}

function isValidParameterBounds(bounds: unknown): boolean {
  if (bounds === null || typeof bounds !== 'object' || Array.isArray(bounds)) return false;
  return Object.values(bounds as Record<string, unknown>).every(pair =>
    Array.isArray(pair) && pair.length === 2 &&
    typeof pair[0] === 'number' && typeof pair[1] === 'number' &&
    Number.isFinite(pair[0]) && Number.isFinite(pair[1]) && pair[0] <= pair[1]);
}

function isValidCognitionV4Semantics(result: CognitionResult): boolean {
  if (!Array.isArray(result.beliefs_v2) || result.prior_bundle === undefined) return false;
  const stateByKc = new Map<string, MasteryBeliefV2['state']>();
  let observedCount = 0;
  for (const belief of result.beliefs_v2) {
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
  for (const row of result.state_vector) {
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
  if (!matches(wireSchema.$defs.output, value)) return false;
  const result = value as CognitionResult;
  return result.method_version === 'cognition@4' ? isValidCognitionV4Semantics(result) : true;
}
