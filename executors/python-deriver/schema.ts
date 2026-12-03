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
const regexCache = new Map<string, RegExp>();
const UTC_TS_RE = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.(\d{1,3}))?Z$/;
const CLOCK_RE = /^(?:0|[1-9][0-9]*)$/;
const DAYS_IN_MONTH = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;
const MAX_REV = 9007199254740991;

const NOVELTY = new Set(['same', 'isomorphic', 'transfer']);
const ERROR_STAGE = new Set(['reading', 'modeling', 'strategy', 'execution', 'expression']);
const OUTCOME = new Set(['correct', 'incorrect', 'partial', 'unknown']);
const ITEM_HELP = new Set(['independent', 'hinted', 'hint_l1', 'hint_l2', 'solution_seen']);
const ATTR_STATUS = new Set(['criterion', 'single_kc_fallback', 'question_fallback', 'unknown']);
const INTERACTION = new Set(['conjunctive', 'compensatory']);
const KC_ROLE = new Set(['target', 'prerequisite']);
const KC_SOURCE = new Set(['authored', 'verified_edge', 'question_fallback']);
const ITEM_MODEL_SOURCE = new Set(['calibrated', 'population_prior']);
const KLI_PROFILES = new Set(['memory_discrimination', 'procedural_fluency', 'principle_intuition', 'open_construction']);
const STUDY_STAGE = new Set(['learned', 'current', 'not_started', 'excluded']);
const TARGET_LEVEL = new Set(['school', 'exam', 'selective', 'olympiad']);
const EDGE_KIND = new Set(['prereq_of', 'confuses_with', 'contrasts_with', 'subskill_of', 'encompasses']);
const AUTH_MODE = new Set(['pinned', 'following', 'asof']);

const SLICE_KEYS = new Set(['schema_version', 'clock_watermark', 'as_of_at', 'authorization', 'concept_graph', 'events', 'omissions', 'constraints', 'candidate_pool']);
const EVENT_KEYS = new Set(['ref', 'rev', 'occurred_at', 'concept_ids', 'item_novelty', 'help_level', 'outcome', 'score_norm', 'effective_duration_ms', 'confidence', 'error_stage', 'fact_ref', 'item_id', 'criteria', 'attribution_status', 'item_model', 'exam_pacing_item', 'exam_pacing', 'claim_ids', 'representation', 'context', 'method']);
const CRITERION_KEYS = new Set(['criterion_id', 'input_refs', 'earned', 'maximum', 'outcome', 'score_norm', 'interaction', 'kc_links', 'evaluator', 'error_stage']);
const KC_LINK_KEYS = new Set(['kc_id', 'weight', 'role', 'source']);
const ITEM_MODEL_KEYS = new Set(['discrimination', 'difficulty', 'guess', 'slip', 'source']);
const NODE_KEYS = new Set(['kc_id', 'kli_profile', 'study_stage', 'target_level']);
const EDGE_KEYS = new Set(['from_kc_id', 'to_kc_id', 'kind', 'weight', 'verified', 'ref']);
const AUTH_KEYS = new Set(['purpose', 'recipient_id', 'inputs']);
const AUTH_INPUT_KEYS = new Set(['ref', 'access_epoch', 'mode', 'sticky']);
const OMISSION_KEYS = new Set(['ref', 'item_id', 'reason']);
const CONSTRAINTS_KEYS = new Set(['budget_min', 'locks', 'deadlines']);
const CANDIDATE_KEYS = new Set(['ref', 'concept_ids', 'item_novelty', 'est_min', 'item_id', 'item_model', 'criteria', 'representation', 'context', 'method']);
const EXAM_PACING_KEYS = new Set(['paper_key', 'scale_key', 'score']);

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

function isUtcTimestamp(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const m = UTC_TS_RE.exec(value);
  if (!m) return false;
  const y = Number(m[1]);
  if (y === 0) return false;
  const mo = Number(m[2]);
  if (mo < 1 || mo > 12) return false;
  const d = Number(m[3]);
  const maxD = mo === 2 && (y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0)) ? 29 : DAYS_IN_MONTH[mo]!;
  if (d < 1 || d > maxD) return false;
  return Number(m[4]) <= 23 && Number(m[5]) <= 59 && Number(m[6]) <= 59;
}

const isText = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isProb = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;
const isNonNeg = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const isRev = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= MAX_REV;

function isRefs(v: unknown): v is readonly string[] {
  if (!Array.isArray(v)) return false;
  for (let i = 0; i < v.length; i++) {
    if (!isText(v[i])) return false;
  }
  return true;
}

function onlyAllowedKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  for (const key in obj) {
    if (Object.hasOwn(obj, key) && !allowed.has(key)) return false;
  }
  return true;
}

function isFactRef(v: unknown): boolean {
  if (!isPlainObject(v)) return false;
  let count = 0;
  for (const k in v) {
    if (!Object.hasOwn(v, k)) continue;
    if (k !== 'id' && k !== 'rev') return false;
    count++;
  }
  return count === 2 && isText(v.id) && isRev(v.rev);
}

function isItemModel(v: unknown): boolean {
  if (!isPlainObject(v) || !onlyAllowedKeys(v, ITEM_MODEL_KEYS)) return false;
  return isNum(v.discrimination) && v.discrimination >= 0.25 && v.discrimination <= 4 &&
    isNum(v.difficulty) && v.difficulty >= -6 && v.difficulty <= 6 &&
    isNum(v.guess) && v.guess >= 0 && v.guess <= 0.4 &&
    isNum(v.slip) && v.slip >= 0 && v.slip <= 0.4 &&
    typeof v.source === 'string' && ITEM_MODEL_SOURCE.has(v.source);
}

function isKcLink(v: unknown): boolean {
  if (!isPlainObject(v) || !onlyAllowedKeys(v, KC_LINK_KEYS)) return false;
  return isText(v.kc_id) && isProb(v.weight) &&
    typeof v.role === 'string' && KC_ROLE.has(v.role) &&
    typeof v.source === 'string' && KC_SOURCE.has(v.source);
}

function isCriterion(v: unknown): boolean {
  if (!isPlainObject(v) || !onlyAllowedKeys(v, CRITERION_KEYS)) return false;
  if (!Object.hasOwn(v, 'criterion_id') || !Object.hasOwn(v, 'input_refs') || !Object.hasOwn(v, 'earned') ||
      !Object.hasOwn(v, 'maximum') || !Object.hasOwn(v, 'outcome') || !Object.hasOwn(v, 'kc_links') ||
      !Object.hasOwn(v, 'evaluator')) return false;
  if (!isText(v.criterion_id) || typeof v.outcome !== 'string' || !OUTCOME.has(v.outcome)) return false;
  if (v.earned !== null && !isNum(v.earned)) return false;
  if (v.maximum !== null && !isNum(v.maximum)) return false;
  if (!Array.isArray(v.input_refs)) return false;
  for (let i = 0; i < v.input_refs.length; i++) {
    const ir = v.input_refs[i];
    if (!isPlainObject(ir) || !isText(ir.slot_id) || typeof ir.path !== 'string') return false;
    let c = 0;
    for (const k in ir) {
      if (!Object.hasOwn(ir, k)) continue;
      if (k !== 'slot_id' && k !== 'path') return false;
      c++;
    }
    if (c !== 2) return false;
  }
  if (!Array.isArray(v.kc_links)) return false;
  for (let i = 0; i < v.kc_links.length; i++) {
    if (!isKcLink(v.kc_links[i])) return false;
  }
  const ev = v.evaluator;
  if (!isPlainObject(ev) || !isText(ev.id) || !isText(ev.version)) return false;
  let ec = 0;
  for (const k in ev) {
    if (!Object.hasOwn(ev, k)) continue;
    if (k !== 'id' && k !== 'version') return false;
    ec++;
  }
  if (ec !== 2) return false;
  if (Object.hasOwn(v, 'score_norm') && !isProb(v.score_norm)) return false;
  if (Object.hasOwn(v, 'interaction') && (typeof v.interaction !== 'string' || !INTERACTION.has(v.interaction))) return false;
  if (Object.hasOwn(v, 'error_stage') && (typeof v.error_stage !== 'string' || !ERROR_STAGE.has(v.error_stage))) return false;
  return true;
}

function isEventFast(v: unknown, tsCache: Map<string, boolean>): boolean {
  if (!isPlainObject(v) || !onlyAllowedKeys(v, EVENT_KEYS)) return false;
  if (!isText(v.ref) || !isRev(v.rev) || typeof v.occurred_at !== 'string') return false;
  let okTs = tsCache.get(v.occurred_at);
  if (okTs === undefined) {
    okTs = isUtcTimestamp(v.occurred_at);
    tsCache.set(v.occurred_at, okTs);
  }
  if (!okTs) return false;
  if (!isRefs(v.concept_ids) || !isRefs(v.claim_ids)) return false;
  if (typeof v.item_novelty !== 'string' || !NOVELTY.has(v.item_novelty)) return false;
  if (typeof v.outcome !== 'string' || !OUTCOME.has(v.outcome)) return false;
  if (!isText(v.help_level)) return false;
  const hasEp = Object.hasOwn(v, 'exam_pacing');
  const hasEpi = Object.hasOwn(v, 'exam_pacing_item');
  if (ITEM_HELP.has(v.help_level)) {
    if (hasEpi) return false;
  } else if (v.help_level === 'unknown') {
    if (v.outcome !== 'unknown' || v.concept_ids.length !== 0 || hasEp === hasEpi) return false;
    if (hasEpi && (Object.hasOwn(v, 'score_norm') || v.claim_ids.length !== 0)) return false;
  } else {
    return false;
  }
  if (Object.hasOwn(v, 'score_norm') && !isProb(v.score_norm)) return false;
  if (Object.hasOwn(v, 'effective_duration_ms') && !isNonNeg(v.effective_duration_ms)) return false;
  if (Object.hasOwn(v, 'confidence') && !isProb(v.confidence)) return false;
  if (Object.hasOwn(v, 'error_stage') && (typeof v.error_stage !== 'string' || !ERROR_STAGE.has(v.error_stage))) return false;
  if (Object.hasOwn(v, 'fact_ref') && !isFactRef(v.fact_ref)) return false;
  if (Object.hasOwn(v, 'item_id') && !isText(v.item_id)) return false;
  if (Object.hasOwn(v, 'attribution_status') && (typeof v.attribution_status !== 'string' || !ATTR_STATUS.has(v.attribution_status))) return false;
  if (Object.hasOwn(v, 'item_model') && !isItemModel(v.item_model)) return false;
  if (Object.hasOwn(v, 'representation') && !isText(v.representation)) return false;
  if (Object.hasOwn(v, 'context') && !isText(v.context)) return false;
  if (Object.hasOwn(v, 'method') && !isText(v.method)) return false;
  if (Object.hasOwn(v, 'criteria')) {
    if (!Array.isArray(v.criteria)) return false;
    for (let i = 0; i < v.criteria.length; i++) {
      if (!isCriterion(v.criteria[i])) return false;
    }
  }
  if (hasEp) {
    const ep = v.exam_pacing;
    if (!isPlainObject(ep) || !onlyAllowedKeys(ep, EXAM_PACING_KEYS)) return false;
    if (Object.hasOwn(ep, 'paper_key') && !isText(ep.paper_key)) return false;
    if (Object.hasOwn(ep, 'scale_key') && !isText(ep.scale_key)) return false;
    if (Object.hasOwn(ep, 'score') && !matches(definitions.examScore!, ep.score)) return false;
  }
  if (hasEpi && !matches(definitions.itemPacing!, v.exam_pacing_item)) return false;
  return true;
}

function matches(schema: Schema, value: unknown): boolean {
  if (schema.$ref) {
    const target = definitions[schema.$ref.slice('#/$defs/'.length)];
    return target !== undefined && matches(target, value);
  }
  if (schema.const !== undefined) return value === schema.const;
  if (schema.not && matches(schema.not, value)) return false;
  if (schema.anyOf) {
    let ok = false;
    for (let i = 0; i < schema.anyOf.length; i++) {
      if (matches(schema.anyOf[i]!, value)) {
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
          if (!matches(property, value[key])) return false;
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
        if (!matches(itemSchema, value[i])) return false;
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

function isValidSliceBase(value: unknown, requireV2: boolean): boolean {
  if (!isPlainObject(value) || !onlyAllowedKeys(value, SLICE_KEYS)) return false;
  if (typeof value.clock_watermark !== 'string' || !CLOCK_RE.test(value.clock_watermark)) return false;
  if (!isUtcTimestamp(value.as_of_at)) return false;
  const hasSchemaVer = Object.hasOwn(value, 'schema_version');
  if (hasSchemaVer && value.schema_version !== 'v2') return false;
  const isV2 = value.schema_version === 'v2';
  if (requireV2 && !isV2) return false;
  if (isV2 && !Object.hasOwn(value, 'authorization')) return false;
  if (Object.hasOwn(value, 'authorization')) {
    const auth = value.authorization;
    if (!isPlainObject(auth) || !onlyAllowedKeys(auth, AUTH_KEYS)) return false;
    if (!isRefs(auth.purpose) || !isText(auth.recipient_id) || !Array.isArray(auth.inputs)) return false;
    for (let i = 0; i < auth.inputs.length; i++) {
      const inp = auth.inputs[i];
      if (!isPlainObject(inp) || !onlyAllowedKeys(inp, AUTH_INPUT_KEYS)) return false;
      if (!isFactRef(inp.ref) || typeof inp.access_epoch !== 'string' || !CLOCK_RE.test(inp.access_epoch) ||
          typeof inp.mode !== 'string' || !AUTH_MODE.has(inp.mode) || typeof inp.sticky !== 'boolean') return false;
    }
  }
  if (Object.hasOwn(value, 'concept_graph')) {
    const cg = value.concept_graph;
    if (!isPlainObject(cg) || !Array.isArray(cg.nodes) || !Array.isArray(cg.edges)) return false;
    let cgc = 0;
    for (const k in cg) {
      if (!Object.hasOwn(cg, k)) continue;
      if (k !== 'nodes' && k !== 'edges') return false;
      cgc++;
    }
    if (cgc !== 2) return false;
    for (let i = 0; i < cg.nodes.length; i++) {
      const nd = cg.nodes[i];
      if (!isPlainObject(nd) || !onlyAllowedKeys(nd, NODE_KEYS)) return false;
      if (!isText(nd.kc_id) || typeof nd.kli_profile !== 'string' || !KLI_PROFILES.has(nd.kli_profile)) return false;
      if (Object.hasOwn(nd, 'study_stage') && (typeof nd.study_stage !== 'string' || !STUDY_STAGE.has(nd.study_stage))) return false;
      if (Object.hasOwn(nd, 'target_level') && (typeof nd.target_level !== 'string' || !TARGET_LEVEL.has(nd.target_level))) return false;
    }
    for (let i = 0; i < cg.edges.length; i++) {
      const ed = cg.edges[i];
      if (!isPlainObject(ed) || !onlyAllowedKeys(ed, EDGE_KEYS)) return false;
      if (!isText(ed.from_kc_id) || !isText(ed.to_kc_id) || typeof ed.kind !== 'string' || !EDGE_KIND.has(ed.kind) ||
          !isProb(ed.weight) || typeof ed.verified !== 'boolean' || !isFactRef(ed.ref)) return false;
    }
  }
  if (Object.hasOwn(value, 'omissions')) {
    if (!Array.isArray(value.omissions)) return false;
    for (let i = 0; i < value.omissions.length; i++) {
      const om = value.omissions[i];
      if (!isPlainObject(om) || !onlyAllowedKeys(om, OMISSION_KEYS)) return false;
      if (!isFactRef(om.ref) || !isText(om.reason)) return false;
      if (Object.hasOwn(om, 'item_id') && !isText(om.item_id)) return false;
    }
  }
  const cons = value.constraints;
  if (!isPlainObject(cons) || !onlyAllowedKeys(cons, CONSTRAINTS_KEYS)) return false;
  if (!Object.hasOwn(cons, 'budget_min') || !Object.hasOwn(cons, 'locks') || !Object.hasOwn(cons, 'deadlines')) return false;
  if ((cons.budget_min !== null && !isNonNeg(cons.budget_min)) || !isRefs(cons.locks) || !Array.isArray(cons.deadlines)) return false;
  for (let i = 0; i < cons.deadlines.length; i++) {
    const dl = cons.deadlines[i];
    if (!isPlainObject(dl) || !isText(dl.ref) || !isUtcTimestamp(dl.at)) return false;
    let dc = 0;
    for (const k in dl) {
      if (!Object.hasOwn(dl, k)) continue;
      if (k !== 'ref' && k !== 'at') return false;
      dc++;
    }
    if (dc !== 2) return false;
  }
  if (!Array.isArray(value.candidate_pool)) return false;
  for (let i = 0; i < value.candidate_pool.length; i++) {
    const cand = value.candidate_pool[i];
    if (!isPlainObject(cand) || !onlyAllowedKeys(cand, CANDIDATE_KEYS)) return false;
    if (!isText(cand.ref) || !isRefs(cand.concept_ids) || typeof cand.item_novelty !== 'string' ||
        !NOVELTY.has(cand.item_novelty) || !isNum(cand.est_min) || cand.est_min <= 0) return false;
    if (Object.hasOwn(cand, 'item_id') && !isText(cand.item_id)) return false;
    if (Object.hasOwn(cand, 'item_model') && !isItemModel(cand.item_model)) return false;
    if (Object.hasOwn(cand, 'criteria')) {
      if (!Array.isArray(cand.criteria)) return false;
      for (let j = 0; j < cand.criteria.length; j++) {
        if (!isKcLink(cand.criteria[j])) return false;
      }
    }
    if (Object.hasOwn(cand, 'representation') && !isText(cand.representation)) return false;
    if (Object.hasOwn(cand, 'context') && !isText(cand.context)) return false;
    if (Object.hasOwn(cand, 'method') && !isText(cand.method)) return false;
  }
  if (!Array.isArray(value.events)) return false;
  const tsCache = new Map<string, boolean>();
  for (let i = 0; i < value.events.length; i++) {
    const ev = value.events[i];
    if (!isEventFast(ev, tsCache)) return false;
    if (isV2) {
      const rec = ev as Record<string, unknown>;
      if (!Object.hasOwn(rec, 'fact_ref') || !Object.hasOwn(rec, 'attribution_status')) return false;
    }
  }
  return true;
}

export type CognitionMethod = 'cognition@6' | 'cognition@5' | 'cognition@4' | 'cognition@3' | 'cognition@2' | 'cognition@1' | 'dimensioned-retention@1';
export type CognitionDeriver = 'learner/cognition@6' | 'learner/cognition@5' | 'learner/cognition@4' | 'learner/cognition@3' | 'learner/cognition@2' | 'learner/cognition@1' | 'learner/retention-forecast@1';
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

export type InformationGainMethodVersion = 'plan/information-gain@1' | 'plan/information-gain@2';

export type InformationGainResult = {
  readonly method_version: InformationGainMethodVersion;
  readonly ranked_candidates: readonly {
    readonly ref: string;
    readonly est_min: number;
    readonly info_gain: number;
    readonly reason_code: 'probe-unknown' | 'reduce-uncertainty';
    readonly uncertainty: UnknownUncertainty | Interval;
    readonly joint_eig?: number;
    readonly fisher_gain?: number;
    readonly identifiability?: number;
    readonly marginal_rank?: number;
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
  return isValidSliceBase(value, false);
}
export function isCanonicalEvidenceSliceV2(value: unknown): value is CanonicalEvidenceSliceV2 {
  return isValidSliceBase(value, true);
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
  if (!matches(wireSchema.$defs.output, value)) return false;
  const result = value as CognitionResult;
  return result.method_version === 'cognition@4' || result.method_version === 'cognition@5' || result.method_version === 'cognition@6' ? isValidCognitionV4Semantics(result) : true;
}
