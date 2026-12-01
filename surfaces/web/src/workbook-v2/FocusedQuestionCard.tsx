import { ReviewActionsCard, type ReviewActionsProps } from './ReviewActionsCard.tsx';
import { useEffect, useMemo, useState } from 'react';
import {
  validateArtifact,
  type Answer,
  type Artifact,
  type ArtifactIntentV1,
} from '../../../shared/presentation/index.ts';
import { ArtifactView } from '../presentation/ArtifactView.tsx';
import { extractCalcBindingsFromUnknown } from '../presentation/CalcBindingBadge.tsx';
import { QuestionCalcBindings } from '../workbook-presentation.tsx';
import MathText from '../math-text.tsx';
import {
  isRecord,
  parseStructuredBankAnswerRows,
  readTrimmed,
  type StructuredBankAnswerRow,
} from '../shared/safe-values.ts';
import type {
  CompanionCitation,
  Confidence,
  FocusedQuestion,
  L0Source,
  OpenedHintState,
  PendingAttachment,
  ReviewAttachment,
  SavedTakeawayState,
  WorkbookV2Assessment,
  WorkbookV2Feedback,
} from './types.ts';
import { ConfidenceSelector } from './ConfidenceSelector.tsx';
import {
  type PaperAttachmentController,
  QuestionAttachmentUploader,
  ReviewAttachmentWall,
  type UploadSummary,
} from './QuestionAttachmentUploader.tsx';
import { OwnWordsHint, OwnWordsTakeawayEditor, formatExpectedValue } from './OwnWordsTakeaway.tsx';
import { MarkLayer, type MarkedSpan } from '../memorize/MarkLayer';
import { CodeSandboxCard, detectCodeQuestion } from './CodeSandboxCard.tsx';
import {
  AssessTrigger,
  MarkCorrectedButton,
  RubricAssessmentCard,
  verdictMeta,
} from './RubricAssessmentCard.tsx';

const RUBRIC_PLACEHOLDER = '请独立完成并结合题目思路核对。';

function excerptOf(prompt: string, max = 60): string {
  const flat = prompt.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function formatVerdict(result: string): { label: string; tone: 'ok' | 'warn' | 'info' } {
  if (result === 'correct') return { label: '答对了', tone: 'ok' };
  if (result === 'incorrect') return { label: '有偏差', tone: 'warn' };
  if (result === 'partial') return { label: '部分正确', tone: 'info' };
  if (result === 'pending') return { label: '待评阅', tone: 'info' };
  if (result === 'self-check') return { label: '请自查', tone: 'info' };
  return { label: '未作答', tone: 'info' };
}

function formatSubmittedAnswer(answer: string | number | null | undefined, fallback: string): string | null {
  if (typeof answer === 'number') return String(answer);
  if (typeof answer === 'string' && answer.trim()) return answer.trim();
  if (fallback.trim()) return fallback.trim();
  return null;
}

const BOARD_BEGIN = '【交互画板作答】';
const BOARD_END = '【画板作答完】';

type BankSchemaField = { readonly path: string; readonly kind: string };
type BankSchemaSlot = { readonly slotId: string; readonly fields: readonly BankSchemaField[] };

function bankSchemaSlots(question: FocusedQuestion): readonly BankSchemaSlot[] {
  if (question.kind !== 'bank' || !Array.isArray(question.responseSchema)) return [];
  const slots: BankSchemaSlot[] = [];
  for (const entry of question.responseSchema) {
    if (!isRecord(entry) || typeof entry.slotId !== 'string' || !entry.slotId || !Array.isArray(entry.fields)) continue;
    const fields = entry.fields.flatMap((field) =>
      isRecord(field) && typeof field.path === 'string' && typeof field.kind === 'string'
        ? [{ path: field.path, kind: field.kind }]
        : [],
    );
    if (fields.length) slots.push({ slotId: entry.slotId, fields });
  }
  return slots;
}

function isStructuredBankSchema(slots: readonly BankSchemaSlot[]): boolean {
  if (!slots.length) return false;
  if (slots.length === 1 && slots[0]!.fields.length === 1) {
    const only = slots[0]!.fields[0]!;
    if (only.kind === 'text' && only.path === '') return false;
  }
  return true;
}

// 按后端 bankAnswers 契约编码结构化画板作答：[{ slotId, path, value }]，合并既有其它槽位。
function encodeStructuredBoardAnswers(
  slots: readonly BankSchemaSlot[],
  existing: string,
  answers: Record<string, Answer>,
): string | null {
  const incoming: StructuredBankAnswerRow[] = [];
  const removedKeys: { readonly slotId: string; readonly path: string }[] = [];
  for (const [slotId, answer] of Object.entries(answers)) {
    const slot = slots.find((candidate) => candidate.slotId === slotId);
    if (!slot) continue;
    const field = slot.fields.find((candidate) => candidate.path === '') ?? slot.fields[0];
    if (!field) continue;
    let value: Record<string, unknown> | null = null;
    if (answer.kind === 'selection') {
      if (field.kind !== 'structured') continue;
      value = { kind: 'structured', value: { kind: 'selection', ids: [...answer.ids] } };
    } else if (answer.kind === 'quantity') {
      if (field.kind !== 'numeric' && field.kind !== 'structured') continue;
      const unit = answer.unit.trim() || null;
      value =
        field.kind === 'numeric'
          ? { kind: 'numeric', value: answer.value, unit }
          : { kind: 'structured', value: { kind: 'range', value: answer.value, unit } };
    } else if (answer.kind === 'text') {
      if (field.kind !== 'text') continue;
      if (!answer.text.trim()) {
        removedKeys.push({ slotId: slot.slotId, path: field.path });
        continue;
      }
      value = { kind: 'text', value: answer.text };
    }
    if (value) incoming.push({ slotId: slot.slotId, path: field.path, value });
  }
  if (!incoming.length && !removedKeys.length) return null;
  const previous = parseStructuredBankAnswerRows(existing, true) ?? [];
  const kept = previous.filter(
    (row) =>
      !incoming.some((next) => next.slotId === row.slotId && next.path === row.path) &&
      !removedKeys.some((rem) => rem.slotId === row.slotId && rem.path === row.path),
  );
  const merged = [...kept, ...incoming];
  return merged.length > 0 ? JSON.stringify(merged) : '';
}

function formatSelectionIds(node: Artifact['sections'][number]['nodes'][number] | undefined, ids: readonly string[]): string {
  if (node?.kind === 'selection') {
    if (node.layout === 'passage') {
      return node.items.map((item) => item.label + (ids.includes(item.id) ? '／' : '')).join('') + node.tail;
    }
    return node.items.filter((item) => ids.includes(item.id)).map((item) => item.label).join('、') || '（未选择）';
  }
  return ids.join('、') || '（未选择）';
}

// 将结构化 bank 作答 JSON 格式化为人类可读摘要（供画板确认条与交卷复盘共用）。
function formatStructuredBankAnswer(raw: string, view: Artifact | null): string | null {
  const rows = parseStructuredBankAnswerRows(raw, true);
  if (!rows || !rows.length) return null;
  const nodes = view
    ? new Map(view.sections.flatMap((section) => section.nodes).map((node) => [node.id, node]))
    : new Map<string, Artifact['sections'][number]['nodes'][number]>();
  const lines: string[] = [];
  for (const row of rows) {
    const node = nodes.get(row.slotId);
    const label = node && 'label' in node ? node.label : `${row.slotId}${row.path}`;
    const val = row.value;
    if (val.kind === 'numeric' && typeof val.value === 'number') {
      const unit = readTrimmed(val.unit);
      lines.push(`${label}：${val.value}${unit ? ` ${unit}` : ''}`);
    } else if (val.kind === 'text') {
      const text = readTrimmed(val.value);
      if (text) lines.push(`${label}：${text}`);
    } else if (val.kind === 'structured' && isRecord(val.value)) {
      const structured = val.value;
      if ((structured.kind === 'selection' || structured.kind === 'breaks') && Array.isArray(structured.ids)) {
        const ids = structured.ids.filter((id): id is string => typeof id === 'string');
        lines.push(`${label}：${formatSelectionIds(node, ids)}`);
      } else if (structured.kind === 'range' && typeof structured.value === 'number') {
        const unit = readTrimmed(structured.unit);
        lines.push(`${label}：${structured.value}${unit ? ` ${unit}` : ''}`);
      }
    }
  }
  return lines.length ? lines.join('\n') : null;
}

// 把画板动作的作答载荷映射为清晰可读的文本，写入纯文字题的交卷作答。
function describeBoardAnswers(view: Artifact, answers: Record<string, Answer>): string | null {
  const nodes = new Map(view.sections.flatMap(section => section.nodes).map(node => [node.id, node]));
  const lines: string[] = [];
  for (const [id, answer] of Object.entries(answers)) {
    const node = nodes.get(id);
    if (!node || !('label' in node)) continue;
    if (answer.kind === 'quantity') {
      lines.push(`${node.label}：${answer.value} ${answer.unit}`);
    } else if (answer.kind === 'text') {
      if (answer.text.trim()) lines.push(`${node.label}：${answer.text.trim()}`);
    } else if (answer.kind === 'selection' && node.kind === 'selection') {
      lines.push(`${node.label}：${formatSelectionIds(node, answer.ids)}`);
    }
  }
  return lines.length ? lines.join('\n') : null;
}

// 画板作答块只替换上一轮完整块；学习者手写的补充说明始终原样保留。
function composeBoardAnswer(existing: string, board: string): string {
  const block = `${BOARD_BEGIN}\n${board}\n${BOARD_END}`;
  const begin = existing.indexOf(BOARD_BEGIN);
  const end = begin >= 0 ? existing.indexOf(BOARD_END, begin + BOARD_BEGIN.length) : -1;
  if (begin >= 0 && end > begin) {
    const stripped = (existing.slice(0, begin) + existing.slice(end + BOARD_END.length)).trim();
    return stripped ? `${block}\n\n${stripped}` : block;
  }
  const supplement = existing.trim();
  return supplement ? `${block}\n\n${supplement}` : block;
}

type SharedMaterialView = {
  readonly key: string;
  readonly title?: string | undefined;
  readonly texts: readonly string[];
};

function extractSharedMaterials(raw: readonly unknown[] | undefined): {
  readonly materials: readonly SharedMaterialView[];
  readonly totalChars: number;
  readonly totalParagraphs: number;
} {
  if (!Array.isArray(raw) || !raw.length) return { materials: [], totalChars: 0, totalParagraphs: 0 };
  const materials: SharedMaterialView[] = [];
  let totalChars = 0;
  let totalParagraphs = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    if (!isRecord(entry)) continue;
    const title = readTrimmed(entry.title) || undefined;
    const texts: string[] = [];
    if (Array.isArray(entry.pieces)) {
      for (const piece of entry.pieces) {
        if (isRecord(piece) && typeof piece.text === 'string' && piece.text.trim()) {
          texts.push(piece.text.trim());
        }
      }
    } else if (typeof entry.text === 'string' && entry.text.trim()) {
      texts.push(entry.text.trim());
    }
    if (!texts.length) continue;
    for (const t of texts) {
      totalChars += t.length;
      totalParagraphs += t.split(/\n+/).filter((line) => line.trim().length > 0).length;
    }
    materials.push({ key: readTrimmed(entry.blockId) || `material-${i}`, title, texts });
  }
  return { materials, totalChars, totalParagraphs };
}

function updateStructuredSlotAnswer(
  existing: string,
  slotId: string,
  path: string,
  kind: string,
  rawText: string,
  unit: string,
): string {
  const previous = parseStructuredBankAnswerRows(existing, true) ?? [];
  const kept = previous.filter((row) => row.slotId !== slotId || row.path !== path);
  const trimmed = rawText.trim();
  if (kind === 'numeric') {
    if (trimmed) {
      const num = Number(trimmed);
      if (Number.isFinite(num)) {
        kept.push({ slotId, path, value: { kind: 'numeric', value: num, unit: unit.trim() || null } });
      }
    }
  } else if (kind === 'structured') {
    if (trimmed) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (isRecord(parsed) || Array.isArray(parsed)) {
          kept.push({ slotId, path, value: { kind: 'structured', value: parsed } });
        }
      } catch {
        // 编辑中尚未闭合的 JSON 仅保留在本地草稿，不以错误类型写入答案。
      }
    }
  } else if (kind === 'text' && trimmed) {
    kept.push({ slotId, path, value: { kind: 'text', value: rawText } });
  }
  return kept.length ? JSON.stringify(kept) : '';
}

// P2-3：参考答案为空或默认占位语时不展示「参考答案」区块。
function showExpected(expected: string | WorkbookV2Feedback['expected'] | null | undefined): boolean {
  if (expected === null || expected === undefined) return false;
  if (typeof expected === 'string') {
    const trimmed = expected.trim();
    return trimmed !== '' && trimmed !== RUBRIC_PLACEHOLDER;
  }
  if (expected.kind === 'rubric') {
    const trimmed = expected.rubric.trim();
    return trimmed !== '' && trimmed !== RUBRIC_PLACEHOLDER;
  }
  return true;
}

export function FocusedQuestionCard({
  paperId,
  paperRev,
  index,
  total,
  question,
  answer,
  onAnswer,
  confidence,
  onConfidence,
  attachmentController,
  onAttachments,
  registerAttachments,
  l0Source,
  openedHint,
  onOpenedHintChange,
  reviewAttachments,
  feedback,
  submittedAnswer,
  savedTakeaway,
  onSavedTakeawayChange,
  attemptId,
  attemptRev,
  assessment,
  assessEligible,
  assessing,
  onAssess,
  assessmentDestination,
  scratch = '',
  onScratchChange,
  correction,
  correctionBusy,
  reviewActions,
  onCorrect,
  submitted,
  disabled,
  onCite,
}: {
  paperId: string;
  paperRev?: number | undefined;
  index: number;
  total: number;
  question: FocusedQuestion;
  answer: string;
  onAnswer: (itemId: string, value: string) => void;
  confidence: Confidence | null;
  onConfidence: (itemId: string, value: Confidence | null) => void;
  attachmentController?: PaperAttachmentController | undefined;
  onAttachments?: ((itemId: string, attachments: readonly PendingAttachment[], summary: UploadSummary) => void) | undefined;
  registerAttachments?: ((itemId: string, restore: readonly PendingAttachment[] | null) => readonly PendingAttachment[]) | undefined;
  l0Source?: L0Source | undefined;
  openedHint?: OpenedHintState | null | undefined;
  onOpenedHintChange?: ((itemId: string, next: OpenedHintState) => void) | undefined;
  reviewAttachments?: readonly ReviewAttachment[] | undefined;
  feedback?: WorkbookV2Feedback | undefined;
  submittedAnswer?: string | number | null | undefined;
  savedTakeaway?: SavedTakeawayState | null | undefined;
  onSavedTakeawayChange?: ((itemId: string, next: SavedTakeawayState | null) => void) | undefined;
  attemptId?: string | undefined;
  attemptRev?: number | undefined;
  assessment?: WorkbookV2Assessment | undefined;
  assessEligible?: boolean | undefined;
  assessing?: boolean | undefined;
  onAssess?: (() => void) | undefined;
  assessmentDestination?: { model: string; baseUrl: string } | undefined;
  scratch?: string;
  onScratchChange?: (value: string) => void;
  correction?: { attemptRev: number; recorded: boolean } | undefined;
  correctionBusy?: boolean | undefined;
  reviewActions?: ReviewActionsProps | undefined;
  onCorrect?: (() => void) | undefined;
  submitted: boolean;
  disabled?: boolean | undefined;
  onCite?: ((citation: CompanionCitation) => void) | undefined;
}) {
  const cite = useMemo<CompanionCitation>(
    () => ({
      kind: 'question',
      paperId,
      itemId: question.id,
      title: `第 ${index + 1} 题`,
      excerpt: excerptOf(question.prompt),
    }),
    [paperId, question.id, question.prompt, index],
  );

  // 交互画板题：interaction 校验为合法 Artifact v1 时在作答区直接渲染。
  const artifact = useMemo(() => {
    if (question.kind !== 'bank' || question.interaction === null || question.interaction === undefined) return null;
    const result = validateArtifact(question.interaction);
    return result.ok ? result.view : null;
  }, [question]);
  const schemaSlots = useMemo(() => bankSchemaSlots(question), [question]);
  const codeQuestion = useMemo(() => detectCodeQuestion(question), [question]);
  const isStructuredBank = useMemo(() => isStructuredBankSchema(schemaSlots), [schemaSlots]);
  const sandboxResult = submitted
    ? (assessment?.sandboxResult ??
      assessment?.codeSandboxResult ??
      feedback?.sandboxResult ??
      feedback?.codeSandboxResult)
    : undefined;
  const lockedActions = useMemo(() => {
    if (!artifact || !submitted) return undefined;
    return Object.fromEntries(
      artifact.sections
        .flatMap(section => section.nodes)
        .filter(node => node.kind === 'action')
        .map(node => [node.id, '本题已交卷，画板仅作回看。']),
    );
  }, [artifact, submitted]);
  const structuredBoardSummary = useMemo(
    () => (isStructuredBank ? formatStructuredBankAnswer(answer, artifact) : null),
    [isStructuredBank, answer, artifact],
  );
  const boardRecorded = isStructuredBank ? structuredBoardSummary !== null : answer.includes(BOARD_BEGIN);

  function captureBoardAction(request: ArtifactIntentV1) {
    if (!artifact) return;
    if (isStructuredBank) {
      const encoded = encodeStructuredBoardAnswers(schemaSlots, answer, request.action.answers);
      if (encoded !== null) onAnswer(question.id, encoded);
      return;
    }
    const board = describeBoardAnswers(artifact, request.action.answers);
    if (!board) return;
    onAnswer(question.id, composeBoardAnswer(answer, board));
  }

  const rubricVerdict = verdictMeta(assessment);
  const corrected = correction?.recorded === true;
  const appeal = reviewActions?.appeal;
  const currentResolution = appeal?.status === 'resolved' && !appeal.stale ? appeal.resolution : undefined;
  const verdict = verdictMeta(currentResolution) ?? rubricVerdict ?? (feedback ? formatVerdict(feedback.result) : null);
  const rawShownAnswer = formatSubmittedAnswer(submittedAnswer === undefined ? feedback?.answer : submittedAnswer, submitted ? '' : answer);
  const shownAnswer =
    rawShownAnswer && isStructuredBank
      ? formatStructuredBankAnswer(rawShownAnswer, artifact) ?? rawShownAnswer
      : rawShownAnswer;
  const formattedExpected = showExpected(feedback?.expected) ? formatExpectedValue(feedback?.expected) : null;

  const shared = useMemo(() => extractSharedMaterials(question.sharedMaterials), [question.sharedMaterials]);
  // 真实做题标词：题干与共用材料各按自身文本偏移记录；作答中不绑 attempt，交卷后绑当前这次作答。
  const [stemMarks, setStemMarks] = useState<readonly MarkedSpan[]>([]);
  const [passageMarks, setPassageMarks] = useState<readonly MarkedSpan[]>([]);
  useEffect(() => { setStemMarks([]); setPassageMarks([]); }, [question.id, attemptId]);
  const han = (value: string) => /\p{Script=Han}/u.test(value);
  const markSource = { kind: 'question' as const, paperId, paperRev: paperRev ?? 1, questionId: question.id, ...(attemptId ? { attemptId } : {}) };
  const hasSharedMaterials = shared.materials.length > 0;
  const defaultSplitLayout = shared.totalChars >= 240 || shared.totalParagraphs >= 3;
  const splitPrefKey = `wbv2-split:${paperId}`;
  const [splitLayout, setSplitLayout] = useState<boolean>(() => {
    if (!hasSharedMaterials) return false;
    try {
      const saved = sessionStorage.getItem(splitPrefKey);
      if (saved === 'split') return true;
      if (saved === 'stack') return false;
    } catch {
      // sessionStorage 不可用时采用默认排布。
    }
    return defaultSplitLayout;
  });
  useEffect(() => {
    if (!hasSharedMaterials) {
      setSplitLayout(false);
      return;
    }
    try {
      const saved = sessionStorage.getItem(splitPrefKey);
      if (saved === 'split') { setSplitLayout(true); return; }
      if (saved === 'stack') { setSplitLayout(false); return; }
    } catch {
      // 忽略存储异常。
    }
    setSplitLayout(defaultSplitLayout);
  }, [hasSharedMaterials, defaultSplitLayout, splitPrefKey]);
  function toggleSplitLayout() {
    const next = !splitLayout;
    setSplitLayout(next);
    try {
      sessionStorage.setItem(splitPrefKey, next ? 'split' : 'stack');
    } catch {
      // 忽略存储异常。
    }
  }

  const structuredSlotRows = useMemo(
    () => (isStructuredBank && !artifact ? parseStructuredBankAnswerRows(answer, true) ?? [] : []),
    [isStructuredBank, artifact, answer],
  );
  const [slotDrafts, setSlotDrafts] = useState<Record<string, string>>({});
  useEffect(() => { setSlotDrafts({}); }, [question.id]);

  const sharedMaterialNode = hasSharedMaterials ? (
    <aside
      className={splitLayout ? 'wbv2-shared wbv2-split-passage' : 'wbv2-shared'}
      aria-label="共用材料与公共题干"
    >
      <div className="wbv2-shared-head">
        <span className="wbv2-shared-title">
          {defaultSplitLayout ? '共用阅读材料' : '共用题干'}
          {shared.materials.length === 1 && shared.materials[0]?.title ? ` · ${shared.materials[0].title}` : ''}
        </span>
        <button
          type="button"
          className="wbv2-shared-toggle"
          onClick={toggleSplitLayout}
          title={splitLayout ? '切换为上下排布' : '切换为左右分栏阅读'}
        >
          {splitLayout ? '上下排布' : '左右分栏'}
        </button>
      </div>
      <div className="wbv2-shared-body">
        {shared.materials.map((material) => (
          <div key={material.key} className="wbv2-shared-section">
            {shared.materials.length > 1 && material.title && (
              <p className="wbv2-shared-subtitle">{material.title}</p>
            )}
            {material.texts.map((text, textIndex) => (
              <div key={textIndex} className="wbv2-shared-text">
                <MarkLayer language={han(text) ? 'zh' : 'en'} region="passage" text={text} source={markSource} marked={passageMarks} onChange={setPassageMarks}>
                  <MathText text={text} />
                </MarkLayer>
              </div>
            ))}
          </div>
        ))}
      </div>
    </aside>
  ) : null;

  const questionWorkNode = (
    <div className={splitLayout ? 'wbv2-split-work' : undefined}>
      <div className="wbv2-prompt">
        <MarkLayer language={han(question.prompt) ? 'zh' : 'en'} region="stem" text={question.prompt} source={markSource} marked={stemMarks} onChange={setStemMarks}>
          <MathText text={question.prompt} />
        </MarkLayer>
      </div>

      {(() => {
        const questionCalc = extractCalcBindingsFromUnknown(question);
        return (
          <QuestionCalcBindings
            itemId={question.id}
            bindings={questionCalc?.bindings}
            verification={questionCalc?.verification}
          />
        );
      })()}

      {artifact && (
        <div className="wbv2-artifact">
          <ArtifactView
            view={artifact}
            mount={{ mountId: `workbook-${paperId}-${question.id}`, stateRev: 0 }}
            unavailable={lockedActions}
            onAction={(request) => {
              if (!submitted) captureBoardAction(request);
            }}
          />
          {!submitted && isStructuredBank ? (
            <div className="wbv2-board-note" role="status">
              {structuredBoardSummary ? (
                <>
                  <span>已记录画板作答，可直接交卷：</span>
                  {structuredBoardSummary.split('\n').map((line, lineIndex) => (
                    <div key={lineIndex}>{line}</div>
                  ))}
                </>
              ) : (
                <span>请在上方交互画板完成操作并点击画板提交按钮记录作答。</span>
              )}
            </div>
          ) : !submitted && boardRecorded ? (
            <p className="wbv2-board-note" role="status">
              已记录画板作答，可补充说明或直接交卷。
            </p>
          ) : null}
        </div>
      )}

      {!submitted ? (
        <>
          {codeQuestion ? (
            <CodeSandboxCard
              spec={codeQuestion}
              rawAnswer={answer}
              onRawAnswerChange={(encoded) => onAnswer(question.id, encoded)}
              submitted={false}
              disabled={disabled}
              sandboxResult={undefined}
            />
          ) : isStructuredBank && !artifact ? (
            <div className="wbv2-bank-slots" role="group" aria-label="结构化作答位">
              {schemaSlots.flatMap((slot) =>
                slot.fields.map((field) => {
                  const fieldKey = `${slot.slotId}:${field.path}`;
                  const row = structuredSlotRows.find((r) => r.slotId === slot.slotId && r.path === field.path);
                  const storedText =
                    row?.value.kind === 'numeric'
                      ? String(row.value.value ?? '')
                      : row?.value.kind === 'text'
                        ? String(row.value.value ?? '')
                        : row?.value.kind === 'structured'
                          ? JSON.stringify(row.value.value)
                          : '';
                  const draftText = Object.hasOwn(slotDrafts, fieldKey) ? slotDrafts[fieldKey]! : storedText;
                  const unitKey = `${fieldKey}::unit`;
                  const storedUnit = row?.value.kind === 'numeric' ? (readTrimmed(row.value.unit) ?? '') : '';
                  const unitText = Object.hasOwn(slotDrafts, unitKey) ? slotDrafts[unitKey]! : storedUnit;
                  const label = field.path ? `${slot.slotId}${field.path}` : slot.slotId;
                  const invalidStructured =
                    field.kind === 'structured' &&
                    draftText.trim().length > 0 &&
                    row?.value.kind !== 'structured';
                  return (
                    <div key={fieldKey} className="wbv2-bank-slot">
                      <label className="wbv2-bank-slot-label">
                        <span>{label}</span>
                        {field.kind === 'numeric' ? (
                          <div className="wbv2-bank-slot-numeric">
                            <input
                              type="text"
                              inputMode="decimal"
                              value={draftText}
                              disabled={disabled}
                              placeholder="填写数值"
                              onChange={(event) => {
                                const nextRaw = event.currentTarget.value;
                                setSlotDrafts((prev) => ({ ...prev, [fieldKey]: nextRaw }));
                                onAnswer(
                                  question.id,
                                  updateStructuredSlotAnswer(answer, slot.slotId, field.path, 'numeric', nextRaw, unitText),
                                );
                              }}
                            />
                            <input
                              type="text"
                              value={unitText}
                              disabled={disabled}
                              placeholder="单位（可选）"
                              onChange={(event) => {
                                const nextUnit = event.currentTarget.value;
                                setSlotDrafts((prev) => ({ ...prev, [unitKey]: nextUnit }));
                                onAnswer(
                                  question.id,
                                  updateStructuredSlotAnswer(answer, slot.slotId, field.path, 'numeric', draftText, nextUnit),
                                );
                              }}
                            />
                          </div>
                        ) : field.kind === 'text' ? (
                          <textarea
                            rows={2}
                            value={draftText}
                            disabled={disabled}
                            placeholder={`填写 ${label} 的解答`}
                            onChange={(event) => {
                              const nextRaw = event.currentTarget.value;
                              setSlotDrafts((prev) => ({ ...prev, [fieldKey]: nextRaw }));
                              onAnswer(
                                question.id,
                                updateStructuredSlotAnswer(answer, slot.slotId, field.path, 'text', nextRaw, ''),
                              );
                            }}
                          />
                        ) : field.kind === 'structured' ? (
                          <>
                            <textarea
                              rows={3}
                              value={draftText}
                              disabled={disabled}
                              placeholder={`以 JSON 对象或数组填写 ${label}`}
                              onChange={(event) => {
                                const nextRaw = event.currentTarget.value;
                                setSlotDrafts((prev) => ({ ...prev, [fieldKey]: nextRaw }));
                                onAnswer(
                                  question.id,
                                  updateStructuredSlotAnswer(answer, slot.slotId, field.path, 'structured', nextRaw, ''),
                                );
                              }}
                            />
                            {invalidStructured && (
                              <p className="wbv2-board-note" role="status">
                                请输入合法的 JSON 对象或数组后才会记录该结构化作答位。
                              </p>
                            )}
                          </>
                        ) : (
                          <p className="wbv2-board-note" role="status">
                            {label} 需要{field.kind === 'attachment' ? '附件' : '过程记录'}作答，请使用下方对应区域提交。
                          </p>
                        )}
                      </label>
                    </div>
                  );
                }),
              )}
            </div>
          ) : !(isStructuredBank && artifact) ? (
            <div className="wbv2-answer">
              {question.kind === 'numeric' || question.kind === 'exact' ? (
                <input
                  type="text"
                  value={answer}
                  disabled={disabled}
                  placeholder="写下你的答案"
                  onChange={(event) => onAnswer(question.id, event.currentTarget.value)}
                  aria-label="答案"
                />
              ) : (
                <textarea
                  value={answer}
                  disabled={disabled}
                  placeholder="写下你的解答过程与答案"
                  onChange={(event) => onAnswer(question.id, event.currentTarget.value)}
                  aria-label="解答"
                />
              )}
              {question.kind === 'numeric' && question.unit && <p className="wbv2-unit">单位：{question.unit}</p>}
            </div>
          ) : null}

          <ConfidenceSelector value={confidence} onChange={(nextValue) => onConfidence(question.id, nextValue)} disabled={disabled} />

          <QuestionAttachmentUploader
            paperId={paperId}
            itemId={question.id}
            disabled={disabled}
            controller={attachmentController}
            onChange={onAttachments}
            register={registerAttachments}
          />

          <OwnWordsHint
            paperId={paperId}
            paperRev={paperRev}
            itemId={question.id}
            source={l0Source}
            submitted={submitted}
            initialOpened={openedHint}
            onOpenedChange={onOpenedHintChange ? (next) => onOpenedHintChange(question.id, next) : undefined}
          />

          <details className="wbv2-scratch">
            <summary>
              草稿 / 解题思路
              {scratch.trim() ? <span className="wbv2-scratch-badge">有草稿</span> : null}
            </summary>
            <div className="wbv2-scratch-body">
              <textarea
                rows={4}
                maxLength={4000}
                value={scratch}
                disabled={disabled}
                placeholder="在这里推演、列式、记疑点…（仅保存在这台电脑上）"
                aria-label="本题草稿"
                onChange={(event) => onScratchChange?.(event.currentTarget.value)}
              />
              <div className="wbv2-scratch-foot">
                <span className="wbv2-scratch-hint">
                  {scratch.trim() ? `${scratch.trim().length} 字 · 本机自动保存` : '本机自动保存'}
                </span>
                <button type="button" className="wbv2-scratch-clear" disabled={disabled || !scratch} onClick={() => onScratchChange?.('')}>
                  清空草稿
                </button>
              </div>
            </div>
          </details>
        </>
      ) : (
        <>
          {codeQuestion && (
            <CodeSandboxCard
              spec={codeQuestion}
              rawAnswer={answer}
              submittedRawAnswer={rawShownAnswer}
              onRawAnswerChange={(encoded) => onAnswer(question.id, encoded)}
              submitted
              disabled={disabled}
              sandboxResult={sandboxResult}
            />
          )}
          {((!codeQuestion && shownAnswer) || formattedExpected || feedback?.explanation) && (
            <section className="wbv2-feedback" aria-label="本题复盘">
              {!codeQuestion && shownAnswer && (
                <div className="wbv2-feedback-row">
                  <span className="wbv2-feedback-label">你的作答</span>
                  <div className="wbv2-feedback-value">
                    {shownAnswer.includes('\n')
                      ? shownAnswer.split('\n').map((line, lineIndex) => <div key={lineIndex}>{line}</div>)
                      : shownAnswer}
                  </div>
                </div>
              )}
              {formattedExpected && (
                <div className="wbv2-feedback-row">
                  <span className="wbv2-feedback-label">{question.kind === 'rubric' ? '评分标准' : '参考答案'}</span>
                  <div className="wbv2-feedback-value">
                    <MathText text={formattedExpected} />
                  </div>
                </div>
              )}
              {feedback?.explanation && (
                <div className="wbv2-feedback-row">
                  <span className="wbv2-feedback-label">解析要点</span>
                  <div className="wbv2-feedback-value">
                    <MathText text={feedback.explanation} />
                  </div>
                </div>
              )}
            </section>
          )}
          {reviewAttachments && reviewAttachments.length > 0 && <ReviewAttachmentWall attachments={reviewAttachments} />}
          {assessment && !currentResolution && <RubricAssessmentCard assessment={assessment} />}
          {assessEligible && onAssess && assessmentDestination && !currentResolution && (
            <AssessTrigger key={assessmentDestination.baseUrl + assessmentDestination.model} destination={assessmentDestination} assessing={assessing === true} onAssess={onAssess} />
          )}
          {correction && onCorrect && (
            <div className="wbv2-correction-row">
              <MarkCorrectedButton
                busy={correctionBusy === true}
                recorded={corrected}
                onMark={onCorrect}
              />
            </div>
          )}
          {reviewActions && <ReviewActionsCard {...reviewActions} />}
          {attemptId && (
            <OwnWordsTakeawayEditor
              paperId={paperId}
              attemptId={attemptId}
              attemptRev={attemptRev}
              itemId={question.id}
              submitted={submitted}
              initialSaved={savedTakeaway}
              onSavedChange={onSavedTakeawayChange ? (next) => onSavedTakeawayChange(question.id, next) : undefined}
            />
          )}
        </>
      )}
    </div>
  );

  return (
    <article
      className={splitLayout ? 'wbv2-card is-split' : 'wbv2-card'}
      tabIndex={-1}
      data-wbv2-question-id={question.id}
      aria-label={`第 ${index + 1} 题，共 ${total} 题`}
    >
      <header className="wbv2-qhead">
        <span className="wbv2-qnum">
          <span className="wbv2-pill">第 {index + 1} / {total} 题</span>
          {submitted && verdict && <span className={`wbv2-verdict is-${verdict.tone}`}>{verdict.label}</span>}
        </span>
        {onCite && (
          <button type="button" className="wbv2-cite" onClick={() => onCite(cite)} title="引用此题到右侧同伴">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" aria-hidden>
              <path d="M8 11h8M8 15h5M21 12a9 9 0 1 1-4.4-7.7" strokeLinecap="round" />
              <path d="M21 4v5h-5" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            引用到同伴
          </button>
        )}
      </header>

      {splitLayout ? (
        <div className="wbv2-split-grid">
          {sharedMaterialNode}
          {questionWorkNode}
        </div>
      ) : (
        <>
          {sharedMaterialNode}
          {questionWorkNode}
        </>
      )}
    </article>
  );
}
