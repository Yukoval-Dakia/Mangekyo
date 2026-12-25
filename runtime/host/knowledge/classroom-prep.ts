import { classroomPrepPrompt } from '@mangekyo/teaching/teaching-skills';
import {
  AgentError, cleanText, EmptyStructuredResponseError, evidenceLocator, expandEvidence, isRecord, previewEvidence,
  PromptComposer, runStructuredSkill,
  sha256Hex, verifyEvidenceQuote,
  type EvidenceWindow, type EvidenceLocator, type StructuredSkillSpec, type StructuredRunOptions, type StructuredReceipt,
} from '@mangekyo/executor-agent-platform';
import { isLocalZeroCostProvider, type BackgroundLlmTransport } from '@mangekyo/teaching/authoring-shared';
import { DEFAULT_IDLE_MS, DEFAULT_TTFT_MS, ProviderTransportFailure } from '@mangekyo/executor-llm-transport';
import { validateMkxIllustration } from '@mangekyo/presentation-runtime/mkx';
import { withActivityProgressPulse } from '@mangekyo/temporal';
import {
  factId, isExternalSourceTransientError, isExternalSourceUnconfirmed, isFactUnavailable, parseManifest, readAvailable, readLearnerClock,
  recordCompletedEffect, revalidateManifest, snapshotFactReaders, stableId,
  type AssembledLearnerContext, type Db, type DbTransaction, type ExternalSourceCheck, type FactSnapshot,
  type Json, type ReadTransaction, type Revision, type StalenessWatermarkCheck,
} from '@mangekyo/kernel/host-api';
import {
  buildDegradedHandoutBlocks, checkedLessonHandout, firstLessonSettings, isFirstClassroom,
} from '@mangekyo/module-activity/views/classroom';
import { normalizeHandoutBlockDraft } from '@mangekyo/module-activity/views/classroom-handout';
import { workspaceInput } from '@mangekyo/module-activity/views/workspace-entry-values';
import { readCarePause } from '@mangekyo/module-companion/views/care-pause';
import { authoringTransport, resolveAuthorizedProvider, type Settings } from '../core/endpoint-kit.ts';
import {
  confirmExternalSourceRead, createExternalSourceReader, externalSourceSendBasis,
} from '../core/external-source-host.ts';
import {
  purpose as teachingPurpose, RequestError, storageRead, studioHost, studioLearner, teachingRead,
} from '../core/identity.ts';
import { facultyModelBudget, type FacultySpendReservation } from '../core/faculty-model-budget.ts';
import { createLearnerContextAssembler } from './learner-context.ts';
import { unconfirmedLesson } from './classroom-authority.ts';
import { listMemoryHolds } from './memory-holds.ts';
import type { WorkspaceSourceRecipient } from './source-read.ts';

export type ClassroomPrepContextReceipt = {
  readonly surface: 'classroom_start';
  readonly digest: string;
  readonly witnesses: AssembledLearnerContext['witnesses'];
  readonly omissions: AssembledLearnerContext['omissions'];
  readonly staleFallbackUsed: boolean;
  readonly watermark: readonly StalenessWatermarkCheck[];
  readonly totalEstimatedTokens: number;
  readonly hasPersonalRecall?: boolean;
};

export type ClassroomPrepSkillInput = {
  readonly topic: string; readonly minutes: number; readonly conceptId?: string; readonly rationale?: string;
  readonly currentLearningObject?: { readonly title: string; readonly content: string } |
    { readonly title: string; readonly reading: EvidenceWindow; readonly expandable: boolean };
  readonly studySteps?: readonly string[];
  readonly isDay1FirstLesson?: boolean; readonly maxBlocks?: number; readonly targetMinutes?: number;
  readonly assembledContext?: AssembledLearnerContext;
};
export type PreparedClassroomHandout = {
  readonly receipts?: readonly StructuredReceipt[];
  readonly reading?: import('@mangekyo/module-activity/views/classroom-handout').HandoutReading;
  readonly context?: ClassroomPrepContextReceipt;
  readonly blocks: readonly Record<string, unknown>[]; readonly source: 'caller' | 'model' | 'fallback';
  readonly reason?: string; readonly model?: string; readonly isDay1FirstLesson?: boolean; readonly targetMinutes?: number;
};
export type PrepareClassroomHandoutOptions = {
  readonly intro?: boolean;
  readonly userAsync?: boolean;
  readonly material?: { readonly window: EvidenceWindow; expand(locator: EvidenceLocator): Promise<EvidenceWindow> };
  readonly db?: Db; readonly requestId?: string; readonly signal?: AbortSignal;
  readonly loadProvider?: () => Promise<Settings | null>;
  readonly fetch?: typeof fetch; readonly transport?: BackgroundLlmTransport; readonly timeoutMs?: number;
  readonly reserveFacultySpend?: FacultySpendReservation;
  readonly maySend?: WorkspaceSourceRecipient;
  readonly tokenBudgetOverride?: number;
  readonly context?: AssembledLearnerContext;
};

class ContextInvalidatedError extends Error {}

export const CLASSROOM_PREP_CONTEXT_LABEL = 'local:classroom-prep-context';

export function projectClassroomPrepContextReceipt(
  context: AssembledLearnerContext,
): ClassroomPrepContextReceipt {
  const hasPersonalRecall = context.blocks.some(
    b => (b.id === 'B6' || b.id === 'B7') && b.renderedText.trim().length > 0,
  );
  return {
    surface: 'classroom_start',
    digest: context.digest,
    witnesses: context.witnesses,
    omissions: context.omissions,
    staleFallbackUsed: context.staleFallbackUsed,
    watermark: context.watermark,
    totalEstimatedTokens: context.totalEstimatedTokens,
    ...(hasPersonalRecall ? { hasPersonalRecall } : {}),
  };
}

export async function recordClassroomPrepContextReceipt(
  tx: DbTransaction,
  params: {
    readonly ownerId: string;
    readonly stepKey: string;
    readonly path: 'start' | 'prep' | 'reprepare';
    readonly outcome: 'model' | 'fallback';
    readonly reason?: string | undefined;
    readonly receipt?: ClassroomPrepContextReceipt | undefined;
  },
): Promise<void> {
  const input = {
    path: params.path,
    outcome: params.outcome,
    ...(params.reason ? { reason: params.reason } : {}),
  } as Json;
  const result = {
    surface: 'classroom_start' as const,
    ...(params.receipt ?? { witnesses: [], omissions: [] }),
    path: params.path,
    outcome: params.outcome,
    ...(params.reason ? { reason: params.reason } : {}),
  } as Json;
  await tx.withLearnerWrite(tick =>
    recordCompletedEffect(tx, tick, {
      ownerKind: 'session',
      ownerId: params.ownerId,
      stepKey: params.stepKey,
      label: CLASSROOM_PREP_CONTEXT_LABEL,
      input,
      result,
    }),
  );
}

export async function assembleClassroomStartContext(
  tx: ReadTransaction,
  params: {
    readonly topic: string;
    readonly rationale?: string;
    readonly conceptIds?: readonly string[];
    readonly currentObject?: { readonly id: string; readonly rev: number; readonly kind: string };
    readonly maySend: WorkspaceSourceRecipient;
    readonly tokenBudgetOverride?: number;
    readonly now?: string;
    readonly timeZone?: string;
  },
): Promise<{ readonly context: AssembledLearnerContext; readonly facts: readonly FactSnapshot[] }> {
  const now = params.now ?? new Date().toISOString();
  const timeZone = params.timeZone ?? (Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai');
  const carePaused = (await readCarePause(storageRead(tx), factId(stableId('care-pause', tx.learner)))).active;
  const query = [params.topic, params.rationale].filter(Boolean).join(' ');
  const concepts = [...new Set((params.conceptIds ?? []).filter(id => validConceptId(id)))];
  const context = await createLearnerContextAssembler(tx, {
    companionRecall: {
      carePaused, maySend: params.maySend, workspace: true, scene: 'classroom_prep', concepts,
    },
  }).assemble({
    surface: 'classroom_start',
    privacyProfile: 'standard',
    purposeMask: ['teaching'],
    ...(query ? { query } : {}),
    ...(concepts.length ? { anchorIds: concepts } : {}),
    ...(params.currentObject ? { currentObject: params.currentObject } : {}),
    recipientCheck: async fact => params.maySend(fact),
    now,
    timeZone,
    ...(params.tokenBudgetOverride !== undefined ? { tokenBudgetOverride: params.tokenBudgetOverride } : {}),
  });
  const reader = teachingRead(tx);
  const facts: FactSnapshot[] = [];
  for (const w of context.witnesses) {
    const mode = w.mode ?? 'following';
    const opened = await readAvailable(() =>
      reader.fact(factId(w.id), mode === 'pinned' ? { mode: 'pinned', rev: w.rev as Revision } : { mode: 'following' }),
    );
    if (opened) facts.push(opened);
  }
  return { context, facts };
}

export async function verifyClassroomStartContext(
  tx: ReadTransaction,
  context:
    | (Pick<AssembledLearnerContext, 'witnesses'> & {
        readonly blocks?: AssembledLearnerContext['blocks'];
        readonly hasPersonalRecall?: boolean;
      })
    | undefined,
  maySend: WorkspaceSourceRecipient,
  check?: ExternalSourceCheck,
): Promise<boolean> {
  if (!context) return true;
  const hasPersonalRecall = Boolean(
    context.hasPersonalRecall || context.blocks?.some(b => (b.id === 'B6' || b.id === 'B7') && b.renderedText.trim()),
  );
  if (hasPersonalRecall) {
    const paused = (await readCarePause(storageRead(tx), factId(stableId('care-pause', tx.learner)))).active;
    if (paused) return false;
  }
  if (!context.witnesses.length) return true;
  const held = await listMemoryHolds(tx);
  if (context.witnesses.some(w => held.has(w.id))) return false;
  const inputs = context.witnesses.map(workspaceInput);
  const manifest = parseManifest({
    version: 1,
    learner: tx.learner,
    purpose: teachingPurpose,
    gatherTick: await readLearnerClock(tx),
    inputs,
  });
  if ((await revalidateManifest(tx, manifest)).kind !== 'valid') return false;
  const base = snapshotFactReaders(tx)(teachingPurpose, maySend);
  await base.preloadFollowing(inputs.filter(i => i.mode === 'following').map(i => i.id));
  const reader = check
    ? createExternalSourceReader(tx, { purpose: teachingPurpose, base, recipient: maySend, check })
    : base;
  try {
    for (const [i, input] of inputs.entries()) {
      const w = context.witnesses[i]!;
      const reopened = await readAvailable(() => reader.reopen({ ...input, type: w.type }));
      if (!reopened || !maySend(reopened)) return false;
    }
    await externalSourceSendBasis(tx, context.witnesses, maySend, check);
  } catch (error) {
    if (isExternalSourceUnconfirmed(error)) throw unconfirmedLesson();
    if (isExternalSourceTransientError(error) || isFactUnavailable(error)) return false;
    throw error;
  }
  return true;
}

const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
export const validConceptId = (raw: unknown): string | undefined =>
  typeof raw === 'string' && ULID_RE.test(raw.trim()) ? raw.trim() : undefined;
const clampInt = (raw: unknown, lo: number, hi: number, fallback: number): number =>
  typeof raw === 'number' && Number.isInteger(raw) ? Math.max(lo, Math.min(hi, raw)) : fallback;
class DraftIssue extends Error {
  constructor(readonly code: 'block' | 'diagram' | 'question' | 'oral' | 'layout' | 'evidence', message: string) {
    super(message);
  }
}

// JSON numbers are unambiguous here only for a safe integer in a short
// answer key. Never coerce units, choice indices, fractions or rubric text.
function normalizeObjectiveKey(raw: Record<string, unknown>) {
  if (raw.kind !== 'question' || !isRecord(raw.snapshot) || raw.snapshot.kind !== 'short-answer' ||
    !isRecord(raw.gradingKey) || typeof raw.gradingKey.expected !== 'number') return raw;
  if (!Number.isSafeInteger(raw.gradingKey.expected)) throw new Error('invalid_numeric_key');
  return { ...raw, gradingKey: { ...raw.gradingKey, expected: String(raw.gradingKey.expected) } };
}

function toDraftBlock(raw: unknown, index: number, conceptId?: string): Record<string, unknown> {
  const fallbackId = 'blk-' + (index + 1);
  if (!isRecord(raw)) throw new DraftIssue('block', `blocks[${index}] 需要一个完整的讲义块。`);
  if (raw.id !== undefined && (typeof raw.id !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(raw.id)))
    throw new DraftIssue('block', `blocks[${index}].id 请使用唯一的短标识，或省略 id。`);
  try {
    const n = normalizeHandoutBlockDraft(normalizeObjectiveKey(raw), fallbackId);
    const oral = n.teachBack ? { teachBack: n.teachBack } : {};
    if (n.kind === 'explanation') {
      const cid = validConceptId(n.conceptId) ?? conceptId;
      return { id: n.id, kind: 'explanation', title: n.title, markdown: n.markdown, ...oral, ...(cid ? { conceptId: cid } : {}) };
    }
    if (n.kind === 'question') {
      const cid = validConceptId(n.snapshot.conceptId) ?? conceptId;
      const { conceptId: _rawCid, ...snapRest } = n.snapshot;
      const snapshot = cid ? { ...snapRest, conceptId: cid } : snapRest;
      return { id: n.id, kind: 'question', title: n.title, snapshot, ...(n.gradingKey ? { gradingKey: n.gradingKey } : {}) };
    }
    if (n.kind === 'mkx') {
      const illustrated = validateMkxIllustration(n.source);
      if (!illustrated.ok) throw new Error(illustrated.error);
      return { id: n.id, kind: n.kind, title: n.title, source: n.source, fallback: n.fallback, ...oral };
    }
    throw new Error('unsupported');
  } catch {
    const field = raw.kind === 'mkx' ? 'source 或 fallback 无法呈现，修复图解或改为完整文字讲解。'
      : raw.kind === 'question' ? '请核对 snapshot、选项与 gradingKey。' : '请核对 kind、title 和 markdown。';
    const code = raw.kind === 'mkx' ? 'diagram' : raw.kind === 'question' ? 'question' : 'block';
    throw new DraftIssue(code, `blocks[${index}] ${field}`);
  }
}

function attachOralPrompt(parsed: Record<string, unknown>[], teachBack: unknown, after: unknown) {
  const positioned = parsed.filter(b => b.teachBack !== undefined);
  if (positioned.length) {
    if (positioned.length === 1 && teachBack === undefined && after === undefined) return parsed;
    throw new DraftIssue('oral', '请只保留一次口头复述，标明它对应的讲解或图解。');
  }
  if (typeof teachBack !== 'string' || !teachBack.trim() || teachBack.length > 360)
    throw new DraftIssue('oral', '请单独给出一句口头复述邀请 teachBack。');
  const anchor = parsed.find(block => (block.kind === 'explanation' || block.kind === 'mkx') &&
    (after === undefined || after === block.id));
  if (!anchor) throw new DraftIssue('oral', 'teachBackAfter 必须指向讲解或图解块。');
  return parsed.map(block => block === anchor ? { ...block, teachBack: teachBack.trim() } : block);
}

export const classroomPrepSkill: StructuredSkillSpec<ClassroomPrepSkillInput, readonly Record<string, unknown>[]> = {
  id: 'classroom-prep-v1', mode: 'background', retryOnEmpty: 1, retryOnTruncated: true, autoRepairRounds: 1,
  buildPrompt: input => {
    const { assembledContext, ...taskInput } = input;
    const contextMessages = assembledContext
      ? PromptComposer.fromAssembledContext(assembledContext, { layer0: '', includeDate: false })
          .systemMessages.filter(m => m.content.trim().length > 0)
          .map(m => ({ role: 'system' as const, content: m.content, ...(m.cache ? { cache: m.cache } : {}) }))
      : [];
    return [
      { role: 'system', content: classroomPrepPrompt(input.isDay1FirstLesson,
        Boolean(input.currentLearningObject && 'reading' in input.currentLearningObject)) },
      ...contextMessages,
      { role: 'user', content: '请为以下课堂任务生成结构化讲义 JSON：\n' + JSON.stringify(taskInput) },
    ];
  },
  parse(extracted, _rawText, input) {
    const material = input.currentLearningObject;
    if (material && 'reading' in material && !verifyEvidenceQuote(material.reading, extracted.evidence))
      throw new DraftIssue('evidence', 'evidence 需含材料 ref、rev 与唯一定位的逐字引文 quote，重句需给出准确 start。');
    if (!Array.isArray(extracted.blocks)) throw new DraftIssue('layout', '备课输出缺少 blocks 数组。');
    const maxBlocks = input.isDay1FirstLesson
      ? Math.max(2, Math.min(3, input.maxBlocks ?? 3))
      : Math.max(2, Math.min(8, input.maxBlocks ?? 8));
    if (extracted.blocks.length > maxBlocks) throw new DraftIssue('layout', `请在 ${maxBlocks} 块内重新安排，保留独立检验。`);
    const parsed = extracted.blocks.map((item, idx) => toDraftBlock(item, idx, input.conceptId));
    const needsOral = input.isDay1FirstLesson || extracted.teachBack !== undefined || extracted.teachBackAfter !== undefined;
    const blocks = needsOral || parsed.some(b => b.teachBack !== undefined)
      ? attachOralPrompt(parsed, extracted.teachBack, extracted.teachBackAfter) : parsed;
    try {
      checkedLessonHandout(blocks, maxBlocks);
    } catch (error) {
      throw new DraftIssue('layout', error instanceof Error ? error.message : '请核对讲义结构。');
    }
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
  const isDay1FirstLesson = options.intro ??
    (options.db ? await isLearnerDay1FirstLesson(options.db) : raw.isDay1FirstLesson === true);
  const topic = cleanText(raw.topic, 300) || '专题复习';
  const day1 = isDay1FirstLesson
    ? { isDay1FirstLesson: true as const, maxBlocks: clampInt(raw.maxBlocks, 2, 3, 3), targetMinutes: firstLessonSettings.minutes }
    : undefined;
  const minutes = day1 ? day1.targetMinutes : clampInt(raw.minutes, 3, 90, 20);
  const conceptId = validConceptId(raw.conceptId);
  const conceptIds = [
    ...new Set([
      ...(conceptId ? [conceptId] : []),
      ...(Array.isArray(raw.conceptIds)
        ? raw.conceptIds.map(validConceptId).filter((id): id is string => Boolean(id))
        : []),
    ]),
  ];
  const rawCurrent = isRecord(raw.currentObject) ? raw.currentObject : undefined;
  const selectedObject = rawCurrent && typeof rawCurrent.id === 'string' && typeof rawCurrent.rev === 'number' &&
    typeof rawCurrent.kind === 'string'
    ? { id: rawCurrent.id, rev: rawCurrent.rev, kind: rawCurrent.kind }
    : undefined;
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
  let assembled: AssembledLearnerContext | undefined = options.context;
  const fallback = (reason: string): PreparedClassroomHandout => ({
    ...(receipts.length && { receipts }),
    ...(assembled && { context: projectClassroomPrepContextReceipt(assembled) }),
    blocks: buildDegradedHandoutBlocks(topic, rationale, conceptId, isDay1FirstLesson),
    source: 'fallback', reason, ...day1Meta,
  });

  const route = options.loadProvider
    ? await resolveAuthorizedProvider({ task: 'preparation', background: true, loadProvider: options.loadProvider })
    : (await resolveAuthorizedProvider({ task: 'preparation', background: true }))
      ?? (await resolveAuthorizedProvider({ task: 'companion', background: true }));
  if (!route) return fallback('provider_unavailable');

  const backgroundCruise = raw.backgroundCruise === true;
  const budgetUsd = typeof raw.budgetUsd === 'number' && Number.isFinite(raw.budgetUsd) ? Math.max(0, raw.budgetUsd) : 0;
  if (backgroundCruise && budgetUsd <= 0 && !isLocalZeroCostProvider(route.provider)) return fallback('cruise_budget_zero');

  const maySend = options.maySend ?? route.maySend;
  if (!assembled && options.db) {
    try {
      const checked = await confirmExternalSourceRead(options.db, studioLearner, async (tx, check) => {
        const res = await assembleClassroomStartContext(tx, {
          topic,
          ...(rationale ? { rationale } : {}),
          ...(conceptIds.length ? { conceptIds } : {}),
          ...(selectedObject ? { currentObject: selectedObject } : {}),
          maySend,
          ...(options.tokenBudgetOverride !== undefined
            ? { tokenBudgetOverride: options.tokenBudgetOverride }
            : {}),
        });
        return {
          ok: await verifyClassroomStartContext(tx, res.context, maySend, check),
          context: res.context,
        };
      });
      assembled = checked.context;
      if (!checked.ok) return fallback('context_invalidated');
    } catch (error) {
      options.signal?.throwIfAborted();
      if (isExternalSourceUnconfirmed(error)) throw unconfirmedLesson();
      if (!isFactUnavailable(error)) throw error;
      return fallback('context_invalidated');
    }
  }
  const hasRenderedContext = Boolean(assembled?.blocks.some(b => b.renderedText.trim().length > 0));
  let contextFailure: unknown;
  const verifyContext = async () => {
    if (!assembled || !options.db) return;
    try {
      const valid = await confirmExternalSourceRead(options.db, studioLearner, (tx, check) =>
        verifyClassroomStartContext(tx, assembled, maySend, check),
      );
      if (!valid) throw new ContextInvalidatedError();
    } catch (error) {
      // The transport wraps fetch failures. Keep authority failures separate from provider outages.
      contextFailure = isExternalSourceUnconfirmed(error) ? unconfirmedLesson() : error;
      throw contextFailure;
    }
  };

  const baseTransport = options.transport ?? (backgroundCruise
    ? facultyModelBudget(budgetUsd, options.reserveFacultySpend)(route.provider.activeProviderId, async () => {
      options.signal?.throwIfAborted();
      await route.authorize?.();
    })
    : undefined);
  const asyncLesson = options.userAsync && !day1 && !backgroundCruise;
  const send = baseTransport ?? authoringTransport;
  let received = false;
  const tracked: BackgroundLlmTransport = async (endpoint, body, key, id, hooks, provider, signal) => {
    received = false;
    if (baseTransport) await verifyContext();
    return send(endpoint, body, key, id, {
      ...hooks,
      onActivity() { received = true; hooks.onActivity?.(); },
    }, provider, signal);
  };
  const transport = send.ownsWatchdog ? Object.assign(tracked, { ownsWatchdog: true }) : tracked;
  const baseFetch = options.fetch ?? fetch;
  const guardedFetch: typeof fetch | undefined = assembled && options.db
    ? async (url, init) => {
        await verifyContext();
        return baseFetch(url, init);
      }
    : options.fetch;

  const timeoutMs = options.timeoutMs ?? (asyncLesson ? 180_000 : 90_000);
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  try {
    const skillInput: ClassroomPrepSkillInput = {
      ...(studySteps.length ? { studySteps } : {}),
      topic, minutes, ...(conceptId ? { conceptId } : {}), ...(rationale ? { rationale } : {}),
      ...(currentLearningObject ? { currentLearningObject } : {}),
      ...(hasRenderedContext && assembled ? { assembledContext: assembled } : {}),
      ...(day1 ?? {}),
    };
    const { output: blocks, usage, reading } = await withActivityProgressPulse(
      () => prepareFromMaterial(skillInput, {
        provider: route.provider, timeoutMs, signal, transport,
        ...(asyncLesson && { ttftMs: DEFAULT_TTFT_MS, idleMs: DEFAULT_IDLE_MS }),
        ...(guardedFetch && { fetch: guardedFetch }), maxRetries: 0,
        onReceipt: row => receipts.push(row),
        claimRecovery() {
          if (recovered) return false;
          recovered = true;
          return true;
        },
        ...(options.requestId ? { requestId: options.requestId } : {}),
      }, material),
      { ...(options.signal ? { signal: options.signal } : {}) },
    );
    await verifyContext();
    signal.throwIfAborted();
    return {
      blocks, source: 'model', receipts,
      ...(usage.reportedModel ? { model: usage.reportedModel } : {}), ...day1Meta,
      ...(assembled && { context: projectClassroomPrepContextReceipt(assembled) }),
      ...(reading && options.material && { reading }),
    };
  } catch (error) {
    options.signal?.throwIfAborted();
    if (contextFailure instanceof ContextInvalidatedError || isFactUnavailable(contextFailure)) return fallback('context_invalidated');
    if (contextFailure) throw contextFailure;
    if (isExternalSourceUnconfirmed(error)) throw unconfirmedLesson();
    if (error instanceof RequestError) throw error;
    if (backgroundCruise && error instanceof Error && error.cause instanceof RequestError) throw error.cause;
    if (deadline.aborted) return fallback('total_timeout');
    if (error instanceof DraftIssue) return fallback('draft_' + error.code);
    if (error instanceof EmptyStructuredResponseError) return fallback('empty_response');
    if (error instanceof AgentError) {
      if (error.code === 'timeout') return fallback(received ? 'stream_idle_timeout' : 'first_byte_timeout');
      if (error.cause instanceof ProviderTransportFailure && error.cause.httpStatus === 402) return fallback('budget_exceeded');
      if (error.code === 'model_failed' && !error.cause && receipts.length) return fallback('invalid_structure');
      return fallback(error.code);
    }
    return fallback('model_failed');
  }
}
