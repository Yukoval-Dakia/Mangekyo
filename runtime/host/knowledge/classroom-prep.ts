import { classroomPrepPrompt } from '@mangekyo/teaching/teaching-skills';
import {
  cleanText, evidenceLocator, expandEvidence, isRecord, previewEvidence, runStructuredSkill, sha256Hex, verifyEvidenceQuote,
  type EvidenceWindow, type EvidenceLocator, type StructuredSkillSpec, type StructuredRunOptions, type StructuredReceipt,
} from '@mangekyo/executor-agent-platform';
import { isLocalZeroCostProvider, type BackgroundLlmTransport } from '@mangekyo/teaching/authoring-shared';
import { withActivityProgressPulse } from '@mangekyo/temporal';
import type { Db } from '@mangekyo/kernel/host-api';
import {
  buildDegradedHandoutBlocks, firstLessonSettings, isFirstClassroom, trimDay1Blocks,
} from '@mangekyo/module-activity/views/classroom';
import { normalizeHandoutBlockDraft } from '@mangekyo/module-activity/views/classroom-handout';
import { resolveAuthorizedProvider, type Settings } from '../core/endpoint-kit.ts';
import { RequestError, studioHost } from '../core/identity.ts';
import { facultyModelBudget, type FacultySpendReservation } from '../core/faculty-model-budget.ts';

export type ClassroomPrepSkillInput = {
  readonly topic: string; readonly minutes: number; readonly conceptId?: string; readonly rationale?: string;
  readonly currentLearningObject?: { readonly title: string; readonly content: string } |
    { readonly title: string; readonly reading: EvidenceWindow; readonly expandable: boolean };
  readonly studySteps?: readonly string[];
  readonly isDay1FirstLesson?: boolean; readonly maxBlocks?: number; readonly targetMinutes?: number;
};
export type PreparedClassroomHandout = {
  readonly receipts?: readonly StructuredReceipt[];
  readonly reading?: import('@mangekyo/module-activity/views/classroom-handout').HandoutReading;
  readonly blocks: readonly Record<string, unknown>[]; readonly source: 'caller' | 'model' | 'fallback';
  readonly reason?: string; readonly model?: string; readonly isDay1FirstLesson?: boolean; readonly targetMinutes?: number;
};
export type PrepareClassroomHandoutOptions = {
  readonly material?: { readonly window: EvidenceWindow; expand(locator: EvidenceLocator): Promise<EvidenceWindow> };
  readonly db?: Db; readonly requestId?: string; readonly signal?: AbortSignal;
  readonly loadProvider?: () => Promise<Settings | null>;
  readonly fetch?: typeof fetch; readonly transport?: BackgroundLlmTransport; readonly timeoutMs?: number;
  readonly reserveFacultySpend?: FacultySpendReservation;
};

const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
export const validConceptId = (raw: unknown): string | undefined =>
  typeof raw === 'string' && ULID_RE.test(raw.trim()) ? raw.trim() : undefined;
const clampInt = (raw: unknown, lo: number, hi: number, fallback: number): number =>
  typeof raw === 'number' && Number.isInteger(raw) ? Math.max(lo, Math.min(hi, raw)) : fallback;
class DraftIssue extends Error {
  constructor(readonly code: 'layout' | 'evidence', message: string) {
    super(message);
  }
}

function toDraftBlock(raw: unknown, fallbackId: string, conceptId?: string): Record<string, unknown> | null {
  if (!isRecord(raw)) return null;
  try {
    const n = normalizeHandoutBlockDraft(raw, fallbackId);
    if (n.kind === 'explanation') {
      const cid = validConceptId(n.conceptId) ?? conceptId;
      return { id: n.id, kind: 'explanation', title: n.title, markdown: n.markdown, ...(cid ? { conceptId: cid } : {}) };
    }
    if (n.kind === 'question') {
      const cid = validConceptId(n.snapshot.conceptId) ?? conceptId;
      const { conceptId: _rawCid, ...snapRest } = n.snapshot;
      const snapshot = cid ? { ...snapRest, conceptId: cid } : snapRest;
      return { id: n.id, kind: 'question', title: n.title, snapshot, ...(n.gradingKey ? { gradingKey: n.gradingKey } : {}) };
    }
    if (n.kind === 'mkx') return { id: n.id, kind: n.kind, title: n.title, source: n.source, fallback: n.fallback };
    return null;
  } catch {
    return null;
  }
}

export const classroomPrepSkill: StructuredSkillSpec<ClassroomPrepSkillInput, readonly Record<string, unknown>[]> = {
  id: 'classroom-prep-v1', mode: 'background', retryOnEmpty: 1, retryOnTruncated: true, autoRepairRounds: 1,
  buildPrompt: input => [
    { role: 'system', content: classroomPrepPrompt(input.isDay1FirstLesson,
      Boolean(input.currentLearningObject && 'reading' in input.currentLearningObject)) },
    { role: 'user', content: '请为以下课堂任务生成结构化讲义 JSON：\n' + JSON.stringify(input) },
  ],
  parse(extracted, _rawText, input) {
    const material = input.currentLearningObject;
    if (material && 'reading' in material && !verifyEvidenceQuote(material.reading, extracted.evidence))
      throw new DraftIssue('evidence', 'evidence 需含材料 ref、rev 与唯一定位的逐字引文 quote，重句需给出准确 start。');
    if (!Array.isArray(extracted.blocks)) throw new DraftIssue('layout', '备课输出缺少 blocks 数组。');
    const maxBlocks = input.isDay1FirstLesson
      ? Math.max(2, Math.min(3, input.maxBlocks ?? 3))
      : Math.max(2, Math.min(8, input.maxBlocks ?? 8));
    const parsed = extracted.blocks.slice(0, 8)
      .map((item, idx) => toDraftBlock(item, `blk-${idx + 1}`, input.conceptId))
      .filter((b): b is Record<string, unknown> => b !== null);
    const blocks = input.isDay1FirstLesson ? trimDay1Blocks(parsed, maxBlocks) : parsed.slice(0, maxBlocks);
    if (blocks.length < 2 || !blocks.some(b => b.kind === 'explanation') || !blocks.some(b => b.kind === 'question')) {
      throw new DraftIssue('layout', '备课讲义至少需要一个讲解块与一个随堂检验题块。');
    }
    if (new Set(blocks.map(b => b.id)).size !== blocks.length) throw new DraftIssue('layout', '讲义块标识重复。');
    return blocks;
  },
};

function suppliedMaterial(content: string) {
  const window = previewEvidence({ ref: 'input-' + sha256Hex(content).slice(0, 16), rev: 1 }, content, 1200);
  return { window, async expand(locator: EvidenceLocator) { return expandEvidence(window, content, locator, 3000); } };
}

async function prepareFromMaterial(
  input: ClassroomPrepSkillInput, run: StructuredRunOptions, source: PrepareClassroomHandoutOptions['material'],
) {
  const material = input.currentLearningObject;
  if (!source || !material || !('reading' in material)) {
    return { ...await runStructuredSkill(classroomPrepSkill, input, run), reading: undefined };
  }
  const receipt = (reading: EvidenceWindow, evidence: unknown) => {
    const quote = verifyEvidenceQuote(reading, evidence);
    if (!quote) throw new Error('请核对引文。');
    const { ref, rev, totalChars } = reading;
    const parts: { start: number; end: number }[] = [];
    for (const { start, end } of reading.parts) {
      const last = parts.at(-1);
      if (last && last.end === start) last.end = end;
      else parts.push({ start, end });
    }
    return {
      ref, rev, totalChars, parts,
      quote: { start: quote.start, end: quote.end },
    };
  };
  const first = await runStructuredSkill({
    ...classroomPrepSkill,
    parse(value, raw, request, phase) {
      if (value.open === undefined) return {
        blocks: classroomPrepSkill.parse(value, raw, request, phase), reading: receipt(material.reading, value.evidence),
      };
      if (Object.keys(value).length !== 1) throw new Error('展开与交付分开进行。');
      return { next: evidenceLocator(value.open, material.reading) };
    },
  }, input, run);
  if (first.output.blocks) return { ...first, output: first.output.blocks, reading: first.output.reading };
  const selected = await source.expand(first.output.next);
  if (selected === material.reading || selected.ref !== material.reading.ref || selected.rev !== material.reading.rev ||
      selected.parts.reduce((n, p) => n + p.text.length, 0) > 3000) throw new Error('没有获准的新片段。');
  const final = await runStructuredSkill({
    ...classroomPrepSkill,
    parse(value, raw, request, phase) {
      const blocks = classroomPrepSkill.parse(value, raw, request, phase);
      return { blocks, reading: receipt(selected, value.evidence) };
    },
  }, {
    ...input, currentLearningObject: { title: material.title, reading: selected, expandable: false },
  }, { ...run, ...(run.requestId && { requestId: run.requestId + '-read' }) });
  return { ...final, output: final.output.blocks, reading: final.output.reading };
}

export async function isLearnerDay1FirstLesson(db: Db): Promise<boolean> {
  return studioHost(db).snapshot(isFirstClassroom);
}

export async function prepareClassroomHandout(
  raw: Record<string, unknown>, options: PrepareClassroomHandoutOptions = {},
): Promise<PreparedClassroomHandout> {
  if (Array.isArray(raw.blocks) && raw.blocks.length > 0) {
    return { blocks: raw.blocks as readonly Record<string, unknown>[], source: 'caller' };
  }
  const isDay1FirstLesson = options.db ? await isLearnerDay1FirstLesson(options.db) : raw.isDay1FirstLesson === true;
  const topic = cleanText(raw.topic, 300) || '专题复习';
  const day1 = isDay1FirstLesson
    ? { isDay1FirstLesson: true as const, maxBlocks: clampInt(raw.maxBlocks, 2, 3, 3), targetMinutes: firstLessonSettings.minutes }
    : undefined;
  const minutes = day1 ? day1.targetMinutes : clampInt(raw.minutes, 5, 90, 20);
  const conceptId = validConceptId(raw.conceptId);
  const rationale = typeof raw.rationale === 'string' && raw.rationale.trim() ? cleanText(raw.rationale, 320) : undefined;
  const rawObject = isRecord(raw.currentLearningObject) ? raw.currentLearningObject : undefined;
  const objectContent = typeof rawObject?.content === 'string' ? rawObject.content : '';
  const material = options.material ?? (objectContent.length > 3000 ? suppliedMaterial(objectContent) : undefined);
  const objectTitle = cleanText(rawObject?.title, 200) || topic;
  const currentLearningObject = material ? { title: objectTitle, reading: material.window, expandable: true }
    : objectContent.trim() ? { title: objectTitle, content: objectContent } : undefined;
  const studySteps = Array.isArray(raw.studySteps) ? raw.studySteps.slice(0, 12).map(s => cleanText(s, 180)).filter(Boolean) : [];
  const day1Meta = day1 ? { isDay1FirstLesson: true as const, targetMinutes: day1.targetMinutes } : {};
  const receipts: StructuredReceipt[] = [];
  let recovered = false;
  const fallback = (reason: string): PreparedClassroomHandout => ({
    ...(receipts.length && { receipts }),
    blocks: buildDegradedHandoutBlocks(topic, rationale, conceptId, isDay1FirstLesson), source: 'fallback', reason, ...day1Meta,
  });

  const route = options.loadProvider
    ? await resolveAuthorizedProvider({ task: 'preparation', background: true, loadProvider: options.loadProvider })
    : (await resolveAuthorizedProvider({ task: 'preparation', background: true }))
      ?? (await resolveAuthorizedProvider({ task: 'companion', background: true }));
  if (!route) return fallback('provider_unavailable');

  const backgroundCruise = raw.backgroundCruise === true;
  const budgetUsd = typeof raw.budgetUsd === 'number' && Number.isFinite(raw.budgetUsd) ? Math.max(0, raw.budgetUsd) : 0;
  if (backgroundCruise && budgetUsd <= 0 && !isLocalZeroCostProvider(route.provider)) return fallback('cruise_budget_zero');

  const transport = options.transport ?? (backgroundCruise
    ? facultyModelBudget(budgetUsd, options.reserveFacultySpend)(route.provider.activeProviderId, async () => {
      options.signal?.throwIfAborted();
      await route.authorize?.();
    })
    : undefined);

  try {
    const skillInput: ClassroomPrepSkillInput = {
      ...(studySteps.length ? { studySteps } : {}),
      topic, minutes, ...(conceptId ? { conceptId } : {}), ...(rationale ? { rationale } : {}),
      ...(currentLearningObject ? { currentLearningObject } : {}), ...(day1 ?? {}),
    };
    const timeoutMs = options.timeoutMs ?? 90_000;
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
    const { output: blocks, usage, reading } = await withActivityProgressPulse(
      () => prepareFromMaterial(skillInput, {
        provider: route.provider, timeoutMs, signal,
        ...(options.fetch && { fetch: options.fetch }), maxRetries: 0,
        onReceipt: row => receipts.push(row),
        claimRecovery() {
          if (recovered) return false;
          recovered = true;
          return true;
        },
        ...(options.requestId ? { requestId: options.requestId } : {}),
        ...(transport ? { transport } : {}),
      }, material),
      { ...(options.signal ? { signal: options.signal } : {}) },
    );
    return {
      blocks, source: 'model', receipts, ...(usage.reportedModel ? { model: usage.reportedModel } : {}), ...day1Meta,
      ...(reading && options.material && { reading }),
    };
  } catch (error) {
    options.signal?.throwIfAborted();
    if (backgroundCruise && error instanceof Error && error.cause instanceof RequestError) throw error.cause;
    return fallback(error instanceof DraftIssue ? 'draft_' + error.code : error instanceof Error ? error.name : 'model_failed');
  }
}
