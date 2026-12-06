import type { FactSnapshot } from '@mangekyo/kernel';
import { intakeDocument, intakeFactType } from '@mangekyo/module-capture/views/intake-document';
import { assetType, assetWorkspaceDisplay } from '@mangekyo/module-content/views/asset-contract';
import {
  parseTextbookPage,
  textbookPageFrom,
  textbookPageType,
  type TextbookBlockBody,
} from '@mangekyo/module-content/views/textbook-page';
import goalFact from '@mangekyo/module-plan/facts/goal';
import taskFact from '@mangekyo/module-plan/facts/organizer-task';
import { materialType, textMaterial } from '../library-values.ts';
import { organizerNote, organizerNoteType } from '../organizer-values.ts';
import { practiceSubmission, ridingPracticeType } from '../practice-values.ts';
import { posttestSubmissionType } from './retention-posttest.ts';
import { isSourceFactId, sourceReference, type SourceAnchorV1, type SourceRefV1 } from '../source-values.ts';
import { isOwnWordsClaim, ownWordsClaimType } from '../takeaway-values.ts';
import { allowsPurpose, factRefMeta, isTick, optionalRecord, tryOr } from '../validation.ts';
import { studyRecord, studyRecordType } from '../values.ts';
import { workbookAttempt, workbookAttemptType, workbookPaper, workbookPaperType, type WorkbookAttempt } from './workbook-values.ts';
import {
  workspaceAttemptTypes,
  workspaceEntry,
  workspaceEntryKinds,
  workspaceEntryType,
  type LearningOverview,
} from '../workspace-values.ts';
import { formatWorkbookExpected } from './workbook.ts';

export const legacyWorkspaceKinds: Readonly<Record<string, readonly string[]>> = {
  attempt: workspaceAttemptTypes,
  paper: [workbookPaperType],
  material: [materialType],
  note: [organizerNoteType],
  goal: [goalFact.type],
  task: [taskFact.type],
};
export const workspaceRecordKinds = [...workspaceEntryKinds, ...Object.keys(legacyWorkspaceKinds)];
export const workspaceRecordKind = (type: string) =>
  Object.keys(legacyWorkspaceKinds).find(kind => legacyWorkspaceKinds[kind]?.includes(type));

export function workspaceOccurredAt(fact: FactSnapshot): string | null {
  const value = optionalRecord(fact.value);
  const time = value && (fact.type === workbookAttemptType ? value.submittedAt : fact.type === workbookPaperType ? value.savedAt : null);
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
  const compact = cleanText(value).replace(/\s+/g, ' ').trim();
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
  body.kind === 'text'
    ? body.text
    : body.kind === 'formula'
      ? body.latex
      : body.kind === 'table'
        ? body.rows.map(row => row.join(tableSep)).join('\n')
        : '';

export function activityQuestions(fact: FactSnapshot): readonly { id: string; prompt: string }[] | undefined {
  if (fact.type === workbookPaperType) return workbookPaper(fact.value).questions.map(({ id, prompt }) => ({ id, prompt }));
  if (fact.type === workbookAttemptType) return workbookAttempt(fact.value).paper.questions.map(({ id, prompt }) => ({ id, prompt }));
  if (fact.type === ridingPracticeType) return practiceSubmission(fact.value).paper.questions.map(({ id, prompt }) => ({ id, prompt }));
  if (fact.type === workspaceEntryType) {
    const entry = workspaceEntry(fact.value);
    if (entry.kind === 'question') return [{ id: 'question', prompt: entry.body }];
  }
  return undefined;
}
const formatQuestions = (
  questions: readonly { readonly id: string; readonly prompt: string }[],
  numberSingle: boolean,
  answer?: (question: { readonly id: string; readonly prompt: string }, index: number) => string | number | null | undefined,
) =>
  questions
    .map((q, i) => {
      const prompt = numberSingle || questions.length > 1 ? `${i + 1}. ${q.prompt}` : q.prompt;
      return answer ? `${prompt}\n我的作答：${String(answer(q, i) ?? '未作答')}` : prompt;
    })
    .join('\n\n');
export const workbookAnswerText = (attempt: WorkbookAttempt, numberSingle = false) =>
  formatQuestions(attempt.paper.questions, numberSingle, ({ id }) => attempt.answers[id]);
export function openedQuestionText(fact: FactSnapshot) {
  if (fact.type === workbookAttemptType) return workbookAnswerText(workbookAttempt(fact.value));
  if (fact.type === ridingPracticeType) {
    const { paper, feedback } = practiceSubmission(fact.value);
    return formatQuestions(paper.questions, false, (_q, i) => feedback[i]?.answer);
  }
  return formatQuestions(activityQuestions(fact) ?? [], false);
}

export function activityWorkspaceDisplay(type: string, value: unknown): WorkspaceDisplay | undefined {
  if (type === ridingPracticeType) {
    const p = practiceSubmission(value);
    const questions = p.paper.questions.map((q, i) => `${i + 1}. ${q.prompt}${q.unit ? `（${q.unit}）` : ''}`).join('\n');
    const feedback = p.feedback
      .map(
        (item, i) =>
          `${i + 1}. ${item.result}\n   我的作答：${item.answer === null ? '未作答' : String(item.answer)}\n   参考答案：${String(item.expected)}\n   说明：${item.explanation}`,
      )
      .join('\n');
    return {
      title: p.paper.title,
      excerpt: summary(questions),
      text: cleanText(`${p.paper.title}\n\n${questions}\n\n本次反馈\n${feedback}`),
    };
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
    return {
      title: paper.title,
      excerpt: summary(questions),
      text: cleanText(
        `${paper.title}\n保存于：${paper.savedAt}${paper.materialId ? `\n来源材料：${paper.materialId}` : ''}\n\n${questions}`,
      ),
    };
  }
  if (type === workbookAttemptType) {
    const attempt = workbookAttempt(value);
    const questions = attempt.paper.questions
      .map((q, i) => {
        const fb = attempt.feedback.find(item => item.questionId === q.id);
        return (
          `${i + 1}. ${q.prompt}\n   我的作答：${attempt.answers[q.id] == null ? '未作答' : String(attempt.answers[q.id])}` +
          (fb
            ? `\n   反馈：${fb.result}${fb.expected ? `\n   参考答案：${formatWorkbookExpected(fb.expected, true)}` : ''}${fb.explanation ? `\n   说明：${fb.explanation}` : ''}`
            : '')
        );
      })
      .join('\n');
    return {
      title: attempt.paper.title,
      excerpt: summary(`提交于 ${attempt.submittedAt} · ${attempt.feedback.length} 题`),
      text: cleanText(`${attempt.paper.title}\n提交于：${attempt.submittedAt}\n\n${questions}`),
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
    return {
      title: note.title,
      excerpt: summary(note.markdown),
      text: cleanText(`${note.title}${note.source ? `\n来源材料：${note.source.title}（${note.source.id}）` : ''}\n\n${note.markdown}`),
    };
  }
  if (type === studyRecordType || type === materialType) {
    const rec = type === materialType ? textMaterial(value) : studyRecord(value);
    return { title: rec.title, excerpt: summary(rec.text), text: cleanText(`${rec.title}\n\n${rec.text}`) };
  }
  if (type === ownWordsClaimType && isOwnWordsClaim(value)) {
    const claimText = (value as { text: string }).text;
    return { title: '自留口诀', excerpt: summary(claimText), text: cleanText(`自留口诀\n\n${claimText}`) };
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
        const text = blocks
          .map(({ body }) => textbookText(body, ' ｜ '))
          .filter(Boolean)
          .join('\n\n');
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
        return {
          title: task.title,
          excerpt: `${status} · ${task.date}`,
          text: cleanText(`${task.title}\n日期：${task.date}\n状态：${status}`),
        };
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
  if (fact.type === workspaceEntryType) {
    const e = workspaceEntry(fact.value);
    return { field: 'body', title: e.title, text: e.body };
  }
  return undefined;
}
export const sourceQuestions = (fact: FactSnapshot) => activityQuestions(fact) ?? [];

export const sourceSearchExcerpt = (fact: FactSnapshot, content: SourceProjection['content']): string =>
  tryOr(() => {
    const qs = fact.type !== workspaceEntryType ? activityQuestions(fact) : undefined;
    const raw = qs
      ? qs.map(q => q.prompt).join(' ')
      : fact.type === goalFact.type
        ? (goalFact.schema.parse(fact.value).text ?? '')
        : fact.type === taskFact.type
          ? taskFact.schema.parse(fact.value).date
          : fact.type === materialType
            ? typeof content === 'string'
              ? content
              : ''
            : (sourceText(fact)?.text ?? '');
    const text = raw.replace(/\s+/g, ' ').trim();
    return text.length <= 240 ? text : `${textSlice(text, 0, 239).content}…`;
  }) ?? '';

export const projectSource = (
  fact: FactSnapshot,
  anchor: SourceAnchorV1,
  recipient: 'learner' | 'workspace',
): SourceProjection | undefined =>
  tryOr(() => {
    if (anchor.kind === 'question') {
      const question = sourceQuestions(fact).find(item => item.id === anchor.itemId);
      return question && { title: displayOf(fact.type, fact.value).title, content: question.prompt };
    }
    if (anchor.kind === 'block') {
      if (fact.type !== textbookPageType) return;
      const page = textbookPageFrom(fact);
      const block = page.blocks.find(b => b.id === anchor.blockId);
      return block && { kind: 'page', title: page.title, content: textbookText(block.body) };
    }
    if (anchor.kind === 'answer-slot') {
      if (fact.type !== workbookAttemptType || anchor.slotId !== 'answer' || anchor.path?.length) return;
      const attempt = workbookAttempt(fact.value);
      const answer = attempt.answers[anchor.itemId];
      return answer !== undefined && Object.hasOwn(attempt.answers, anchor.itemId)
        ? { title: attempt.paper.title, content: answer }
        : undefined;
    }
    if (anchor.kind === 'text') {
      const source = sourceText(fact);
      if (!source || source.field !== anchor.field || anchor.end > source.text.length) return;
      const content = source.text.slice(
        clampPair(source.text, anchor.start),
        anchor.end < source.text.length ? clampPair(source.text, anchor.end) : source.text.length,
      );
      return content.isWellFormed() ? { title: source.title, content } : undefined;
    }
    if (fact.type === intakeFactType || (recipient === 'workspace' && fact.type === organizerNoteType)) {
      const s = sourceText(fact)!;
      return { title: s.title, content: s.text };
    }
    if (recipient === 'workspace' && fact.type === textbookPageType) {
      const page = textbookPageFrom(fact);
      return {
        kind: 'page',
        title: page.title,
        content: page.blocks
          .map(b => textbookText(b.body))
          .filter(Boolean)
          .join('\n\n'),
        ...(page.tags ? { tags: page.tags } : {}),
        blocks: page.blocks.map(({ id, parentId, body }) => ({ id, parentId, kind: body.kind })),
      };
    }
    if (recipient === 'workspace' && fact.type === workbookPaperType) {
      const paper = workbookPaper(fact.value);
      return { title: paper.title, content: formatQuestions(paper.questions, true) };
    }
    if (recipient === 'workspace' && fact.type === workbookAttemptType) {
      const { paper, answers, feedback } = workbookAttempt(fact.value);
      return {
        title: paper.title,
        content: paper.questions
          .map(({ id, prompt }, i) => {
            const verdict = feedback.find(item => item.questionId === id)?.result;
            return `${i + 1}. ${prompt}\n我的作答：${answers[id] ?? '未作答'}${verdict ? `\n反馈：${verdict}` : ''}`;
          })
          .join('\n\n'),
      };
    }
    const { title, text, kind, links, question } = displayOf(fact.type, fact.value);
    const tags = fact.type === workspaceEntryType ? workspaceEntry(fact.value).tags : undefined;
    return {
      title,
      content: text,
      ...(kind ? { kind } : {}),
      ...(tags ? { tags } : {}),
      ...(links ? { links } : {}),
      ...(question ? { question } : {}),
    };
  });

export function projectOpenedLearning(
  value: OpenedLearningRecord,
  fact: FactSnapshot,
  part: OpenedLearningPart,
): OpenedLearningRecord | undefined {
  const { sourceRef, question, nextOffset, ...body } = value;
  if (!sourceRef) return value;
  if (part.kind === 'block') {
    const block =
      fact.type === textbookPageType && sourceRef.anchor.kind === 'whole'
        ? textbookPageFrom(fact).blocks.find(b => b.id === part.blockId)
        : undefined;
    return (
      block && {
        id: sourceRef.fact.id,
        rev: sourceRef.fact.rev,
        kind: 'page',
        title: value.title,
        content: textbookText(block.body),
        part,
        sourceRef: { ...sourceRef, anchor: part },
      }
    );
  }
  if (part.kind === 'question') {
    const item = sourceRef.anchor.kind === 'whole' ? sourceQuestions(fact)[part.index - 1] : undefined;
    if (!item) return;
    const { assessments: _a, ...record } = body;
    return { ...record, content: item.prompt, part, sourceRef: { ...sourceRef, anchor: { kind: 'question', itemId: item.id } } };
  }
  if (part.kind === 'assessment')
    return { id: sourceRef.fact.id, rev: sourceRef.fact.rev, title: value.title, sourceRef, part, assessments: value.assessments ?? [] };
  if (
    sourceRef.anchor.kind === 'whole' &&
    (question || fact.type === workbookPaperType || fact.type === workbookAttemptType || fact.type === ridingPracticeType)
  ) {
    return { ...body, sourceRef, content: openedQuestionText(fact) };
  }
  return { ...body, sourceRef, ...(nextOffset !== undefined ? { nextOffset } : {}) };
}

export function workspaceReadRecord(record: SourceProjection & { sourceRef: SourceRefV1 }, offset: number, assessments: unknown[]) {
  const { sourceRef, title, tags, links, blocks, content: original } = record;
  const { content, nextOffset } = typeof original === 'string' ? textSlice(original, offset) : { content: original, nextOffset: null };
  return {
    id: sourceRef.fact.id,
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
          id,
          rev,
          title: textSlice(title, 0, 100).content,
          sourceRef,
          kind: 'paper',
          status: 'ready',
          usage: 'unknown',
        })),
      }
    : { state: 'unknown' };

export class WorkspaceCatalogInputError extends Error {}
export const categories = [
  ['practice', '练习', [ridingPracticeType]],
  ['paper', '试卷', [workbookPaperType]],
  ['attempt', '作答', [workbookAttemptType]],
  ['textbook', '个人教材', [textbookPageType]],
  ['note', '笔记', [organizerNoteType]],
  ['material', '材料', [materialType]],
  ['record', '学习记录', [studyRecordType]],
  ['goal', '目标', [goalFact.type]],
  ['task', '任务', [taskFact.type]],
  ['entry', '生成条目', [workspaceEntryType, assetType]],
].map(([id, label, types]) => ({ id, label, types }) as { readonly id: string; readonly label: string; readonly types: readonly string[] });
export const allowedTypes = new Set<string>(categories.flatMap(c => c.types));
export type AccessRow = {
  readonly id: string;
  readonly type: string;
  readonly current_rev: number;
  readonly purpose: unknown;
  readonly created_tick: string | number | bigint;
  readonly author: string;
};
export type AccessDisplay = { display: WorkspaceDisplay; purposes: readonly string[]; fact: FactSnapshot };

export const purposesOf = (value: unknown): string[] =>
  Array.isArray(value) && value.every(e => typeof e === 'string' && e.length > 0) ? [...new Set(value)] : [];
export const encodeCursor = (row: AccessRow): string =>
  Buffer.from(JSON.stringify([String(row.created_tick), row.id]), 'utf8').toString('base64url');
const readIntParam = (value: string | null, fallback: number, pattern: RegExp, msg: string, max?: number): number => {
  if (value === null || value === '') return fallback;
  if (!pattern.test(value)) throw new WorkspaceCatalogInputError(msg);
  return max === undefined ? Number(value) : Math.min(Number(value), max);
};
function decodeCursor(value: string | null): { readonly tick: string; readonly id: string } | undefined {
  if (!value) return undefined;
  const parsed = /^[A-Za-z0-9_-]{1,400}$/.test(value)
    ? tryOr(() => JSON.parse(Buffer.from(value, 'base64url').toString('utf8')))
    : undefined;
  if (!Array.isArray(parsed) || parsed.length !== 2 || !isTick(parsed[0]) || !isSourceFactId(parsed[1]))
    throw new WorkspaceCatalogInputError('分页位置无效。');
  return { tick: parsed[0], id: parsed[1] };
}

export function itemOf(row: AccessRow, { display, purposes, fact }: AccessDisplay) {
  const category = categories.find(c => (c.types as readonly string[]).includes(row.type));
  return {
    id: row.id,
    rev: row.current_rev,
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
  const start = Math.min(offset, read.display.text.length);
  const end = Math.min(start + limit, read.display.text.length);
  return {
    ...itemOf(row, read),
    related: [] as { id: string; title: string }[],
    ...(read.display.question ? { question: read.display.question } : {}),
    text: read.display.text.slice(start, end),
    offset: start,
    nextOffset: end < read.display.text.length ? end : null,
  };
}

const catalogKinds = new Set<string>([...workspaceEntryKinds, 'discipline', 'method', 'archetype', 'textbook', 'capture']);
export function workspaceCatalogQuery(params: URLSearchParams) {
  const limit = readIntParam(params.get('limit'), 20, /^[1-9][0-9]{0,5}$/, '分页数量无效。', 50);
  const cursor = decodeCursor(params.get('cursor'));
  const catParam = params.get('category');
  const category = !catParam || catParam === 'all' ? undefined : categories.find(e => e.id === catParam);
  if (catParam && catParam !== 'all' && !category) throw new WorkspaceCatalogInputError('学习记录分类无效。');
  const kind = params.get('kind');
  if (kind && !catalogKinds.has(kind)) throw new WorkspaceCatalogInputError('工作区条目类型无效。');
  const rawSearch = params.get('query')?.trim();
  if (rawSearch && (rawSearch.length > 120 || /[\u0000-\u001f\u007f]/.test(rawSearch)))
    throw new WorkspaceCatalogInputError('搜索词无效。');
  return { limit, cursor, kind, query: rawSearch || undefined, types: category ? [...category.types] : [...allowedTypes] };
}
export const workspaceCatalogPage = (params: URLSearchParams) => ({
  offset: readIntParam(params.get('offset'), 0, /^(?:0|[1-9][0-9]{0,7})$/, '内容位置无效。'),
  limit: readIntParam(params.get('limit'), 6_000, /^[1-9][0-9]{0,5}$/, '分页数量无效。', 12_000),
});
