import { isRecord } from '@mangekyo/kernel';

const jsonToken = /^[A-Za-z0-9_][A-Za-z0-9_.:-]*$/;
const jsonPointer = /^(?:\/(?:[^~/]|~0|~1)*)*$/;
const answerKinds = ['numeric', 'text', 'attachment', 'trace', 'structured'] as const;

const tokenText = (value: unknown): string | null =>
  typeof value === 'string' && jsonToken.test(value) ? value : null;
const finiteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);
const uniqueStrings = (value: unknown, limit: number, textLimit: number): string[] | null => {
  if (!Array.isArray(value) || value.length > limit) return null;
  const entries = value.filter((entry): entry is string => typeof entry === 'string' && entry.trim() !== '' && entry.length <= textLimit);
  return entries.length === value.length && new Set(entries).size === entries.length ? entries : null;
};

/** Validate and normalize answer slots exactly as the frozen response_schema contract declares them. */
export function sanitizeResponseSchema(
  input: unknown,
  allowedSlotIds?: ReadonlySet<string>,
): Record<string, unknown>[] | null {
  if (!Array.isArray(input) || !input.length || input.length > 32) return null;
  const slots: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  for (const entry of input) {
    if (!isRecord(entry)) return null;
    const slotId = tokenText(entry.slotId);
    const schemaVersion = tokenText(entry.schemaVersion);
    if (!slotId || !schemaVersion || seen.has(slotId) || (allowedSlotIds && !allowedSlotIds.has(slotId)) ||
        !Array.isArray(entry.fields) || !entry.fields.length) return null;
    seen.add(slotId);
    const paths = new Set<string>();
    const fields: Record<string, unknown>[] = [];
    for (const field of entry.fields) {
      if (!isRecord(field) || typeof field.path !== 'string' || !jsonPointer.test(field.path) || paths.has(field.path)) return null;
      if (typeof field.kind !== 'string' || !answerKinds.includes(field.kind as (typeof answerKinds)[number])) return null;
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
    const id = at > 0 ? value.slice(0, at) : '';
    const version = at > 0 ? value.slice(at + 1) : '';
    return tokenText(id) && tokenText(version) ? { id, version } : null;
  }
  if (!isRecord(value)) return null;
  const id = tokenText(value.id);
  const version = tokenText(value.version);
  return id && version ? { id, version } : null;
}

const decimalExpectedPattern = /^[+-]?(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/;
const fractionExpectedPattern = /^([+-]?\d+)\s*\/\s*(\d+)$/;
const scientificMultiplier = /\s*(?:×|\*|·|\\times)\s*10\s*\^\s*(?:\{\s*([+-]?\d+)\s*\}|([+-]?\d+))$/u;
const barePower = /^([+-]?)10\s*\^\s*(?:\{\s*([+-]?\d+)\s*\}|([+-]?\d+))$/u;

function exactKeys(record: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(record).every((key) => allowed.includes(key));
}

function normalizeEvaluatorUnit(value: unknown): { ok: true; unit: string | null | undefined } | { ok: false } {
  if (value === undefined) return { ok: true, unit: undefined };
  if (value === null) return { ok: true, unit: null };
  if (typeof value !== 'string') return { ok: false };
  const unit = value.trim().replace(/\s+/gu, ' ');
  if (unit.length > 120) return { ok: false };
  return { ok: true, unit: unit || null };
}

function isValidNumericExpected(value: unknown): boolean {
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'string') return false;
  const trimmed = value.trim().replace(scientificMultiplier, (_, braced: string | undefined, bare: string | undefined) => `e${braced ?? bare}`)
    .replace(barePower, (_, sign: string, braced: string | undefined, bare: string | undefined) => `${sign}1e${braced ?? bare}`);
  const fraction = fractionExpectedPattern.exec(trimmed);
  if (fraction) {
    const numerator = fraction[1]!.replace(/^[+-]/, '').replace(/^0+/, '');
    const denominatorText = fraction[2]!.replace(/^0+/, '');
    return numerator.length <= 512 && denominatorText.length > 0 && denominatorText.length <= 512;
  }
  const decimal = decimalExpectedPattern.exec(trimmed);
  if (!decimal) return false;
  const [, integer = '', frac = '', exponent = ''] = decimal;
  if (!integer && !frac) return false;
  const digits = (integer + frac).replace(/^0+/, '');
  const shift = Number(exponent || 0) - frac.length;
  return Number.isSafeInteger(shift) && Math.abs(shift) <= 512 && digits.length <= 512;
}

function topologyParameters(parameters: Record<string, unknown>, inputCount: number): boolean {
  if (inputCount !== 1 || !exactKeys(parameters, ['expected', 'tolerance']) || !isRecord(parameters.expected)) return false;
  const expected = parameters.expected, tolerance = parameters.tolerance;
  if (expected.kind === 'diagram') {
    if (!exactKeys(expected, ['kind', 'segments']) || !Array.isArray(expected.segments) || expected.segments.length > 128 ||
        (tolerance !== undefined && (!finiteNumber(tolerance) || tolerance < 0))) return false;
    const point = (value: unknown): value is readonly [number, number] =>
      Array.isArray(value) && value.length === 2 && finiteNumber(value[0]) && finiteNumber(value[1]);
    return expected.segments.every(line => isRecord(line) && exactKeys(line, ['from', 'to', 'style']) &&
      (line.style === 'solid' || line.style === 'dashed') && point(line.from) && point(line.to) &&
      (line.from[0] !== line.to[0] || line.from[1] !== line.to[1]));
  }
  if (expected.kind !== 'circuit' || tolerance !== undefined || !exactKeys(expected, ['kind', 'components', 'wires']) ||
      !Array.isArray(expected.components) || expected.components.length > 48 ||
      !Array.isArray(expected.wires) || expected.wires.length > 256) return false;
  const components = new Map<string, ReadonlySet<string>>();
  const name = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '' && value.length <= 120;
  for (const component of expected.components) {
    if (!isRecord(component) || !exactKeys(component, ['id', 'type', 'pins']) || !name(component.id) ||
        !name(component.type) || components.has(component.id)) return false;
    const pins = uniqueStrings(component.pins, 16, 120);
    if (!pins?.length) return false;
    components.set(component.id, new Set(pins));
  }
  const pin = (value: unknown) => Array.isArray(value) && value.length === 2 && name(value[0]) && name(value[1]) &&
    components.get(value[0])?.has(value[1]) === true;
  return expected.wires.every(wire => isRecord(wire) && exactKeys(wire, ['from', 'to']) && pin(wire.from) && pin(wire.to));
}

function isValidComparableAnswer(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (value.kind === 'numeric') {
    if (!exactKeys(value, ['kind', 'value', 'unit']) || !finiteNumber(value.value)) return false;
    const unit = normalizeEvaluatorUnit(value.unit);
    return unit.ok && unit.unit !== undefined;
  }
  if (value.kind === 'text') {
    return exactKeys(value, ['kind', 'value']) && typeof value.value === 'string' && value.value.trim().length > 0;
  }
  if (value.kind === 'structured') {
    if (!exactKeys(value, ['kind', 'value']) || !isRecord(value.value)) return false;
    const structured = value.value;
    if (!exactKeys(structured, ['kind', 'ids']) || (structured.kind !== 'selection' && structured.kind !== 'breaks')) return false;
    if (!Array.isArray(structured.ids)) return false;
    const seen = new Set<string>();
    for (const id of structured.ids) {
      if (typeof id !== 'string' || !id || seen.has(id)) return false;
      seen.add(id);
    }
    return true;
  }
  return false;
}

function parseEvaluatorParameters(evaluator: { id: string; version: string }, parameters: unknown, inputCount: number): boolean {
  if (!isRecord(parameters)) return false;
  if (evaluator.id === 'topology-equivalence' && evaluator.version === '1') return topologyParameters(parameters, inputCount);
  if (evaluator.id === 'selection-constraint' && evaluator.version === '1') {
    if (!Array.isArray(parameters.domains) || !parameters.domains.length) return false;
    if (parameters.domains.length !== inputCount) return false;
    for (const domain of parameters.domains) {
      if (!Array.isArray(domain) || !domain.length) return false;
      const ids = new Set<string>();
      const values = new Set<string>();
      for (const option of domain) {
        if (!isRecord(option) || typeof option.id !== 'string' || typeof option.value !== 'string' ||
            !option.id.trim() || !option.value.trim() || ids.has(option.id) || values.has(option.value)) return false;
        ids.add(option.id);
        values.add(option.value);
      }
    }
    if (!isRecord(parameters.test)) return false;
    if (parameters.test.kind === 'count') {
      return parameters.domains.length === 1 && Number.isSafeInteger(parameters.test.equals) &&
        (parameters.test.equals as number) >= 0 && (parameters.test.equals as number) <= (parameters.domains[0] as unknown[]).length;
    }
    if (parameters.test.kind === 'intersection') {
      const items = uniqueStrings(parameters.test.equals, 128, 1024);
      if (parameters.domains.length < 2 || !items) return false;
      const domainValues = (parameters.domains as unknown[][]).map(domain =>
        new Set((domain as Record<string, unknown>[]).map(option => option.value as string)));
      return items.every(item => domainValues.every(values => values.has(item)));
    }
    return false;
  }
  if (evaluator.id === 'multi-scheme-best' && evaluator.version === '1') {
    if (!exactKeys(parameters, ['schemes'])) return false;
    if (!Array.isArray(parameters.schemes) || !parameters.schemes.length || parameters.schemes.length > 16) return false;
    const schemeIds = new Set<string>();
    for (const scheme of parameters.schemes) {
      if (!isRecord(scheme) || !exactKeys(scheme, ['schemeId', 'weight', 'match', 'answers'])) return false;
      if (scheme.schemeId !== undefined) {
        if (typeof scheme.schemeId !== 'string' || !scheme.schemeId.trim() || schemeIds.has(scheme.schemeId)) return false;
        schemeIds.add(scheme.schemeId);
      }
      if (scheme.weight !== undefined && (!finiteNumber(scheme.weight) || scheme.weight <= 0 || scheme.weight > 1)) return false;
      if (scheme.match !== undefined && scheme.match !== 'all' && scheme.match !== 'proportional') return false;
      if (!Array.isArray(scheme.answers) || scheme.answers.length !== inputCount || !scheme.answers.every(isValidComparableAnswer)) {
        return false;
      }
    }
    return true;
  }
  if (evaluator.id === 'range-constraint' && evaluator.version === '1') {
    if (inputCount !== 1 || !exactKeys(parameters, ['min', 'max', 'inclusiveMin', 'inclusiveMax', 'target', 'tolerance', 'unit', 'partialMargin'])) return false;
    const hasIntervalKey = parameters.min !== undefined || parameters.max !== undefined;
    const hasTargetKey = parameters.target !== undefined || parameters.tolerance !== undefined;
    if (hasIntervalKey === hasTargetKey) return false;
    if (hasIntervalKey) {
      if (!finiteNumber(parameters.min) || !finiteNumber(parameters.max) || parameters.min > parameters.max) return false;
    } else {
      if (!finiteNumber(parameters.target) || !finiteNumber(parameters.tolerance) || parameters.tolerance < 0) return false;
      if (parameters.inclusiveMin !== undefined || parameters.inclusiveMax !== undefined) return false;
    }
    if (parameters.inclusiveMin !== undefined && typeof parameters.inclusiveMin !== 'boolean') return false;
    if (parameters.inclusiveMax !== undefined && typeof parameters.inclusiveMax !== 'boolean') return false;
    if (!normalizeEvaluatorUnit(parameters.unit).ok) return false;
    if (parameters.partialMargin !== undefined && (!finiteNumber(parameters.partialMargin) || parameters.partialMargin < 0)) return false;
    return true;
  }
  if (evaluator.id === 'numeric-equivalence' && evaluator.version === '1') {
    if (inputCount !== 1 || !exactKeys(parameters, ['expected', 'tolerance', 'unit', 'acceptedUnits', 'significantFigures', 'decimalPlaces'])) return false;
    if (!isValidNumericExpected(parameters.expected) || !finiteNumber(parameters.tolerance) || parameters.tolerance < 0) return false;
    for (const [key, min] of [['significantFigures', 1], ['decimalPlaces', 0]] as const) {
      const value = parameters[key];
      if (value !== undefined && (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > 512)) return false;
    }
    const unitCheck = normalizeEvaluatorUnit(parameters.unit);
    if (!unitCheck.ok) return false;
    if (parameters.acceptedUnits !== undefined) {
      if (!Array.isArray(parameters.acceptedUnits)) return false;
      const accepted: string[] = [];
      const seen = new Set<string>();
      for (const entry of parameters.acceptedUnits) {
        const checked = normalizeEvaluatorUnit(entry);
        if (!checked.ok || !checked.unit || seen.has(checked.unit)) return false;
        seen.add(checked.unit);
        accepted.push(checked.unit);
      }
      if (unitCheck.unit !== undefined && unitCheck.unit !== null && accepted.length > 0 && !accepted.includes(unitCheck.unit)) return false;
    }
    return true;
  }
  return false;
}

const supportedEvaluators = new Set(['selection-constraint@1', 'multi-scheme-best@1', 'range-constraint@1', 'numeric-equivalence@1', 'topology-equivalence@1']);
const extendedEvaluators = new Set(['multi-scheme-best@1', 'range-constraint@1', 'numeric-equivalence@1']);

/** Validate frozen assessment criteria against the interactive evaluator protocols and declared slots. */
export function sanitizeAssessmentContract(input: unknown, slots: readonly Record<string, unknown>[]): Record<string, unknown>[] | null {
  if (!Array.isArray(input) || !input.length || input.length > 32) return null;
  const criteria: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  for (const entry of input) {
    if (!isRecord(entry)) return null;
    const criterionId = Object.hasOwn(entry, 'criterionId') ? tokenText(entry.criterionId) : tokenText(entry.id);
    if (!criterionId || seen.has(criterionId)) return null;
    seen.add(criterionId);
    if (!Array.isArray(entry.inputs) || !entry.inputs.length) return null;
    const addresses = new Set<string>();
    const boundKinds: string[] = [];
    for (const address of entry.inputs) {
      if (!isRecord(address)) return null;
      const slotId = tokenText(address.slotId);
      const path = typeof address.path === 'string' && jsonPointer.test(address.path) ? address.path : null;
      if (!slotId || path === null) return null;
      const key = JSON.stringify([slotId, path]);
      if (addresses.has(key)) return null;
      addresses.add(key);
      const slot = slots.find((candidate) => candidate.slotId === slotId);
      const fields = slot?.fields;
      const field = Array.isArray(fields)
        ? fields.find((candidate) => isRecord(candidate) && candidate.path === path)
        : undefined;
      if (!field || !isRecord(field) || typeof field.kind !== 'string') return null;
      boundKinds.push(field.kind);
    }
    const evaluator = evaluatorRef(entry.evaluator);
    const evaluatorKey = evaluator ? `${evaluator.id}@${evaluator.version}` : '';
    if (!evaluator || !supportedEvaluators.has(evaluatorKey)) return null;
    if (Object.hasOwn(entry, 'source')) return null;
    if (!finiteNumber(entry.maximum) || entry.maximum <= 0) return null;
    if (entry.missingEvidence !== 'insufficient-evidence' && entry.missingEvidence !== 'allow-qualitative') return null;
    if ((evaluatorKey === 'selection-constraint@1' || evaluatorKey === 'topology-equivalence@1') &&
        !boundKinds.every(kind => kind === 'structured')) return null;
    if (extendedEvaluators.has(evaluatorKey) && !boundKinds.every(kind => kind === 'numeric' || kind === 'text' || kind === 'structured')) return null;
    if (!parseEvaluatorParameters(evaluator, entry.parameters, entry.inputs.length)) return null;
    criteria.push({
      criterionId,
      inputs: entry.inputs,
      evaluator,
      parameters: entry.parameters,
      maximum: entry.maximum,
      missingEvidence: entry.missingEvidence,
    });
  }
  return criteria;
}
