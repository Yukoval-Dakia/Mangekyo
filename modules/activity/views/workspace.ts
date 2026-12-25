import { stripMkxToFallback } from '@mangekyo/presentation-runtime/mkx';
import { workspaceEntryKinds, type WorkspaceAccessRow as AccessRow } from './workspace-catalog.ts';
import type { FactSnapshot } from '@mangekyo/kernel';
import { intakeDocument, intakeFactType } from '@mangekyo/module-capture/views/intake-document';
import { assetBlockText, assetType, assetWorkspaceDisplay } from '@mangekyo/module-content/views/asset-contract';
import {
  parseTextbookPage, textbookPageFrom, textbookPageType, type TextbookBlockBody,
} from '@mangekyo/module-content/views/textbook-page';
import { cognitiveRebuttalType } from '@mangekyo/module-learner/views/cognitive-rebuttal-values';
import { studyMarkType } from '@mangekyo/module-learner/views/study-mark-values';
import { learnerPreferenceType, textbookDogEarActivity } from '@mangekyo/module-learner/views/understanding';
import { vocabCueType } from '@mangekyo/module-learner/views/vocab-cue-values';
import { vocabEncounterType } from '@mangekyo/module-learner/views/vocab-encounter';
import { workbookSelfEvaluationType } from '@mangekyo/module-learner/views/workbook-review-values';
import goalFact from '@mangekyo/module-plan/facts/goal';
import ruleFact from '@mangekyo/module-plan/facts/rule';
import taskFact from '@mangekyo/module-plan/facts/organizer-task';
import { campaignArcType } from '@mangekyo/module-plan/views/campaign-arc';
import { subjectPostureType } from '@mangekyo/module-plan/views/capacity-ledger';
import { planRuleDisplay } from '@mangekyo/module-plan/views/rules';
import { triagePolicyType } from '@mangekyo/module-plan/views/triage-policy';
import passageAnnotation from '../facts/passage-annotation.ts';
import { classroomFact, classroomType } from './classroom-values.ts';
import { materialType, textMaterial } from './library-values.ts';
import { organizerNote, organizerNoteType } from './organizer-note.ts';
import { posttestSubmissionType } from './retention-posttest.ts';
import { shadowObservation, shadowObservationType } from './shadow-observation-values.ts';
import { sourceReference, type SourceAnchorV1, type SourceRefV1 } from './source-values.ts';
import { isOwnWordsClaim, ownWordsClaimType, ownWordsClaimTypes } from './takeaway-values.ts';
import { allowsPurpose, factRefMeta, optionalRecord, tryOr } from './validation.ts';
import { studyRecord, studyRecordType } from './turn-values.ts';
import { workbookCorrection, workbookCorrectionType } from './workbook-correction-values.ts';
import { workbookAttempt, workbookAttemptType, workbookPaper, workbookPaperType, type WorkbookAttempt } from './workbook-values.ts';
import { workspaceAttemptTypes, workspaceEntry, workspaceEntryType } from './workspace-entry-values.ts';
import { type LearningOverview } from './workspace-values.ts';
import { feedbackOf } from './workbook-read-helpers.ts';
import { formatWorkbookExpected } from './workbook.ts';

export const standingDirectiveFactType = 'companion.standingDirective';
export const postureFactTypes: readonly string[] = [campaignArcType, subjectPostureType, triagePolicyType];
export const memorizeFactTypes: readonly string[] = [studyMarkType, vocabEncounterType, vocabCueType];
export const selfEvaluationFactTypes: readonly string[] = [workbookSelfEvaluationType, shadowObservationType];

export const legacyWorkspaceKinds: Readonly<Record<string, readonly string[]>> = {
  attempt: workspaceAttemptTypes,
  paper: [workbookPaperType],
  material: [materialType],
  note: [organizerNoteType],
  goal: [goalFact.type],
  task: [taskFact.type],
  rule: [ruleFact.type],
  classroom: [classroomType],
  correction: [workbookCorrectionType],
  rebuttal: [cognitiveRebuttalType],
  self_evaluation: selfEvaluationFactTypes,
  dog_ear: [learnerPreferenceType],
  takeaway: ownWordsClaimTypes,
  memorize: memorizeFactTypes,
  posture: postureFactTypes,
  directive: [standingDirectiveFactType],
};
export const workspaceRecordKinds = [...workspaceEntryKinds, ...Object.keys(legacyWorkspaceKinds)];
export const workspaceRecordKind = (type: string) =>
  Object.keys(legacyWorkspaceKinds).find(kind => legacyWorkspaceKinds[kind]?.includes(type));

export function workspaceOccurredAt(fact: FactSnapshot): string | null {
  const value = optionalRecord(fact.value);
  if (!value) return null;
  const selfEval = optionalRecord(value.selfAssessment);
  const time =
    fact.type === workbookAttemptType ? value.submittedAt
    : fact.type === workbookPaperType ? value.savedAt
    : fact.type === classroomType ? value.finishedAt
    : fact.type === workbookCorrectionType ? value.correctedAt
    : fact.type === cognitiveRebuttalType ? value.declaredAt
    : fact.type === workbookSelfEvaluationType ? value.recordedAt
    : fact.type === shadowObservationType ? selfEval?.recordedAt
    : fact.type === vocabEncounterType ? value.createdAt
    : fact.type === standingDirectiveFactType ? value.lastFiredAt
    : ownWordsClaimTypes.includes(fact.type) && isOwnWordsClaim(value) ? value.savedAt
    : null;
  return typeof time === 'string' && Number.isFinite(Date.parse(time)) ? new Date(time).toISOString() : null;
}

export type WorkspaceDisplay = {
  readonly title: string;
  readonly excerpt: string;
  readonly text: string;
  readonly kind?: string;
  readonly links?: readonly string[];
  readonly tags?: readonly string[];
  readonly question?: { prompt: string; answer?: string; rubric?: string };
};
export type OpenedLearningRecord = {
  ok?: true;
  id?: string;
  sourceRef?: SourceRefV1;
  content?: unknown;
  question?: { prompt: string };
  assessments?: unknown[];
  nextOffset?: number;
  error?: unknown;
} & Record<string, unknown>;
type OpenedLearningPart = { kind: 'whole' | 'assessment' } | { kind: 'block'; blockId: string } | { kind: 'question'; index: number };
type SourceProjection = Omit<WorkspaceDisplay, 'excerpt' | 'text'> & {
  content: string | number | null;
  blocks?: readonly { id: string; parentId: string | null; kind: TextbookBlockBody['kind'] }[];
};

export const cleanText = (value: string, limit?: number): string => value.replace(/\u0000/g, '').slice(0, limit);
export function summary(value: string, limit = 240): string {
  const compact = stripMkxToFallback(cleanText(value)).replace(/\s+/g, ' ').trim();
  return compact.length > limit ? `${compact.slice(0, limit)}…` : compact;
}
const isSurrogate = (text: string, i: number, low: boolean) =>
  i >= 0 &&
  i < text.length &&
  (low ? text.charCodeAt(i) >= 0xdc00 && text.charCodeAt(i) <= 0xdfff : text.charCodeAt(i) >= 0xd800 && text.charCodeAt(i) <= 0xdbff);
const clampPair = (text: string, i: number) => (i > 0 && isSurrogate(text, i - 1, false) && isSurrogate(text, i, true) ? i - 1 : i);
export function textSlice(text: string, offset: number, limit = 4000) {
  let start = Math.min(offset, text.length);
  if (isSurrogate(text, start, true)) start--;
  let end = Math.min(start + limit, text.length);
  if (isSurrogate(text, end, true)) end--;
  return { content: text.slice(start, end), offset: start, nextOffset: end < text.length ? end : null };
}
export const textbookText = (body: TextbookBlockBody, tableSep = ' | '): string =>
  body.kind === 'table' ? body.rows.map(row => row.map(cell => stripMkxToFallback(cell)).join(tableSep)).join('\n') : assetBlockText(body);
const textbookBlocksText = (blocks: readonly { readonly body: TextbookBlockBody }[], tableSep = ' | ') =>
  blocks.map(({ body }) => textbookText(body, tableSep)).filter(Boolean).join('\n\n');

function questionSet(fact: FactSnapshot) {
  if (fact.type === workbookPaperType) return workbookPaper(fact.value);
  if (fact.type === workbookAttemptType) return workbookAttempt(fact.value).paper;
  if (fact.type === workspaceEntryType) {
    const { kind, title, body } = workspaceEntry(fact.value);
    if (kind === 'question') return { title, questions: [{ id: 'question', prompt: body }] };
  }
  return undefined;
}

export const activityQuestions = (fact: FactSnapshot): readonly { id: string; prompt: string }[] | undefined =>
  questionSet(fact)?.questions.map(({ id, prompt }) => ({ id, prompt }));

type QuestionText = { readonly id: string; readonly prompt: string };
const selectedByFocus = (focusIds: readonly string[] | undefined, id: string) =>
  !focusIds || focusIds.includes(id);
const formatQuestions = (
  questions: readonly QuestionText[],
  numberSingle: boolean,
  answer?: (question: QuestionText, index: number) => string | number | null | undefined,
  include?: (question: QuestionText) => boolean,
) =>
  questions
    .map((q, i) => ({ q, i }))
    .filter(({ q }) => !include || include(q))
    .map(({ q, i }) => {
      const prompt = numberSingle || questions.length > 1 ? `${i + 1}. ${q.prompt}` : q.prompt;
      return answer ? `${prompt}\n我的作答：${String(answer(q, i) ?? '未作答')}` : prompt;
    })
    .join('\n\n');
export const workbookAnswerText = (attempt: WorkbookAttempt, numberSingle = false) =>
  formatQuestions(attempt.paper.questions, numberSingle, ({ id }) => attempt.answers[id],
    ({ id }) => selectedByFocus(attempt.focusIds, id));
export function openedQuestionText(fact: FactSnapshot) {
  if (fact.type === workbookAttemptType) return workbookAnswerText(workbookAttempt(fact.value));
  return formatQuestions(questionSet(fact)?.questions ?? [], false);
}

export function openedSubmission(fact: FactSnapshot, includePrompt = true) {
  const attempt = workbookAttempt(fact.value);
  const answers = attempt.focusIds
    ? Object.fromEntries(Object.entries(attempt.answers).filter(([id]) => selectedByFocus(attempt.focusIds, id)))
    : attempt.answers;
  return {
    kind: 'attempt', lens: 'raw', scope: 'submission_only', submittedAt: attempt.submittedAt,
    content: includePrompt ? workbookAnswerText(attempt) : JSON.stringify(answers),
    answerRole: 'learner_submission',
    assessment: 'unavailable', referenceAnswer: 'unavailable', independence: 'unknown',
  } as const;
}

function formatAttemptQuestions(attempt: WorkbookAttempt, detailed: boolean): string {
  const indent = detailed ? '   ' : '';
  return attempt.paper.questions
    .map((q, i) => ({ q, i }))
    .filter(({ q }) => selectedByFocus(attempt.focusIds, q.id))
    .map(({ q, i }) => {
      const fb = feedbackOf(attempt, q.id);
      const ans = attempt.answers[q.id] == null ? '未作答' : String(attempt.answers[q.id]);
      const head = `${i + 1}. ${q.prompt}\n${indent}我的作答：${ans}`;
      if (!fb) return head;
      if (!detailed) return `${head}\n反馈：${fb.result}`;
      const exp = fb.expected ? `\n   参考答案：${formatWorkbookExpected(fb.expected, true)}` : '';
      const expl = fb.explanation ? `\n   说明：${fb.explanation}` : '';
      return `${head}\n   反馈：${fb.result}${exp}${expl}`;
    })
    .join(detailed ? '\n' : '\n\n');
}

function annotationDisplay(value: unknown) {
  const parsed = tryOr(() => passageAnnotation.schema.parse(value));
  if (!parsed || parsed.deleted) return;
  const quote = typeof parsed.anchor.quote === 'string' ? parsed.anchor.quote.trim() : '';
  const body = [quote && `摘录：${quote}`, parsed.note?.trim()].filter(Boolean).join('\n\n') || parsed.ref;
  return { title: parsed.kind === 'note' ? '段落批注' : '段落高亮', body, sourceId: parsed.sourceId, ref: parsed.ref };
}

function classroomBlockText(block: {
  id: string; title: string; status: string; kind: string;
  body?: unknown; markdown?: unknown; snapshot?: unknown; prompt?: unknown; fallback?: unknown;
}) {
  if (block.status === 'unpresented') return null;
  // Never expose answers, rubrics or hidden options on handout blocks.
  const body = optionalRecord(block.body);
  const snap = optionalRecord(block.snapshot);
  const raw = typeof body?.text === 'string' ? body.text
    : typeof block.markdown === 'string' ? block.markdown
    : typeof snap?.prompt === 'string' ? snap.prompt
    : typeof block.fallback === 'string' ? block.fallback
    : typeof block.prompt === 'string' ? block.prompt
    : '';
  const text = raw ? stripMkxToFallback(raw).replace(/\s+/g, ' ').trim() : '';
  return text ? `[${block.status}] ${block.title}：${text.slice(0, 260)}` : `[${block.status}] ${block.title}`;
}

function classroomDisplay(value: unknown): (WorkspaceDisplay & {
  readonly handoutRev?: number | null;
  readonly status?: string;
  readonly blocks?: readonly { id: string; parentId: string | null; kind: string }[];
}) | undefined {
  const room = tryOr(() => classroomFact(value));
  if (!room) return undefined;
  const handout = room.handout;
  const presented = handout
    ? handout.blocks.filter(b => b.status !== 'unpresented')
    : room.steps.filter(s => s.status !== 'pending');
  const lines = handout
    ? handout.blocks
        .filter(b => b.status !== 'unpresented')
        .map(b => classroomBlockText(b as Parameters<typeof classroomBlockText>[0]))
        .filter((x): x is string => Boolean(x))
    : room.steps.filter(s => s.status !== 'pending').map(s => `[${s.status}] ${s.title}`);
  const revLabel = handout ? `讲义 v${handout.rev}` : '步骤版';
  const statusLabel = room.status === 'finished' ? '已结课' : room.status === 'archived' ? '已归档' : '进行中';
  const totalCount = handout ? handout.blocks.length : room.steps.length;
  const head = `${room.topic}（${statusLabel} · ${revLabel} · 已呈现 ${presented.length}/${totalCount}）`;
  const text = cleanText([head, ...lines].join('\n'));
  return {
    kind: 'classroom',
    title: room.topic,
    excerpt: summary(head + (lines[0] ? ' · ' + lines[0] : '')),
    text,
    handoutRev: handout?.rev ?? null,
    status: room.status,
    ...(room.conceptIds?.length ? { links: [...room.conceptIds] } : {}),
  };
}

function extendedRecordDisplay(type: string, value: unknown): WorkspaceDisplay | undefined {
  if (type === classroomType) return classroomDisplay(value);
  if (type === workbookCorrectionType) {
    const corr = tryOr(() => workbookCorrection(value));
    if (!corr) return undefined;
    const ans = corr.correctedAnswer !== undefined ? `改答：${String(corr.correctedAnswer).slice(0, 200)}` : '';
    const note = corr.note ? `备注：${corr.note.slice(0, 200)}` : '';
    const verdict = corr.verdict ? `判定：${corr.verdict}` : '待核对';
    const body = [`题位 ${corr.itemId} · ${verdict}`, ans, note].filter(Boolean).join('\n');
    return {
      kind: 'correction', title: `订正记录 · ${corr.itemId}`, excerpt: summary(body),
      text: cleanText(body), links: [corr.paperId, corr.attempt.id],
    };
  }
  if (type === cognitiveRebuttalType) {
    const row = optionalRecord(value);
    if (!row || typeof row.kind !== 'string' || typeof row.conceptId !== 'string') return undefined;
    const labels: Record<string, string> = {
      lucky_guess: '蒙对声明', execution_slip: '手滑失误声明', feel_shaky: '感觉不稳声明', feel_solid_verify: '自认稳固求验',
    };
    const label = labels[row.kind] ?? row.kind;
    const note = typeof row.note === 'string' && row.note.trim() ? row.note.trim() : '';
    const body = [label, note].filter(Boolean).join('：');
    const links = [row.conceptId, ...(typeof row.targetSubmissionId === 'string' ? [row.targetSubmissionId] : [])];
    return { kind: 'rebuttal', title: `本人反驳 · ${label}`, excerpt: summary(body), text: cleanText(body), links };
  }
  if (type === workbookSelfEvaluationType) {
    const row = optionalRecord(value);
    if (!row || typeof row.verdict !== 'string' || typeof row.itemId !== 'string') return undefined;
    const labels: Record<string, string> = { mastered: '自评已掌握', partial: '自评半懂', need_help: '自评需帮助' };
    const label = labels[row.verdict] ?? row.verdict;
    const note = typeof row.note === 'string' && row.note.trim() ? row.note.trim() : '';
    const body = [`题位 ${row.itemId} · ${label}`, note].filter(Boolean).join('：');
    const links = [row.paperId, row.attemptId].filter((x): x is string => typeof x === 'string');
    return { kind: 'self_evaluation', title: `做题自评 · ${label}`, excerpt: summary(body), text: cleanText(body), links };
  }
  if (type === shadowObservationType) {
    const obs = tryOr(() => shadowObservation(value));
    if (!obs?.selfAssessment) return undefined;
    const label = obs.selfAssessment.rating === 'correct' ? '跟读自评已过' : '跟读自评需再练';
    const body = [label, obs.note].filter(Boolean).join('：');
    return {
      kind: 'self_evaluation', title: label, excerpt: summary(body), text: cleanText(body), links: [obs.mountId],
    };
  }
  if (type === learnerPreferenceType) {
    const row = optionalRecord(value);
    const scope = optionalRecord(row?.scope);
    if (
      scope?.activity !== textbookDogEarActivity ||
      typeof scope.context !== 'string' || typeof scope.subject !== 'string'
    ) {
      return undefined;
    }
    const body = `教材页 ${scope.context} · 段落 ${scope.subject}`;
    return { kind: 'dog_ear', title: '教材折角', excerpt: summary(body), text: cleanText(body), links: [scope.context] };
  }
  if (type === studyMarkType) {
    const row = optionalRecord(value);
    if (!row || row.withdrawn === true || typeof row.head !== 'string') return undefined;
    const sourceId = typeof row.materialId === 'string' ? row.materialId
      : typeof row.paperId === 'string' ? row.paperId : undefined;
    const body = `${row.head}（${String(row.language ?? '')}/${String(row.region ?? '')}）`;
    return {
      kind: 'memorize', title: `标词 · ${row.head}`, excerpt: summary(body), text: cleanText(body),
      ...(sourceId ? { links: [sourceId] } : {}),
    };
  }
  if (type === vocabEncounterType) {
    const row = optionalRecord(value);
    const sig = optionalRecord(row?.signal);
    if (!row || typeof row.key !== 'string' || typeof sig?.outcome !== 'string') return undefined;
    const label = sig.outcome === 'correct' ? '回忆通过' : '背诵卡壳';
    const body = `${row.key} · ${label}（${String(row.day ?? '')}）`;
    return {
      kind: 'memorize', title: `背诵记录 · ${row.key}`, excerpt: summary(body), text: cleanText(body),
      ...(typeof row.conceptId === 'string' ? { links: [row.conceptId] } : {}),
    };
  }
  if (type === vocabCueType) {
    const row = optionalRecord(value);
    if (!row || typeof row.word !== 'string' || row.state === 'cleared') return undefined;
    const label = row.state === 'stuck' ? '卡读词' : '已认词';
    const body = `${row.word} · ${label}`;
    return {
      kind: 'memorize', title: `词汇标记 · ${row.word}`, excerpt: summary(body), text: cleanText(body),
      ...(typeof row.materialId === 'string' ? { links: [row.materialId] } : {}),
    };
  }
  if (type === campaignArcType) {
    const row = optionalRecord(value);
    if (!row) return undefined;
    const phase = typeof row.manualOverride === 'string' ? row.manualOverride : '自动判定';
    const exams = Array.isArray(row.exams) ? row.exams.length : 0;
    const body = `战役阶段：${phase} · 考试数：${exams}`;
    return { kind: 'posture', title: '战役姿态', excerpt: summary(body), text: cleanText(body) };
  }
  if (type === subjectPostureType) {
    const row = optionalRecord(value);
    const subjects = Array.isArray(row?.subjects) ? row.subjects : [];
    const lines = subjects.slice(0, 12).map(s => {
      const item = optionalRecord(s);
      return item ? `${String(item.label ?? item.subjectId ?? '')}:${String(item.posture ?? '')}` : '';
    }).filter(Boolean);
    const body = lines.join('、') || '学科姿态已配置';
    return { kind: 'posture', title: '学科战役姿态', excerpt: summary(body), text: cleanText(body) };
  }
  if (type === triagePolicyType) {
    const row = optionalRecord(value);
    if (!row) return undefined;
    const mode = typeof row.mode === 'string' ? row.mode : '默认分流';
    const body = `分流策略：${mode}`;
    return { kind: 'posture', title: '练习分流姿态', excerpt: summary(body), text: cleanText(body) };
  }
  if (type === standingDirectiveFactType) {
    const row = optionalRecord(value);
    if (!row || typeof row.text !== 'string' || typeof row.status !== 'string') return undefined;
    const statusLabel = row.status === 'active' ? '生效中' : row.status === 'paused' ? '已暂停' : '已取消';
    const body = `[${statusLabel}] ${row.text}`;
    return { kind: 'directive', title: `长期嘱托 · ${statusLabel}`, excerpt: summary(body), text: cleanText(body) };
  }
  return undefined;
}

export function activityWorkspaceDisplay(type: string, value: unknown): WorkspaceDisplay | undefined {
  const extended = extendedRecordDisplay(type, value);
  if (extended) return extended;
  if (type === passageAnnotation.type) {
    const note = annotationDisplay(value);
    if (!note) return undefined;
    return {
      title: note.title, excerpt: summary(note.body), text: cleanText(`${note.title}\n\n${note.body}`),
      kind: 'note', links: [note.sourceId],
    };
  }
  if (type === ruleFact.type) {
    const rule = planRuleDisplay(value);
    return { title: rule.title, excerpt: summary(rule.text), text: cleanText(`${rule.title}\n\n${rule.text}`) };
  }
  if (type === workbookPaperType) {
    const paper = workbookPaper(value);
    const questions = paper.questions
      .map((q, i) => {
        const head = `${i + 1}. ${q.prompt}`;
        return q.kind === 'numeric'
          ? `${head}\n   答案：${q.answer}${q.unit ? ` ${q.unit}` : ''}\n   容差：${q.tolerance}`
          : q.kind === 'exact'
            ? `${head}\n   答案：${q.answers.join(' / ')}`
            : q.kind === 'bank'
              ? head
              : `${head}\n   评分标准：${q.rubric}`;
      })
      .join('\n');
    const src = paper.materialId ? `\n来源材料：${paper.materialId}` : '';
    return { title: paper.title, excerpt: summary(questions), text: cleanText(`${paper.title}\n保存于：${paper.savedAt}${src}\n\n${questions}`) };
  }
  if (type === workbookAttemptType) {
    const attempt = workbookAttempt(value);
    const count = attempt.paper.questions.filter(q => selectedByFocus(attempt.focusIds, q.id)).length;
    return {
      title: attempt.paper.title,
      excerpt: summary(`提交于 ${attempt.submittedAt} · ${count} 题`),
      text: cleanText(`${attempt.paper.title}\n提交于：${attempt.submittedAt}\n\n${formatAttemptQuestions(attempt, true)}`),
    };
  }
  if (type === workspaceEntryType) {
    const { kind, title, body, tags, links, answer, rubric } = workspaceEntry(value);
    const details = [
      body,
      answer ? `参考答案\n${answer}` : '',
      rubric ? `评分标准\n${rubric}` : '',
      tags.length ? `标签：${tags.join('、')}` : '',
      links.length ? `关联：${links.join('、')}` : '',
    ]
      .filter(Boolean)
      .join('\n\n');
    return {
      title,
      excerpt: summary(body || details || kind),
      text: cleanText(`${title}\n类型：${kind}\n\n${details}`),
      kind,
      links,
      tags,
      ...(kind === 'question' ? { question: { prompt: body, ...(answer ? { answer } : {}), ...(rubric ? { rubric } : {}) } } : {}),
    };
  }
  if (type === organizerNoteType) {
    const note = organizerNote(value);
    const src = note.source ? `\n来源材料：${note.source.title}（${note.source.id}）` : '';
    return { title: note.title, excerpt: summary(note.markdown), text: cleanText(`${note.title}${src}\n\n${note.markdown}`) };
  }
  if (type === studyRecordType || type === materialType) {
    const rec = type === materialType ? textMaterial(value) : studyRecord(value);
    return { title: rec.title, excerpt: summary(rec.text), text: cleanText(`${rec.title}\n\n${rec.text}`) };
  }
  if (ownWordsClaimTypes.includes(type) && isOwnWordsClaim(value)) {
    const claimText = (value as { text: string }).text;
    return { kind: 'takeaway', title: '自留口诀', excerpt: summary(claimText), text: cleanText(`自留口诀\n\n${claimText}`) };
  }
  return undefined;
}

export const materialTextOf = (fact: FactSnapshot) => ({ field: 'text', ...textMaterial(fact.value) });
export const intakeTextOf = (fact: FactSnapshot) => {
  const document = intakeDocument(fact.value);
  return { field: 'text', ...document, text: document.extraction.text };
};

export function displayOf(type: string, value: unknown): WorkspaceDisplay {
  return (
    tryOr(() => {
      if (type === assetType) return assetWorkspaceDisplay(value);
      if (type === textbookPageType) {
        const { title, blocks } = parseTextbookPage(value);
        const text = textbookBlocksText(blocks, ' ｜ ');
        return { title, text: cleanText(text), excerpt: summary(text), kind: 'page' };
      }
      if (type === goalFact.type) {
        const goal = goalFact.schema.parse(value);
        return goal.text === null
          ? { title: '未设置目标', excerpt: '当前没有学习目标。', text: '当前没有学习目标。' }
          : { title: '学习目标', excerpt: summary(goal.text), text: cleanText(goal.text) };
      }
      if (type === taskFact.type) {
        const task = taskFact.schema.parse(value);
        const status = task.done ? '已完成' : '未完成';
        return { title: task.title, excerpt: `${status} · ${task.date}`, text: cleanText(`${task.title}\n日期：${task.date}\n状态：${status}`) };
      }
      return activityWorkspaceDisplay(type, value);
    }) ?? { title: '无法显示的记录', excerpt: '这条记录的格式暂时无法显示，但不会被提供给模型。', text: '这条记录的格式暂时无法显示。' }
  );
}

function sourceText(fact: FactSnapshot) {
  if (fact.type === materialType) return materialTextOf(fact);
  if (fact.type === studyRecordType) return { field: 'text', ...studyRecord(fact.value) };
  if (fact.type === intakeFactType) return intakeTextOf(fact);
  if (fact.type === organizerNoteType) {
    const n = organizerNote(fact.value);
    return { field: 'markdown', title: n.title, text: n.markdown };
  }
  if (fact.type === passageAnnotation.type) {
    const a = annotationDisplay(fact.value);
    return a && { field: 'note', title: a.title, text: a.body };
  }
  if (fact.type === ruleFact.type) {
    const view = planRuleDisplay(fact.value);
    return { field: 'text', title: view.title, text: view.text };
  }
  if (fact.type === workspaceEntryType) {
    const e = workspaceEntry(fact.value);
    return { field: 'body', title: e.title, text: e.body };
  }
  const extended = extendedRecordDisplay(fact.type, fact.value);
  if (extended) return { field: 'text', title: extended.title, text: extended.text };
  if (ownWordsClaimTypes.includes(fact.type) && isOwnWordsClaim(fact.value)) {
    const claimText = (fact.value as { text: string }).text;
    return { field: 'text', title: '自留口诀', text: claimText };
  }
  return undefined;
}
export const sourceQuestions = (fact: FactSnapshot) => activityQuestions(fact) ?? [];

export const sourceSearchExcerpt = (fact: FactSnapshot, content: SourceProjection['content']): string =>
  tryOr(() => {
    const qs = fact.type !== workspaceEntryType ? questionSet(fact)?.questions : undefined;
    const raw = qs
      ? qs.map(q => q.prompt).join(' ')
      : fact.type === textbookPageType && typeof content === 'string' ? content
      : fact.type === goalFact.type
        ? (goalFact.schema.parse(fact.value).text ?? '')
        : fact.type === taskFact.type
          ? taskFact.schema.parse(fact.value).date
          : fact.type === passageAnnotation.type
            ? typeof content === 'string' ? content : (sourceText(fact)?.text ?? '')
            : fact.type === materialType
              ? typeof content === 'string' ? content : ''
            : (sourceText(fact)?.text ?? '');
    const text = stripMkxToFallback(raw).replace(/\s+/g, ' ').trim();
    return text.length <= 240 ? text : `${textSlice(text, 0, 239).content}…`;
  }) ?? '';

function textbookBlock(fact: FactSnapshot, blockId: string) {
  if (fact.type !== textbookPageType) return;
  const { title, blocks } = textbookPageFrom(fact);
  const block = blocks.find(b => b.id === blockId);
  return block && { kind: 'page', title, content: textbookText(block.body) };
}

function classroomHandoutBlock(fact: FactSnapshot, blockId: string) {
  if (fact.type !== classroomType) return;
  const room = tryOr(() => classroomFact(fact.value));
  const block = room?.handout?.blocks.find(b => b.id === blockId);
  if (!room || !block || block.status === 'unpresented') return;
  const content = classroomBlockText(block as Parameters<typeof classroomBlockText>[0]);
  if (!content) return;
  return { kind: 'classroom', title: room.topic, content };
}

export const projectSource = (
  fact: FactSnapshot,
  anchor: SourceAnchorV1,
  recipient: 'learner' | 'workspace',
): SourceProjection | undefined =>
  tryOr(() => {
    if (anchor.kind === 'question') {
      const paper = questionSet(fact);
      const item = paper?.questions.find(question => question.id === anchor.itemId);
      return paper && item && { title: paper.title, content: item.prompt };
    }
    if (anchor.kind === 'block') {
      return textbookBlock(fact, anchor.blockId) ?? classroomHandoutBlock(fact, anchor.blockId);
    }
    if (anchor.kind === 'answer-slot') {
      if (fact.type !== workbookAttemptType || anchor.slotId !== 'answer' || anchor.path?.length) return;
      const attempt = workbookAttempt(fact.value);
      if (!selectedByFocus(attempt.focusIds, anchor.itemId)) return;
      const answer = attempt.answers[anchor.itemId];
      return answer !== undefined && Object.hasOwn(attempt.answers, anchor.itemId)
        ? { title: attempt.paper.title, content: answer }
        : undefined;
    }
    if (anchor.kind === 'text') {
      const source = sourceText(fact);
      if (!source || source.field !== anchor.field || anchor.end > source.text.length) return;
      const end = anchor.end < source.text.length ? clampPair(source.text, anchor.end) : source.text.length;
      const content = source.text.slice(clampPair(source.text, anchor.start), end);
      return content.isWellFormed() ? { title: source.title, content } : undefined;
    }
    if (fact.type === 'learner.misconceptionPattern') {
      const data = optionalRecord(fact.value);
      if (!data || data.withdrawn === true || (data.mergedIntoId !== null && data.mergedIntoId !== undefined)) return undefined;
      return {
        kind: 'misconception', title: '错因模式',
        content: typeof data.patternKey === 'string' && data.patternKey ? data.patternKey : 'unclassified',
      };
    }
    if (fact.type === intakeFactType || (recipient === 'workspace' &&
        (fact.type === organizerNoteType || fact.type === passageAnnotation.type || fact.type === ruleFact.type))) {
      const s = sourceText(fact);
      if (!s) return;
      const note = fact.type === passageAnnotation.type ? annotationDisplay(fact.value) : undefined;
      return {
        title: s.title, content: s.text,
        ...(note ? { kind: 'note', links: [note.sourceId] } : {}),
        ...(fact.type === ruleFact.type ? { kind: 'rule' } : {}),
      };
    }
    if (recipient === 'workspace' && fact.type === textbookPageType) {
      const page = textbookPageFrom(fact);
      return {
        kind: 'page',
        title: page.title,
        content: textbookBlocksText(page.blocks),
        ...(page.tags ? { tags: page.tags } : {}),
        blocks: page.blocks.map(({ id, parentId, body }) => ({ id, parentId, kind: body.kind })),
      };
    }
    if (recipient === 'workspace' && fact.type === workbookPaperType) {
      const paper = workbookPaper(fact.value);
      return { title: paper.title, content: formatQuestions(paper.questions, true) };
    }
    if (recipient === 'workspace' && fact.type === workbookAttemptType) {
      const attempt = workbookAttempt(fact.value);
      return { title: attempt.paper.title, content: formatAttemptQuestions(attempt, false) };
    }
    if (fact.type === classroomType) {
      const room = classroomFact(fact.value);
      const displayed = classroomDisplay(fact.value);
      if (!displayed) return undefined;
      const blocks = room.handout?.blocks
        .filter(b => b.status !== 'unpresented')
        .map(b => ({ id: b.id, parentId: null, kind: 'text' as const }));
      return {
        kind: 'classroom', title: displayed.title, content: displayed.text,
        ...(displayed.links ? { links: displayed.links } : {}),
        ...(blocks?.length ? { blocks } : {}),
      };
    }
    if (fact.type === learnerPreferenceType && !extendedRecordDisplay(fact.type, fact.value)) return undefined;
    if (fact.type === studyMarkType && !extendedRecordDisplay(fact.type, fact.value)) return undefined;
    if (fact.type === vocabCueType && !extendedRecordDisplay(fact.type, fact.value)) return undefined;
    if (fact.type === shadowObservationType && !extendedRecordDisplay(fact.type, fact.value)) return undefined;
    if (ownWordsClaimTypes.includes(fact.type) && !isOwnWordsClaim(fact.value)) return undefined;
    const { text: content, excerpt: _excerpt, ...display } = displayOf(fact.type, fact.value);
    return { ...display, content };
  });

export function projectOpenedLearning(
  value: OpenedLearningRecord,
  fact: FactSnapshot,
  part: OpenedLearningPart,
): OpenedLearningRecord | undefined {
  const { sourceRef, question, nextOffset, ...body } = value;
  if (!sourceRef) return value;
  if (value.scope === 'submission_only') return part.kind === 'whole' ? value : undefined;
  if (part.kind === 'block') {
    const block = sourceRef.anchor.kind === 'whole'
      ? (textbookBlock(fact, part.blockId) ?? classroomHandoutBlock(fact, part.blockId)) : undefined;
    return block && {
      id: sourceRef.fact.id, rev: sourceRef.fact.rev, ...block, title: value.title, part, sourceRef: { ...sourceRef, anchor: part },
    };
  }
  if (part.kind === 'question') {
    if (sourceRef.anchor.kind !== 'whole') return;
    const item = questionSet(fact)?.questions[part.index - 1];
    if (!item) return;
    const { assessments: _a, ...record } = body;
    return { ...record, content: item.prompt, part, sourceRef: { ...sourceRef, anchor: { kind: 'question', itemId: item.id } } };
  }
  if (part.kind === 'assessment') {
    return { id: sourceRef.fact.id, rev: sourceRef.fact.rev, title: value.title, sourceRef, part, assessments: value.assessments ?? [] };
  }
  if (sourceRef.anchor.kind === 'whole') {
    if (question && fact.type === workspaceEntryType) return { ...body, sourceRef, content: question.prompt };
    if (fact.type === workbookAttemptType) {
      const { assessments: _assessments, ...record } = body;
      return { ...record, sourceRef, ...openedSubmission(fact) };
    }
    if (question || fact.type === workbookPaperType) return { ...body, sourceRef, content: openedQuestionText(fact) };
  }
  return { ...body, sourceRef, ...(nextOffset !== undefined ? { nextOffset } : {}) };
}

export function workspaceReadRecord(record: SourceProjection & { sourceRef: SourceRefV1 }, offset: number, assessments: unknown[]) {
  const { sourceRef, title, tags, links, blocks, content: original } = record;
  const slice = typeof original === 'string' ? textSlice(original, offset) : { content: original, nextOffset: null, offset: 0 };
  const { content, nextOffset } = slice;
  return {
    id: sourceRef.fact.id,
    ...(sourceRef.fact.type === organizerNoteType && { offset: slice.offset }),
    rev: sourceRef.fact.rev,
    kind: record.kind ?? workspaceRecordKind(sourceRef.fact.type),
    title,
    content,
    tags,
    links,
    sourceRef,
    ...(blocks ? { blocks } : {}),
    ...(record.question ? { question: record.question } : {}),
    ...(assessments.length ? { assessments } : {}),
    ...(nextOffset === null ? {} : { nextOffset }),
  };
}

export function retentionEvidenceLink(fact: FactSnapshot, itemId: string, href: string) {
  const ref = factRefMeta(fact);
  if (fact.type !== workbookPaperType && fact.type !== workbookAttemptType && fact.type !== posttestSubmissionType) return { ...ref, href };
  const anchor =
    fact.type === workbookPaperType
      ? ({ kind: 'question', itemId } as const)
      : ({ kind: 'answer-slot', itemId, slotId: 'answer' } as const);
  return { ...ref, open: { tool: 'open_learning', args: { refs: JSON.stringify(sourceReference(fact, anchor)) } } };
}

export function radarOverview({ goal, tasks }: LearningOverview, limit: number) {
  const active = 'items' in tasks ? tasks.items.filter(t => !t.done).slice(0, limit) : [];
  return {
    witnessIds: [...(goal.state === 'set' ? [goal.witness.id] : []), ...active.map(t => t.id)],
    view: {
      goal: goal.state === 'set' ? { ...goal, text: goal.text === null ? null : textSlice(goal.text, 0, 240).content } : goal,
      tasks: active.length
        ? { state: tasks.state, items: active.map(t => ({ ...t, title: textSlice(t.title, 0, 100).content })) }
        : { state: tasks.state === 'partial' || tasks.state === 'unavailable' ? 'unknown' : 'empty' },
    },
  };
}

export const radarInventory = (papers: readonly { id: string; rev: number; title: string; sourceRef: SourceRefV1 }[]) =>
  papers.length
    ? {
        state: 'available',
        items: papers.map(({ id, rev, title, sourceRef }) => ({
          id, rev, title: textSlice(title, 0, 100).content, sourceRef, kind: 'paper', status: 'ready', usage: 'unknown',
        })),
      }
    : { state: 'unknown' };

export const categories = (
  [
    ['paper', '试卷', [workbookPaperType]],
    ['attempt', '作答', [workbookAttemptType]],
    ['textbook', '个人教材', [textbookPageType]],
    ['note', '笔记', [organizerNoteType]],
    ['material', '材料', [materialType]],
    ['record', '学习记录', [studyRecordType]],
    ['goal', '目标', [goalFact.type]],
    ['task', '任务', [taskFact.type]],
    ['rule', '规划规则', [ruleFact.type]],
    ['entry', '生成条目', [workspaceEntryType, assetType]],
  ] as const
).map(([id, label, types]) => ({ id, label, types: types as readonly string[] }));
export const allowedTypes = new Set<string>(categories.flatMap(c => c.types));
export type AccessDisplay = { display: WorkspaceDisplay; purposes: readonly string[]; fact: FactSnapshot };

export const purposesOf = (value: unknown): string[] =>
  Array.isArray(value) && value.every(e => typeof e === 'string' && e.length > 0) ? [...new Set(value)] : [];
export function itemOf(row: AccessRow, { display, purposes, fact }: AccessDisplay) {
  const category = categories.find(c => c.types.includes(row.type));
  return {
    id: row.id,
    rev: row.rev,
    type: row.type,
    category: category?.id ?? 'other',
    ...(display.kind ? { kind: display.kind } : {}),
    title: display.title,
    excerpt: display.excerpt,
    occurredAt: workspaceOccurredAt(fact),
    tags: display.tags ?? [],
    author: row.author === 'learner' || row.author === 'companion' ? row.author : 'unknown',
    teaching: allowsPurpose(purposes, 'teaching'),
    eligible: row.type !== assetType && !purposes.includes('all'),
    purposes,
  };
}

export function workspaceRecordPage(row: AccessRow, read: AccessDisplay, offset: number, limit: number) {
  const attempt = read.fact.type === workbookAttemptType ? workbookAttempt(read.fact.value) : undefined;
  // The stored feedback is from submission time. Only the paper review resolves current grades and appeals.
  const text = attempt ? workbookAnswerText(attempt, true) : read.display.text;
  const start = Math.min(offset, text.length);
  const end = Math.min(start + limit, text.length);
  return {
    ...itemOf(row, read),
    related: [] as { id: string; title: string }[],
    ...(read.display.question ? { question: read.display.question } : {}),
    ...(attempt && { reviewPaperId: attempt.paperId }),
    text: text.slice(start, end),
    offset: start,
    nextOffset: end < text.length ? end : null,
  };
}
