import {
  isSymRoleTone, type SymRoleTone, MKX_SYM, MKX_SYM_KEY_RE, MKX_SYM_VALUE, outsideCode,
} from '../../../packages/presentation-runtime/mkx/index.ts';
// Pure, zero-dependency, scope-isolated view-state bus for GenUI 3.7 three-way brushing
// (prose <-> formula <-> micro_canvas via `data-sym` / `data-sym-value`). Strictly view-only; zero domain writes.

export type { SymRoleTone };
type Declarations = readonly (readonly [string, SymRoleTone])[];
export type SymValue = string | number | boolean;

export interface PageDocStateSnapshot {
  readonly scopeId: string;
  readonly activeSym: string | null;
  readonly symRoles: Readonly<Record<string, SymRoleTone>>;
  readonly values: Readonly<Record<string, SymValue>>;
}

export interface PageDocStateStore {
  getSnapshot(scopeId: string): PageDocStateSnapshot;
  setActiveSym(scopeId: string, sym: string | null): void;
  setSymValue(scopeId: string, key: string, value: SymValue): void;
  setSymValues(scopeId: string, patch: Readonly<Record<string, unknown>>): void;
  registerSymRoles(scopeId: string, declarations: Declarations): () => void;
  subscribe(scopeId: string, listener: () => void): () => void;
  resetScope(scopeId: string): void;
}

export const SYM_KEY_RE = MKX_SYM_KEY_RE;
export const MK_SYM_PREFIX = '#mk-sym-';
export const MK_SYM_VAL_PREFIX = '#mk-sym-val-';
export const MK_SYM_BOTH_PREFIX = '#mk-sym-both-';
const SYM_DETECT_RE = /<Sym(?:Val)?\s|\bdata-sym(?:-value)?=|\\sym\s*\{|\\htmlData\s*\{[^}]*sym(?:-value)?=|#mk-sym(?:-val|-both)?-/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_SYM_VALUE_CHARS = 240;

export function sanitizeSymKey(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || FORBIDDEN_KEYS.has(trimmed) || !SYM_KEY_RE.test(trimmed)) return null;
  return trimmed;
}

export function sanitizeSymValue(raw: unknown): SymValue | undefined {
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : undefined;
  if (typeof raw === 'string') return raw.slice(0, MAX_SYM_VALUE_CHARS);
  return undefined;
}

const SPAN_OPEN_RE = /<span\b([^>]*)>([\s\S]*?)<\/span>/gi;
const ATTR_SYM_RE = /\bdata-sym=(?:"([^"]+)"|'([^']+)')/i;
const ATTR_VAL_RE = /\bdata-sym-value=(?:"([^"]+)"|'([^']+)')/i;
function inlineSymbols(part: string) {
  const label = (text: string) => text.replace(/\\*[[\]]|\\+$/g, part => part.replace(/[\\[\]]/g, '\\$&'));
  const annotated = part.replace(/\\sym\s*\{([^{}]*)\}\s*(?=\{)/g, (_, key) =>
    sanitizeSymKey(key) === key ? '\\htmlData{sym=' + key + '}' : '',
  );
  return annotated.replace(MKX_SYM, (full, _, key, text) =>
    sanitizeSymKey(key) ? `[${label(text)}](${MK_SYM_PREFIX}${key})` : full,
  ).replace(MKX_SYM_VALUE, (full, _, key, a, b) =>
    sanitizeSymKey(key) ? `[${label(a ?? b)}](${MK_SYM_VAL_PREFIX}${key})` : full,
  ).replace(SPAN_OPEN_RE, (full, attrs: string, inner: string) => {
    const symMatch = ATTR_SYM_RE.exec(attrs);
    const valMatch = ATTR_VAL_RE.exec(attrs);
    const symKey = sanitizeSymKey(symMatch?.[1] ?? symMatch?.[2]);
    const valKey = sanitizeSymKey(valMatch?.[1] ?? valMatch?.[2]);
    if (!symKey && !valKey) return full;
    const safeInner = inner.replace(/[\[\]]/g, '\\$&');
    if (symKey && valKey) return `[${safeInner}](${MK_SYM_BOTH_PREFIX}${symKey}~${valKey})`;
    if (valKey) return `[${safeInner}](${MK_SYM_VAL_PREFIX}${valKey})`;
    return `[${safeInner}](${MK_SYM_PREFIX}${symKey})`;
  });
}

export function hasSymDirective(text: string): boolean {
  if (!text || !SYM_DETECT_RE.test(text)) return false;
  let found = false;
  outsideCode(text, part => {
    if (/\\htmlData\s*\{[^}]*sym(?:-value)?=|#mk-sym-/.test(part) || inlineSymbols(part) !== part) found = true;
    return part;
  });
  return found;
}

export function transformSymSpansToMarkdown(source: string): string {
  return SYM_DETECT_RE.test(source) ? outsideCode(source, inlineSymbols) : source;
}

export function parseSymHref(href: string): { readonly symKey?: string; readonly valKey?: string } | null {
  if (href.startsWith(MK_SYM_BOTH_PREFIX)) {
    const rest = href.slice(MK_SYM_BOTH_PREFIX.length);
    const sep = rest.indexOf('~');
    if (sep <= 0) return null;
    const symKey = sanitizeSymKey(rest.slice(0, sep));
    const valKey = sanitizeSymKey(rest.slice(sep + 1));
    return symKey && valKey ? { symKey, valKey } : null;
  }
  if (href.startsWith(MK_SYM_VAL_PREFIX)) {
    const valKey = sanitizeSymKey(href.slice(MK_SYM_VAL_PREFIX.length));
    return valKey ? { valKey } : null;
  }
  if (href.startsWith(MK_SYM_PREFIX)) {
    const symKey = sanitizeSymKey(href.slice(MK_SYM_PREFIX.length));
    return symKey ? { symKey } : null;
  }
  return null;
}

export function extractSymBridgePatch(patch: Readonly<Record<string, unknown>>): {
  readonly hasSymActive: boolean;
  readonly activeSym: string | null;
  readonly symValues?: Readonly<Record<string, SymValue>>;
  readonly restPatch: Record<string, unknown>;
} {
  let hasSymActive = false;
  let activeSym: string | null = null;
  let symValues: Record<string, SymValue> | undefined;
  const restPatch: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(patch)) {
    if (k === '__symActive') {
      hasSymActive = true;
      activeSym = sanitizeSymKey(v);
    } else if (k === '__symValues' && v && typeof v === 'object' && !Array.isArray(v)) {
      const cleaned: Record<string, SymValue> = {};
      for (const [sk, sv] of Object.entries(v as Record<string, unknown>)) {
        const key = sanitizeSymKey(sk);
        const val = sanitizeSymValue(sv);
        if (key && val !== undefined) cleaned[key] = val;
      }
      symValues = cleaned;
    } else {
      restPatch[k] = v;
    }
  }
  return { hasSymActive, activeSym, ...(symValues ? { symValues } : {}), restPatch };
}

interface ScopeBucket {
  snapshot: PageDocStateSnapshot;
  declarations: Set<Declarations>;
  listeners: Set<() => void>;
}

const EMPTY_ROLES: PageDocStateSnapshot['symRoles'] = Object.freeze(Object.create(null));
const EMPTY_VALUES: Readonly<Record<string, SymValue>> = Object.freeze({});

export function createPageDocStateStore(): PageDocStateStore {
  const scopes = new Map<string, ScopeBucket>();
  const emptySnapshots = new Map<string, PageDocStateSnapshot>();

  const emptyFor = (scopeId: string): PageDocStateSnapshot => {
    let snap = emptySnapshots.get(scopeId);
    if (!snap) {
      snap = Object.freeze({ scopeId, activeSym: null, values: EMPTY_VALUES, symRoles: EMPTY_ROLES });
      emptySnapshots.set(scopeId, snap);
    }
    return snap;
  };

  const ensure = (scopeId: string): ScopeBucket => {
    let bucket = scopes.get(scopeId);
    if (!bucket) {
      bucket = { snapshot: emptyFor(scopeId), declarations: new Set(), listeners: new Set() };
      scopes.set(scopeId, bucket);
    }
    return bucket;
  };

  const emit = (bucket: ScopeBucket) => {
    for (const fn of [...bucket.listeners]) fn();
  };

  const pruneIfIdle = (scopeId: string, bucket: ScopeBucket) => {
    if (!bucket.listeners.size && !bucket.declarations.size && bucket.snapshot.activeSym === null &&
        !Object.keys(bucket.snapshot.values).length) {
      scopes.delete(scopeId);
    }
  };

  // Each mounted diagram owns a batch. A conflict stays neutral until its last conflicting owner leaves.
  const refreshRoles = (bucket: ScopeBucket) => {
    const next: Record<string, SymRoleTone> = Object.create(null);
    const conflicts = new Set<string>();
    for (const batch of bucket.declarations) {
      for (const [key, tone] of batch) {
        if (next[key] && next[key] !== tone) conflicts.add(key);
        next[key] = tone;
      }
    }
    for (const key of conflicts) delete next[key];
    const prev = bucket.snapshot.symRoles;
    if (Object.keys(prev).length === Object.keys(next).length && Object.keys(next).every(k => next[k] === prev[k])) return;
    bucket.snapshot = Object.freeze({ ...bucket.snapshot, symRoles: Object.freeze(next) });
    emit(bucket);
  };

  return {
    registerSymRoles(scopeId, declarations) {
      const batch = declarations.filter(([key, tone]) => sanitizeSymKey(key) === key && isSymRoleTone(tone));
      if (!scopeId || !batch.length) return () => {};
      const bucket = ensure(scopeId);
      bucket.declarations.add(batch);
      refreshRoles(bucket);
      return () => {
        if (!bucket.declarations.delete(batch)) return;
        refreshRoles(bucket);
        pruneIfIdle(scopeId, bucket);
      };
    },
    getSnapshot(scopeId) {
      return scopes.get(scopeId)?.snapshot ?? emptyFor(scopeId);
    },
    setActiveSym(scopeId, sym) {
      if (!scopeId) return;
      const nextSym = sanitizeSymKey(sym);
      const existing = scopes.get(scopeId);
      if (!existing && nextSym === null) return;
      const bucket = existing ?? ensure(scopeId);
      if (bucket.snapshot.activeSym === nextSym) return;
      bucket.snapshot = Object.freeze({ ...bucket.snapshot, activeSym: nextSym });
      emit(bucket);
      pruneIfIdle(scopeId, bucket);
    },
    setSymValue(scopeId, key, value) {
      if (!scopeId) return;
      const cleanKey = sanitizeSymKey(key);
      const cleanVal = sanitizeSymValue(value);
      if (!cleanKey || cleanVal === undefined) return;
      const bucket = ensure(scopeId);
      if (Object.is(bucket.snapshot.values[cleanKey], cleanVal)) return;
      const nextValues = Object.freeze({ ...bucket.snapshot.values, [cleanKey]: cleanVal });
      bucket.snapshot = Object.freeze({ ...bucket.snapshot, values: nextValues });
      emit(bucket);
    },
    setSymValues(scopeId, patch) {
      if (!scopeId || !patch || typeof patch !== 'object') return;
      const bucket = ensure(scopeId);
      let changed = false;
      const next: Record<string, SymValue> = { ...bucket.snapshot.values };
      for (const [rawKey, rawVal] of Object.entries(patch)) {
        const cleanKey = sanitizeSymKey(rawKey);
        const cleanVal = sanitizeSymValue(rawVal);
        if (!cleanKey || cleanVal === undefined) continue;
        if (!Object.is(next[cleanKey], cleanVal)) {
          next[cleanKey] = cleanVal;
          changed = true;
        }
      }
      if (!changed) {
        pruneIfIdle(scopeId, bucket);
        return;
      }
      bucket.snapshot = Object.freeze({ ...bucket.snapshot, values: Object.freeze(next) });
      emit(bucket);
    },
    subscribe(scopeId, listener) {
      if (!scopeId) return () => {};
      const bucket = ensure(scopeId);
      bucket.listeners.add(listener);
      return () => {
        bucket.listeners.delete(listener);
        pruneIfIdle(scopeId, bucket);
      };
    },
    resetScope(scopeId) {
      const bucket = scopes.get(scopeId);
      if (!bucket) return;
      const empty = emptyFor(scopeId);
      const changed = bucket.snapshot !== empty;
      bucket.declarations.clear();
      bucket.snapshot = empty;
      if (changed) emit(bucket);
      pruneIfIdle(scopeId, bucket);
    },
  };
}

export const pageDocState: PageDocStateStore = createPageDocStateStore();
