import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { answerControlView } from '@mangekyo/contracts/answer-control';
import {
  artifactNodes, compileArtifact, type Answer, type ArtifactIntentV1, type InteractiveArtifact, type InteractiveNodeV2, type ViewNode,
} from '../../../shared/presentation/index.ts';
import { foldTexEscapes, StructuredBlocks, structuredBlocksFromUnknown, type StructuredBlockWire } from '../iqdb.tsx';
import { ObjectiveChoiceList, stripChoiceOptionsSuffix, type ObjectiveChoice } from '../workbook-choices.tsx';
import { QuietFeynmanInvite } from '../feynman-ui';
import { assessmentNote } from '../learning-labels.ts';
import { normalizeMathDelimiters } from '../math-blocks.ts';
import MathText from '../math-text.tsx';
import { PaperPressure, PressureEditor } from '../studio-critique/PressureEditor';
import { MarkLayer, type MarkedSpan } from '../memorize/MarkLayer';
import { ArtifactView } from '../presentation/ArtifactView.tsx';
import { QuestionContext } from '../reading-drawer.tsx';
import { isRecord, parseStructuredBankAnswerRows, readTrimmed, type StructuredBankAnswerRow } from '../shared/safe-values.ts';
import { usePendingPaperHintSync } from '../shell/companion-paper-hints.ts';
import { PEN_SCRATCH_STATE_EVENT, setDeskLensSpoilerShield, togglePenScratchLayer } from '../shell/desk-lens-events.ts';
import { Button, Chip } from '../ui';
import { recordHintExposure, runCodePublicSample } from './api.ts';
import { CodeSandboxCard, detectCodeQuestion } from './CodeSandboxCard.tsx';
import { DerivationEcfPanel, type StepVerdictWire } from './DerivationEcfPanel.tsx';
import { StuckReorientationRow } from './StuckReorientationRow.tsx';
import type { StuckReorientation } from './types.ts';
import { AnswerCorrection, submissionTarget } from '../memory-overview/InlineCorrection';
import { buildDignityPivotPrompt, DignityPivotBar } from './DignityPivotBar.tsx';
import { MasterCraftPanel } from './MasterCraftPanel.tsx';
import { OwnWordsHint, OwnWordsTakeawayEditor, formatExpectedValue } from './OwnWordsTakeaway.tsx';
import { type PaperAttachmentController, QuestionAttachmentUploader, ReviewAttachmentWall } from './QuestionAttachmentUploader.tsx';
import { ReviewActionsCard, type ReviewActionsProps } from './ReviewActionsCard.tsx';
import {
  AssessTrigger, MarkCorrectedButton, RubricAssessmentCard, verdictMeta, type CorrectionReflection,
} from './RubricAssessmentCard.tsx';
import { extractBankSchemaSlots, replaceBankAnswerRow, type BankSchemaSlot } from './sitting-draft.ts';
import { questionBindings, workbookCapture } from './mkx-question.ts';
import { TopologyAnswerEditor } from './TopologyAnswerEditor.tsx';
import { QuestionDiagram } from './QuestionDiagram';
import { TransferBridgeStrip } from './TransferBridgeStrip.tsx';
import { parseTraceSteps, TraceInputEditor, type TraceStepEntry } from './TraceInputEditor.tsx';
import type {
  CompanionCitation, FocusedQuestion, HintLadder, L0Source, MasterFirst30sWire, OpenedHintState, ReviewAttachment,
  SavedTakeawayState, WorkbookFormalCriterion, WorkbookMaterialAnchor, WorkbookV2Assessment, WorkbookV2Feedback,
} from './types.ts';

const RUBRIC_PLACEHOLDER = '请独立完成并结合题目思路核对。';
const BOARD_BEGIN = '【交互画板作答】';
const BOARD_END = '【画板作答完】';
const VERDICT_MAP: Readonly<Record<string, { label: string; tone: 'ok' | 'warn' | 'info' }>> = {
  correct: { label: '答对了', tone: 'ok' }, incorrect: { label: '有偏差', tone: 'warn' },
  partial: { label: '部分正确', tone: 'info' }, pending: { label: '待评阅', tone: 'info' },
  'self-check': { label: '请自查', tone: 'info' },
};
const HINT_RUNGS = [
  { key: 'l1', level: 'hint_l1', button: '查看 L1 方向提示', heading: 'L1 方向提示' },
  { key: 'l2', level: 'hint_l2', button: '查看 L2 关键步骤', heading: 'L2 关键步骤' },
  { key: 'solution', level: 'solution', button: '查看 L3 完整解答', heading: 'L3 完整解答' },
] as const;

export type { ObjectiveChoice };
const CHOICE_LINE_RE = /^\s*(?:[（(]([A-H])[)）]|([A-H])\s*[.、．)）:：])\s*(.+)$/;
const INLINE_CHOICE_RE = /(?:^|[^A-Za-z0-9_$])([A-F])[.、．)）]\s*/g;
const isSeqChoices = (items: readonly ObjectiveChoice[]) =>
  items.length >= 2 && items.every((item, i) => item.label.charCodeAt(0) === 65 + i);

export function parseObjectiveChoices(prompt: string): readonly ObjectiveChoice[] {
  const lines = prompt.split(/\r?\n/).reduce<ObjectiveChoice[]>((acc, line) => {
    const m = CHOICE_LINE_RE.exec(line);
    const label = (m?.[1] ?? m?.[2] ?? '').toUpperCase();
    const text = (m?.[3] ?? '').trim();
    if (text && (acc.length || label === 'A')) acc.push({ label, text });
    return acc;
  }, []);
  if (isSeqChoices(lines)) return lines;
  const hits = [...prompt.matchAll(INLINE_CHOICE_RE)].filter(
    m => ((prompt.slice(0, m.index).match(/(?<!\\)\$/g) ?? []).length % 2) === 0,
  );
  const start = hits.findIndex(m => m[1] === 'A');
  const inline: ObjectiveChoice[] = [];
  for (let i = start; start >= 0 && i < hits.length; i += 1) {
    const curr = hits[i]!;
    if (curr[1]!.charCodeAt(0) !== 65 + inline.length) break;
    const text = prompt.slice(curr.index + curr[0].length, hits[i + 1]?.index ?? prompt.length).trim();
    if (!text) return [];
    inline.push({ label: curr[1]!, text });
  }
  return isSeqChoices(inline) ? inline : [];
}

const excerptOf = (prompt: string, max = 60) => {
  const flat = prompt.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
};
const formatQty = (value: number | string, unit: unknown) => `${value}${readTrimmed(unit) ? ` ${readTrimmed(unit)}` : ''}`;
const isStructuredBankSchema = (slots: readonly BankSchemaSlot[]) =>
  slots.length > 0 && !(slots.length === 1 && slots[0]!.fields.length === 1 &&
    slots[0]!.fields[0]!.kind === 'text' && slots[0]!.fields[0]!.path === '');
const nodeMapOf = (view: InteractiveArtifact | null) =>
  new Map<string, ViewNode | InteractiveNodeV2>(view ? artifactNodes(view).map(n => [n.id, n]) : []);
const FeedbackRow = ({ label, children }: { label: string; children: ReactNode }) => (
  <div className="wbv2-feedback-row">
    <span className="wbv2-feedback-label">{label}</span><div className="wbv2-feedback-value">{children}</div>
  </div>
);

function formatSubmittedAnswer(answer: string | number | null | undefined, fallback: string): string | null {
  if (typeof answer === 'number') return String(answer);
  const src = typeof answer === 'string' && answer.trim() ? answer : fallback;
  return src.trim() ? src.replace(/\s+$/, '') : null;
}
function formatSelectionIds(node: ViewNode | InteractiveNodeV2 | undefined, ids: readonly string[]): string {
  if (node?.kind !== 'selection') return ids.join('、') || '（未选择）';
  return node.layout === 'passage'
    ? node.items.map(item => item.label + (ids.includes(item.id) ? '／' : '')).join('') + node.tail
    : node.items.filter(item => ids.includes(item.id)).map(item => item.label).join('、') || '（未选择）';
}
function encodeStructuredBoardAnswers(
  slots: readonly BankSchemaSlot[], existing: string, answers: Record<string, Answer>,
): string | null {
  const incoming: StructuredBankAnswerRow[] = [];
  const removed: { slotId: string; path: string }[] = [];
  for (const [slotId, ans] of Object.entries(answers)) {
    const slot = slots.find(c => c.slotId === slotId);
    const field = slot?.fields.find(c => c.path === '') ?? slot?.fields[0];
    if (!slot || !field) continue;
    let value: Record<string, unknown> | null = null;
    if (ans.kind === 'selection' && field.kind === 'structured') {
      value = { kind: 'structured', value: { kind: 'selection', ids: [...ans.ids] } };
    } else if (ans.kind === 'quantity' && (field.kind === 'numeric' || field.kind === 'structured')) {
      const unit = ans.unit.trim() || null;
      value = field.kind === 'numeric'
        ? { kind: 'numeric', value: ans.value, unit }
        : { kind: 'structured', value: { kind: 'range', value: ans.value, unit } };
    } else if (ans.kind === 'text' && field.kind === 'text') {
      if (!ans.text.trim()) { removed.push({ slotId: slot.slotId, path: field.path }); continue; }
      value = { kind: 'text', value: ans.text };
    }
    if (value) incoming.push({ slotId: slot.slotId, path: field.path, value });
  }
  if (!incoming.length && !removed.length) return null;
  const touched = [...incoming, ...removed];
  const kept = (parseStructuredBankAnswerRows(existing, true) ?? []).filter(
    row => !touched.some(t => t.slotId === row.slotId && t.path === row.path),
  );
  const merged = [...kept, ...incoming];
  return merged.length > 0 ? JSON.stringify(merged) : '';
}
function formatStructuredBankAnswer(raw: string, view: InteractiveArtifact | null): string | null {
  const rows = parseStructuredBankAnswerRows(raw, true);
  if (!rows?.length) return null;
  const nodes = nodeMapOf(view);
  const describe = (row: StructuredBankAnswerRow): string | null => {
    const node = nodes.get(row.slotId);
    const label = node && 'label' in node ? node.label : `${row.slotId}${row.path}`;
    const v = row.value;
    if (v.kind === 'numeric' && (typeof v.value === 'number' || typeof v.value === 'string')) {
      return `${label}：${formatQty(v.value, v.unit)}`;
    }
    if (v.kind === 'text') { const t = readTrimmed(v.value); return t ? `${label}：${t}` : null; }
    if (v.kind === 'structured' && isRecord(v.value)) {
      const s = v.value;
      if ((s.kind === 'selection' || s.kind === 'breaks') && Array.isArray(s.ids)) {
        return `${label}：${formatSelectionIds(node, s.ids.filter((id): id is string => typeof id === 'string'))}`;
      }
      if (s.kind === 'range' && typeof s.value === 'number') return `${label}：${formatQty(s.value, s.unit)}`;
      if (s.kind === 'order' && Array.isArray(s.ids)) return `${label}：${s.ids.join(' → ')}`;
      if (s.kind === 'vectors' && Array.isArray(s.vectors)) return `${label}：${s.vectors.length} 条矢量`;
      if (s.kind === 'points' && Array.isArray(s.points)) return `${label}：${s.points.length} 个点`;
      if (s.kind === 'point') return `${label}：(${s.x}, ${s.y})`;
      if (s.kind === 'pairs' && Array.isArray(s.pairs)) return `${label}：${s.pairs.length} 对`;
      if (s.kind === 'groups' && isRecord(s.groups)) return `${label}：${Object.keys(s.groups).length} 组`;
      if (s.kind === 'sim-snapshot') {
        const pairs = isRecord(s.inputs)
          ? Object.entries(s.inputs)
              .filter(([, value]) => typeof value === 'number' || typeof value === 'boolean')
              .map(([k, value]) => `${k}=${value}`)
              .join('，')
          : '';
        if (typeof s.elapsedSec === 'number' && Number.isFinite(s.elapsedSec)) {
          return `${label}：已记录 ${s.elapsedSec} 秒处的状态${pairs ? `（${pairs}）` : ''}`;
        }
        return pairs ? `${label}：已记录参数 ${pairs}` : `${label}：已记录当前参数`;
      }
      if (s.kind === 'diagram' && Array.isArray(s.segments)) return `${label}：${s.segments.length} 条线段`;
      if (s.kind === 'circuit' && Array.isArray(s.components) && Array.isArray(s.wires)) {
        return `${label}：${s.components.length} 个元件，${s.wires.length} 条连线`;
      }
    }
    if (v.kind === 'trace' && Array.isArray(v.steps)) {
      const steps = parseTraceSteps(v.steps);
      if (steps.length) return `${label}：${steps.map((e, i) => `${i + 1}. ${e.step}${e.value ? ` = ${e.value}` : ''}`).join('；')}`;
    }
    return null;
  };
  const lines = rows.map(describe).filter((line): line is string => line !== null);
  return lines.length ? lines.join('\n') : null;
}
function describeBoardAnswers(view: InteractiveArtifact, answers: Record<string, Answer>): string | null {
  const nodes = nodeMapOf(view);
  const lines = Object.entries(answers).flatMap(([id, ans]) => {
    const node = nodes.get(id);
    if (!node || !('label' in node)) return [];
    if (ans.kind === 'quantity') return [`${node.label}：${ans.value} ${ans.unit}`];
    if (ans.kind === 'text' && ans.text.trim()) return [`${node.label}：${ans.text.trim()}`];
    if (ans.kind === 'selection' && node.kind === 'selection') return [`${node.label}：${formatSelectionIds(node, ans.ids)}`];
    return [];
  });
  return lines.length ? lines.join('\n') : null;
}
function composeBoardAnswer(existing: string, board: string): string {
  const block = `${BOARD_BEGIN}\n${board}\n${BOARD_END}`;
  const begin = existing.indexOf(BOARD_BEGIN);
  const end = begin >= 0 ? existing.indexOf(BOARD_END, begin + BOARD_BEGIN.length) : -1;
  const rest = (begin >= 0 && end > begin ? existing.slice(0, begin) + existing.slice(end + BOARD_END.length) : existing).trim();
  return rest ? `${block}\n\n${rest}` : block;
}
type SharedMaterialView = {
  readonly title?: string | undefined; readonly texts: readonly string[]; readonly blocks: readonly StructuredBlockWire[];
};
function extractSharedMaterials(raw: readonly unknown[] | undefined) {
  const materials: SharedMaterialView[] = [];
  let totalChars = 0;
  let totalParagraphs = 0;
  for (const entry of Array.isArray(raw) ? raw : []) {
    if (!isRecord(entry)) continue;
    const texts = Array.isArray(entry.pieces)
      ? entry.pieces.flatMap(p => (isRecord(p) && typeof p.text === 'string' && p.text.trim() ? [p.text.trim()] : []))
      : typeof entry.text === 'string' && entry.text.trim() ? [entry.text.trim()] : [];
    if (!texts.length) continue;
    for (const text of texts) {
      totalChars += text.length;
      totalParagraphs += text.split(/\n+/).filter(line => line.trim().length > 0).length;
    }
    materials.push({ title: readTrimmed(entry.title), texts, blocks: structuredBlocksFromUnknown(entry.blocks) });
  }
  return { materials, totalChars, totalParagraphs };
}
function updateStructuredSlotAnswer(
  existing: string, slotId: string, path: string, kind: 'numeric' | 'text', rawText: string, unit = '',
): string {
  const payload = rawText.trim()
    ? kind === 'numeric' ? { kind: 'numeric', value: rawText, unit: unit.trim() || null } : { kind: 'text', value: rawText }
    : null;
  return replaceBankAnswerRow(existing, slotId, path, payload);
}
function updateTraceSlotAnswer(existing: string, slotId: string, path: string, steps: readonly TraceStepEntry[]): string {
  const cleaned = steps
    .map(e => ({ step: e.step.trim(), ...(e.value?.trim() ? { value: e.value.trim() } : {}) }))
    .filter(e => e.step.length > 0);
  return replaceBankAnswerRow(existing, slotId, path, cleaned.length ? { kind: 'trace', steps: cleaned } : null);
}
function showExpected(expected: string | WorkbookV2Feedback['expected'] | null | undefined): boolean {
  if (expected == null) return false;
  const text = typeof expected === 'string' ? expected : expected.kind === 'rubric' ? expected.rubric : null;
  return text === null || (text.trim() !== '' && text.trim() !== RUBRIC_PLACEHOLDER);
}
function readSplitPref(key: string, fallback: boolean): boolean {
  try {
    const saved = sessionStorage.getItem(key);
    return saved === 'split' ? true : saved === 'stack' ? false : fallback;
  } catch { return fallback; }
}

function HintLadderDisclosure({ paperId, paperRev, itemId, ladder, disabled }: {
  readonly paperId: string; readonly paperRev: number; readonly itemId: string; readonly ladder: HintLadder; readonly disabled: boolean;
}) {
  const [revealed, setRevealed] = useState<HintLadder>({});
  const [busyLevel, setBusyLevel] = useState<string | null>(null);
  const [error, setError] = useState('');
  async function unlock(rung: (typeof HINT_RUNGS)[number]) {
    if (busyLevel || disabled) return;
    setBusyLevel(rung.level);
    setError('');
    try {
      const result = await recordHintExposure(paperId, { paperRev, itemId, level: rung.level });
      if (!result.recorded || result.paperRev !== paperRev || result.itemId !== itemId || result.level !== rung.level || !result.text)
        throw new Error('没能找到这道题的提示，请重试。');
      setRevealed(prev => ({ ...prev, [rung.key]: result.text }));
    } catch { setError('提示记录未能写入，请稍后重试。'); } finally { setBusyLevel(null); }
  }
  const next = HINT_RUNGS.find(({ key }) =>
    !revealed[key] && (ladder[key] || (key !== 'l1' && ladder.available?.includes(key))),
  );
  return (
    <section className="wbv2-hint-ladder" aria-label="分级提示">
      <div className="wbv2-hint-ladder-actions">
        {HINT_RUNGS.map(rung => rung === next && (
          <Button key={rung.key} variant="text" size="sm" disabled={disabled || busyLevel !== null} onClick={() => void unlock(rung)}>
            {busyLevel === rung.level ? '正在记录提示…' : rung.button}
          </Button>
        ))}
      </div>
      {error && <p className="wbv2-error" role="alert">{error}</p>}
      {HINT_RUNGS.map(rung => revealed[rung.key] && (
        <div key={rung.key} className="wbv2-hint-rung"><strong>{rung.heading}</strong><MathText text={revealed[rung.key]!} /></div>
      ))}
    </section>
  );
}

function StructuredSlotEditors({ question, schemaSlots, answer, disabled, onAnswer }: {
  question: FocusedQuestion; schemaSlots: readonly BankSchemaSlot[]; answer: string; disabled: boolean;
  onAnswer: (itemId: string, value: string) => void;
}) {
  const rows = parseStructuredBankAnswerRows(answer, true) ?? [];
  const [slotDrafts, setSlotDrafts] = useState<Record<string, string>>({});
  const topologyInputs = question.kind === 'bank' ? question.topologyInputs : undefined;
  const interaction = question.kind === 'bank' ? question.interaction : undefined;
  const draftOf = (key: string, fallback: string) => (Object.hasOwn(slotDrafts, key) ? slotDrafts[key]! : fallback);

  return (
    <div className="wbv2-bank-slots" role="group" aria-label="分项作答">
      {schemaSlots.flatMap(slot => slot.fields.map(field => {
        const fieldKey = `${slot.slotId}:${field.path}`;
        const label = field.path ? `${slot.slotId}${field.path}` : slot.slotId;
        const topology = topologyInputs?.find(input => input.slotId === slot.slotId && input.path === field.path);
        if (topology && field.kind === 'structured') {
          return (
            <TopologyAnswerEditor key={`${question.id}:${fieldKey}`} input={topology} label={label} interaction={interaction}
              answer={answer} disabled={disabled} onChange={next => onAnswer(question.id, next)} />
          );
        }
        const row = rows.find(r => r.slotId === slot.slotId && r.path === field.path);
        const storedText = row?.value.kind === 'numeric' || row?.value.kind === 'text' ? String(row.value.value ?? '')
          : row?.value.kind === 'structured' ? JSON.stringify(row.value.value) : '';
        const draftText = draftOf(fieldKey, storedText);
        const unitKey = `${fieldKey}::unit`;
        const unitText = draftOf(unitKey, row?.value.kind === 'numeric' ? (readTrimmed(row.value.unit) ?? '') : '');
        const commit = (key: string, nextVal: string, kind: 'numeric' | 'text', textVal: string, unitVal = '') => {
          setSlotDrafts(prev => ({ ...prev, [key]: nextVal }));
          onAnswer(question.id, updateStructuredSlotAnswer(answer, slot.slotId, field.path, kind, textVal, unitVal));
        };
        return (
          <div key={fieldKey} className="wbv2-bank-slot">
            <label className="wbv2-bank-slot-label">
              <span>{label}</span>
              {field.kind === 'numeric' ? (
                <div className="wbv2-bank-slot-numeric">
                  <input type="text" inputMode="decimal" value={draftText} disabled={disabled} placeholder="填写数值"
                    onChange={e => commit(fieldKey, e.currentTarget.value, 'numeric', e.currentTarget.value, unitText)} />
                  <input type="text" value={unitText} disabled={disabled} placeholder="单位（可选）"
                    onChange={e => commit(unitKey, e.currentTarget.value, 'numeric', draftText, e.currentTarget.value)} />
                </div>
              ) : field.kind === 'text' || field.kind === 'structured' ? (
                <>
                  <PressureEditor aria-label={label} rows={field.kind === 'structured' ? 3 : 2} value={draftText} disabled={disabled}
                    placeholder={field.kind === 'structured' ? `用自然语言写下 ${label} 的作答` : `填写 ${label} 的解答`}
                    onValue={text => commit(fieldKey, text, 'text', text)} />
                  {field.kind === 'structured' && (
                    <p className="wbv2-board-note" role="status">
                      该互动题型暂不支持纯文本输入；可以先用文字写下思路，或点「带此题问同伴」。
                    </p>
                  )}
                </>
              ) : field.kind === 'trace' ? (
                <TraceInputEditor label={label} steps={row?.value.kind === 'trace' ? parseTraceSteps(row.value.steps) : []}
                  disabled={disabled}
                  onChange={steps => onAnswer(question.id, updateTraceSlotAnswer(answer, slot.slotId, field.path, steps))} />
              ) : (
                <p className="wbv2-board-note" role="status">{label} 需要附件作答，请使用下方对应区域提交。</p>
              )}
            </label>
          </div>
        );
      }))}
    </div>
  );
}

export type FocusedQuestionCardProps = {
  onCorrection?: () => void;
  frozenTextOnly?: boolean;
  stuckReorientation?: StuckReorientation | undefined;
  paperId: string; paperRev?: number | undefined; index: number; total: number;
  question: FocusedQuestion; answer: string; onAnswer: (itemId: string, value: string) => void;
  attachmentController?: PaperAttachmentController | undefined;
  l0Source?: L0Source | undefined; hintLadder?: HintLadder | undefined; masterFirst30s?: MasterFirst30sWire | undefined;
  openedHint?: OpenedHintState | null | undefined; onOpenedHintChange?: ((itemId: string, next: OpenedHintState) => void) | undefined;
  reviewAttachments?: readonly ReviewAttachment[] | undefined; feedback?: WorkbookV2Feedback | undefined;
  submittedAnswer?: string | number | null | undefined; savedTakeaway?: SavedTakeawayState | null | undefined;
  onSavedTakeawayChange?: ((itemId: string, next: SavedTakeawayState | null) => void) | undefined;
  attemptId?: string | undefined; attemptRev?: number | undefined; assessment?: WorkbookV2Assessment | undefined;
  assessEligible?: boolean | undefined; assessing?: boolean | undefined; onAssess?: (() => void) | undefined;
  assessmentDetails?: ReactNode; assessmentStatus?: string | undefined;
  onRecheckCritique?: ((checkId: string, revisedAnswer: string) => void) | undefined;
  critiqueRecheckBusy?: boolean | undefined;
  assessmentDestination?: { model: string; baseUrl: string; authorized: boolean; scope: string } | undefined;
  scratch?: string; onScratchChange?: (value: string) => void;
  correction?: { attemptRev: number; recorded: boolean; note?: string; correctionId?: string } | undefined;
  correctionBusy?: boolean | undefined;
  reviewActions?: ReviewActionsProps | undefined; onCorrect?: ((reflection: CorrectionReflection) => void) | undefined;
  submitted: boolean; sealedPractice?: boolean | undefined; disabled?: boolean | undefined;
  onCite?: ((citation: CompanionCitation) => void) | undefined;
  hideSharedMaterial?: boolean | undefined; criteria?: readonly WorkbookFormalCriterion[] | undefined;
  materialAnchors?: readonly WorkbookMaterialAnchor[] | undefined;
  onJumpToMaterial?: ((anchor: WorkbookMaterialAnchor) => void) | undefined;
  assessmentConsent?: boolean | undefined; onAssessmentConsent?: ((consented: boolean) => void) | undefined;
  materialFocus?: { readonly excerpt: string; readonly nonce: number } | null | undefined;
  onDefer?: (() => void) | undefined;
  preSubmitCue?: string | undefined;
  cueMount?: HTMLDivElement | null;
  graduation?: string | undefined;
  stepVerdicts?: readonly StepVerdictWire[] | undefined; repairBusy?: boolean | undefined;
  onRepairStep?: ((repairedStepIndex: number, revisedStepText: string) => void) | undefined;
};

export function FocusedQuestionCard(props: FocusedQuestionCardProps) {
  if (props.submitted && props.frozenTextOnly) {
    // Render only the pinned text. Markdown images, structured blocks, reading
    // references, attachments and review tools all require the question grant.
    const { question, index, total, assessment, reviewAttachments } = props;
    // Keep inline math on one line even when Markdown treats a lone CR as a paragraph break.
    const prompt = question.prompt.replace(/\r\n?/g, '\n');
    const answer = formatSubmittedAnswer(props.submittedAnswer === undefined ? props.feedback?.answer : props.submittedAnswer, '');
    const media = question.blocks?.length || question.sharedMaterials?.length || reviewAttachments?.length ||
      (question.kind === 'bank' && question.interaction != null);
    const score = assessment?.score;
    const appeal = props.reviewActions?.appeal;
    const resolvedCorrect =
      appeal?.status === 'resolved' && !appeal.stale && appeal.resolution.verdict === 'correct';
    const isCorrected = props.correction?.recorded === true;
    const pendingCorrection = Boolean(props.correction && !isCorrected && !resolvedCorrect);
    const meta = verdictMeta(assessment);
    const metaTone = meta?.tone === 'ok' ? 'sage' : meta?.tone === 'warn' ? 'danger' : 'info';
    return (
      <article className="wbv2-card" tabIndex={-1} data-wbv2-question-id={question.id}
        aria-label={`第 ${index + 1} 题，共 ${total} 题`}>
        <header className="wbv2-qhead">
          <Chip tone="sage">第 {index + 1} / {total} 题</Chip>
          {assessment && (meta || score) && (
            <Chip tone={metaTone}>
              {meta?.label}{score && `${meta ? ' ' : ''}得分 ${score.earned} / ${score.maximum}`}
            </Chip>
          )}
          {isCorrected && <Chip tone="sage" className="wbv2-corrected-badge">已订正</Chip>}
          {pendingCorrection && <Chip tone="amber">待订正</Chip>}
        </header>
        <div className="wbv2-prompt" style={{ whiteSpace: 'pre-wrap' }}>
          <MathText text={normalizeMathDelimiters(foldTexEscapes(prompt))} mathOnly />
        </div>
        {Boolean(media) && <p className="wbv2-attach-note info">正在准备附加材料…</p>}
        {answer && <FeedbackRow label="你的作答"><span style={{ whiteSpace: 'pre-wrap' }}>{answer}</span></FeedbackRow>}
      </article>
    );
  }
  const { paperId, paperRev = 1, question, scratch = '', onScratchChange } = props;
  return <PaperPressure.Provider value={{ paperId, paperRev, itemId: question.id, scratch, onScratchChange }}>
    <WorkbookQuestionCard key={JSON.stringify([paperId, paperRev, question.id])} {...props} />
  </PaperPressure.Provider>;
}

function WorkbookQuestionCard(props: FocusedQuestionCardProps) {
  const {
    paperId, paperRev, index, total, question, answer, onAnswer, feedback, assessment,
    attemptId, attemptRev, submitted, disabled, onCite, hideSharedMaterial = false, scratch = '',
  } = props;
  const [scratchMode, setScratchMode] = useState<'closed' | 'text' | 'pen'>('closed');
  const [stemMarks, setStemMarks] = useState<readonly MarkedSpan[]>([]);
  const [flashShared, setFlashShared] = useState(false);
  const sharedRef = useRef<HTMLElement | null>(null);
  const selectScratchMode = (next: 'closed' | 'text' | 'pen') => {
    setScratchMode(next);
    if (typeof window !== 'undefined') togglePenScratchLayer(next === 'pen');
  };
  useEffect(() => { setStemMarks([]); }, [question.id, attemptId, paperRev]);
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onPen = (e: Event) => {
      const open = Boolean((e as CustomEvent<{ open?: boolean }>).detail?.open);
      setScratchMode(prev => (open ? 'pen' : prev === 'pen' ? 'closed' : prev));
    };
    window.addEventListener(PEN_SCRATCH_STATE_EVENT, onPen);
    return () => window.removeEventListener(PEN_SCRATCH_STATE_EVENT, onPen);
  }, []);
  useEffect(() => { if (submitted && scratchMode === 'pen') selectScratchMode('closed'); }, [submitted, scratchMode]);
  useEffect(() => {
    if (typeof window === 'undefined') return;
    setDeskLensSpoilerShield(submitted
      ? { active: false }
      : { active: true, label: '还没交卷', reason: '同伴侧栏只给提示，不直接透答案' });
    return () => { if (!submitted) setDeskLensSpoilerShield({ active: false }); };
  }, [submitted]);
  const artifact = useMemo(() => {
    if (question.kind !== 'bank' || question.interaction == null) return null;
    const result = compileArtifact(answerControlView(question.interaction) ?? question.interaction);
    return result.ok ? result.view : null;
  }, [question]);
  const schemaSlots = useMemo(() => question.kind === 'bank'
    ? extractBankSchemaSlots(question.responseSchema).slots : [], [question]);
  const blocks = useMemo(() => structuredBlocksFromUnknown(question.blocks), [question.blocks]);
  const { hasMkx, bound } = useMemo(() => questionBindings(blocks, schemaSlots), [blocks, schemaSlots]);
  const codeQuestion = useMemo(() => {
    const spec = detectCodeQuestion(question);
    return spec && !bound(spec.slotId, spec.path) ? spec : null;
  }, [question, bound]);
  const objectiveChoices = useMemo(
    () => question.choice !== undefined ? question.choice?.options ?? []
      : question.kind === 'exact' ? parseObjectiveChoices(question.prompt) : [],
    [question.choice, question.kind, question.prompt],
  );
  const isStructuredBank = isStructuredBankSchema(schemaSlots);
  const writableBoard = artifact?.version === 1;
  const boardNodes = nodeMapOf(writableBoard ? artifact : null);
  const remaining = schemaSlots.map(slot => ({
    ...slot,
    fields: slot.fields.filter(field => !bound(slot.slotId, field.path) && !(!field.path && boardNodes.has(slot.slotId))),
  })).filter(slot => slot.fields.length);
  const topologyInputs = question.kind === 'bank' ? question.topologyInputs?.filter(t => !bound(t.slotId, t.path)) : undefined;
  const topologyInteraction = question.kind === 'bank' ? question.interaction : undefined;
  const sandboxResult = submitted
    ? (assessment?.sandboxResult ?? assessment?.codeSandboxResult ?? feedback?.sandboxResult ?? feedback?.codeSandboxResult) : undefined;
  const lockedActions = artifact && (submitted || disabled)
    ? Object.fromEntries(artifactNodes(artifact).filter(n => n.kind === 'action')
        .map(n => [n.id, submitted ? '本题已交卷，画板仅作回看。' : '本次作答暂时不能修改。']))
    : undefined;
  const structuredBoardSummary = isStructuredBank ? formatStructuredBankAnswer(answer, artifact) : null;
  const boardRecorded = isStructuredBank ? structuredBoardSummary !== null : answer.includes(BOARD_BEGIN);
  function applyBoardAnswers(answers: Record<string, Answer>) {
    if (!artifact) return;
    if (isStructuredBank) {
      const encoded = encodeStructuredBoardAnswers(schemaSlots, answer, answers);
      if (encoded !== null) onAnswer(question.id, encoded);
      return;
    }
    const board = describeBoardAnswers(artifact, answers);
    if (board) onAnswer(question.id, composeBoardAnswer(answer, board));
  }
  const shared = useMemo(() => extractSharedMaterials(question.sharedMaterials), [question.sharedMaterials]);
  const hasSharedMaterials = !hideSharedMaterial && shared.materials.length > 0;
  const defaultSplitLayout = shared.totalChars >= 240 || shared.totalParagraphs >= 3;
  const splitPrefKey = `wbv2-split:${paperId}`;
  const [splitLayout, setSplitLayout] = useState(() => (hasSharedMaterials ? readSplitPref(splitPrefKey, defaultSplitLayout) : false));
  useEffect(() => {
    setSplitLayout(hasSharedMaterials ? readSplitPref(splitPrefKey, defaultSplitLayout) : false);
  }, [hasSharedMaterials, defaultSplitLayout, splitPrefKey]);
  useEffect(() => {
    if (!props.materialFocus || hideSharedMaterial || !props.materialFocus.excerpt.trim()) return;
    const needle = props.materialFocus.excerpt.replace(/\s+/g, '');
    const target = [...(sharedRef.current?.querySelectorAll<HTMLElement>('.wbv2-shared-text') ?? [])]
      .find(node => (node.textContent ?? '').replace(/\s+/g, '').includes(needle));
    if (!target) return;
    target.scrollIntoView({ block: 'center', behavior: 'smooth' });
    setFlashShared(true);
    const timer = window.setTimeout(() => setFlashShared(false), 2400);
    return () => window.clearTimeout(timer);
  }, [props.materialFocus, hideSharedMaterial]);
  const toggleSplitLayout = () => {
    const next = !splitLayout;
    setSplitLayout(next);
    try { sessionStorage.setItem(splitPrefKey, next ? 'split' : 'stack'); } catch { /* ignore */ }
  };
  const qLabel = `第 ${index + 1} 题`;
  const appeal = props.reviewActions?.appeal;
  const currentResolution = appeal?.status === 'resolved' && !appeal.stale ? appeal.resolution : undefined;
  const reviewStatus = currentResolution?.verdict ?? assessment?.verdict ?? feedback?.result;
  const conceptId = question.conceptIds?.[0] ?? feedback?.dualBacktrace?.target?.conceptIds?.[0];
  const reviewMistake = submitted && (reviewStatus === 'wrong' || reviewStatus === 'incorrect' || reviewStatus === 'partial');
  const isCorrected = props.correction?.recorded === true;
  const pendingCorrection = Boolean(
    submitted && props.correction && !isCorrected && currentResolution?.verdict !== 'correct',
  );
  const verdict = verdictMeta(currentResolution) ?? (assessment?.critique ? { label: '已批注', tone: 'info' as const } : null) ??
    verdictMeta(assessment) ??
    (feedback ? (VERDICT_MAP[feedback.result] ?? { label: '未作答', tone: 'info' as const }) : null);
  const rawShownAnswer = formatSubmittedAnswer(
    props.submittedAnswer === undefined ? feedback?.answer : props.submittedAnswer, submitted ? '' : answer,
  );
  const multiple = question.choice?.multiple === true;
  const selectedLabels = (submitted ? rawShownAnswer ?? '' : answer).trim().toUpperCase().split(/[,，、\s]+/u);
  function selectOption(label: string) {
    const selected = objectiveChoices.filter(o => selectedLabels.includes(o.label) !== (o.label === label));
    onAnswer(question.id, multiple ? selected.map(o => o.label).join(', ') : label);
  }
  const shownAnswer = rawShownAnswer && isStructuredBank
    ? formatStructuredBankAnswer(rawShownAnswer, artifact) ?? rawShownAnswer : rawShownAnswer;
  const formattedExpected = showExpected(feedback?.expected) ? formatExpectedValue(feedback?.expected) : null;
  const markSource = useMemo(
    () => ({ kind: 'question' as const, paperId, paperRev: paperRev ?? 1, questionId: question.id, ...(attemptId ? { attemptId } : {}) }),
    [paperId, paperRev, question.id, attemptId],
  );
  const attemptObj = submitted && attemptId && typeof attemptRev === 'number' && attemptRev > 0
    ? { currentObject: { kind: 'attempt' as const, id: attemptId, rev: attemptRev } } : {};
  const makeCite = (title: string, excerpt: string, focusLabel?: string, withAttempt = false): CompanionCitation => ({
    kind: 'question', paperId, ...(paperRev !== undefined ? { paperRev } : {}), itemId: question.id, title, excerpt,
    ...(focusLabel ? { focusLabel } : {}), ...(withAttempt ? attemptObj : {}),
  });
  const hintSync = usePendingPaperHintSync(paperId, paperRev ?? 1, question.id, !submitted && !props.sealedPractice);
  const stem = excerptOf(question.prompt);
  const cite = makeCite(qLabel, stem, undefined, true);
  const handlePaste = (event: ClipboardEvent<HTMLElement>) => {
    if (submitted || disabled || !props.attachmentController) return;
    const files = Array.from(event.clipboardData?.files ?? []).filter(
      f => f.type === 'image/png' || f.type === 'image/jpeg' || f.type === 'image/webp',
    );
    if (files.length) { event.preventDefault(); props.attachmentController.addFiles(question.id, files); }
  };

  const sharedMaterialNode = hasSharedMaterials ? (
    <aside ref={sharedRef} className={splitLayout ? 'wbv2-shared wbv2-split-passage' : 'wbv2-shared'}
      data-flash={flashShared || undefined} aria-label="共用材料与公共题干">
      <div className="wbv2-shared-head">
        <span className="wbv2-shared-title">
          {defaultSplitLayout ? '共用阅读材料' : '共用题干'}
          {shared.materials.length === 1 && shared.materials[0]?.title ? ` · ${shared.materials[0].title}` : ''}
        </span>
        <Button variant="tonal" size="sm" className="wbv2-shared-toggle" onClick={toggleSplitLayout}
          title={splitLayout ? '切换为上下排布' : '切换为左右分栏阅读'}>
          {splitLayout ? '上下排布' : '左右分栏'}
        </Button>
      </div>
      <div className="wbv2-shared-body">
        {shared.materials.map((material, mIdx) => (
          <div key={mIdx} className="wbv2-shared-section">
            {shared.materials.length > 1 && material.title && <p className="wbv2-shared-subtitle">{material.title}</p>}
            {material.texts.map((text, tIdx) => (
              <div key={tIdx} className="wbv2-shared-text"><MathText text={foldTexEscapes(text)} /></div>
            ))}
            {question.kind === 'bank' && <StructuredBlocks blocks={material.blocks} />}
          </div>
        ))}
      </div>
    </aside>
  ) : null;

  const stemText = stripChoiceOptionsSuffix(question.prompt, question.choice);
  const scratchLen = scratch.trim().length;
  const { hintLadder, masterFirst30s } = props;
  const questionWorkNode = (
    <div className={splitLayout ? 'wbv2-split-work' : undefined}>
      {hideSharedMaterial && question.kind === 'bank' && shared.materials.map((m, i) => <StructuredBlocks key={i} blocks={m.blocks} />)}
      <div className="wbv2-prompt">
        <MarkLayer language={/\p{Script=Han}/u.test(stemText) ? 'zh' : 'en'} region="stem" text={stemText}
          source={markSource} marked={stemMarks} onChange={setStemMarks}>
          <MathText text={foldTexEscapes(stemText)} />
        </MarkLayer>
      </div>
      {question.kind !== 'bank' && <QuestionDiagram diagram={question.diagramOverlay} />}
      <StructuredBlocks key={question.id} blocks={blocks} capture={hasMkx && question.kind === 'bank'
        ? workbookCapture(schemaSlots, isStructuredBank, submitted ? rawShownAnswer ?? '' : answer,
          Boolean(disabled || submitted), next => onAnswer(question.id, next))
        : undefined} />
      <QuestionContext
        itemId={question.id} readingContext={question.readingContext} historical={submitted} referencesAllowed={submitted}
        source={submitted && question.sourceQuestionRef
          ? ({ id: question.sourceQuestionRef.id, rev: question.sourceQuestionRef.rev } as Parameters<typeof QuestionContext>[0]['source'])
          : undefined}
      />
      {submitted && props.stuckReorientation && paperRev && attemptId && attemptRev && (hintLadder?.l1 || onCite) && (
        <StuckReorientationRow key={props.stuckReorientation.token} offer={props.stuckReorientation}
          paperId={paperId} paperRev={paperRev} itemId={question.id} attemptRef={{ id: attemptId, rev: attemptRev }}
          hasHint={Boolean(hintLadder?.l1)} onStep={() => onCite?.(makeCite(
            qLabel, buildDignityPivotPrompt('one_step_scaffold', { title: qLabel, prompt: question.prompt }), '只看下一步', true,
          ))} />
      )}
      {!submitted && (
        <DignityPivotBar
          context="workbook" itemId={question.id} title={qLabel} prompt={question.prompt}
          draft={answer.trim() || scratch.trim()} paperId={paperId} paperRev={paperRev ?? 1}
          disabled={Boolean(disabled)} hidePenScratch onDefer={props.onDefer}
          onPromptCompanion={onCite ? ({ label, prompt }) => onCite(makeCite(`${qLabel} · ${label}`, prompt, label)) : undefined}
        />
      )}
      {artifact && (
        <div className="wbv2-artifact">
          <ArtifactView view={artifact} mount={{ mountId: `workbook-${paperId}-${question.id}`, stateRev: 0 }}
            unavailable={lockedActions} readOnly={submitted}
            onAction={req => { if (!submitted && !disabled) applyBoardAnswers((req as ArtifactIntentV1).action.answers); }} />
          {!submitted && isStructuredBank && writableBoard ? (
            <div className="wbv2-board-note" role="status">
              {structuredBoardSummary
                ? <><span>已记录画板作答，可直接交卷：</span>{structuredBoardSummary.split('\n').map((l, i) => <div key={i}>{l}</div>)}</>
                : <span>请在上方交互画板完成操作并点击画板提交按钮记录作答。</span>}
            </div>
          ) : !submitted && boardRecorded ? (
            <p className="wbv2-board-note" role="status">已记录画板作答，可补充说明或直接交卷。</p>
          ) : null}
        </div>
      )}
      {objectiveChoices.length >= 2 && (!submitted || question.choice) && (
        <ObjectiveChoiceList
          options={objectiveChoices}
          multiple={multiple}
          name={`answer-${paperId}-${question.id}`}
          selectedLabels={selectedLabels}
          disabled={submitted || disabled}
          onSelect={selectOption}
        />
      )}
      {!submitted ? (
        <>
          {codeQuestion ? (
            <CodeSandboxCard spec={codeQuestion} rawAnswer={answer} onRawAnswerChange={encoded => onAnswer(question.id, encoded)}
              submitted={false} disabled={disabled}
              onRunPublicSample={encoded => runCodePublicSample(paperId, question.id, { answer: encoded })} />
          ) : isStructuredBank && (!writableBoard || hasMkx) && remaining.length ? (
            <StructuredSlotEditors question={question} schemaSlots={remaining} answer={answer}
              disabled={Boolean(disabled)} onAnswer={onAnswer} />
          ) : !(isStructuredBank && writableBoard) && !(hasMkx && !remaining.length) ? (
            <div className="wbv2-answer">
              {question.choice ? null : question.kind === 'numeric' || (question.kind === 'exact' && (!question.selfCheck || objectiveChoices.length >= 2))
                ? <input type="text" inputMode={question.kind === 'numeric' ? 'decimal' : undefined} value={answer} disabled={disabled}
                    placeholder={objectiveChoices.length >= 2 ? '可直接点选上方选项，或手工输入答案' : '写下你的答案'}
                    onChange={e => onAnswer(question.id, e.currentTarget.value)} aria-label="答案" />
                : question.kind === 'exact'
                ? <PressureEditor rows={2} value={answer} disabled={disabled} placeholder="写下你的答案，推导过程可分行填写"
                    onValue={text => onAnswer(question.id, text)} aria-label="答案" />
                : <PressureEditor rows={4} value={answer} disabled={disabled} placeholder="写下你的解答过程与答案"
                    onValue={text => onAnswer(question.id, text)} aria-label="解答" />}
              {question.kind === 'numeric' && question.unit && <p className="wbv2-unit">单位：{question.unit}</p>}
            </div>
          ) : null}
          {question.kind === 'bank' && question.requiresAssessmentConsent === true && (
            <label className="wbv2-consent">
              <input type="checkbox" checked={props.assessmentConsent === true} disabled={Boolean(disabled) || !props.onAssessmentConsent}
                onChange={e => props.onAssessmentConsent?.(e.currentTarget.checked)} />
              <span>{disabled ? `模型批改：${props.assessmentConsent ? '已选择' : '未选择'}` : '若交卷时选择模型批改，包含本题'}</span>
            </label>
          )}
          <div className="wbv2-workdesk">
            <QuestionAttachmentUploader itemId={question.id} disabled={disabled} controller={props.attachmentController}
              renderToolbar={({ count, openPicker }) => (
                <div className="wbv2-desk-bar" role="toolbar" aria-label="作答辅助工具">
                  <Button variant={scratchMode !== 'closed' ? 'tonal' : 'outlined'} size="sm" aria-expanded={scratchMode !== 'closed'}
                    onClick={() => selectScratchMode(scratchMode === 'closed' ? 'text' : 'closed')}>
                    {scratchMode === 'pen' ? '关闭手写草稿' : '草稿纸'}{scratchLen ? `（${scratchLen} 字）` : ''}
                  </Button>
                  <Button variant="outlined" size="sm" disabled={disabled} onClick={openPicker}
                    title="拍照上传或直接按 ⌘/Ctrl+V 粘贴手写过程图">
                    {count > 0 ? `手写过程图（${count}）` : '附手写图 / 粘贴'}
                  </Button>
                  <span className="wbv2-desk-note">草稿仅存本机 · 手写图随卷提交</span>
                </div>
              )} />
            {scratchMode === 'text' && (
              <div className="wbv2-scratch-drawer">
                <div className="wbv2-scratch-head" role="group" aria-label="草稿模式切换">
                  <Button variant="tonal" size="sm" aria-pressed="true" onClick={() => selectScratchMode('text')}>文本演草</Button>
                  <Button variant="outlined" size="sm" aria-pressed="false" onClick={() => selectScratchMode('pen')}>手写草稿</Button>
                </div>
                <PressureEditor scratch rows={3} maxLength={4000} value={scratch} disabled={disabled} aria-label="本题演草纸"
                  placeholder="随手推演、列式或记疑点，不计入正式作答（仅保存在这台电脑上）…"
                  onValue={text => props.onScratchChange?.(text)} />
                <div className="wbv2-scratch-foot">
                  <span className="wbv2-scratch-hint">{scratchLen ? `${scratchLen} 字 · 本机自动保存` : '本机自动保存，不会随卷提交'}</span>
                  <Button variant="text" size="sm" disabled={disabled || !scratch} onClick={() => props.onScratchChange?.('')}>清空演草</Button>
                </div>
              </div>
            )}
          </div>
          {props.preSubmitCue && !disabled && (answer.trim() || scratchLen > 0) && props.cueMount &&
            createPortal(<p className="wbv2-inhibition">{props.preSubmitCue}</p>, props.cueMount)}
          <OwnWordsHint paperId={paperId} paperRev={paperRev} itemId={question.id} source={props.l0Source} submitted={submitted}
            initialOpened={props.openedHint}
            onOpenedChange={props.onOpenedHintChange ? next => props.onOpenedHintChange!(question.id, next) : undefined} />
          {hintLadder && (hintLadder.l1 || hintLadder.l2 || hintLadder.solution) && (
            <HintLadderDisclosure key={JSON.stringify([paperId, paperRev, question.id])}
              paperId={paperId} paperRev={paperRev ?? 1} itemId={question.id} ladder={hintLadder}
              disabled={Boolean(disabled)} />
          )}
        </>
      ) : (
        <>
          {rawShownAnswer && topologyInputs?.map(input => (
            <TopologyAnswerEditor key={`${question.id}:${input.slotId}:${input.path}`} input={input} label="已提交的拓扑作答"
              interaction={topologyInteraction} answer={rawShownAnswer} disabled onChange={() => {}} />
          ))}
          {codeQuestion && (
            <CodeSandboxCard spec={codeQuestion} rawAnswer={answer} submittedRawAnswer={rawShownAnswer}
              anchor={attemptId && attemptRev ? { id: attemptId, rev: attemptRev, itemId: question.id } : undefined}
              onRawAnswerChange={encoded => onAnswer(question.id, encoded)} submitted disabled={disabled} sandboxResult={sandboxResult} />
          )}
          {attemptId && <TransferBridgeStrip paperId={paperId} questionId={question.id} questionNumber={index + 1} attemptId={attemptId} />}
          {((!codeQuestion && shownAnswer) || formattedExpected || feedback?.explanation || hintLadder?.solution || masterFirst30s) && (
            <section className="wbv2-feedback" aria-label="本题复盘">
              {!codeQuestion && shownAnswer && (
                <FeedbackRow label="你的作答">
                  {shownAnswer.includes('\n') ? shownAnswer.split('\n').map((line, i) => <div key={i}>{line}</div>) : shownAnswer}
                </FeedbackRow>
              )}
              {formattedExpected && (
                <FeedbackRow label={question.kind === 'rubric' ? '参考要点' : '参考答案'}><MathText text={formattedExpected} /></FeedbackRow>
              )}
              {(feedback?.explanation || hintLadder?.solution || masterFirst30s) && (
                <MasterCraftPanel
                  prompt={question.prompt}
                  cleanSolution={feedback?.explanation != null ? assessmentNote(feedback.explanation) : hintLadder?.solution ?? null}
                  masterFirst30s={masterFirst30s ?? null} heading="解析与审题视角" />
              )}
            </section>
          )}
          {props.assessmentDetails}
          {props.assessmentStatus && <p role="status">{props.assessmentStatus}</p>}
          {props.stepVerdicts && props.stepVerdicts.length >= 2 && (
            <DerivationEcfPanel stepVerdicts={props.stepVerdicts} busy={props.repairBusy === true} onRepairStep={props.onRepairStep} />
          )}
          {reviewMistake && conceptId && attemptId && (
            <AnswerCorrection conceptId={conceptId} targetSubmissionId={submissionTarget(attemptId, question.id)}
              onChange={props.onCorrection} />
          )}
          {submitted && onCite && attemptId && (
            <div className="wbv2-variant-row">
              {reviewMistake && <Button variant="tonal" size="sm" onClick={() => onCite(makeCite(
                qLabel, `请带我做一次 10 秒自查，只换一个条件问我，先别说答案。\n${stem}`, '10 秒自查', true,
              ))}>和同伴做 10 秒自查</Button>}
              <Button variant="tonal" size="sm" onClick={() => onCite(makeCite(
                qLabel, `请换个例子让我给推理找茬，等我指出哪一步有问题再讲解。\n${stem}`, '推理找茬', true,
              ))}>给推理找茬</Button>
              {conceptId && <Button variant="text" size="sm" onClick={() => onCite(makeCite(
                qLabel, `请用我熟悉的知识打个比方，指出类比的界限。\n${stem}`, '换个类比', true,
              ))}>换个类比</Button>}
            </div>
          )}
          {props.criteria?.map(({ criterionId, earned, maximum, grader_audit: audit }) => audit && (
            <section key={criterionId} className="wbv2-feedback-row" aria-label="数值精度核验">
              <span className="wbv2-feedback-label">概念 {earned} / {maximum} 分 · 阅卷 {audit.earned} / {maximum} 分</span>
              {audit.precisionMismatches.map(({ field, expected, actual }) => (
                <p key={field}>
                  {field === 'significantFigures' ? '有效数字' : '小数位数'}要求 {expected} 位，
                  {actual === null ? '原答无法核对位数' : `原答为 ${actual} 位`}。
                </p>
              ))}
            </section>
          ))}
          {props.materialAnchors && props.materialAnchors.length > 0 && (
            <section className="wbv2-material-anchors" aria-label="批改参考的原文">
              <span className="wbv2-material-anchors-title">查看批改依据的原文</span>
              <ul>
                {props.materialAnchors.map((anchor, aIdx) => (
                  <li key={`${anchor.criterionRef}:${aIdx}`}>
                    {anchor.quote && <span>你的作答「{anchor.quote}」</span>}
                    <button type="button" className="wbv2-material-anchor" onClick={() => props.onJumpToMaterial?.(anchor)}
                      disabled={!props.onJumpToMaterial || !anchor.excerpt.trim()} title="在原文中定位这段依据">
                      <span className="wbv2-material-anchor-mark" aria-hidden="true">“</span>{anchor.materialQuote ?? anchor.excerpt}
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}
          {props.graduation && reviewStatus === 'correct' && <p className="wbv2-graduation">{props.graduation}</p>}
          {props.reviewAttachments && props.reviewAttachments.length > 0 && <ReviewAttachmentWall attachments={props.reviewAttachments} />}
          {assessment && !currentResolution && (
            <RubricAssessmentCard assessment={assessment} destination={props.assessmentDestination}
              draft={typeof props.submittedAnswer === 'string' ? props.submittedAnswer : answer}
              onRecheck={props.onRecheckCritique} recheckBusy={props.critiqueRecheckBusy} />
          )}
          {props.assessEligible && props.onAssess && props.assessmentDestination && !currentResolution && (
            <AssessTrigger key={props.assessmentDestination.scope}
              destination={props.assessmentDestination} onAssess={props.onAssess} />
          )}
          {props.correction && (isCorrected || (pendingCorrection && props.onCorrect)) && (
            <div className="wbv2-correction-row">
              <MarkCorrectedButton
                key={`${attemptId ?? ''}/${attemptRev ?? ''}/${question.id}/${props.correction.correctionId ?? ''}`}
                busy={props.correctionBusy === true} recorded={isCorrected}
                savedNote={isCorrected ? props.correction.note : undefined}
                onMark={props.onCorrect} />
            </div>
          )}
          {props.correction?.recorded && (
            <QuietFeynmanInvite title={qLabel} source="correction" excerpt={excerptOf(question.prompt, 180)}
              anchor={{ kind: 'question', paperId, itemId: question.id }} />
          )}
          {props.reviewActions && <ReviewActionsCard {...props.reviewActions} />}
          {attemptId && (
            <OwnWordsTakeawayEditor paperId={paperId} attemptId={attemptId} attemptRev={attemptRev} itemId={question.id}
              submitted={submitted} initialSaved={props.savedTakeaway}
              onSavedChange={props.onSavedTakeawayChange ? next => props.onSavedTakeawayChange!(question.id, next) : undefined} />
          )}
        </>
      )}
    </div>
  );

  return (
    <article className={splitLayout ? 'wbv2-card is-split' : 'wbv2-card'} tabIndex={-1} data-wbv2-question-id={question.id}
      data-wbv2-paper-id={paperId} data-wbv2-paper-rev={paperRev}
      data-wbv2-submitted={submitted ? 'true' : undefined} data-wbv2-sealed={props.sealedPractice ? 'true' : undefined}
      aria-label={`第 ${index + 1} 题，共 ${total} 题`} onPaste={handlePaste}>
      <header className="wbv2-qhead">
        <span className="wbv2-qnum">
          <Chip tone="sage">第 {index + 1} / {total} 题</Chip>
          {!submitted && hintSync && (
            <span className="wbv2-hint-sync" role="status">
              提示记录待同步
              {hintSync.failed && <Button variant="text" size="sm" onClick={hintSync.retry}>重试</Button>}
            </span>
          )}
          {submitted && verdict && (
            <Chip tone={verdict.tone === 'ok' ? 'sage' : verdict.tone === 'warn' ? 'danger' : 'info'}>{verdict.label}</Chip>
          )}
          {submitted && isCorrected && (
            <Chip tone="sage" className="wbv2-corrected-badge">已订正</Chip>
          )}
          {pendingCorrection && <Chip tone="amber">待订正</Chip>}
          {submitted && reviewStatus === 'correct' && conceptId && attemptId && (
            <AnswerCorrection guessed conceptId={conceptId} targetSubmissionId={submissionTarget(attemptId, question.id)}
              onChange={props.onCorrection} />
          )}
        </span>
        {onCite && (
          <Button variant={!submitted && !answer.trim() && !scratchLen ? 'text' : 'tonal'} size="sm"
            onClick={() => onCite(cite)} title="引用此题到同伴">引用到同伴</Button>
        )}
      </header>
      {splitLayout
        ? <div className="wbv2-split-grid">{sharedMaterialNode}{questionWorkNode}</div>
        : <>{sharedMaterialNode}{questionWorkNode}</>}
    </article>
  );
}
