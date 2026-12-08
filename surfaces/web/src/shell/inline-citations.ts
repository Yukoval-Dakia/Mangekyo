import type { Turn, TurnWorkspaceWitness } from '../api';
import { isUlid } from '../shared/safe-values';

const CITE_PATTERN = /\[\[\s*cite\s*:([0-9A-HJKMNP-TV-Z]{26})\s*\]\]/gi;
const ANY_CITE_PATTERN = /\[\[\s*cite\s*:([^\]]*)\]\]/gi;
const EMPTY_FOOTNOTE_PATTERN = /\[\^\s*\]/g;
const CODE_SPLIT_PATTERN = /(```[\s\S]*?(?:```|$)|`[^`\n]*`)/g;
const PENDING_CITE_TAIL = /\[\[?\s*(?:c(?:i(?:t(?:e(?:\s*(?::[^\]\r\n]{0,64}\]?)?)?)?)?)?)?$/i;

const SKIP_WITNESS_TYPES = new Set([
  'activity.studyTurn', 'companion.researchSettings', 'companion.researchRequest',
  'plan.rule', 'plan.ruleRevision', 'companion.modelRoute', 'companion.usageLedger',
]);

const WITNESS_TYPE_LABELS: Record<string, string> = {
  'content.asset': '知识资产', 'content.textbookPage': '教材页', 'content.knowledgeEdge': '概念关系',
  'activity.textMaterial': '原件', 'activity.workbookPaper': '试卷', 'activity.workbookAttempt': '作答',
  'activity.workspaceEntry': '条目', 'activity.studyRecord': '学习记录', 'activity.organizerNote': '笔记',
  'companion.memoryAssertion': '记忆', 'companion.claim': '断言', 'companion.feedback': '回复',
  'learner.belief': '认知', 'learner.misconception': '错因', 'plan.goal': '目标', 'plan.task': '任务', 'predict.forecast': '预测',
};

const WITNESS_KIND_LABELS: Record<string, string> = {
  concept: '概念', question: '题目', discipline: '学科', method: '方法', archetype: '题型',
  note: '笔记', textbook: '教材', paper: '试卷', attempt: '作答', material: '原件', memory: '记忆', goal: '目标', misconception: '错因',
};

const typeLabel = (type: string | undefined) => (type ? (WITNESS_TYPE_LABELS[type] ?? type.split('.').at(-1) ?? '依据') : '依据');
const witnessBadge = (w: TurnWorkspaceWitness) => (w.kind?.trim() && WITNESS_KIND_LABELS[w.kind.trim()]) || typeLabel(w.type);

function witnessHref(w: TurnWorkspaceWitness): string | null {
  if (w.type === 'companion.memoryAssertion' || w.type === 'companion.claim' || w.type === 'learner.belief') return '/me?section=memory';
  if (w.type === 'plan.goal') return '/me?section=goals';
  if (!isUlid(w.id)) return null;
  const encoded = encodeURIComponent(w.id);
  if (w.type === 'activity.textMaterial') return `/materials/saved/${encoded}`;
  if (w.type === 'activity.workbookPaper') return `/papers/${encoded}`;
  return `/materials/records/${encoded}`;
}

export interface TurnBasisChip {
  readonly key: string;
  readonly badge: string;
  readonly label: string;
  readonly href: string | null;
  readonly id: string;
}

export interface IndexedCitation extends TurnBasisChip {
  readonly index: number;
}

export interface ResolvedTurnCitations {
  readonly byId: ReadonlyMap<string, IndexedCitation>;
  readonly cited: readonly IndexedCitation[];
  readonly background: readonly TurnBasisChip[];
  readonly all: readonly TurnBasisChip[];
}

function collectBasisChips(turn: Turn): TurnBasisChip[] {
  const titles = new Map<string, string>();
  for (const item of [...turn.reads, ...(turn.writes ?? [])]) {
    if (item.title?.trim() && !titles.has(item.id)) titles.set(item.id, item.title.trim());
  }
  const seen = new Set<string>();
  const coveredIds = new Set<string>();
  const chips: TurnBasisChip[] = [];

  for (const w of turn.workspaceBasis ?? []) {
    if (!w.id || (w.type && SKIP_WITNESS_TYPES.has(w.type))) continue;
    const key = `${w.id}:${w.rev ?? 0}`;
    if (seen.has(key)) continue;
    seen.add(key);
    coveredIds.add(w.id);
    chips.push({ key, id: w.id, badge: witnessBadge(w), label: w.title?.trim() || titles.get(w.id) || typeLabel(w.type), href: witnessHref(w) });
  }

  for (const item of turn.reads) {
    if (!item.title?.trim() || !isUlid(item.id) || coveredIds.has(item.id)) continue;
    coveredIds.add(item.id);
    chips.push({ key: `read:${item.id}`, id: item.id, badge: '读取', label: item.title.trim(), href: `/materials/records/${encodeURIComponent(item.id)}` });
  }
  return chips;
}

export function resolveTurnCitations(turn: Turn): ResolvedTurnCitations {
  const all = collectBasisChips(turn);
  const whitelist = new Map<string, TurnBasisChip>();
  for (const chip of all) if (!whitelist.has(chip.id)) whitelist.set(chip.id, chip);

  const byId = new Map<string, IndexedCitation>();
  const cited: IndexedCitation[] = [];
  const citedIds = new Set<string>();
  const segments = turn.message.split(CODE_SPLIT_PATTERN);

  for (let i = 0; i < segments.length; i += 2) {
    const segment = segments[i];
    if (!segment) continue;
    for (const match of segment.matchAll(CITE_PATTERN)) {
      const id = match[1]!;
      const chip = !citedIds.has(id) ? whitelist.get(id) : undefined;
      if (!chip) continue;
      const indexed: IndexedCitation = { ...chip, index: cited.length + 1 };
      byId.set(id, indexed);
      cited.push(indexed);
      citedIds.add(id);
    }
  }
  return { byId, cited, background: all.filter((chip) => !citedIds.has(chip.id)), all };
}

function mapOutsideCode(text: string, transform: (part: string) => string): string {
  if (!text.includes('[')) return text;
  return text.split(CODE_SPLIT_PATTERN).map((part, i) => (i % 2 ? part : transform(part))).join('');
}

export const stripPendingCiteTail = (text: string): string =>
  mapOutsideCode(text, (part) => part.replace(PENDING_CITE_TAIL, ''));

export const stripCitationsText = (text: string): string =>
  mapOutsideCode(text, (part) => part.replace(ANY_CITE_PATTERN, '').replace(EMPTY_FOOTNOTE_PATTERN, '').replace(PENDING_CITE_TAIL, ''));

export function transformCitationsToMarkdown(text: string, citations?: ReadonlyMap<string, IndexedCitation>): string {
  return mapOutsideCode(text, (part) =>
    part.replace(PENDING_CITE_TAIL, '').replace(EMPTY_FOOTNOTE_PATTERN, '').replace(ANY_CITE_PATTERN, (_whole, rawId: string) => {
      const id = rawId.trim();
      const entry = citations?.get(id);
      return entry ? `[${entry.index}](#mk-cite-${id})` : '';
    }),
  );
}
