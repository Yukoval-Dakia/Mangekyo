import { factId } from '@mangekyo/kernel/host-api';
import type { SurfacePlan } from '@mangekyo/module-companion/views/surface-plan';
import { RequestError, studioLearner, ulidExact } from '../core/identity.ts';
import { citationSigner } from '../core/settings.ts';
import type {
  OfferingArtifactMode, TemporaryViewOperation, TemporaryViewState,
} from '../research/offering-artifacts.ts';

export const invalidSurface = () => new RequestError(400, '呈递请求无效。');
export const changedSurface = () => new RequestError(409, '呈递状态已经改变，请重新读取。', 'surface_changed');
export const unavailable = () => new RequestError(409, '当前不可用。', 'surface_unavailable');

export function exact(value: unknown, keys: string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !keys.includes(k)))
    throw invalidSurface();
  return value as Record<string, unknown>;
}

export function identity(value: unknown) {
  if (typeof value !== 'string' || !ulidExact.test(value)) throw invalidSurface();
  return factId(value);
}

function choice<const T extends string>(value: unknown, values: readonly T[]): T {
  if (typeof value !== 'string' || !values.includes(value as T)) throw invalidSurface();
  return value as T;
}

function list<const T extends string>(value: unknown, values: readonly T[]) {
  if (typeof value !== 'string' || value.length > 150) throw invalidSurface();
  return value === '' ? [] : [...new Set(value.split(',').map(s => choice(s, values)))];
}

const anchors = ['focus', 'inline', 'note', 'shelf'] as const;
const formats = ['reminder', 'evidence', 'compare', 'mkx', 'transcript', 'paper', 'audio', 'practice'] as const;
const protections = ['reading', 'selection', 'editing', 'dragging', 'playing', 'answering', 'deep-focus', 'unsaved'] as const;
const contextKeys = ['surface', 'anchor', 'event', 'supports', 'online', 'protected', 'previous'];
export function surfaceContext(input: unknown, explicit = true) {
  const raw = exact(input, contextKeys);
  if (explicit && contextKeys.slice(0, 6).some(k => typeof raw[k] !== 'string')) throw invalidSurface();
  const surface = choice(raw.surface ?? 'today', ['today', 'classroom', 'companion', 'materials', 'me']);
  const anchor = choice(raw.anchor ?? 'focus', anchors);
  const event = choice(raw.event ?? 'arrival', ['arrival', 'refresh', 'task-end', 'timer', 'idle', 'stream', 'restore', 'open']);
  const supports = list(raw.supports ?? 'reminder,evidence,compare,transcript', formats);
  const online = choice(raw.online ?? 'true', ['true', 'false']) === 'true';
  const previous = raw.previous === undefined ? undefined : readPosition(raw.previous);
  if (previous && (previous.surface !== surface || previous.anchor !== anchor)) throw invalidSurface();
  return { surface, anchor, event, protected: list(raw.protected ?? '', protections), device: { supports, online }, previous };
}

export function surfaceQuery(query: URLSearchParams) {
  const raw = Object.fromEntries(query);
  if (Object.keys(raw).length !== query.size) throw invalidSurface();
  const { id, revision, timeZone, ...context } = raw;
  if (timeZone !== undefined && timeZone !== Intl.DateTimeFormat().resolvedOptions().timeZone) throw invalidSurface();
  if (id === undefined && revision === undefined) return { context: surfaceContext(context, false) };
  if (!revision || !/^[1-9]\d{0,9}$/.test(revision) || Number(revision) > 2147483647) throw invalidSurface();
  const manual = surfaceContext({ event: 'open', anchor: 'inline', ...context }, false);
  if (manual.event !== 'open' || manual.anchor !== 'inline') throw invalidSurface();
  return { context: manual, requested: { id: identity(id), revision: Number(revision) } };
}

export type SurfaceContext = ReturnType<typeof surfaceContext>;
export type SurfaceItem = Extract<SurfacePlan['slots'][number], { item: unknown }>['item'];
const sign = (raw: string) => citationSigner.sign(['surface-v1', studioLearner, raw].join(':'));

// Only position and identity cross the round trip. A signature is never sufficient to reopen the object.
export function positionToken(surface: string, item: SurfaceItem, plan: string, leaseId?: string) {
  const raw = [surface, item.placement.anchor, item.id, item.revision, item.rendition.kind, plan, leaseId ?? 'manual'].join('.');
  return raw + '.' + sign(raw);
}

export function readPosition(value: unknown) {
  if (typeof value !== 'string' || value.length > 180) throw invalidSurface();
  const parts = value.split('.');
  if (parts.length !== 8 || parts.pop() !== sign(parts.join('.'))) throw invalidSurface();
  const [surface, anchor, id, revision, format, plan, lease] = parts;
  return { surface: surface!, anchor: choice(anchor, anchors), id: identity(id), revision: Number(revision),
    kind: choice(format, formats), planRevision: identity(plan), leaseId: lease === 'manual' ? undefined : identity(lease) };
}

function idList(value: unknown) {
  if (!Array.isArray(value) || value.length > 32) throw invalidSurface();
  return value.map(identity);
}

function parseViewState(value: unknown): TemporaryViewState | undefined {
  if (value === undefined) return undefined;
  const raw = exact(value, ['selectedMode', 'order', 'folded', 'removed', 'compareRefs']);
  const compareRefs = raw.compareRefs === undefined ? undefined : idList(raw.compareRefs);
  if (compareRefs && compareRefs.length !== 2) throw invalidSurface();
  const selectedMode = raw.selectedMode === undefined
    ? undefined : choice(raw.selectedMode, formats) as OfferingArtifactMode;
  return {
    ...(selectedMode !== undefined ? { selectedMode } : {}),
    ...(raw.order !== undefined ? { order: idList(raw.order) } : {}),
    ...(raw.folded !== undefined ? { folded: idList(raw.folded) } : {}),
    ...(raw.removed !== undefined ? { removed: idList(raw.removed) } : {}),
    ...(compareRefs ? { compareRefs: [compareRefs[0]!, compareRefs[1]!] as const } : {}),
  };
}

function parseViewOperation(value: unknown): TemporaryViewOperation | undefined {
  if (value === undefined) return undefined;
  const raw = exact(value, ['op', 'mode', 'order', 'refs', 'ref', 'folded']);
  const op = choice(raw.op, ['select', 'reorder', 'compare', 'fold', 'remove', 'restore']);
  if (op === 'restore') {
    exact(value, ['op']);
    return { op };
  }
  if (op === 'select') {
    exact(value, ['op', 'mode']);
    return { op, mode: choice(raw.mode, formats) as OfferingArtifactMode };
  }
  if (op === 'reorder') {
    exact(value, ['op', 'order']);
    return { op, order: idList(raw.order) };
  }
  if (op === 'compare') {
    exact(value, ['op', 'refs']);
    const refs = idList(raw.refs);
    if (refs.length !== 2) throw invalidSurface();
    return { op, refs: [refs[0]!, refs[1]!] as const };
  }
  if (op === 'fold') {
    exact(value, ['op', 'ref', 'folded']);
    if (raw.folded !== undefined && typeof raw.folded !== 'boolean') throw invalidSurface();
    return { op, ref: identity(raw.ref), ...(raw.folded !== undefined ? { folded: raw.folded } : {}) };
  }
  exact(value, ['op', 'ref']);
  return { op, ref: identity(raw.ref) };
}

export function surfaceViewRequest(input: unknown) {
  const raw = exact(input, ['previous', 'supports', 'online', 'state', 'operation']);
  const position = readPosition(raw.previous);
  const supports = raw.supports === undefined ? [position.kind] : list(raw.supports, formats);
  const online = raw.online === undefined ? true
    : typeof raw.online === 'boolean' ? raw.online : choice(raw.online, ['true', 'false']) === 'true';
  return {
    position,
    device: { online, supports },
    state: parseViewState(raw.state),
    operation: parseViewOperation(raw.operation),
  };
}

export function previousSlot(position: ReturnType<typeof readPosition>): SurfacePlan['slots'][number] {
  const { id, revision, anchor, kind } = position;
  return {
    anchor, item: {
      id, revision, mode: position.leaseId ? 'active' : 'manual', expiresAt: 0,
      placement: { anchor, group: 0, order: 0, prominence: 'quiet', density: 'compact' },
      rendition: { kind, refs: [], actions: [] },
    },
  };
}
