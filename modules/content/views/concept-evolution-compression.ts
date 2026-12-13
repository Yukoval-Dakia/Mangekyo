import { restrictedReadingPreset } from './mastered-transfer-bridge.ts';
import { compact, hasPurpose, isPlainObject, requireIso, safeSlice } from './parse.ts';
import { readingSentence } from './reading-preflight.ts';
import { reconcileChapterSources, type ChapterSourceSection, type SourceMaterialKind } from './source-reconciler.ts';

type Grant = {
  purpose: readonly string[]; purposePreset?: unknown; d06Tier?: unknown; revoked?: boolean; tombstoned?: boolean;
};
export function permitsConceptEvidence(grant: Grant, data?: unknown) {
  const value = isPlainObject(data) ? data : {};
  return !grant.revoked && !grant.tombstoned && hasPurpose(grant.purpose, 'teaching') &&
    ![...grant.purpose, grant.purposePreset, grant.d06Tier, value.purposePreset, value.privacyProfile, value.d06Tier, value.retention]
      .some(p => restrictedReadingPreset(p) || (typeof p === 'string' && p.startsWith('turn-only:'))) &&
    value.turnOnly !== true && value.archived !== true && value.tombstoned !== true && value.revoked !== true;
}

export type EvolutionRef = {
  id: string; title: string; kind: 'textbook' | 'source' | 'question' | 'mistake';
  factType?: string; paperId?: string; blockId?: string; rev?: number;
};
export type EvolutionEvidence = Grant & {
  ref: EvolutionRef; at?: string | undefined; pin?: string | undefined; summary?: string | undefined;
  section?: ChapterSourceSection | undefined; materialKind?: SourceMaterialKind | undefined;
  questionId?: string; outcome?: 'correct' | 'incorrect' | 'partial' | 'unknown'; independent?: boolean;
};
export type EvolutionStep = {
  kind: 'notation' | 'scope' | 'milestone'; month: string; text: string; refs: readonly EvolutionRef[];
};
export type ConceptEvolutionCompression = { mode: 'compact' } | {
  mode: 'compressed';
  idea: { text: string | null; canEditInPlace: boolean; target?: EvolutionRef };
  steps: readonly EvolutionStep[];
  active: readonly EvolutionRef[]; settled: readonly EvolutionRef[];
};

const scopes = { required: '必考', optional: '选考', excluded: '不考' };
const stamp = (value?: string) => {
  if (!value) return '';
  try { return new Date(requireIso(value, '证据时间')).toISOString(); } catch { return ''; }
};
const sentence = (raw?: string) => {
  if (!raw) return;
  const text = raw.trim().split(/(?<=[。！？!?])|(?<=\.)\s+|[\r\n]/u)[0]!.trim();
  const line = safeSlice(text, 140);
  return /[0-9A-HJKMNP-TV-Z]{26}/u.test(text) || !readingSentence(line) ? undefined : line;
};

type Row = EvolutionEvidence & { date: string };
const chronology = (a: Row, b: Row) => a.date.localeCompare(b.date);
const source = (row: Row) => row.ref.kind === 'source' || row.ref.kind === 'textbook';

function differences(title: string, rows: readonly Row[]) {
  // Definitions and scope labels can live in different blocks. Keep their respective anchors,
  // and never let the reconciler infer a required scope from a passage with no explicit label.
  const definitions = new Map<string, Row>();
  const boundaries = new Map<string, Row>();
  for (const row of rows) {
    if (!source(row)) continue;
    if (row.section?.terms?.length) definitions.set(row.ref.id, row);
    if (row.section?.scopeStatus) boundaries.set(row.ref.id, row);
  }
  const compare = (materials: Map<string, Row>) => reconcileChapterSources(title, [...materials.values()].map(row => ({
    id: row.ref.id, title: row.ref.title, kind: row.materialKind ?? 'textbook', sections: [row.section!],
  })));
  const steps: EvolutionStep[] = [];
  const add = (kind: 'scope' | 'notation', left: string, right: string, text: string) => {
    const materials = kind === 'scope' ? boundaries : definitions;
    const a = materials.get(left)!;
    const b = materials.get(right)!;
    const month = (a.date > b.date ? a : b).date.slice(0, 7);
    steps.push({ kind, month, text, refs: [a.ref, b.ref] });
  };
  for (const diff of compare(definitions).notationDiffs) {
    for (const variant of diff.variants) {
      if (variant.sourceId === diff.authoritativeSourceId ||
        (variant.symbol === diff.recommendedSymbol && variant.definition === diff.recommendedDefinition)) continue;
      const left = [diff.recommendedSymbol, diff.recommendedDefinition].filter(Boolean).join(' · ');
      const right = [variant.symbol, variant.definition].filter(Boolean).join(' · ');
      add('notation', diff.authoritativeSourceId, variant.sourceId, `${diff.term}｜${left} ↔ ${right}`);
    }
  }
  for (const diff of compare(boundaries).scopeDiffs) {
    add('scope', diff.authoritativeSourceId, diff.conflictingSourceId,
      `${diff.heading}｜${scopes[diff.authoritativeScope]} ↔ ${scopes[diff.conflictingScope]}`);
  }
  return steps;
}

function evolutionSteps(title: string, rows: readonly Row[]) {
  const conflicts = differences(title, rows).sort((a, b) => b.month.localeCompare(a.month));
  const selected = new Set<EvolutionStep>();
  for (const kind of ['notation', 'scope']) {
    const step = conflicts.find(item => item.kind === kind);
    if (step) selected.add(step);
  }
  const milestones = new Map<string, EvolutionStep>();
  for (const row of rows) {
    const month = row.date.slice(0, 7);
    const text = row.outcome === 'incorrect' || row.outcome === 'partial' ? '这次还没做对'
      : row.outcome === 'correct' && row.independent ? '独立答对'
      : sentence(row.pin) || sentence(row.summary) || row.ref.title;
    if (month && ![...selected].some(step => step.month === month)) {
      milestones.set(month, { kind: 'milestone', month, text, refs: [row.ref] });
    }
  }
  const stages = [...milestones.values()];
  for (const step of [stages[0], ...conflicts, ...stages.reverse()]) {
    if (selected.size === 3) break;
    if (step) selected.add(step);
  }
  return [...selected].sort((a, b) => a.month.localeCompare(b.month));
}

/** Only teaching-authorized, directly linked evidence. Calendar months come from real observations, never graph reads. */
export function projectConceptEvolutionCompression(
  title: string, evidence: readonly EvolutionEvidence[],
): ConceptEvolutionCompression {
  const rows = evidence.filter(row => permitsConceptEvidence(row)).map(row => ({ ...row, date: stamp(row.at) })).sort(chronology);
  const months = new Set(rows.filter(row => row.date).map(row => row.date.slice(0, 7)));
  if (new Set(rows.filter(source).map(row => row.ref.id)).size < 3 && months.size < 2) return { mode: 'compact' };

  // Prefer the first relevant passage on a page when timestamps tie.
  const newest = [...rows].sort((a, b) => chronology(b, a));
  const pin = newest.find(row => source(row) && sentence(row.pin));
  const pages = newest.filter(row => row.ref.kind === 'textbook');
  const summary = pages.find(row => sentence(row.summary));
  const target = (pin?.ref.kind === 'textbook' ? pin : summary ?? pages[0])?.ref;
  const idea = {
    text: sentence(pin?.pin) ?? sentence(summary?.summary) ?? null,
    canEditInPlace: !!target?.blockId && !!target.rev, ...compact({ target }),
  };
  const last = new Map<string, Row>();
  const byResource = new Map<string, Row>();
  for (const row of rows) {
    if (row.questionId && row.date && row.outcome && row.outcome !== 'unknown') last.set(row.questionId, row);
    byResource.set(row.ref.kind + ':' + row.ref.id, row);
  }
  const active: EvolutionRef[] = [];
  const settled: EvolutionRef[] = [];
  const latest = newest[0]?.date.slice(0, 7);
  for (const row of byResource.values()) {
    const attempt = last.get(row.questionId ?? row.ref.id);
    const crossed = source(row)
      ? row.date && row.date.slice(0, 7) !== latest && row.ref.id !== target?.id && row.ref.id !== pin?.ref.id
      : attempt?.independent && attempt.outcome === 'correct';
    (crossed ? settled : active).push(row.ref);
  }
  return { mode: 'compressed', idea, steps: evolutionSteps(title, rows), active, settled };
}

/** Only explicit definitions and scope labels in the linked passage qualify for comparison. */
export function conceptMaterialSection(heading: string, text: string): ChapterSourceSection | undefined {
  if (/[0-9A-HJKMNP-TV-Z]{26}/u.test(text)) return;
  const clean = text.replace(/\[(?:pin|book|margin|anchor):[^\]]+\]/gu, '').trim();
  const lines = clean.split(/[。！？；;\n]/u).map(s => s.trim());
  const terms = lines.flatMap(line => {
    if (!line.startsWith(heading)) return [];
    const match = /^\s*(?:[（(]([^()（）]{1,24})[）)])?\s*(?:定义为|是指|指的是|[:：=])\s*(.{1,140})$/u.exec(line.slice(heading.length));
    return match ? [{ term: heading, symbol: match[1], definition: match[2]! }] : [];
  });
  const scope = lines.map(line => /^(?:考纲|考试范围|考查范围)\s*[:：]\s*(必考|选考|不考)$/u.exec(line)?.[1]).find(Boolean);
  const scopeStatus = scope === '必考' ? 'required' : scope === '选考' ? 'optional' : scope === '不考' ? 'excluded' : undefined;
  return terms.length || scopeStatus ? { heading, summary: clean, terms, scopeStatus } : undefined;
}
