import { ReviewActionsCard, type ReviewActionsProps } from './ReviewActionsCard.tsx';
import { parseTraceSteps, TraceInputEditor, type TraceStepEntry } from './TraceInputEditor.tsx';
import { useEffect, useMemo, useRef, useState, type ClipboardEvent } from 'react';
import { Chip } from '../ui';
import {
  artifactNodes,
  compileArtifact,
  type Answer,
  type ArtifactIntentV1,
  type InteractiveArtifact,
  type InteractiveNodeV2,
  type ViewNode,
} from '../../../shared/presentation/index.ts';
import { ArtifactView } from '../presentation/ArtifactView.tsx';
import { answerControlView } from '../../../../kernel/src/answer-control-view.ts';
import { foldTexEscapes, StructuredBlocks, structuredBlocksFromUnknown, type StructuredBlockWire } from '../iqdb.tsx';
import { QuestionCalcBindings } from '../workbook-presentation.tsx';
import MathText from '../math-text.tsx';
import {
  isRecord,
  parseStructuredBankAnswerRows,
  readTrimmed,
  type StructuredBankAnswerRow,
} from '../shared/safe-values.ts';
import { recordHintExposure } from './api.ts';
import type {
  CompanionCitation,
  FocusedQuestion,
  HintLadder,
  L0Source,
  OpenedHintState,
  PendingAttachment,
  ReviewAttachment,
  SavedTakeawayState,
  WorkbookMaterialAnchor,
  WorkbookFormalCriterion,
  WorkbookV2Assessment,
  WorkbookV2Feedback,
} from './types.ts';
import {
  type PaperAttachmentController,
  QuestionAttachmentUploader,
  ReviewAttachmentWall,
  type UploadSummary,
} from './QuestionAttachmentUploader.tsx';
import { OwnWordsHint, OwnWordsTakeawayEditor, formatExpectedValue } from './OwnWordsTakeaway.tsx';
import { MarkLayer, type MarkedSpan } from '../memorize/MarkLayer';
import { CodeSandboxCard, detectCodeQuestion } from './CodeSandboxCard.tsx';
import { TopologyAnswerEditor } from './TopologyAnswerEditor.tsx';
import {
  AssessTrigger,
  MarkCorrectedButton,
  RubricAssessmentCard,
  verdictMeta,
} from './RubricAssessmentCard.tsx';
import { LateralIntuitionBar, MasterCraftPanel, type MasterFirst30sWire } from './MasterCraftPanel.tsx';

const RUBRIC_PLACEHOLDER = '请独立完成并结合题目思路核对。';

const SCAFFOLD_TIERS = [
  {
    id: 'socratic_nudge',
    label: '只要这一步提示',
    focusLabel: '只要这一步提示',
    instruction: '【微支架·只给一步提示】我卡在当前这一步，请只给这一步的最小方向提示，不要给出完整解法或答案。',
  },
  {
    id: 'faded_step_relay',
    label: '帮我写一半我接力',
    focusLabel: '帮我写一半我接力',
    instruction: '【微支架·半成品接力】请帮我写出前半段起手步骤并留出下一步让我接力完成，不要直接写完。',
  },
  {
    id: 'full_reveal_deferred',
    label: '直接看解析并约明日复测',
    focusLabel: '直接看解析并约明日复测',
    instruction: '【微支架·直接看解析并约明日复测】请直接讲清本题完整解析要点，并记下明天换参复测一道同类题。',
  },
] as const;

type ScaffoldTierId = (typeof SCAFFOLD_TIERS)[number]['id'];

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
  if (typeof answer === 'string' && answer.trim()) return answer.replace(/\s+$/, '');
  if (fallback.trim()) return fallback.replace(/\s+$/, '');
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

function formatSelectionIds(node: ViewNode | InteractiveNodeV2 | undefined, ids: readonly string[]): string {
  if (node?.kind === 'selection') {
    if (node.layout === 'passage') {
      return node.items.map((item) => item.label + (ids.includes(item.id) ? '／' : '')).join('') + node.tail;
    }
    return node.items.filter((item) => ids.includes(item.id)).map((item) => item.label).join('、') || '（未选择）';
  }
  return ids.join('、') || '（未选择）';
}

// 将结构化 bank 作答 JSON 格式化为人类可读摘要（供画板确认条与交卷复盘共用）。
function formatStructuredBankAnswer(raw: string, view: InteractiveArtifact | null): string | null {
  const rows = parseStructuredBankAnswerRows(raw, true);
  if (!rows || !rows.length) return null;
  const nodes = view
    ? new Map<string, ViewNode | InteractiveNodeV2>(artifactNodes(view).map((node) => [node.id, node]))
    : new Map<string, ViewNode | InteractiveNodeV2>();
  const lines: string[] = [];
  for (const row of rows) {
    const node = nodes.get(row.slotId);
    const label = node && 'label' in node ? node.label : `${row.slotId}${row.path}`;
    const val = row.value;
    if (val.kind === 'numeric' && (typeof val.value === 'number' || typeof val.value === 'string')) {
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
      } else if (structured.kind === 'diagram' && Array.isArray(structured.segments)) {
        lines.push(`${label}：${structured.segments.length} 条线段`);
      } else if (structured.kind === 'circuit' && Array.isArray(structured.components) && Array.isArray(structured.wires)) {
        lines.push(`${label}：${structured.components.length} 个元件，${structured.wires.length} 条连线`);
      }
    } else if (val.kind === 'trace' && Array.isArray(val.steps)) {
      const traceSteps = parseTraceSteps(val.steps);
      if (traceSteps.length > 0) {
        const rendered = traceSteps
          .map((entry, idx) => `${idx + 1}. ${entry.step}${entry.value !== undefined && entry.value !== '' ? ` = ${entry.value}` : ''}`)
          .join('；');
        lines.push(`${label}：${rendered}`);
      }
    }
  }
  return lines.length ? lines.join('\n') : null;
}

// 把画板动作的作答载荷映射为清晰可读的文本，写入纯文字题的交卷作答。
function describeBoardAnswers(view: InteractiveArtifact, answers: Record<string, Answer>): string | null {
  const nodes = new Map<string, ViewNode | InteractiveNodeV2>(artifactNodes(view).map(node => [node.id, node]));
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
  readonly title?: string | undefined;
  readonly texts: readonly string[];
  readonly blocks: readonly StructuredBlockWire[];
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
    for (const text of texts) {
      totalChars += text.length;
      totalParagraphs += text.split(/\n+/).filter((line) => line.trim().length > 0).length;
    }
    materials.push({ title, texts, blocks: structuredBlocksFromUnknown(entry.blocks) });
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
      kept.push({ slotId, path, value: { kind: 'numeric', value: rawText, unit: unit.trim() || null } });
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

function updateTraceSlotAnswer(
  existing: string,
  slotId: string,
  path: string,
  steps: readonly TraceStepEntry[],
): string {
  const previous = parseStructuredBankAnswerRows(existing, true) ?? [];
  const kept = previous.filter((row) => row.slotId !== slotId || row.path !== path);
  const cleaned = steps
    .map((entry) => ({
      step: entry.step.trim(),
      ...(entry.value !== undefined && entry.value.trim() ? { value: entry.value.trim() } : {}),
    }))
    .filter((entry) => entry.step.length > 0);
  if (cleaned.length > 0) {
    kept.push({ slotId, path, value: { kind: 'trace', steps: cleaned } });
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

function HintLadderDisclosure({
  paperId,
  paperRev,
  itemId,
  ladder,
  disabled,
}: {
  readonly paperId: string;
  readonly paperRev: number;
  readonly itemId: string;
  readonly ladder: HintLadder;
  readonly disabled: boolean;
}) {
  const [revealed, setRevealed] = useState<{ l1?: boolean; l2?: boolean; solution?: boolean }>({});
  const [busyLevel, setBusyLevel] = useState<string | null>(null);
  const [error, setError] = useState('');

  async function unlock(level: 'hint_l1' | 'hint_l2' | 'solution') {
    if (busyLevel || disabled) return;
    setBusyLevel(level);
    setError('');
    try {
      await recordHintExposure(paperId, { paperRev, itemId, level });
      setRevealed((prev) => ({
        ...prev,
        ...(level === 'hint_l1' ? { l1: true } : level === 'hint_l2' ? { l2: true } : { solution: true }),
      }));
    } catch {
      setError('提示记录未能写入，请稍后重试。');
    } finally {
      setBusyLevel(null);
    }
  }

  return (
    <section className="wbv2-hint-ladder" aria-label="分级提示">
      <div className="wbv2-hint-ladder-actions">
        {ladder.l1 && !revealed.l1 && (
          <button type="button" className="text-button" disabled={disabled || busyLevel !== null} onClick={() => void unlock('hint_l1')}>
            {busyLevel === 'hint_l1' ? '正在记录提示…' : '查看 L1 方向提示'}
          </button>
        )}
        {ladder.l2 && (!ladder.l1 || revealed.l1) && !revealed.l2 && (
          <button type="button" className="text-button" disabled={disabled || busyLevel !== null} onClick={() => void unlock('hint_l2')}>
            {busyLevel === 'hint_l2' ? '正在记录提示…' : '查看 L2 关键步骤'}
          </button>
        )}
        {ladder.solution && (!ladder.l2 || revealed.l2) && !revealed.solution && (
          <button type="button" className="text-button" disabled={disabled || busyLevel !== null} onClick={() => void unlock('solution')}>
            {busyLevel === 'solution' ? '正在记录提示…' : '查看 L3 完整解答'}
          </button>
        )}
      </div>
      {error && <p className="wbv2-error" role="alert">{error}</p>}
      {revealed.l1 && ladder.l1 && (
        <div className="wbv2-hint-rung">
          <strong>L1 方向提示</strong>
          <MathText text={ladder.l1} />
        </div>
      )}
      {revealed.l2 && ladder.l2 && (
        <div className="wbv2-hint-rung">
          <strong>L2 关键步骤</strong>
          <MathText text={ladder.l2} />
        </div>
      )}
      {revealed.solution && ladder.solution && (
        <div className="wbv2-hint-rung">
          <strong>L3 完整解答</strong>
          <MathText text={ladder.solution} />
        </div>
      )}
    </section>
  );
}

export function FocusedQuestionCard({
  paperId,
  paperRev,
  paperTitle,
  index,
  total,
  question,
  answer,
  onAnswer,
  attachmentController,
  onAttachments,
  registerAttachments,
  l0Source,
  hintLadder,
  masterFirst30s,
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
  hideSharedMaterial = false,
  materialAnchors,
  criteria,
  onJumpToMaterial,
  assessmentConsent,
  onAssessmentConsent,
  materialFocus,
}: {
  paperId: string;
  paperRev?: number | undefined;
  paperTitle?: string | undefined;
  index: number;
  total: number;
  question: FocusedQuestion;
  answer: string;
  onAnswer: (itemId: string, value: string) => void;
  attachmentController?: PaperAttachmentController | undefined;
  onAttachments?: ((itemId: string, attachments: readonly PendingAttachment[], summary: UploadSummary) => void) | undefined;
  registerAttachments?: ((itemId: string, restore: readonly PendingAttachment[] | null) => readonly PendingAttachment[]) | undefined;
  l0Source?: L0Source | undefined;
  hintLadder?: HintLadder | undefined;
  masterFirst30s?: MasterFirst30sWire | undefined;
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
  hideSharedMaterial?: boolean | undefined;
  criteria?: readonly WorkbookFormalCriterion[] | undefined;
  materialAnchors?: readonly WorkbookMaterialAnchor[] | undefined;
  onJumpToMaterial?: ((anchor: WorkbookMaterialAnchor) => void) | undefined;
  assessmentConsent?: boolean | undefined;
  onAssessmentConsent?: ((consented: boolean) => void) | undefined;
  materialFocus?: { readonly excerpt: string; readonly nonce: number } | null | undefined;
}) {
  const cite = useMemo<CompanionCitation>(
    () => ({
      kind: 'question',
      paperId,
      itemId: question.id,
      title: `第 ${index + 1} 题`,
      excerpt: excerptOf(question.prompt),
      ...(submitted && attemptId && typeof attemptRev === 'number' && attemptRev > 0
        ? { currentObject: { kind: 'attempt' as const, id: attemptId, rev: attemptRev } }
        : {}),
    }),
    [paperId, question.id, question.prompt, index, submitted, attemptId, attemptRev],
  );
  const [activeScaffold, setActiveScaffold] = useState<ScaffoldTierId | null>(null);
  const [scratchOpen, setScratchOpen] = useState(false);
  useEffect(() => {
    setActiveScaffold(null);
    setScratchOpen(false);
  }, [question.id]);
  const subjectHint = useMemo(
    () => [paperTitle, question.prompt].filter(Boolean).join(' '),
    [paperTitle, question.prompt],
  );

  // 交互画板题：interaction 校验为合法 GenUI 1.0/2.0 Artifact 时在作答区直接渲染。
  const artifact = useMemo(() => {
    if (question.kind !== 'bank' || question.interaction === null || question.interaction === undefined) return null;
    // Lane B 投影题先重建空白作答画板，再走 Lane A 宽容编译器统一校验。
    const result = compileArtifact(answerControlView(question.interaction) ?? question.interaction);
    return result.ok ? result.view : null;
  }, [question]);
  const schemaSlots = useMemo(() => bankSchemaSlots(question), [question]);
  const topologyInputs = question.kind === 'bank' ? question.topologyInputs : undefined;
  const topologyInteraction = question.kind === 'bank' ? question.interaction : undefined;
  const codeQuestion = useMemo(() => detectCodeQuestion(question), [question]);
  const isStructuredBank = useMemo(() => isStructuredBankSchema(schemaSlots), [schemaSlots]);
  const sandboxResult = submitted
    ? (assessment?.sandboxResult ??
      assessment?.codeSandboxResult ??
      feedback?.sandboxResult ??
      feedback?.codeSandboxResult)
    : undefined;
  const lockedActions = useMemo(() => {
    if (!artifact || (!submitted && !disabled)) return undefined;
    return Object.fromEntries(
      artifactNodes(artifact)
        .filter(node => node.kind === 'action')
        .map(node => [node.id, submitted ? '本题已交卷，画板仅作回看。' : '本次作答已冻结。']),
    );
  }, [artifact, submitted, disabled]);
  const structuredBoardSummary = useMemo(
    () => (isStructuredBank ? formatStructuredBankAnswer(answer, artifact) : null),
    [isStructuredBank, answer, artifact],
  );
  const boardRecorded = isStructuredBank ? structuredBoardSummary !== null : answer.includes(BOARD_BEGIN);

  function captureBridgeSubmit(payload: Readonly<Record<string, unknown>>) {
    if (!artifact) return;
    if (isStructuredBank) {
      const converted: Record<string, Answer> = {};
      for (const [key, val] of Object.entries(payload)) {
        if (typeof val === 'number' && Number.isFinite(val)) {
          converted[key] = { kind: 'quantity', value: val, unit: '' };
        } else if (typeof val === 'string' && val.trim()) {
          converted[key] = { kind: 'text', text: val };
        } else if (Array.isArray(val) && val.every((x): x is string => typeof x === 'string')) {
          converted[key] = { kind: 'selection', ids: val };
        }
      }
      const encoded = encodeStructuredBoardAnswers(schemaSlots, answer, converted);
      if (encoded !== null) onAnswer(question.id, encoded);
      return;
    }
    const summary = Object.entries(payload)
      .map(([k, v]) => `${k}：${typeof v === 'object' ? JSON.stringify(v) : String(v)}`)
      .join('\n');
    if (summary) onAnswer(question.id, composeBoardAnswer(answer, summary));
  }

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

  const sharedRef = useRef<HTMLElement | null>(null);
  const [flashShared, setFlashShared] = useState(false);
  useEffect(() => {
    if (!materialFocus || hideSharedMaterial || !materialFocus.excerpt.trim()) return;
    const needle = materialFocus.excerpt.replace(/\s+/g, '');
    const target = [...(sharedRef.current?.querySelectorAll<HTMLElement>('.wbv2-shared-text') ?? [])]
      .find(node => (node.textContent ?? '').replace(/\s+/g, '').includes(needle));
    if (!target) return;
    target.scrollIntoView({ block: 'center', behavior: 'smooth' });
    setFlashShared(true);
    const timer = window.setTimeout(() => setFlashShared(false), 2400);
    return () => window.clearTimeout(timer);
  }, [materialFocus, hideSharedMaterial]);
  const shared = useMemo(() => extractSharedMaterials(question.sharedMaterials), [question.sharedMaterials]);
  // 真实做题标词：仅题干按自身文本偏移记录；作答中不绑 attempt，交卷后绑当前这次作答。
  const [stemMarks, setStemMarks] = useState<readonly MarkedSpan[]>([]);
  useEffect(() => { setStemMarks([]); }, [question.id, attemptId, paperRev]);
  const han = (value: string) => /\p{Script=Han}/u.test(value);
  const markSource = useMemo(
    () => ({ kind: 'question' as const, paperId, paperRev: paperRev ?? 1, questionId: question.id, ...(attemptId ? { attemptId } : {}) }),
    [paperId, paperRev, question.id, attemptId],
  );
  const hasSharedMaterials = !hideSharedMaterial && shared.materials.length > 0;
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
      ref={sharedRef}
      className={splitLayout ? 'wbv2-shared wbv2-split-passage' : 'wbv2-shared'}
      data-flash={flashShared || undefined}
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
        {shared.materials.map((material, materialIndex) => (
          <div key={materialIndex} className="wbv2-shared-section">
            {shared.materials.length > 1 && material.title && (
              <p className="wbv2-shared-subtitle">{material.title}</p>
            )}
            {material.texts.map((text, index) => (
              <div key={index} className="wbv2-shared-text"><MathText text={foldTexEscapes(text)} /></div>
            ))}
            {question.kind === 'bank' && <StructuredBlocks blocks={material.blocks} />}
          </div>
        ))}
      </div>
    </aside>
  ) : null;

  const questionWorkNode = (
    <div className={splitLayout ? 'wbv2-split-work' : undefined}>
      {hideSharedMaterial && question.kind === 'bank' && shared.materials.map((material, index) =>
        <StructuredBlocks key={index} blocks={material.blocks} />)}
      <div className="wbv2-prompt">
        <MarkLayer language={han(question.prompt) ? 'zh' : 'en'} region="stem" text={question.prompt} source={markSource} marked={stemMarks} onChange={setStemMarks}>
          <MathText text={foldTexEscapes(question.prompt)} />
        </MarkLayer>
      </div>
      <StructuredBlocks blocks={structuredBlocksFromUnknown(question.blocks)} />

      <QuestionCalcBindings itemId={question.id} />

      {!submitted && onCite && (
        <div className="wbv2-scaffold" role="group" aria-label="卡步微支架">
          <span className="wbv2-scaffold-label">卡住了？</span>
          {SCAFFOLD_TIERS.map((tier) => (
            <Chip
              key={tier.id}
              tone={activeScaffold === tier.id ? 'sage' : 'neutral'}
              selected={activeScaffold === tier.id}
              onClick={() => {
                setActiveScaffold(tier.id);
                const draftNote = (answer.trim() || scratch.trim()).slice(0, 160);
                onCite({
                  kind: 'question',
                  paperId,
                  itemId: question.id,
                  title: `第 ${index + 1} 题 · ${tier.label}`,
                  focusLabel: tier.focusLabel,
                  excerpt: [
                    tier.instruction,
                    `题干：${question.prompt.replace(/\s+/g, ' ').trim().slice(0, 220)}`,
                    draftNote ? `我目前的思路/作答：${draftNote}` : '',
                  ]
                    .filter(Boolean)
                    .join('\n'),
                });
              }}
            >
              {tier.label}
            </Chip>
          ))}
        </div>
      )}

      {artifact && (
        <div className="wbv2-artifact">
          <ArtifactView
            view={artifact}
            mount={{ mountId: `workbook-${paperId}-${question.id}`, stateRev: 0 }}
            unavailable={lockedActions}
            readOnly={submitted}
            onBridgeSubmit={(payload) => {
              if (!submitted) captureBridgeSubmit(payload);
            }}
            onAction={(request) => {
              if (!submitted && !disabled) captureBoardAction(request);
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
                  const topology = topologyInputs?.find(input => input.slotId === slot.slotId && input.path === field.path);
                  const label = field.path ? `${slot.slotId}${field.path}` : slot.slotId;
                  if (topology && field.kind === 'structured') return (
                    <TopologyAnswerEditor key={`${question.id}:${fieldKey}`} input={topology} label={label}
                      interaction={topologyInteraction} answer={answer} disabled={Boolean(disabled)}
                      onChange={next => onAnswer(question.id, next)} />
                  );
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
                              placeholder={`用自然语言写下 ${label} 的作答`}
                              onChange={(event) => {
                                const nextRaw = event.currentTarget.value;
                                setSlotDrafts((prev) => ({ ...prev, [fieldKey]: nextRaw }));
                                onAnswer(
                                  question.id,
                                  updateStructuredSlotAnswer(answer, slot.slotId, field.path, 'text', nextRaw, ''),
                                );
                              }}
                            />
                            <p className="wbv2-board-note" role="status">
                              该互动题型暂不支持纯文本输入；可以先用文字写下思路，或点「带此题问同伴」。
                            </p>
                          </>
                        ) : field.kind === 'trace' ? (
                          <TraceInputEditor
                            label={label}
                            steps={row?.value.kind === 'trace' ? parseTraceSteps(row.value.steps) : []}
                            disabled={Boolean(disabled)}
                            onChange={(nextSteps) =>
                              onAnswer(
                                question.id,
                                updateTraceSlotAnswer(answer, slot.slotId, field.path, nextSteps),
                              )
                            }
                          />
                        ) : (
                          <p className="wbv2-board-note" role="status">
                            {label} 需要附件作答，请使用下方对应区域提交。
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
                  inputMode={question.kind === 'numeric' ? 'decimal' : undefined}
                  value={answer}
                  disabled={disabled}
                  placeholder="写下你的答案"
                  onChange={(event) => onAnswer(question.id, event.currentTarget.value)}
                  aria-label="答案"
                />
              ) : (
                <textarea
                  rows={4}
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

          {question.kind === 'bank' && question.requiresAssessmentConsent === true && (
            <label className="wbv2-consent">
              <input
                type="checkbox"
                checked={assessmentConsent === true}
                disabled={Boolean(disabled) || !onAssessmentConsent}
                onChange={(event) => onAssessmentConsent?.(event.currentTarget.checked)}
              />
              <span>{disabled ? '模型批改：' + (assessmentConsent ? '已选择' : '未选择') : '若交卷时选择模型批改，包含本题'}</span>
            </label>
          )}

          <div className="wbv2-workdesk">
            <QuestionAttachmentUploader
              paperId={paperId}
              itemId={question.id}
              disabled={disabled}
              controller={attachmentController}
              onChange={onAttachments}
              register={registerAttachments}
              renderToolbar={({ count, openPicker }) => (
                <div className="wbv2-desk-bar" role="toolbar" aria-label="作答辅助工具">
                  <button
                    type="button"
                    className={`wbv2-desk-tool${scratchOpen ? ' is-open' : ''}`}
                    aria-expanded={scratchOpen}
                    onClick={() => setScratchOpen((open) => !open)}
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
                      <path d="M4 20h4l10.5-10.5-4-4L4 16v4z" strokeLinejoin="round" />
                      <path d="M12.5 7.5l4 4" strokeLinecap="round" />
                    </svg>
                    <span>演草纸</span>
                    {scratch.trim() ? <span className="wbv2-desk-badge">{scratch.trim().length} 字</span> : null}
                  </button>
                  <button
                    type="button"
                    className="wbv2-desk-tool"
                    disabled={disabled}
                    onClick={openPicker}
                    title="拍照上传或直接按 ⌘/Ctrl+V 粘贴手写过程图"
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
                      <path d="M4 8h3l2-3h6l2 3h3v11H4z" strokeLinejoin="round" />
                      <circle cx="12" cy="13" r="3.4" />
                    </svg>
                    <span>{count > 0 ? `手写过程图（${count}）` : '附手写图 / 粘贴'}</span>
                  </button>
                  <span className="wbv2-desk-note">演草仅存本机 · 手写图随卷提交</span>
                </div>
              )}
            />
            {scratchOpen && (
              <div className="wbv2-scratch-drawer">
                <textarea
                  rows={3}
                  maxLength={4000}
                  value={scratch}
                  disabled={disabled}
                  placeholder="随手推演、列式或记疑点，不计入正式作答（仅保存在这台电脑上）…"
                  aria-label="本题演草纸"
                  onChange={(event) => onScratchChange?.(event.currentTarget.value)}
                />
                <div className="wbv2-scratch-foot">
                  <span className="wbv2-scratch-hint">
                    {scratch.trim() ? `${scratch.trim().length} 字 · 本机自动保存` : '本机自动保存，不会随卷提交'}
                  </span>
                  <button type="button" className="wbv2-scratch-clear" disabled={disabled || !scratch} onClick={() => onScratchChange?.('')}>
                    清空演草
                  </button>
                </div>
              </div>
            )}
          </div>

          <OwnWordsHint
            paperId={paperId}
            paperRev={paperRev}
            itemId={question.id}
            source={l0Source}
            submitted={submitted}
            initialOpened={openedHint}
            onOpenedChange={onOpenedHintChange ? (next) => onOpenedHintChange(question.id, next) : undefined}
          />

          {hintLadder && (hintLadder.l1 || hintLadder.l2 || hintLadder.solution) && (
            <HintLadderDisclosure
              paperId={paperId}
              paperRev={paperRev ?? 1}
              itemId={question.id}
              ladder={hintLadder}
              disabled={Boolean(disabled)}
            />
          )}

          <LateralIntuitionBar
            paperId={paperId}
            paperRev={paperRev ?? 1}
            itemId={question.id}
            questionTitle={excerptOf(question.prompt, 40)}
            subjectHint={subjectHint}
            disabled={Boolean(disabled)}
            onRequestLateral={({ label, prompt }) =>
              onCite?.({
                kind: 'question',
                paperId,
                itemId: question.id,
                title: label,
                excerpt: prompt,
                focusLabel: `换个视角看·${label}`,
              })
            }
          />
        </>
      ) : (
        <>
          {rawShownAnswer && topologyInputs?.map(input => (
            <TopologyAnswerEditor key={`${question.id}:${input.slotId}:${input.path}`} input={input} label="已提交的拓扑作答"
              interaction={topologyInteraction} answer={rawShownAnswer} disabled onChange={() => {}} />
          ))}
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
              {(feedback?.explanation || hintLadder?.solution || masterFirst30s) && (
                <MasterCraftPanel
                  cleanSolution={feedback?.explanation ?? hintLadder?.solution ?? null}
                  masterFirst30s={masterFirst30s ?? null}
                  heading="解析与审题视角"
                />
              )}
            </section>
          )}
          {criteria?.map(({ criterionId, earned, maximum, grader_audit: audit }) => audit && (
            <section key={criterionId} className="wbv2-feedback-row" aria-label="数值精度核验">
              <span className="wbv2-feedback-label">概念 {earned} / {maximum} 分 · 阅卷 {audit.earned} / {maximum} 分</span>
              {audit.precisionMismatches.map(({ field, expected, actual }) => (
                <p key={field}>{field === 'significantFigures' ? '有效数字' : '小数位数'}要求 {expected} 位，
                  {actual === null ? '原答无法核对位数' : `原答为 ${actual} 位`}。</p>
              ))}
            </section>
          ))}
          {materialAnchors && materialAnchors.length > 0 && (
            <section className="wbv2-material-anchors" aria-label="评分依据的原文锚点">
              <span className="wbv2-material-anchors-title">评分依据 · 点击定位原文</span>
              <ul>
                {materialAnchors.map((anchor, anchorIndex) => (
                  <li key={`${anchor.criterionRef}:${anchorIndex}`}>
                    {anchor.quote && <span>你的作答「{anchor.quote}」</span>}
                    <button
                      type="button"
                      className="wbv2-material-anchor"
                      onClick={() => onJumpToMaterial?.(anchor)}
                      disabled={!onJumpToMaterial || !anchor.excerpt.trim()}
                      title="在原文中定位这段依据"
                    >
                      <span className="wbv2-material-anchor-mark" aria-hidden="true">“</span>
                      {anchor.materialQuote ?? anchor.excerpt}
                    </button>
                  </li>
                ))}
              </ul>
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

  const handlePaste = (event: ClipboardEvent<HTMLElement>) => {
    if (submitted || disabled || !attachmentController) return;
    const files = Array.from(event.clipboardData?.files ?? []).filter((f) =>
      f.type === 'image/png' || f.type === 'image/jpeg' || f.type === 'image/webp',
    );
    if (files.length > 0) {
      event.preventDefault();
      attachmentController.addFiles(question.id, files);
    }
  };
  const quietCite = !submitted && !answer.trim() && !scratch.trim();

  return (
    <article
      className={splitLayout ? 'wbv2-card is-split' : 'wbv2-card'}
      tabIndex={-1}
      data-wbv2-question-id={question.id}
      aria-label={`第 ${index + 1} 题，共 ${total} 题`}
      onPaste={handlePaste}
    >
      <header className="wbv2-qhead">
        <span className="wbv2-qnum">
          <Chip tone="sage">第 {index + 1} / {total} 题</Chip>
          {submitted && verdict && (
            <Chip tone={verdict.tone === 'ok' ? 'sage' : verdict.tone === 'warn' ? 'danger' : 'info'}>
              {verdict.label}
            </Chip>
          )}
        </span>
        {onCite && (
          <button
            type="button"
            className={`wbv2-cite${quietCite ? ' is-quiet' : ''}`}
            onClick={() => onCite(cite)}
            title="引用此题到同伴"
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" aria-hidden="true">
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
