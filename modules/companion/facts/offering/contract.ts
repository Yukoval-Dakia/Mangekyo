import { canonicalJsonString, factId, parseManifest, stableId, type FactId } from '@mangekyo/kernel';
import { integer } from '@mangekyo/module-plan/views/validation';
import { requireObj } from '../shared/values.ts';

const invalid = () => new Error('呈递引用、动作或编排格式无效。');
export function fields(value: unknown, keys: string[]) {
  const raw = requireObj(value, '呈递格式无效。');
  if (Object.keys(raw).some(key => !keys.includes(key))) throw invalid();
  return raw;
}

function choice<const T extends string>(value: unknown, ...choices: T[]): T {
  if (typeof value !== 'string' || !choices.includes(value as T)) throw invalid();
  return value as T;
}

function id(value: unknown) {
  if (typeof value !== 'string') throw invalid();
  return factId(value);
}

function placement(value: unknown) {
  const p = fields(value, ['anchor', 'group', 'order', 'prominence', 'density']);
  return {
    anchor: choice(p.anchor, 'focus', 'shelf', 'inline', 'note'),
    group: integer(p.group, 0, 99), order: integer(p.order, 0, 999),
    prominence: choice(p.prominence, 'quiet', 'normal', 'high'),
    density: choice(p.density, 'compact', 'regular'),
  };
}

function rendition(value: unknown, sources: Set<FactId>) {
  const r = fields(value, ['kind', 'refs', 'actions']);
  const kind = choice(r.kind, 'reminder', 'evidence', 'compare', 'mkx', 'audio', 'transcript', 'paper', 'practice');
  if (!Array.isArray(r.refs) || !r.refs.length || r.refs.length > sources.size ||
      !Array.isArray(r.actions) || r.actions.length > 8) throw invalid();
  const refs = r.refs.map(id);
  if (new Set(refs).size !== refs.length || refs.some(ref => !sources.has(ref)) ||
      (kind === 'compare' && refs.length < 2)) throw invalid();
  const actions = r.actions.map(item => {
    const a = fields(item, ['kind', 'ref']);
    const action = choice(a.kind, 'source', 'play', 'print', 'practice', 'classroom');
    const ref = id(a.ref);
    if (!refs.includes(ref) || (action === 'play' && kind !== 'audio') ||
        (action === 'print' && kind !== 'paper') || (action === 'practice' && kind !== 'practice')) throw invalid();
    return { kind: action, ref };
  });
  return { kind, refs, actions };
}

export const offeringType = 'companion.offering';


export function offeringIdentity(goal: FactId, target: FactId, intent: string) {
  const intentKey = stableId('offering-intent', target, intent);
  return { intentKey, id: factId(stableId(offeringType, goal, intentKey)) };
}

export function parseOffering(value: unknown) {
  canonicalJsonString(value);
  const raw = fields(value, [
    'version', 'goal', 'target', 'intent', 'intentKey', 'id', 'revision', 'replaces', 'status',
    'validFrom', 'expiresAt', 'artifact', 'placement', 'manifest', 'deletionWatermark',
  ]);
  const goal = id(raw.goal), target = id(raw.target);
  const intent = choice(raw.intent, 'review', 'compare', 'practice', 'resume');
  const identity = offeringIdentity(goal, target, intent);
  const revision = integer(raw.revision, 1, 2147483647);
  const replaces = revision === 1 ? null : revision - 1;
  if (raw.version !== 1 || raw.id !== identity.id || raw.intentKey !== identity.intentKey || raw.replaces !== replaces) throw invalid();
  const base = { version: 1, ...identity, goal, target, intent, revision, replaces } as const;
  if (raw.status === 'withdrawn') {
    fields(raw, [...Object.keys(base), 'status']);
    return { ...base, status: raw.status } as const;
  }
  const manifest = parseManifest(raw.manifest);
  const deletionWatermark = raw.deletionWatermark;
  if (raw.status !== 'active' || manifest.purpose !== 'teaching' || manifest.inputs.length > 32 ||
      typeof deletionWatermark !== 'string' || !/^(0|[1-9]\d*)$/.test(deletionWatermark) ||
      BigInt(deletionWatermark) > BigInt(manifest.gatherTick)) throw invalid();
  const sources = new Set<FactId>();
  for (const input of manifest.inputs) {
    if (input.kind === 'range' || input.mode !== 'following') throw invalid();
    if (input.kind === 'fact') {
      if (sources.has(input.id) || input.id === identity.id) throw invalid();
      sources.add(input.id);
    } else if (!/^[\w.:-]{1,128}$/.test(input.slotKey)) throw invalid();
  }
  if (!sources.has(target)) throw invalid();
  const validFrom = integer(raw.validFrom, 0, 8640000000000000);
  const expiresAt = integer(raw.expiresAt, validFrom + 1, 8640000000000000);
  const a = fields(raw.artifact, ['primary', 'fallback', 'preparedAt']);
  const artifact = {
    primary: rendition(a.primary, sources),
    fallback: a.fallback === null ? null : rendition(a.fallback, sources),
    preparedAt: a.preparedAt === null ? null : integer(a.preparedAt, 0, validFrom),
  };
  if ([artifact.primary, artifact.fallback].some(r => r?.kind === 'practice') && intent !== 'practice') throw invalid();
  return { ...base, status: raw.status, validFrom, expiresAt, manifest, deletionWatermark, artifact,
    placement: placement(raw.placement) } as const;
}
