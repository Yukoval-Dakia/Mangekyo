import { classroomPrepPrompt } from '@mangekyo/teaching/teaching-skills';
import { cleanText, isRecord, runStructuredSkill, type StructuredSkillSpec } from '@mangekyo/executor-agent-platform';
import { isLocalZeroCostProvider, type BackgroundLlmTransport } from '@mangekyo/teaching/authoring-shared';
import { withActivityProgressPulse } from '@mangekyo/temporal';
import type { Db } from '@mangekyo/kernel/host-api';
import {
  buildDegradedHandoutBlocks, DAY1_PREP_RULES, firstLessonSettings, isFirstClassroom, trimDay1Blocks,
} from '@mangekyo/module-activity/views/classroom';
import { normalizeHandoutBlockDraft } from '@mangekyo/module-activity/views/classroom-handout';
import { resolveAuthorizedProvider, type Settings } from '../core/endpoint-kit.ts';
import { RequestError, studioHost } from '../core/identity.ts';
import { facultyModelBudget, type FacultySpendReservation } from '../core/faculty-model-budget.ts';

export type ClassroomPrepSkillInput = {
  readonly topic: string; readonly minutes: number; readonly conceptId?: string; readonly rationale?: string;
  readonly currentLearningObject?: { readonly title: string; readonly content: string };
  readonly studySteps?: readonly string[];
  readonly isDay1FirstLesson?: boolean; readonly maxBlocks?: number; readonly targetMinutes?: number;
};
export type PreparedClassroomHandout = {
  readonly blocks: readonly Record<string, unknown>[]; readonly source: 'caller' | 'model' | 'fallback';
  readonly reason?: string; readonly model?: string; readonly isDay1FirstLesson?: boolean; readonly targetMinutes?: number;
};
export type PrepareClassroomHandoutOptions = {
  readonly db?: Db; readonly requestId?: string; readonly signal?: AbortSignal;
  readonly loadProvider?: () => Promise<Settings | null>;
  readonly transport?: BackgroundLlmTransport; readonly timeoutMs?: number;
  readonly reserveFacultySpend?: FacultySpendReservation;
};

const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const validConceptId = (raw: unknown): string | undefined =>
  typeof raw === 'string' && ULID_RE.test(raw.trim()) ? raw.trim() : undefined;
const clampInt = (raw: unknown, lo: number, hi: number, fallback: number): number =>
  typeof raw === 'number' && Number.isInteger(raw) ? Math.max(lo, Math.min(hi, raw)) : fallback;
function prepareArtifactDraft(raw: Record<string, unknown>, fallbackId: string): Record<string, unknown> {
  if (raw.kind !== 'artifact' || !isRecord(raw.view)) return raw;
  const v = raw.view;
  const title = cleanText(v.title ?? raw.title, 180) || '交互图解';
  const id = typeof v.id === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(v.id.trim()) ? v.id.trim() : `art-${fallbackId}`;
  const revision = typeof v.revision === 'string' && v.revision.trim() ? v.revision.trim() : 'r1';
  const fallback = typeof v.fallback === 'string' && v.fallback.trim() ? v.fallback.trim() : title;
  return { ...raw, view: { ...v, version: v.version === 1 || v.version === 2 ? v.version : 2, id, revision, title, fallback } };
}

function toDraftBlock(raw: unknown, fallbackId: string, conceptId?: string): Record<string, unknown> | null {
  if (!isRecord(raw)) return null;
  try {
    const n = normalizeHandoutBlockDraft(prepareArtifactDraft(raw, fallbackId), fallbackId);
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
    return { id: n.id, kind: 'artifact', title: n.title, view: n.view, ...(n.mountId ? { mountId: n.mountId } : {}) };
  } catch (err) {
    if (!process.env.VITEST) {
      console.warn(`[classroom-prep] dropped invalid ${String(raw.kind ?? 'unknown')} block (${fallbackId}):`,
        err instanceof Error ? err.message : err);
    }
    return null;
  }
}

export const classroomPrepSkill: StructuredSkillSpec<ClassroomPrepSkillInput, readonly Record<string, unknown>[]> = {
  id: 'classroom-prep-v1', mode: 'background', retryOnEmpty: 1, retryOnTruncated: true, autoRepairRounds: 1,
  buildPrompt: input => [
    { role: 'system', content: classroomPrepPrompt(input.isDay1FirstLesson, DAY1_PREP_RULES) },
    { role: 'user', content: '请为以下课堂任务生成结构化讲义 JSON：\n' + JSON.stringify(input) },
  ],
  parse(extracted, _rawText, input) {
    if (!Array.isArray(extracted.blocks)) throw new Error('备课输出缺少 blocks 数组。');
    const maxBlocks = input.isDay1FirstLesson
      ? Math.max(2, Math.min(3, input.maxBlocks ?? 3))
      : Math.max(2, Math.min(8, input.maxBlocks ?? 8));
    const parsed = extracted.blocks.slice(0, 8)
      .map((item, idx) => toDraftBlock(item, `blk-${idx + 1}`, input.conceptId))
      .filter((b): b is Record<string, unknown> => b !== null);
    const blocks = input.isDay1FirstLesson ? trimDay1Blocks(parsed, maxBlocks) : parsed.slice(0, maxBlocks);
    if (blocks.length < 2 || !blocks.some(b => b.kind === 'explanation') || !blocks.some(b => b.kind === 'question')) {
      throw new Error('备课讲义至少需要一个讲解块与一个随堂检验题块。');
    }
    if (new Set(blocks.map(b => b.id)).size !== blocks.length) throw new Error('讲义块标识重复。');
    return blocks;
  },
};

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
  const objectContent = rawObject ? cleanText(rawObject.content, 3000) : '';
  const currentLearningObject = objectContent
    ? { title: cleanText(rawObject?.title, 200) || topic, content: objectContent }
    : undefined;
  const studySteps = Array.isArray(raw.studySteps) ? raw.studySteps.slice(0, 12).map(s => cleanText(s, 180)).filter(Boolean) : [];
  const day1Meta = day1 ? { isDay1FirstLesson: true as const, targetMinutes: day1.targetMinutes } : {};
  const fallbackFocus = rationale ?? (currentLearningObject ? `${currentLearningObject.title}\n${currentLearningObject.content}` : undefined);
  const fallback = (reason: string): PreparedClassroomHandout => ({
    blocks: buildDegradedHandoutBlocks(topic, fallbackFocus, conceptId, isDay1FirstLesson), source: 'fallback', reason, ...day1Meta,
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
    const { output: blocks, usage } = await withActivityProgressPulse(
      () => runStructuredSkill(classroomPrepSkill, skillInput, {
        provider: route.provider, timeoutMs, signal,
        ...(options.requestId ? { requestId: options.requestId } : {}),
        ...(transport ? { transport } : {}),
      }),
      { ...(options.signal ? { signal: options.signal } : {}) },
    );
    return { blocks, source: 'model', ...(usage.reportedModel ? { model: usage.reportedModel } : {}), ...day1Meta };
  } catch (error) {
    if (options.signal?.aborted) throw error;
    if (backgroundCruise && error instanceof Error && error.cause instanceof RequestError) throw error.cause;
    return fallback(error instanceof Error ? error.name : 'model_failed');
  }
}
