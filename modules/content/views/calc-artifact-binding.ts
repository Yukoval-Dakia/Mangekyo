import type { CalcArtifactBindingWire, CalcBindingsFreezeVerificationWire, FactId, Json, JsonObject, Revision } from '@mangekyo/kernel';
import { compareText } from './content-guard.ts';
import { choice, compact, fields, list, nonNegInt, opt, pageId, record, requireIso, revision, text } from './parse.ts';

export const calcHandlePattern = /^@calc_[a-zA-Z0-9_-]{1,64}$/;
export const calcArtifactFactType = 'activity.calcArtifact';
export const calcOutputSha256Pattern = /^[a-f0-9]{64}$/;
export const calcMediaKinds = ['table_json', 'series_json', 'svg_plot', 'png_plot'] as const;
export const calcSpoilerForbiddenKeys = [
  'answer', 'answers', 'solution', 'solutions', 'rubric', 'rubrics',
  'expectedoutput', 'expected_output', 'hint_ladder', 'hintladder', 'model_answer', 'modelanswer',
] as const;

export class CalcArtifactSpoilerError extends Error {
  override name = 'CalcArtifactSpoilerError';
}

export type CalcArtifactBinding = Omit<CalcArtifactBindingWire, 'artifactId' | 'artifactRev'> & {
  readonly artifactId: FactId;
  readonly artifactRev: Revision;
};
export type CalcArtifactCurrentSnapshot = { readonly artifactId: FactId; readonly artifactRev: Revision; readonly outputSha256: string };
export type CalcBindingFreezeStatus = CalcBindingsFreezeVerificationWire['status'];
export type CalcBindingVerificationEntry = Omit<
  CalcBindingsFreezeVerificationWire['entries'][number],
  'artifactId' | 'frozenRev' | 'currentRev'
> & {
  readonly artifactId: FactId;
  readonly frozenRev: Revision;
  readonly currentRev?: Revision;
};
export type CalcBindingsFreezeVerification = Omit<CalcBindingsFreezeVerificationWire, 'entries'> & {
  readonly entries: readonly CalcBindingVerificationEntry[];
};

const forbiddenKeySet: ReadonlySet<string> = new Set(calcSpoilerForbiddenKeys.map(k => k.toLowerCase()));
const handleScanPattern = /(?<![A-Za-z0-9._%+-])@calc_[a-zA-Z0-9_-]+/g;
const handlePresencePattern = /(?<![A-Za-z0-9._%+-])@calc_[a-zA-Z0-9_-]+/;

function isSampledPosition(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return typeof row.source === 'string' && Array.isArray(row.values);
}

function viewNodes(view: JsonObject): readonly Record<string, unknown>[] {
  const nodes: Record<string, unknown>[] = [];
  const pushNodes = (items: unknown) => {
    if (!Array.isArray(items)) return;
    for (const item of items) {
      if (item && typeof item === 'object' && !Array.isArray(item)) nodes.push(item as Record<string, unknown>);
    }
  };
  pushNodes(view.nodes);
  if (Array.isArray(view.sections)) {
    for (const sec of view.sections) {
      if (sec && typeof sec === 'object' && !Array.isArray(sec)) pushNodes((sec as Record<string, unknown>).nodes);
    }
  }
  return nodes;
}

function nodeRequiresSandboxCalculation(node: Record<string, unknown>): boolean {
  switch (node.kind) {
    case 'curve':
      return true;
    case 'compare':
      return node.verifiedCurve !== undefined || node.learnerCurve !== undefined;
    case 'scene':
      return Array.isArray(node.objects) && node.objects.some(obj => {
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
        const row = obj as Record<string, unknown>;
        return isSampledPosition(row.x) || isSampledPosition(row.y) || isSampledPosition(row.height);
      });
    case 'plot': {
      const series = Array.isArray(node.series) ? node.series : [];
      const layers = Array.isArray(node.layers) ? node.layers : [];
      return series.some(s => {
        if (!s || typeof s !== 'object' || Array.isArray(s)) return false;
        const row = s as Record<string, unknown>;
        return row.data !== undefined || row.fieldRef !== undefined || row.expr !== undefined;
      }) || layers.some(l => Boolean(
        l && typeof l === 'object' && !Array.isArray(l) && (l as Record<string, unknown>).role === 'verified',
      ));
    }
    case 'micro_canvas':
      return Array.isArray(node.calcHandles) && node.calcHandles.length > 0;
    default:
      return false;
  }
}

export function requiresSandboxCalculation(view: JsonObject, _prediction: string | null = null): boolean {
  if (!view || typeof view !== 'object' || Array.isArray(view)) return false;
  if (Array.isArray(view.calcBindings) && view.calcBindings.length > 0) return true;
  let hasHandle = false;
  walkValue(view, '交互视图', new Set(), new Set(['calcBindings']), {
    str: s => { if (handlePresencePattern.test(s)) hasHandle = true; },
  });
  return hasHandle || viewNodes(view).some(nodeRequiresSandboxCalculation);
}

function walkValue(
  value: unknown, cycleLabel: string, seen: Set<object>, skipKeys: ReadonlySet<string> | undefined,
  visit: { readonly key?: (k: string) => void; readonly str?: (s: string) => void },
): void {
  if (typeof value === 'string') return visit.str?.(value);
  if (value === null || typeof value !== 'object') return;
  if (seen.has(value)) throw new Error(`${cycleLabel}不能包含循环引用。`);
  seen.add(value);
  if (Array.isArray(value)) for (const item of value) walkValue(item, cycleLabel, seen, undefined, visit);
  else for (const [k, entry] of Object.entries(value)) {
    if (skipKeys?.has(k)) continue;
    visit.key?.(k);
    walkValue(entry, cycleLabel, seen, undefined, visit);
  }
  seen.delete(value);
}

export const assertNoSpoilerKeys = (value: unknown, label: string, skipKeys?: ReadonlySet<string>) =>
  walkValue(value, label, new Set(), skipKeys, {
    key: k => { if (forbiddenKeySet.has(k.toLowerCase())) throw new CalcArtifactSpoilerError(`${label}包含禁止的剧透字段：${k}。`); },
  });

export function parseCalcArtifactBinding(input: unknown): CalcArtifactBinding {
  assertNoSpoilerKeys(input, '验算工件绑定');
  const row = record(input);
  fields(row, 'handle', 'artifactId', 'artifactRev', 'outputSha256', 'producer', 'mediaKind', 'frozenAtIso', 'seriesSummary');
  const handle = text(row.handle, '验算句柄');
  if (!calcHandlePattern.test(handle)) throw new Error(`验算句柄格式无效：${handle}。`);
  const outputSha256 = text(row.outputSha256, '输出 SHA256');
  if (!calcOutputSha256Pattern.test(outputSha256)) throw new Error('输出 SHA256 必须是 64 位小写十六进制字符串。');
  if (row.producer !== 'python_calculation_sandbox') throw new Error('验算工件绑定 producer 必须为 python_calculation_sandbox。');
  const seriesSummary = opt(row.seriesSummary, raw => {
    const s = record(raw);
    fields(s, 'pointCount', 'unit', 'xLabel', 'yLabel');
    return Object.freeze(compact({
      pointCount: nonNegInt(s.pointCount, '数据序列点数'),
      unit: opt(s.unit, v => text(v, '数据单位')),
      xLabel: opt(s.xLabel, v => text(v, '横轴标签')),
      yLabel: opt(s.yLabel, v => text(v, '纵轴标签')),
    }));
  });
  return Object.freeze(compact({
    handle,
    artifactId: pageId(row.artifactId),
    artifactRev: revision(row.artifactRev),
    outputSha256,
    producer: 'python_calculation_sandbox' as const,
    mediaKind: choice(row.mediaKind, calcMediaKinds, '验算工件媒体类型'),
    frozenAtIso: requireIso(row.frozenAtIso, '验算绑定冻结时间'),
    seriesSummary,
  }));
}

export function extractCalcHandlesFromView(view: JsonObject): readonly string[] {
  record(view);
  const handles = new Set<string>();
  walkValue(view, '交互视图', new Set(), new Set(['calcBindings']), {
    str: s => {
      for (const match of s.matchAll(handleScanPattern)) {
        if (!calcHandlePattern.test(match[0])) throw new Error(`检测到非法或超长的验算句柄片段：${match[0]}。`);
        handles.add(match[0]);
      }
    },
  });
  return Object.freeze(Array.from(handles).sort(compareText));
}

export function attachCalcBindingsToInteractionView(
  view: JsonObject,
  bindings: readonly CalcArtifactBinding[],
): JsonObject & { readonly calcBindings: readonly CalcArtifactBinding[] } {
  record(view);
  assertNoSpoilerKeys(view, '课堂交互视图', new Set(['calcBindings']));
  const parsedBindings = list(bindings).map(parseCalcArtifactBinding);
  const byHandle = new Map<string, CalcArtifactBinding>();
  for (const parsed of parsedBindings) {
    if (byHandle.has(parsed.handle)) throw new Error(`验算句柄重复：${parsed.handle}。`);
    byHandle.set(parsed.handle, parsed);
  }
  const missing = extractCalcHandlesFromView(view).filter(handle => !byHandle.has(handle));
  if (missing.length > 0) throw new Error(`课堂交互视图引用了未绑定的验算句柄：${missing.join(', ')}。`);
  const merged = { ...(structuredClone(view) as Record<string, Json>), calcBindings: Object.freeze(parsedBindings) };
  return Object.freeze(merged) as JsonObject & { readonly calcBindings: readonly CalcArtifactBinding[] };
}

export function verifyCalcBindingsFrozen(
  frozenBindings: readonly CalcArtifactBinding[],
  currentArtifacts: ReadonlyMap<FactId, CalcArtifactCurrentSnapshot> | readonly CalcArtifactCurrentSnapshot[],
): CalcBindingsFreezeVerification {
  const parsedFrozen = list(frozenBindings).map(parseCalcArtifactBinding);
  if (new Set(parsedFrozen.map(b => b.handle)).size !== parsedFrozen.length) throw new Error('冻结验算绑定包含重复的句柄。');
  const currentMap = new Map<FactId, CalcArtifactCurrentSnapshot>();
  for (const entry of currentArtifacts instanceof Map ? currentArtifacts.values() : list(currentArtifacts)) {
    const row = record(entry);
    fields(row, 'artifactId', 'artifactRev', 'outputSha256');
    const artifactId = pageId(row.artifactId);
    const outputSha256 = text(row.outputSha256, '当前工件 SHA256');
    if (!calcOutputSha256Pattern.test(outputSha256)) throw new Error('当前工件 SHA256 格式无效。');
    if (currentMap.has(artifactId)) throw new Error(`当前工件列表包含重复的工件标识：${artifactId}。`);
    currentMap.set(artifactId, { artifactId, artifactRev: revision(row.artifactRev), outputSha256 });
  }
  const entries: CalcBindingVerificationEntry[] = parsedFrozen.map(binding => {
    const current = currentMap.get(binding.artifactId);
    const base = {
      handle: binding.handle, artifactId: binding.artifactId,
      frozenRev: binding.artifactRev, frozenSha256: binding.outputSha256,
    };
    if (!current) {
      return Object.freeze({ ...base, status: 'missing_keep_frozen' as const, reason: '当前源工件已缺失，继续保留历史冻结验算绑定。' });
    }
    const drifted = current.artifactRev !== binding.artifactRev || current.outputSha256 !== binding.outputSha256;
    const reason = drifted
      ? '当前源工件修订或输出摘要已漂移，继续保留历史冻结验算绑定。'
      : '冻结验算绑定与当前源工件修订及输出摘要完全一致。';
    return Object.freeze({
      ...base, currentRev: current.artifactRev, currentSha256: current.outputSha256,
      status: drifted ? ('drifted_keep_frozen' as const) : ('exact' as const), reason,
    });
  });
  const status: CalcBindingFreezeStatus = entries.some(e => e.status === 'missing_keep_frozen')
    ? 'missing_keep_frozen'
    : entries.some(e => e.status === 'drifted_keep_frozen')
      ? 'drifted_keep_frozen'
      : 'exact';
  return Object.freeze({ status, preservedFrozen: true as const, entries: Object.freeze(entries) });
}
