import { parseWorkedExample } from '@mangekyo/presentation-runtime/worked-example';
import { WorkedExampleView } from './textbook/WorkedExampleView';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  ApiError, AUTH_REQUIRED_EVENT, AUTH_RESTORED_EVENT, formatLearnerError, isAuthRequired,
} from './api';
import {
  distillHandoutBlock, handoutDraftKey, handoutReady, patchClassroomHandout, reprepareHandout, submitHandoutBlock,
  type Classroom, type HandoutBlock, type HandoutBlockStatus, type HandoutDocument,
} from './classroom-contract';
import { latestKey, subscribeDeletionWatermark, validWatermark } from './deletion-watermark';
import { Icon } from './icons';
import MathText, { MathLabel } from './math-text';
import { stripInline, stripMkxToFallback } from '@mangekyo/presentation-runtime/mkx';
import { MkxBlock } from './presentation/mkx/MkxBlock';
import { useVisualMode } from './presentation/visual-mode';
import { ArtifactView } from './presentation/ArtifactView';
import { PageDocStateProvider } from './presentation/page-doc-state.ts';
import { ReadingPatchMargin } from './textbook/ElasticTextbookWidgets';
import { MasteredBridgeStrip } from './textbook/MasteredBridgeStrip';
import { useReadingAidLinks } from './textbook/ReadingOrbitRail';
import { isUlid } from './shared/safe-values';
import { Banner, Button, Chip, SurfaceCard, useLiveResource } from './ui';
import { loadFaultPatterns } from './workbook-v2/api';
import { DignityPivotBar } from './workbook-v2/DignityPivotBar';
import { InhibitionAnchorCard, resolveAnchorReminderText } from './workbook-v2/InhibitionAnchorCard';
import { MasterCraftPanel } from './workbook-v2/MasterCraftPanel';

const STATUS_LABEL: Record<HandoutBlockStatus, string> = { unpresented: '待查看', presented: '已展示', answered: '已作答', skipped: '已跳过' };
const ASK_LABEL: Record<HandoutBlock['kind'], string> = {
  question: '就此题追问', artifact: '就此交互追问', mkx: '就此图解追问', explanation: '就此段追问',
};
function blockKindLabel(block: HandoutBlock): string {
  if (block.kind === 'explanation') return '讲解';
  if (block.kind === 'artifact' || block.kind === 'mkx') return '交互图解';
  if (block.questionRef.source === 'iqdb') return '题库真题';
  if (block.questionRef.source === 'work') return '原卷题';
  return '随堂检验';
}
const VERDICT_LABEL: Record<string, { label: string; tone: 'sage' | 'amber' | 'neutral' }> = {
  correct: { label: '答对了', tone: 'sage' },
  incorrect: { label: '有偏差', tone: 'amber' },
  partial: { label: '部分正确', tone: 'neutral' },
  'self-check': { label: '已提交 · 对照解析', tone: 'neutral' },
};

type QuestionBlock = Extract<HandoutBlock, { kind: 'question' }>;
type AnswerDraft = { value: string; typed: boolean; choiceIndex?: number };
type AnswerDrafts = { active: Record<string, AnswerDraft>; previous: string[] };
type StoredHandoutDrafts = {
  version: 1; roomId: string; sessionId: string; watermark: string; accessToken: string;
  items: Record<string, AnswerDraft>;
};

const HANDOUT_DRAFT_PREFIX = 'mangekyo:classroom-handout-draft:';
const ACCESS_TOKEN_KEY = 'mangekyo:access-changed';
const handoutDraftStorageKey = (roomId: string, sessionId: string) =>
  `${HANDOUT_DRAFT_PREFIX}${roomId}:${sessionId}`;

function readDraftScope(): { watermark: string; accessToken: string } | null {
  if (isAuthRequired()) return null;
  try {
    const watermark = localStorage.getItem(latestKey) ?? '0';
    if (!validWatermark(watermark)) return null;
    const accessToken = localStorage.getItem(ACCESS_TOKEN_KEY) ?? '';
    return { watermark, accessToken };
  } catch {
    return null;
  }
}

function purgeAllHandoutDrafts() {
  try {
    for (let i = sessionStorage.length - 1; i >= 0; i--) {
      const key = sessionStorage.key(i);
      if (key?.startsWith(HANDOUT_DRAFT_PREFIX)) sessionStorage.removeItem(key);
    }
  } catch { /* ignore storage restrictions */ }
}

let handoutDraftGuardsInstalled = false;
function ensureHandoutDraftGuards() {
  if (handoutDraftGuardsInstalled || typeof window === 'undefined') return;
  handoutDraftGuardsInstalled = true;
  window.addEventListener(AUTH_REQUIRED_EVENT, purgeAllHandoutDrafts);
  window.addEventListener(AUTH_RESTORED_EVENT, purgeAllHandoutDrafts);
  subscribeDeletionWatermark(purgeAllHandoutDrafts, true);
}

function nonEmptyDraftItems(active: Readonly<Record<string, AnswerDraft>>): Record<string, AnswerDraft> {
  const items: Record<string, AnswerDraft> = {};
  for (const [key, entry] of Object.entries(active)) {
    if (entry.value.trim()) items[key] = entry;
  }
  return items;
}

function writeStoredHandoutDrafts(
  room: Pick<Classroom, 'id' | 'sessionId'>,
  active: Readonly<Record<string, AnswerDraft>>,
  archived: boolean,
): boolean {
  const storageKey = handoutDraftStorageKey(room.id, room.sessionId);
  if (archived) {
    try { sessionStorage.removeItem(storageKey); } catch { /* ignore storage restrictions */ }
    return true;
  }
  const items = nonEmptyDraftItems(active);
  if (!Object.keys(items).length) {
    try { sessionStorage.removeItem(storageKey); return true; } catch { return false; }
  }
  const scope = readDraftScope();
  if (!scope) {
    try { sessionStorage.removeItem(storageKey); } catch { /* ignore storage restrictions */ }
    return false;
  }
  try {
    const payload: StoredHandoutDrafts = {
      version: 1, roomId: room.id, sessionId: room.sessionId,
      watermark: scope.watermark, accessToken: scope.accessToken, items,
    };
    const serialized = JSON.stringify(payload);
    sessionStorage.setItem(storageKey, serialized);
    return sessionStorage.getItem(storageKey) === serialized;
  } catch {
    return false;
  }
}

function readStoredHandoutDrafts(
  room: Pick<Classroom, 'id' | 'sessionId'>,
  handout: HandoutDocument,
  archived: boolean,
): { active: Record<string, AnswerDraft>; restored: Set<string>; storageFailed: boolean } {
  const empty = { active: {} as Record<string, AnswerDraft>, restored: new Set<string>(), storageFailed: false };
  const storageKey = handoutDraftStorageKey(room.id, room.sessionId);
  if (archived) {
    try { sessionStorage.removeItem(storageKey); } catch { /* ignore storage restrictions */ }
    return empty;
  }
  const scope = readDraftScope();
  if (!scope) return empty;
  let raw: string | null;
  try { raw = sessionStorage.getItem(storageKey); } catch { return { ...empty, storageFailed: true }; }
  if (!raw) return empty;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch {
    try { sessionStorage.removeItem(storageKey); } catch { /* ignore */ }
    return empty;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    try { sessionStorage.removeItem(storageKey); } catch { /* ignore */ }
    return empty;
  }
  const record = parsed as Partial<StoredHandoutDrafts>;
  if (
    record.version !== 1 || record.roomId !== room.id || record.sessionId !== room.sessionId ||
    record.watermark !== scope.watermark || record.accessToken !== scope.accessToken ||
    !record.items || typeof record.items !== 'object' || Array.isArray(record.items)
  ) {
    try { sessionStorage.removeItem(storageKey); } catch { /* ignore */ }
    return empty;
  }
  const answerable = new Map(handout.blocks.flatMap(b =>
    b.kind === 'question' && b.status !== 'answered' && b.status !== 'skipped' && !b.answerState
      ? [[handoutDraftKey(b, handout), b] as const] : [],
  ));
  const active: Record<string, AnswerDraft> = {};
  const restored = new Set<string>();
  let pruned = false;
  for (const [key, entry] of Object.entries(record.items)) {
    const block = answerable.get(key);
    if (!block || !entry || typeof entry !== 'object' || typeof entry.value !== 'string') {
      pruned = true;
      continue;
    }
    const trimmed = entry.value.trim();
    if (!trimmed || entry.value.length > 4000) {
      pruned = true;
      continue;
    }
    const choices = block.snapshot.choices;
    if (choices?.length) {
      if (
        typeof entry.choiceIndex !== 'number' || !Number.isInteger(entry.choiceIndex) ||
        entry.choiceIndex < 0 || entry.choiceIndex >= choices.length || choices[entry.choiceIndex] !== entry.value
      ) {
        pruned = true;
        continue;
      }
      active[key] = { value: entry.value, typed: false, choiceIndex: entry.choiceIndex };
      restored.add(key);
    } else {
      if (entry.choiceIndex !== undefined) {
        pruned = true;
        continue;
      }
      active[key] = { value: entry.value, typed: true };
      restored.add(key);
    }
  }
  if (pruned) writeStoredHandoutDrafts(room, active, false);
  return { active, restored, storageFailed: false };
}

const CHOICE_PREFIX = /^(?:\(([A-Za-z])\)|（([A-Za-z])）|([A-Za-z])[.．、:：)）])\s*/;
const PARTS_PREFIX = /^(?:\(([A-Za-z]|\d+)\)|（([A-Za-z]|\d+)）|([A-Za-z]|\d+)[.．、:：)）])\s*/;
const choicePosition = (value: string) => {
  if (/^[A-Za-z]$/.test(value)) return value.toUpperCase().charCodeAt(0) - 65;
  return /^[1-9]\d*$/.test(value) ? Number(value) - 1 : undefined;
};
const choiceParts = (raw: string): { body: string; position?: number } => {
  const text = raw.trim();
  if (/^\d+[.．]\d/.test(text)) return { body: text };
  const match = PARTS_PREFIX.exec(text);
  if (!match) return { body: text };
  const label = match[1] ?? match[2] ?? match[3]!;
  return { body: text.slice(match[0].length), position: choicePosition(label) ?? -1 };
};
function choiceOption(choice: string, index: number) {
  const letter = String.fromCharCode(65 + index);
  const match = CHOICE_PREFIX.exec(choice.trim());
  return { letter, body: match ? choice.trim().slice(match[0].length) : choice };
}
function matchChoiceIndex(value: string, choices: readonly string[]) {
  const options = choices.map(choiceParts);
  if (options.some(({ body, position }, i) => !body || (position !== undefined && position !== i))) return undefined;
  const parsed = choiceParts(value);
  const ordinal = parsed.position === undefined ? choicePosition(parsed.body) : undefined;
  let found: number | undefined;
  for (const [i, option] of options.entries()) {
    if (option.body !== parsed.body && ordinal !== i) continue;
    if (found !== undefined || (parsed.position !== undefined && parsed.position !== i)) return undefined;
    found = i;
  }
  return found;
}
function ChoiceReviewText({ value, choices, math = false }: {
  value: string; choices: readonly string[] | undefined; math?: boolean;
}) {
  const index = choices?.length ? matchChoiceIndex(value, choices) : undefined;
  if (index === undefined) {
    return math ? <MathText text={stripMkxToFallback(value)} /> : <span>{value}</span>;
  }
  const { letter, body } = choiceOption(choices![index]!, index);
  return <>
    <span className="classroom-choice-key">{letter}.</span>{' '}
    <MathText text={stripMkxToFallback(stripInline(body), { preserveSymbols: true })} />
  </>;
}

export interface ClassroomHandoutPaneProps {
  readonly room: Classroom;
  readonly focusedBlockId: string | null;
  readonly onFocusBlock: (
    block: HandoutBlock, prefillPrompt?: string, options?: { readonly skipPresent?: boolean },
  ) => void;
  readonly onRoomUpdated: (next: Classroom) => void;
  readonly onArchive: () => Promise<boolean>;
  readonly archiving: boolean;
}

function HandoutQuestionBody({
  block, archived, draft, selectedChoice, restored, busy, disabled, onDraftChange, onClearDraft, onSubmit,
}: {
  block: QuestionBlock; archived: boolean; draft: string; selectedChoice?: number | undefined;
  restored?: boolean | undefined; busy: boolean; disabled: boolean;
  onDraftChange: (value: string, choiceIndex?: number) => void;
  onClearDraft?: (() => void) | undefined;
  onSubmit: () => void;
}) {
  const verdict = block.answerState ? VERDICT_LABEL[block.answerState.result] : undefined;
  return (
    <div className="classroom-block-body classroom-question-block">
      <div className="classroom-question-stem">
        <MathText text={stripMkxToFallback(block.snapshot.prompt, { preserveSymbols: true })} />
      </div>
      {block.status === 'skipped' ? (
        <p className="classroom-inline-hint" role="status">本题已跳过，无需作答。</p>
      ) : block.status !== 'answered' && !archived ? (
        <div className="classroom-question-input">
          {restored && draft.trim() && (
            <div className="classroom-inline-hint" role="status" data-restored-draft="true">
              <span>已恢复本页未提交草稿（尚未交卷）。</span>
              {onClearDraft && (
                <Button variant="text" size="sm" disabled={disabled} onClick={onClearDraft}>清空草稿</Button>
              )}
            </div>
          )}
          {block.snapshot.choices?.length ? (
            <div className="classroom-choice-group" role="radiogroup" aria-label="题目选项">
              {block.snapshot.choices.map((choice, index) => {
                const { letter, body } = choiceOption(choice, index);
                const selected = selectedChoice === index;
                return (
                  <label key={index} className="classroom-choice-btn" data-selected={selected || undefined}>
                    <input type="radio" name={`classroom-choice-${block.id}`} value={index}
                      checked={selected} disabled={disabled}
                      onChange={() => { if (!disabled) onDraftChange(choice, index); }} />
                    <span className="classroom-choice-key">{letter}.</span>{' '}
                    <span className="classroom-choice-text">
                      <MathText text={stripMkxToFallback(stripInline(body), { preserveSymbols: true })} />
                    </span>
                  </label>
                );
              })}
            </div>
          ) : (
            <textarea rows={3} maxLength={4000} value={draft} disabled={disabled}
              placeholder="写下你的思路或答案，随堂作答不计入独立掌握度。" onChange={e => onDraftChange(e.target.value)} />
          )}
          <div className="classroom-question-submit-row">
            <Button variant="filled" size="sm" loading={busy} disabled={disabled || !draft.trim()} onClick={onSubmit}>
              提交作答
            </Button>
          </div>
        </div>
      ) : block.answerState ? (
        <div className="classroom-question-review">
          <small>随堂检验 · 不计入独立掌握度</small>
          <div className="classroom-review-row">
            <strong>你的作答：</strong><ChoiceReviewText value={block.answerState.answer} choices={block.snapshot.choices} />
            {verdict && <Chip tone={verdict.tone}>{verdict.label}</Chip>}
          </div>
          {block.answerState.expected && (
            <div className="classroom-review-row">
              <strong>参考答案：</strong>
              <ChoiceReviewText value={block.answerState.expected} choices={block.snapshot.choices} math />
            </div>
          )}
          <MasterCraftPanel cleanSolution={block.answerState.explanation ? stripMkxToFallback(block.answerState.explanation) : null}
            prompt={block.snapshot.prompt}
            masterFirst30s={block.snapshot.masterFirst30s ?? null} heading="解析与审题视角" />
        </div>
      ) : (
        <p className="classroom-inline-hint">已归档 · 本题未作答。</p>
      )}
    </div>
  );
}

export function ClassroomHandoutPane(props: ClassroomHandoutPaneProps) {
  const { id, sessionId } = props.room;
  return (
    <PageDocStateProvider scopeId={`classroom:${id}:${sessionId}`}>
      <HandoutBody key={`${id}:${sessionId}`} {...props} />
    </PageDocStateProvider>
  );
}

function OpeningReminder({ conceptId }: { conceptId: string }) {
  const { data } = useLiveResource({
    fetcher: signal => loadFaultPatterns(conceptId, signal),
    requireFreshAccess: true,
  });
  if (!Array.isArray(data?.patterns)) return null;
  const pattern = data.patterns.find(item => item?.conceptId === conceptId);
  // The projection falls back to the raw ID when the concept can no longer be opened.
  if (
    !pattern?.competition || typeof pattern.conceptTitle !== 'string' || !pattern.conceptTitle.trim() ||
    pattern.conceptTitle === conceptId || !resolveAnchorReminderText(pattern.anchor, true)
  ) {
    return null;
  }
  return <div className="classroom-block-anchor"><InhibitionAnchorCard pattern={pattern} compact /></div>;
}

function HandoutBody({ room, focusedBlockId, onFocusBlock, onRoomUpdated, onArchive, archiving,
}: ClassroomHandoutPaneProps) {
  const handout = room.handout!;
  const visualMode = useVisualMode();
  const archived = room.status === 'archived' || Boolean(handout.archivedSnapshot);
  const intro = handout.blocks.find(b => b.kind === 'explanation' && b.status !== 'skipped' && b.conceptId);
  const links = useReadingAidLinks(intro && !archived && !room.carePause && room.status === 'active'
    ? { sourceId: room.id, rev: room.rev, blockId: intro.id }
    : undefined);
  const initialDraftsRef = useRef<ReturnType<typeof readStoredHandoutDrafts> | null>(null);
  if (initialDraftsRef.current === null) {
    initialDraftsRef.current = readStoredHandoutDrafts(room, handout, archived);
  }
  const [{ active: draftAnswers, previous }, setAnswers] = useState<AnswerDrafts>(() => ({
    active: initialDraftsRef.current!.active, previous: [],
  }));
  const activeDraftsRef = useRef(draftAnswers);
  activeDraftsRef.current = draftAnswers;
  const [restoredKeys, setRestoredKeys] = useState<ReadonlySet<string>>(() => initialDraftsRef.current!.restored);
  const [storageFailed, setStorageFailed] = useState(() => initialDraftsRef.current!.storageFailed);
  const invalidateAllDrafts = useCallback(() => {
    purgeAllHandoutDrafts();
    activeDraftsRef.current = {};
    setAnswers({ active: {}, previous: [] });
    setRestoredKeys(new Set());
    setStorageFailed(false);
  }, []);
  useEffect(() => {
    ensureHandoutDraftGuards();
    const unsubscribe = subscribeDeletionWatermark(invalidateAllDrafts, true);
    window.addEventListener(AUTH_REQUIRED_EVENT, invalidateAllDrafts);
    window.addEventListener(AUTH_RESTORED_EVENT, invalidateAllDrafts);
    return () => {
      unsubscribe();
      window.removeEventListener(AUTH_REQUIRED_EVENT, invalidateAllDrafts);
      window.removeEventListener(AUTH_RESTORED_EVENT, invalidateAllDrafts);
    };
  }, [invalidateAllDrafts]);
  useLayoutEffect(() => {
    const questions = new Map(handout.blocks.flatMap(b =>
      b.kind === 'question' ? [[handoutDraftKey(b, handout), b] as const] : []));
    const current = activeDraftsRef.current;
    if (archived) {
      writeStoredHandoutDrafts(room, {}, true);
      activeDraftsRef.current = {};
      setAnswers({ active: {}, previous: [] });
      setRestoredKeys(new Set());
      setStorageFailed(false);
      return;
    }
    const nextActive = { ...current };
    const droppedTyped: string[] = [];
    let removed = false;
    for (const [key, draft] of Object.entries(nextActive)) {
      const question = questions.get(key);
      if (question && question.status !== 'skipped' && !question.answerState) continue;
      // 只留本人写的演算，不复制旧选项或已提交的答案。
      if (draft.typed && draft.value.trim() && draft.value.trim() !== question?.answerState?.answer) {
        droppedTyped.push(draft.value);
      }
      delete nextActive[key];
      removed = true;
    }
    if (removed) {
      activeDraftsRef.current = nextActive;
      writeStoredHandoutDrafts(room, nextActive, false);
      setAnswers(prev => ({ active: nextActive, previous: [...prev.previous, ...droppedTyped] }));
    }
    setRestoredKeys(prev => {
      if (!prev.size) return prev;
      const next = new Set(
        [...prev].filter(key => {
          const q = questions.get(key);
          return Boolean(q && q.status !== 'skipped' && !q.answerState);
        }),
      );
      return next.size === prev.size ? prev : next;
    });
  }, [handout, archived, room.id, room.sessionId]);
  const [busyAction, setBusyAction] = useState<{
    blockId: string; kind: 'submit' | 'distill' | 'skip';
  } | null>(null);
  const busyBlockId = busyAction?.blockId ?? null;
  const busyRef = useRef(false);
  const archivingRef = useRef(archiving);
  archivingRef.current = archiving;
  const [retry, setRetry] = useState<'idle' | 'loading' | 'failed'>('idle');
  const [distilledLinks, setDistilledLinks] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<{ tone: 'sage' | 'danger'; text: string } | null>(null);

  const outlineChipsRef = useRef<HTMLDivElement | null>(null);
  const [outlineFadeRight, setOutlineFadeRight] = useState(false);

  const updateOutlineFade = useCallback(() => {
    const el = outlineChipsRef.current;
    if (!el) return;
    setOutlineFadeRight(el.scrollWidth - el.clientWidth - el.scrollLeft > 4);
  }, []);

  useEffect(() => {
    updateOutlineFade();
    const el = outlineChipsRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(updateOutlineFade);
    observer.observe(el);
    return () => observer.disconnect();
  }, [handout.blocks.length, updateOutlineFade]);

  const runBlockAction = useCallback(
    async (
      blockId: string,
      kind: 'submit' | 'distill' | 'skip',
      task: () => Promise<string | void>,
      fallback: string,
    ): Promise<boolean> => {
      if (busyRef.current || archivingRef.current) return false;
      busyRef.current = true;
      setBusyAction({ blockId, kind });
      setNotice(null);
      try {
        const successText = await task();
        if (successText) setNotice({ tone: 'sage', text: successText });
        return true;
      } catch (err) {
        setNotice({ tone: 'danger', text: formatLearnerError(err, fallback) });
        return false;
      } finally {
        busyRef.current = false;
        setBusyAction(null);
      }
    },
    [],
  );

  const updateQuestionDraft = useCallback(
    (block: QuestionBlock, draftKey: string, value: string, choiceIndex?: number) => {
      const active = { ...activeDraftsRef.current };
      if (!value) delete active[draftKey];
      else {
        active[draftKey] = {
          value, typed: !block.snapshot.choices?.length,
          ...(choiceIndex === undefined ? {} : { choiceIndex }),
        };
      }
      activeDraftsRef.current = active;
      const saved = writeStoredHandoutDrafts(room, active, archived);
      setAnswers(prev => ({ ...prev, active }));
      setStorageFailed(!saved && Object.values(active).some(d => d.value.trim()));
      if (!value.trim()) {
        setRestoredKeys(prev => {
          if (!prev.has(draftKey)) return prev;
          const next = new Set(prev);
          next.delete(draftKey);
          return next;
        });
      }
    },
    [archived, room],
  );

  const clearQuestionDraft = useCallback((draftKey: string) => {
    const active = { ...activeDraftsRef.current };
    if (!(draftKey in active)) return;
    delete active[draftKey];
    activeDraftsRef.current = active;
    const saved = writeStoredHandoutDrafts(room, active, archived);
    setAnswers(prev => ({ ...prev, active }));
    setStorageFailed(!saved && Object.values(active).some(d => d.value.trim()));
    setRestoredKeys(prev => {
      if (!prev.has(draftKey)) return prev;
      const next = new Set(prev);
      next.delete(draftKey);
      return next;
    });
  }, [archived, room]);

  const handleSubmitQuestion = useCallback(async (block: QuestionBlock) => {
    const draftKey = handoutDraftKey(block, handout);
    const answer = draftAnswers[draftKey]?.value.trim();
    if (!answer) return setNotice({ tone: 'danger', text: '请先写下或选择你的作答后再提交。' });
    await runBlockAction(block.id, 'submit', async () => {
      try {
        const res = await submitHandoutBlock(room.id, block.id, answer);
        clearQuestionDraft(draftKey);
        onRoomUpdated(res.classroom);
        return `「${block.title}」已提交并记入学习记录。`;
      } catch (err) {
        if (err instanceof ApiError && [401, 403, 404, 410].includes(err.status)) invalidateAllDrafts();
        throw err;
      }
    }, '提交作答失败，请重试。');
  }, [clearQuestionDraft, draftAnswers, handout, invalidateAllDrafts, onRoomUpdated, room.id, runBlockAction]);

  const handleDistill = useCallback((block: HandoutBlock) => runBlockAction(block.id, 'distill', async () => {
    const receipt = await distillHandoutBlock(room.id, block.id);
    if (receipt.classroom) onRoomUpdated(receipt.classroom);
    setDistilledLinks(prev => ({ ...prev, [handoutDraftKey(block, handout)]: receipt.href }));
    return `「${block.title}」已收进你的个人活教材。`;
  }, '沉淀进教材失败，请重试。'), [handout, onRoomUpdated, room.id, runBlockAction]);

  const handleSkipUnpresented = useCallback((block: HandoutBlock): Promise<boolean> => {
    if (archived || archivingRef.current || block.status !== 'unpresented') return Promise.resolve(false);
    return runBlockAction(block.id, 'skip', async () => {
      const next = await patchClassroomHandout(room.id, room.rev, [{ op: 'skip', targetBlockId: block.id }]);
      const confirmed = next.id === room.id
        && typeof next.rev === 'number' && next.rev >= room.rev
        && next.handout?.blocks.some(item => item.id === block.id && item.status === 'skipped');
      if (!confirmed) throw new Error('未能确认跳过结果，请刷新课堂后再试。');
      onRoomUpdated(next);
      return `「${block.title}」已跳过。`;
    }, '无法跳过该讲义块，请重试。');
  }, [archived, onRoomUpdated, room.id, room.rev, runBlockAction]);

  const completed = room.completedBlocks ?? handout.blocks.filter(b => b.status === 'answered').length;
  const checks = handout.blocks.filter(b => b.kind === 'question' && b.status !== 'skipped');
  const submitted = checks.filter(b => b.status === 'answered').length;
  const retrying = retry === 'loading';
  const blockActionsDisabled = retrying || busyBlockId !== null || archiving;
  const hasDraft = Object.values(draftAnswers).some(draft => draft.value.trim());
  useEffect(() => {
    if (archived || !hasDraft) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [archived, hasDraft]);
  const canRetry = !archived && room.status === 'active' && !room.carePause;
  const handleRetry = async () => {
    if (retrying || hasDraft || busyBlockId || archiving) return;
    setRetry('loading');
    setNotice(null);
    try {
      const next = await reprepareHandout(room.id, room.rev);
      if (next.id !== room.id) throw new Error();
      onRoomUpdated(next);
      setRetry(handoutReady(next) ? 'idle' : 'failed');
    } catch (error) {
      if (error instanceof ApiError && error.code === 'external_source_unconfirmed')
        setNotice({ tone: 'danger', text: error.message });
      setRetry('failed');
    }
  };

  return (
    <section className="classroom-handout-pane" aria-label="活讲义主体">
      <nav className="classroom-outline-rail" aria-label="讲义大纲">
        <div className="classroom-outline-meta">
          <strong>本课讲义</strong>
          <span>
            已推进 {completed}/{handout.blocks.length} 块
            {checks.length > 0 && ` · 已作答 ${submitted}/${checks.length} 题`}{archived ? ' · 已归档' : ''}
          </span>
        </div>
        <div
          ref={outlineChipsRef}
          className="classroom-outline-chips"
          data-fade-right={outlineFadeRight || undefined}
          onScroll={updateOutlineFade}
        >
          {handout.blocks.map((blk, i) => (
            <button
              key={blk.id} type="button" className="classroom-outline-pill" data-status={blk.status} data-focused={focusedBlockId === blk.id || undefined}
              onClick={() => {
                onFocusBlock(blk);
                document.getElementById(`handout-block-${blk.id}`)?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
              }}
            >
              <span>{i + 1}. <MathLabel text={blk.title} /></span><small>{blockKindLabel(blk)}</small>
            </button>
          ))}
        </div>
      </nav>

      {room.material && (
        <details key={room.id} className="classroom-material">
          <summary>核对随课原文 · {room.material.title} · 第 {room.material.rev} 版</summary>
          <p>{room.material.parts
            ? '以下是备课时实际读到的片段。高亮标出讲义引用的原文，片段之间可能有省略。'
            : '下方是本版材料' + (room.material.truncated ? '的开头节选' : '') + '。'}讲义中的改编题和自拟例仅供练习。</p>
          <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
            {room.material.parts?.map(part => {
              const { start, end, text } = part;
              const quote = room.material?.quote;
              return <section key={start}>
                <small>原文位置 {start + 1}–{end} / {room.material?.totalChars}</small>
                <p>{quote && quote.start >= start && quote.end <= end ? <>
                  {text.slice(0, quote.start - start)}<mark>{text.slice(quote.start - start, quote.end - start)}</mark>
                  {text.slice(quote.end - start)}
                </> : text}</p>
              </section>;
            }) ?? room.material.content}
          </div>
        </details>
      )}
      {room.handoutDegraded && (
        <Banner tone="info" action={canRetry && (
          <Button variant="tonal" size="sm" loading={retrying} disabled={retrying || hasDraft || !!busyBlockId || archiving}
            onClick={() => void handleRetry()}>
            {retrying ? '正在重新备讲义…' : '重新备好讲义'}
          </Button>
        )}>
          {!canRetry ? '这是本课的自查草稿。' : hasDraft ? '请先提交或清空自查答案，再重新准备讲义。'
            : retrying ? '正在准备正式讲义，已提交的自查记录会保留。'
            : retry === 'failed' ? '讲义还没备好，自查草稿已保留，请稍后再试。' : '正式讲义暂时没备好，可以先用这份草稿自查。'}
        </Banner>
      )}
      {notice && <Banner tone={notice.tone}>{notice.text}</Banner>}
      {!archived && hasDraft && storageFailed && (
        <Banner tone="amber">本机暂存不可用，未提交的随堂作答在刷新或离开后可能丢失，请先提交后再离开。</Banner>
      )}
      {!archived && previous.length > 0 && <details className="classroom-previous-answers">
        <summary>查看旧题的手写草稿（{previous.length}）</summary>
        <p>仅供复制核对，不会代入新题或追问。</p>
        {previous.map((value, index) => <section key={index}>
          <p>{value}</p>
          <Button variant="text" size="sm" onClick={() => setAnswers(prev => ({
            ...prev, previous: prev.previous.filter((_, i) => i !== index),
          }))}>丢弃旧稿</Button>
        </section>)}
      </details>}
      {archived && (
        <Banner tone="sage">本课已收课归档：本课讲义、作答与交互记录均已保留，后续修订不会改动此次回放。</Banner>
      )}

      <ol className="classroom-handout-blocks">
        {handout.blocks.map((block, index) => {
          const prose = block.kind === 'explanation'
            ? stripMkxToFallback(block.markdown, { preserveSymbols: visualMode !== 'simple' }) : '';
          const example = prose && parseWorkedExample(prose);
          const isFrozen = archived || block.status === 'presented' || block.status === 'answered';
          const isAiUpdated = !archived && block.updatedByAiRev === handout.rev && block.status === 'unpresented';
          const draftKey = handoutDraftKey(block, handout);
          const canDistill = !room.carePause && handoutReady(room) && block.frozenAtRev &&
            (block.kind === 'question' ? block.status === 'answered' : block.status === 'presented');
          const distillHref = (archived || block.kind === 'question' ? distilledLinks[draftKey] : undefined)
            ?? (block.kind !== 'question' && block.distilledToPageId
            ? `/textbooks/page#textbook=${encodeURIComponent(block.distilledToPageId)}` : undefined);
          const showPivotBar =
            !archived && block.kind === 'question' && block.status !== 'answered' && block.status !== 'skipped';
          const nextBlock = handout.blocks.slice(index + 1).find(b => b.status !== 'skipped');
          const isUnpresentedQuestion = block.status === 'unpresented';
          const hidePivotDefer = !isUnpresentedQuestion && !nextBlock;
          const reviewMistake = !archived && block.kind === 'question' && Boolean(
            block.answerState && (block.answerState.result === 'incorrect' || block.answerState.result === 'partial'),
          );
          return (
            <li
              key={block.id} id={`handout-block-${block.id}`} tabIndex={-1} className="classroom-handout-item"
              data-kind={block.kind} data-status={block.status} data-frozen={isFrozen || undefined}
              data-ai-updated={isAiUpdated || undefined} data-focused={focusedBlockId === block.id || undefined}
            >
              <SurfaceCard tone={block.status === 'skipped' ? 'low' : 'lowest'} pad="comfortable" className="classroom-block-card">
                <header className="classroom-block-head">
                  <div className="classroom-block-title-row">
                    <span className="classroom-block-index">{index + 1}</span><h3><MathLabel text={block.title} /></h3>
                  </div>
                  <div className="classroom-block-badges">
                    <Chip tone="neutral">{blockKindLabel(block)}</Chip>
                    <Chip tone={block.status === 'answered' ? 'sage' : isAiUpdated ? 'amber' : 'neutral'}>{isAiUpdated ? 'AI 刚刚更新' : STATUS_LABEL[block.status]}</Chip>
                  </div>
                </header>
                {block.kind === 'explanation' && (
                  <div className="classroom-block-body">
                    {block === intro && <MasteredBridgeStrip bridge={links?.masteredBridge} />}
                    <ReadingPatchMargin blockId={block.id} patches={links?.prereqMicroPatches}>
                      {example
                        ? <WorkedExampleView key={prose} example={example} contrast={room.exampleContrasts?.[block.id]} />
                        : <MathText text={prose} />}
                    </ReadingPatchMargin>
                    {index === 0 && !room.carePause && block.status !== 'skipped' && isUlid(block.conceptId) && (
                      <OpeningReminder key={`${room.id}:${room.sessionId}:${handout.rev}:${block.conceptId}`} conceptId={block.conceptId} />
                    )}
                  </div>
                )}
                {block.kind === 'question' && (
                  <HandoutQuestionBody
                    block={block} archived={archived} draft={draftAnswers[draftKey]?.value ?? ''}
                    selectedChoice={draftAnswers[draftKey]?.choiceIndex}
                    restored={restoredKeys.has(draftKey)}
                    busy={busyAction?.blockId === block.id && busyAction.kind === 'submit'}
                    disabled={blockActionsDisabled}
                    onDraftChange={(value, choiceIndex) => updateQuestionDraft(block, draftKey, value, choiceIndex)}
                    onClearDraft={() => clearQuestionDraft(draftKey)}
                    onSubmit={() => void handleSubmitQuestion(block)}
                  />
                )}
                {reviewMistake && (
                  <Button variant="tonal" size="sm" onClick={() =>
                    onFocusBlock(block, '请带我做一次 10 秒自查，只换一个条件问我，先别说答案。')}>
                    和同伴做 10 秒自查
                  </Button>
                )}
                {showPivotBar && block.kind === 'question' && (
                  <DignityPivotBar
                    context="classroom" compact itemId={block.id} title={block.title}
                    prompt={stripMkxToFallback(block.snapshot.prompt)}
                    draft={draftAnswers[draftKey]?.value}
                    disabled={blockActionsDisabled}
                    hideDefer={hidePivotDefer}
                    deferLabel={isUnpresentedQuestion ? '先跳过' : '看下一段'}
                    deferPendingLabel="正在跳过…"
                    deferSuccessNote={
                      isUnpresentedQuestion
                        ? '本题已跳过，无需作答。'
                        : nextBlock ? `已定位到下一段「${nextBlock.title}」。` : undefined
                    }
                    onDefer={() => {
                      if (isUnpresentedQuestion) return handleSkipUnpresented(block);
                      if (!nextBlock) return false;
                      onFocusBlock(nextBlock, undefined, { skipPresent: true });
                      const target = document.getElementById(`handout-block-${nextBlock.id}`);
                      target?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
                      target?.focus?.({ preventScroll: true });
                      return true;
                    }}
                    onPromptCompanion={({ prompt: pivotPrompt }) => onFocusBlock(block, pivotPrompt)}
                  />
                )}
                {block.kind === 'mkx' && (
                  <MkxBlock id={block.id} source={block.source} fallback={block.fallback} visualMode={visualMode} />
                )}
                {block.kind === 'artifact' && (
                  <div className="classroom-block-body classroom-artifact-block">
                    <ArtifactView
                      view={block.view} mount={{ mountId: block.mountId ?? block.id, stateRev: block.updatedByAiRev ?? 1 }} sessionId={room.sessionId}
                      bridgeState={block.bridgeState} readOnly onAction={() => {}}
                    />
                  </div>
                )}
                {block.teachBack && !room.carePause && block.status !== 'skipped' && (
                  <aside className="classroom-block-body">
                    <strong>口头复述 · 不计分</strong>
                    <MathText text={block.teachBack} />
                  </aside>
                )}
                <footer className="classroom-block-actions">
                  {!archived && (
                    <Button variant="text" size="sm" onClick={() => onFocusBlock(block)}>{ASK_LABEL[block.kind]}</Button>
                  )}
                  {distillHref ? (
                    <Button variant="tonal" size="sm" href={distillHref} icon={<Icon name="document" />}>
                      已收进 · 查看教材
                    </Button>
                  ) : canDistill && (
                    <Button
                      variant="text" size="sm"
                      loading={busyAction?.blockId === block.id && busyAction.kind === 'distill'}
                      disabled={blockActionsDisabled}
                      onClick={() => void handleDistill(block)}
                    >
                      收进教材
                    </Button>
                  )}
                  {!archived && block.status === 'unpresented' && (
                    <Button
                      variant="text" size="sm"
                      loading={busyAction?.blockId === block.id && busyAction.kind === 'skip'}
                      disabled={blockActionsDisabled}
                      onClick={() => void handleSkipUnpresented(block)}
                    >
                      跳过此块
                    </Button>
                  )}
                </footer>
              </SurfaceCard>
            </li>
          );
        })}
      </ol>

      {!archived && (
        <div className="classroom-archive-bar">
          <span className="classroom-inline-hint">达到理解目标即可随时收课，不强制塞入变式题或额外检查。</span>
          <Button variant="tonal" size="sm" loading={archiving} disabled={archiving} onClick={() => void onArchive()}>收课归档</Button>
        </div>
      )}
    </section>
  );
}
