import { isRecord } from '@mangekyo/kernel';
import { normalizeScientificNotation } from '../python-ast-check.ts';

const jsonToken = /^[A-Za-z0-9_][A-Za-z0-9_.:-]*$/;
const jsonPointer = /^(?:\/(?:[^~/]|~0|~1)*)*$/;
const answerKinds = ['numeric', 'text', 'attachment', 'trace', 'structured'] as const;
const decimalExpectedPattern = /^[+-]?(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/;
const fractionExpectedPattern = /^([+-]?\d+)\s*\/\s*(\d+)$/;

const tokenText = (v: unknown): string | null => typeof v === 'string' && jsonToken.test(v) ? v : null;
const finiteNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const exactKeys = (record: Record<string, unknown>, allowed: readonly string[]) => Object.keys(record).every(k => allowed.includes(k));
const nonEmpty = (v: unknown, max: number): v is string => typeof v === 'string' && v.trim() !== '' && v.length <= max;
const uniqueStrings = (v: unknown, limit: number, textLimit: number): string[] | null => {
  if (!Array.isArray(v) || v.length > limit) return null;
  const entries = v.filter((e): e is string => nonEmpty(e, textLimit));
  return entries.length === v.length && new Set(entries).size === entries.length ? entries : null;
};

/** Validate and normalize answer slots exactly as the frozen response_schema contract declares them. */
export function sanitizeResponseSchema(input: unknown, allowedSlotIds?: ReadonlySet<string>): Record<string, unknown>[] | null {
  if (!Array.isArray(input) || !input.length || input.length > 32) return null;
  const slots: Record<string, unknown>[] = [], seen = new Set<string>();
  for (const entry of input) {
    if (!isRecord(entry)) return null;
    const slotId = tokenText(entry.slotId), schemaVersion = tokenText(entry.schemaVersion);
    if (!slotId || !schemaVersion || seen.has(slotId) || (allowedSlotIds && !allowedSlotIds.has(slotId)) || !Array.isArray(entry.fields) || !entry.fields.length) return null;
    seen.add(slotId);
    const paths = new Set<string>(), fields: Record<string, unknown>[] = [];
    for (const field of entry.fields) {
      if (!isRecord(field) || typeof field.path !== 'string' || !jsonPointer.test(field.path) || paths.has(field.path)
          || typeof field.kind !== 'string' || !answerKinds.includes(field.kind as (typeof answerKinds)[number])) return null;
      paths.add(field.path);
      fields.push({ path: field.path, kind: field.kind });
    }
    slots.push({ slotId, schemaVersion, fields });
  }
  return slots;
}

function evaluatorRef(value: unknown): { id: string; version: string } | null {
  if (typeof value === 'string') {
    const at = value.lastIndexOf('@');
    const id = at > 0 ? value.slice(0, at) : '', version = at > 0 ? value.slice(at + 1) : '';
    return tokenText(id) && tokenText(version) ? { id, version } : null;
  }
  if (!isRecord(value)) return null;
  const id = tokenText(value.id), version = tokenText(value.version);
  return id && version ? { id, version } : null;
}

function normalizeEvaluatorUnit(value: unknown): { ok: true; unit: string | null | undefined } | { ok: false } {
  if (value === undefined || value === null) return { ok: true, unit: value };
  if (typeof value !== 'string') return { ok: false };
  const unit = value.trim().replace(/\s+/gu, ' ');
  return unit.length > 120 ? { ok: false } : { ok: true, unit: unit || null };
}

function isValidNumericExpected(value: unknown): boolean {
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'string') return false;
  const trimmed = normalizeScientificNotation(value);
  const frac = fractionExpectedPattern.exec(trimmed);
  if (frac) {
    const num = frac[1]!.replace(/^[+-]/, '').replace(/^0+/, ''), den = frac[2]!.replace(/^0+/, '');
    return num.length <= 512 && den.length > 0 && den.length <= 512;
  }
  const dec = decimalExpectedPattern.exec(trimmed);
  if (!dec) return false;
  const [, intPart = '', fracPart = '', exp = ''] = dec;
  const shift = Number(exp || 0) - fracPart.length;
  return Boolean(intPart || fracPart) && Number.isSafeInteger(shift) && Math.abs(shift) <= 512 && (intPart + fracPart).replace(/^0+/, '').length <= 512;
}

function topologyParameters(parameters: Record<string, unknown>, inputCount: number): boolean {
  if (inputCount !== 1 || !exactKeys(parameters, ['expected', 'tolerance']) || !isRecord(parameters.expected)) return false;
  const expected = parameters.expected, tolerance = parameters.tolerance;
  if (expected.kind === 'diagram') {
    if (!exactKeys(expected, ['kind', 'segments']) || !Array.isArray(expected.segments) || expected.segments.length > 128
        || (tolerance !== undefined && (!finiteNumber(tolerance) || tolerance < 0))) return false;
    const pt = (v: unknown): v is readonly [number, number] => Array.isArray(v) && v.length === 2 && finiteNumber(v[0]) && finiteNumber(v[1]);
    return expected.segments.every(l => isRecord(l) && exactKeys(l, ['from', 'to', 'style']) && (l.style === 'solid' || l.style === 'dashed')
      && pt(l.from) && pt(l.to) && (l.from[0] !== l.to[0] || l.from[1] !== l.to[1]));
  }
  if (expected.kind !== 'circuit' || tolerance !== undefined || !exactKeys(expected, ['kind', 'components', 'wires'])
      || !Array.isArray(expected.components) || expected.components.length > 48 || !Array.isArray(expected.wires) || expected.wires.length > 256) return false;
  const components = new Map<string, ReadonlySet<string>>();
  for (const c of expected.components) {
    if (!isRecord(c) || !exactKeys(c, ['id', 'type', 'pins']) || !nonEmpty(c.id, 120) || !nonEmpty(c.type, 120) || components.has(c.id)) return false;
    const pins = uniqueStrings(c.pins, 16, 120);
    if (!pins?.length) return false;
    components.set(c.id, new Set(pins));
  }
  const pin = (v: unknown) => Array.isArray(v) && v.length === 2 && nonEmpty(v[0], 120) && nonEmpty(v[1], 120) && components.get(v[0])?.has(v[1]) === true;
  return expected.wires.every(w => isRecord(w) && exactKeys(w, ['from', 'to']) && pin(w.from) && pin(w.to));
}

function isValidComparableAnswer(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (value.kind === 'numeric') {
    if (!exactKeys(value, ['kind', 'value', 'unit']) || !finiteNumber(value.value)) return false;
    const unit = normalizeEvaluatorUnit(value.unit);
    return unit.ok && unit.unit !== undefined;
  }
  if (value.kind === 'text') return exactKeys(value, ['kind', 'value']) && typeof value.value === 'string' && value.value.trim().length > 0;
  if (value.kind === 'structured' && exactKeys(value, ['kind', 'value']) && isRecord(value.value)) {
    const s = value.value;
    if (!exactKeys(s, ['kind', 'ids']) || (s.kind !== 'selection' && s.kind !== 'breaks') || !Array.isArray(s.ids)) return false;
    return s.ids.every(id => typeof id === 'string' && id.length > 0) && new Set(s.ids).size === s.ids.length;
  }
  return false;
}

const parameterValidators: Readonly<Record<string, (p: Record<string, unknown>, n: number) => boolean>> = {
  'topology-equivalence@1': topologyParameters,
  'selection-constraint@1'(p, n) {
    if (!Array.isArray(p.domains) || p.domains.length !== n || !n || !isRecord(p.test)) return false;
    const domainValues: Set<string>[] = [];
    for (const domain of p.domains) {
      if (!Array.isArray(domain) || !domain.length) return false;
      const ids = new Set<string>(), values = new Set<string>();
      for (const opt of domain) {
        if (!isRecord(opt) || typeof opt.id !== 'string' || typeof opt.value !== 'string' || !opt.id.trim() || !opt.value.trim() || ids.has(opt.id) || values.has(opt.value)) return false;
        ids.add(opt.id);
        values.add(opt.value);
      }
      domainValues.push(values);
    }
    if (p.test.kind === 'count') return p.domains.length === 1 && Number.isSafeInteger(p.test.equals) && (p.test.equals as number) >= 0 && (p.test.equals as number) <= (p.domains[0] as unknown[]).length;
    if (p.test.kind === 'intersection') {
      const items = uniqueStrings(p.test.equals, 128, 1024);
      return p.domains.length >= 2 && Boolean(items?.every(item => domainValues.every(vs => vs.has(item))));
    }
    return false;
  },
  'multi-scheme-best@1'(p, n) {
    if (!exactKeys(p, ['schemes']) || !Array.isArray(p.schemes) || !p.schemes.length || p.schemes.length > 16) return false;
    const schemeIds = new Set<string>();
    for (const s of p.schemes) {
      if (!isRecord(s) || !exactKeys(s, ['schemeId', 'weight', 'match', 'answers'])) return false;
      if (s.schemeId !== undefined) {
        if (typeof s.schemeId !== 'string' || !s.schemeId.trim() || schemeIds.has(s.schemeId)) return false;
        schemeIds.add(s.schemeId);
      }
      if ((s.weight !== undefined && (!finiteNumber(s.weight) || s.weight <= 0 || s.weight > 1))
          || (s.match !== undefined && s.match !== 'all' && s.match !== 'proportional')
          || !Array.isArray(s.answers) || s.answers.length !== n || !s.answers.every(isValidComparableAnswer)) return false;
    }
    return true;
  },
  'range-constraint@1'(p, n) {
    if (n !== 1 || !exactKeys(p, ['min', 'max', 'inclusiveMin', 'inclusiveMax', 'target', 'tolerance', 'unit', 'partialMargin'])) return false;
    const hasInterval = p.min !== undefined || p.max !== undefined, hasTarget = p.target !== undefined || p.tolerance !== undefined;
    if (hasInterval === hasTarget) return false;
    if (hasInterval ? (!finiteNumber(p.min) || !finiteNumber(p.max) || p.min > p.max)
      : (!finiteNumber(p.target) || !finiteNumber(p.tolerance) || p.tolerance < 0 || p.inclusiveMin !== undefined || p.inclusiveMax !== undefined)) return false;
    return (p.inclusiveMin === undefined || typeof p.inclusiveMin === 'boolean') && (p.inclusiveMax === undefined || typeof p.inclusiveMax === 'boolean')
      && normalizeEvaluatorUnit(p.unit).ok && (p.partialMargin === undefined || (finiteNumber(p.partialMargin) && p.partialMargin >= 0));
  },
  'numeric-equivalence@1'(p, n) {
    if (n !== 1 || !exactKeys(p, ['expected', 'tolerance', 'unit', 'acceptedUnits', 'significantFigures', 'decimalPlaces'])
        || !isValidNumericExpected(p.expected) || !finiteNumber(p.tolerance) || p.tolerance < 0) return false;
    for (const [k, min] of [['significantFigures', 1], ['decimalPlaces', 0]] as const) {
      if (p[k] !== undefined && (typeof p[k] !== 'number' || !Number.isSafeInteger(p[k]) || p[k] < min || p[k] > 512)) return false;
    }
    const unitCheck = normalizeEvaluatorUnit(p.unit);
    if (!unitCheck.ok) return false;
    if (p.acceptedUnits !== undefined) {
      if (!Array.isArray(p.acceptedUnits)) return false;
      const seen = new Set<string>();
      for (const entry of p.acceptedUnits) {
        const c = normalizeEvaluatorUnit(entry);
        if (!c.ok || !c.unit || seen.has(c.unit)) return false;
        seen.add(c.unit);
      }
      if (unitCheck.unit && seen.size > 0 && !seen.has(unitCheck.unit)) return false;
    }
    return true;
  },
};

const extendedEvaluators = new Set(['multi-scheme-best@1', 'range-constraint@1', 'numeric-equivalence@1']);

/** Validate frozen assessment criteria against the interactive evaluator protocols and declared slots. */
export function sanitizeAssessmentContract(input: unknown, slots: readonly Record<string, unknown>[]): Record<string, unknown>[] | null {
  if (!Array.isArray(input) || !input.length || input.length > 32) return null;
  const criteria: Record<string, unknown>[] = [], seen = new Set<string>();
  for (const entry of input) {
    if (!isRecord(entry)) return null;
    const criterionId = tokenText(Object.hasOwn(entry, 'criterionId') ? entry.criterionId : entry.id);
    if (!criterionId || seen.has(criterionId) || !Array.isArray(entry.inputs) || !entry.inputs.length) return null;
    seen.add(criterionId);
    const addresses = new Set<string>(), boundKinds: string[] = [];
    for (const address of entry.inputs) {
      if (!isRecord(address)) return null;
      const slotId = tokenText(address.slotId), p = typeof address.path === 'string' && jsonPointer.test(address.path) ? address.path : null;
      const key = slotId && p !== null ? JSON.stringify([slotId, p]) : null;
      if (!key || addresses.has(key)) return null;
      addresses.add(key);
      const fields = slots.find(s => s.slotId === slotId)?.fields;
      const field = Array.isArray(fields) ? fields.find(f => isRecord(f) && f.path === p) : undefined;
      if (!isRecord(field) || typeof field.kind !== 'string') return null;
      boundKinds.push(field.kind);
    }
    const evaluator = evaluatorRef(entry.evaluator);
    const key = evaluator ? `${evaluator.id}@${evaluator.version}` : '';
    const validator = parameterValidators[key];
    if (!evaluator || !validator || Object.hasOwn(entry, 'source') || !finiteNumber(entry.maximum) || entry.maximum <= 0
        || (entry.missingEvidence !== 'insufficient-evidence' && entry.missingEvidence !== 'allow-qualitative')) return null;
    if ((key === 'selection-constraint@1' || key === 'topology-equivalence@1') && !boundKinds.every(k => k === 'structured')) return null;
    if (extendedEvaluators.has(key) && !boundKinds.every(k => k === 'numeric' || k === 'text' || k === 'structured')) return null;
    if (!isRecord(entry.parameters) || !validator(entry.parameters, entry.inputs.length)) return null;
    criteria.push({ criterionId, inputs: entry.inputs, evaluator, parameters: entry.parameters, maximum: entry.maximum, missingEvidence: entry.missingEvidence });
  }
  return criteria;
}
