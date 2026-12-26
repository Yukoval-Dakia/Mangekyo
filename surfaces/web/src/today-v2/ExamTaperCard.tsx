import { useEffect, useRef, useState, type SetStateAction } from 'react';
import {
  api, ApiError, AUTH_REQUIRED_EVENT, AUTH_RESTORED_EVENT, formatLearnerError, submissionId,
} from '../api';
import {
  bindDeletionWatermark, latestKey, observedDeletionWatermark, subscribeDeletionWatermark, synchronizeDeletion,
} from '../deletion-watermark';
import { cloudAudioPlayer } from '../shared/cloud-tts';
import { CaptureInputs } from '../ui/CaptureInputs';
import { readPocketPhoto, type PocketReadings } from './pocket-photo';
import { Button, SurfaceCard } from '../ui';
import { handleSpaNavigation } from './shared';
import { isUlid } from '../shared/safe-values';
import { formatDayLabel, type PocketCheatSheetData, type TodayExamTaper, type TodayPlanV2 } from './today-types';

export type ExamTaperCardData = Omit<TodayExamTaper, 'reviews'> & {
  readonly reviews: readonly { readonly title: string; readonly href: string }[];
  readonly steadyStateNote?: TodayPlanV2['steadyStateNote'];
};
export type PocketCardMarkPayload = {
  readonly code: string;
  readonly topic: string;
  readonly mark: 'checked' | 'flagged';
};
export type PocketReconcileReceipt = {
  readonly stabilizedCount: number;
  readonly flaggedCount: number;
  readonly notesCreated: readonly {
    readonly id: string;
    readonly rev: number;
    readonly code: string;
    readonly topic: string;
  }[];
  readonly summary?: string;
  readonly acknowledgment?: { id: string; rev: number };
};

type PendingPocketEntry = {
  readonly key: string;
  readonly requestId: string;
  readonly deletionWatermark: string;
  readonly accessToken: string;
};
type PocketSaveStatus = {
  readonly notes?: readonly { id: string; label: string }[];
  readonly phase: 'saved' | 'uncertain' | 'rejected' | 'expired';
  readonly message: string;
};

const PENDING_POCKET_STORAGE_KEY = 'mangekyo:pending-pocket-reconcile';
const ACCESS_TOKEN_KEY = 'mangekyo:access-changed';
const COMMAND_WATERMARK_PREFIX = 'mangekyo:command-watermark:';
const MAX_PENDING_POCKET_ENTRIES = 8;
let memoryPendingPocket: PendingPocketEntry[] = [];

const REMINDERS = [
  '出门前确认准考证、证件、文具与到场时间。',
  '开考先扫一遍题量，给检查留出几分钟。',
  '遇到卡题先做标记，完成手边能拿稳的题再回看。',
];
const STAGES = { steady: '考前轻松复习', quiet: '考前安静回看', exam_day: '考试日 · 放松一下' };

export function SteadyStateNoteLines({ note, quiet = false }: {
  note: TodayPlanV2['steadyStateNote'];
  quiet?: boolean;
}) {
  if (!note) return null;
  const [, , pending] = note.lines;
  const lines = (quiet ? [pending] : note.lines).filter(line => line.trim());
  return lines.length
    ? <ul className="tv2-steady-note" aria-label="稳盘参考">{lines.map(line => <li key={line}>{line}</li>)}</ul>
    : null;
}

export function verbalizeRecapForTts(raw: string): string {
  return raw
    .replace(/\$\$([\s\S]*?)\$\$|\$([^$]+?)\$/g, (_m, a, b) => ` ${a ?? b} `)
    .replace(/\\(?:d|t)?frac\{([^{}]+)\}\{([^{}]+)\}/g, '$2 分之 $1')
    .replace(/\\sqrt\{([^{}]+)\}/g, '根号 $1')
    .replace(/\^\{\s*2\s*\}|\^2(?![0-9])/g, '的平方')
    .replace(/\^\{\s*3\s*\}|\^3(?![0-9])/g, '的立方')
    .replace(/->|→/g, ' 推导出 ')
    .replace(/<=|≤/g, ' 小于等于 ')
    .replace(/>=|≥/g, ' 大于等于 ')
    .replace(/\\[a-zA-Z]+|[$\\^{}`*_#]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function browserTimeZone(): string {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone?.trim();
    if (zone) {
      new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(0);
      return zone;
    }
  } catch { /* fall back to UTC */ }
  return 'UTC';
}

export function normalizePocketMarks(marks: readonly PocketCardMarkPayload[]): PocketCardMarkPayload[] {
  const deduped = new Map<string, PocketCardMarkPayload>();
  for (const item of marks) {
    const code = item.code.trim().toUpperCase();
    const topic = item.topic.trim();
    if (!topic || (item.mark !== 'checked' && item.mark !== 'flagged')) continue;
    deduped.set(code || topic, { code, topic, mark: item.mark });
  }
  return [...deduped.values()].sort((a, b) =>
    a.code < b.code ? -1 : a.code > b.code ? 1
      : a.topic < b.topic ? -1 : a.topic > b.topic ? 1
        : a.mark < b.mark ? -1 : a.mark > b.mark ? 1 : 0,
  );
}

function readAccessToken(): string {
  try { return localStorage.getItem(ACCESS_TOKEN_KEY) ?? ''; }
  catch { return ''; }
}

function isPendingEntryValid(entry: PendingPocketEntry): boolean {
  if (!entry.key || !entry.requestId) return false;
  if (entry.deletionWatermark !== observedDeletionWatermark()) return false;
  if (entry.accessToken !== readAccessToken()) return false;
  try {
    return localStorage.getItem(COMMAND_WATERMARK_PREFIX + entry.requestId) === entry.deletionWatermark;
  } catch {
    return false;
  }
}

function writePendingPocketStore(entries: PendingPocketEntry[]): void {
  const bounded = entries.slice(-MAX_PENDING_POCKET_ENTRIES);
  memoryPendingPocket = bounded;
  try {
    if (!bounded.length) sessionStorage.removeItem(PENDING_POCKET_STORAGE_KEY);
    else sessionStorage.setItem(PENDING_POCKET_STORAGE_KEY, JSON.stringify(bounded));
  } catch { /* storage disabled */ }
}

function readPendingPocketStore(): PendingPocketEntry[] {
  ensurePendingPocketGuards();
  let raw: PendingPocketEntry[] = memoryPendingPocket;
  try {
    const stored = sessionStorage.getItem(PENDING_POCKET_STORAGE_KEY);
    if (stored === null) {
      raw = [];
    } else {
      const parsed = JSON.parse(stored);
      raw = Array.isArray(parsed)
        ? parsed.filter((item): item is PendingPocketEntry =>
            Boolean(item) && typeof item === 'object' &&
            typeof item.key === 'string' && typeof item.requestId === 'string' &&
            typeof item.deletionWatermark === 'string' && typeof item.accessToken === 'string')
        : [];
    }
  } catch {
    raw = memoryPendingPocket;
  }
  const valid = raw.filter(isPendingEntryValid);
  if (valid.length !== raw.length) writePendingPocketStore(valid);
  else memoryPendingPocket = valid;
  return valid;
}

function clearPendingPocketStore(): void {
  writePendingPocketStore([]);
}

let pendingPocketGuardsInstalled = false;

function ensurePendingPocketGuards(): void {
  if (typeof window === 'undefined' || pendingPocketGuardsInstalled) return;
  pendingPocketGuardsInstalled = true;
  const clear = () => clearPendingPocketStore();
  subscribeDeletionWatermark(clear, true);
  window.addEventListener(AUTH_REQUIRED_EVENT, clear);
  window.addEventListener(AUTH_RESTORED_EVENT, clear);
  window.addEventListener('storage', (event: StorageEvent) => {
    if (event.key === null || (event.key === latestKey && event.newValue === null)) clear();
  });
}

ensurePendingPocketGuards();

function pocketCardFingerprint(sheet: PocketCheatSheetData, resolvedZone: string): string {
  const items = sheet.panels.flatMap(panel =>
    panel.items.map(item => [item.code, item.title, item.detail] as const),
  );
  return JSON.stringify([sheet.version, sheet.generatedDate, resolvedZone, items]);
}

function pendingSubmissionKey(cardFingerprint: string, canonicalMarks: readonly PocketCardMarkPayload[]): string {
  return JSON.stringify([cardFingerprint, canonicalMarks]);
}

function findPendingPocketRequestId(
  cardFingerprint: string,
  canonicalMarks: readonly PocketCardMarkPayload[],
): string | undefined {
  if (!canonicalMarks.length) return undefined;
  const key = pendingSubmissionKey(cardFingerprint, canonicalMarks);
  return readPendingPocketStore().find(entry => entry.key === key)?.requestId;
}

function rememberPendingPocketRequestId(
  cardFingerprint: string,
  canonicalMarks: readonly PocketCardMarkPayload[],
  reqId: string,
  deletionWatermark: string,
): void {
  const key = pendingSubmissionKey(cardFingerprint, canonicalMarks);
  const rest = readPendingPocketStore().filter(entry => entry.key !== key && entry.requestId !== reqId);
  writePendingPocketStore([
    ...rest,
    { key, requestId: reqId, deletionWatermark, accessToken: readAccessToken() },
  ]);
}

function forgetPendingPocketRequestId(
  cardFingerprint: string,
  canonicalMarks: readonly PocketCardMarkPayload[],
  reqId?: string,
): void {
  const key = pendingSubmissionKey(cardFingerprint, canonicalMarks);
  const next = readPendingPocketStore().filter(entry => entry.key !== key && (!reqId || entry.requestId !== reqId));
  writePendingPocketStore(next);
}

export async function reconcilePocketCard(
  { version, generatedDate, timeZone }: PocketCheatSheetData,
  marks: readonly PocketCardMarkPayload[],
  reqId = submissionId(),
): Promise<PocketReconcileReceipt> {
  const deletionWatermark = bindDeletionWatermark(reqId) || observedDeletionWatermark();
  const resolvedZone = timeZone?.trim() || browserTimeZone();
  const canonicalMarks = normalizePocketMarks(marks);
  return api<PocketReconcileReceipt>('/today/pocket-cheatsheet/reconcile', {
    method: 'POST',
    body: {
      requestId: reqId,
      deletionWatermark,
      marks: canonicalMarks,
      version,
      generatedDate,
      timeZone: resolvedZone,
    },
  });
}

export function ExamTaperCard({ data, onNavigate }: {
  readonly data: ExamTaperCardData;
  readonly onNavigate?: ((href: string) => void) | undefined;
}) {
  const [speaking, setSpeaking] = useState(false);
  const [audioStatus, setAudioStatus] = useState('');
  const stopTimer = useRef<number | undefined>(undefined);
  const notes = data.pocketNotes ?? [];
  const stable = data.stableTopics.filter(topic => topic.trim() && !data.pocketTopics.includes(topic.trim()));
  const recap = [
    ...stable.map(topic => `用自己的话回想一个你已经掌握的要点：${topic}。`),
    ...data.pocketTopics,
  ];

  useEffect(() => () => { window.clearTimeout(stopTimer.current); cloudAudioPlayer.stop(); }, []);

  function stop() {
    window.clearTimeout(stopTimer.current);
    cloudAudioPlayer.stop();
    setSpeaking(false);
  }

  function speak() {
    if (speaking) return stop();
    setAudioStatus('');
    setSpeaking(true);
    void cloudAudioPlayer.play(verbalizeRecapForTts(recap.join(' ')), {
      speed: 0.8,
      onEnded: completed => {
        window.clearTimeout(stopTimer.current);
        setSpeaking(false);
        if (!completed) setAudioStatus('可以默读上面的文字，按自己的节奏串讲。');
      },
    }).then(result => { if (!result.ok) { setSpeaking(false); setAudioStatus(result.message); } });
    stopTimer.current = window.setTimeout(stop, 5 * 60_000);
  }

  return (
    <>
      <SurfaceCard as="section" tone="low" className="tv2-focus">
        <h2>{STAGES[data.stage]}</h2>
        <p className="tv2-focus-why">{formatDayLabel(data.date)}{data.title && ` · ${data.title}`}</p>
        {data.longBreakReentry && (
          <p className="tv2-focus-why">欢迎回来，从上次停下的地方慢慢接上就好，不用赶进度。</p>
        )}
        <SteadyStateNoteLines note={data.steadyStateNote} quiet={data.stage === 'quiet'} />
        {data.stage === 'exam_day' && <ol>{REMINDERS.map(text => <li key={text}>{text}</li>)}</ol>}
        {data.stage === 'steady' && (
          data.reviews.length
            ? (
              <ul>
                {data.reviews.map(r => (
                  <li key={r.href}>
                    <a
                      className="tv2-inline-link"
                      href={r.href}
                      onClick={e => handleSpaNavigation(e, r.href, onNavigate)}
                    >
                      {r.title}
                    </a>
                  </li>
                ))}
              </ul>
            )
            : !data.steadyStateNote && (
              <p className="tv2-focus-why">
                {notes.length ? '轻轻看一眼下面的防雷卡就好。' : '今天没有特别需要回看的地方，安心休息吧。'}
              </p>
            )
        )}
        {data.stage === 'quiet' && (
          <>
            {stable.length ? (
              <>
                <h3>已经掌握的内容</h3>
                <ul>{stable.map(t => <li key={t}>{t}</li>)}</ul>
              </>
            ) : (
              <p className="tv2-focus-why">
                {notes.length ? '可以只回看下面这张卡。' : '今天可以安心休息了。'}
              </p>
            )}
            {recap.length > 0 && (
              <details>
                <summary>5 分钟口语串讲</summary>
                <p className="tv2-focus-why">听完后用自己的话复述要点，整段留约 5 分钟。</p>
                <ol>{recap.map(text => <li key={text}>{text}</li>)}</ol>
                <Button variant="tonal" onClick={speak}>{speaking ? '停止朗读' : '云端语音朗读'}</Button>
                {audioStatus && <p role="status">{audioStatus}</p>}
              </details>
            )}
          </>
        )}
      </SurfaceCard>
      {(data.stage === 'steady' || (data.stage === 'quiet' && notes.length > 0)) && (
        <SurfaceCard as="section" tone="lowest" className="tv2-focus">
          <h2>考前口袋防雷卡</h2>
          {notes.length > 0 && <strong>屏幕摘要 · {notes.length} 项</strong>}
          {notes.length > 0
            ? (
              <ol>
                {notes.map(item => (
                  <li key={item.id}>
                    {item.tag === '错因结晶' && item.title && <strong>{item.title} </strong>}
                    {item.detail}
                  </li>
                ))}
              </ol>
            )
            : <p className="tv2-focus-why">近期暂无需要特别防雷的错因，安心休息即可。</p>}
          <PocketCardActions key={JSON.stringify(data)} disabled={!notes.length} />
        </SurfaceCard>
      )}
    </>
  );
}

function PocketCardActions({ disabled }: { disabled: boolean }) {
  const [state, setState] = useState<'closed' | 'loading' | 'ready' | 'error'>('closed');
  const [card, setCard] = useState<{ sheet: PocketCheatSheetData; version: string; stale: boolean }>();
  const [recovery, setRecovery] = useState<'retained' | 'cleared'>();
  const timeZone = encodeURIComponent(browserTimeZone());
  const open = state !== 'closed';
  const loading = state === 'loading' || (state === 'ready' && card?.stale);

  useEffect(() => {
    if (!loading) return;
    const request = new AbortController();
    const { signal } = request;
    async function load() {
      if (card?.stale) await synchronizeDeletion(signal);
      const sheet = await api<PocketCheatSheetData>(
        `/today/pocket-cheatsheet?timeZone=${timeZone}`,
        { cache: 'no-store', signal },
      );
      if (!Array.isArray(sheet?.panels) || !sheet.panels.every(panel => Array.isArray(panel?.items))) {
        throw new Error('纸卡数据不完整。');
      }
      return sheet;
    }
    void load().then(sheet => {
      if (signal.aborted) return;
      const version = JSON.stringify(sheet);
      // 编辑器按整卡版本重建，换卡原因须在重建后仍能读到。
      if (card?.stale) setRecovery(card.version === version ? 'retained' : 'cleared');
      else if (card?.version !== version) setRecovery(previous => previous && 'cleared');
      setCard({ sheet, version, stale: false });
      setState('ready');
    }, () => {
      if (!signal.aborted) setState('error');
    });
    return () => request.abort();
  }, [loading, timeZone, card]);

  useEffect(() => {
    const onWatermarkOrAccess = () => {
      clearPendingPocketStore();
      setCard(current => current && !current.stale ? { ...current, stale: true } : current);
    };
    const onSessionReset = () => {
      clearPendingPocketStore();
      setCard(undefined);
      setRecovery(undefined);
      setState('closed');
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || (event.key === latestKey && event.newValue === null)) onSessionReset();
    };
    const unsubscribe = subscribeDeletionWatermark(onWatermarkOrAccess, true);
    window.addEventListener(AUTH_REQUIRED_EVENT, onSessionReset);
    window.addEventListener(AUTH_RESTORED_EVENT, onSessionReset);
    window.addEventListener('storage', onStorage);
    return () => {
      unsubscribe();
      window.removeEventListener(AUTH_REQUIRED_EVENT, onSessionReset);
      window.removeEventListener(AUTH_RESTORED_EVENT, onSessionReset);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  function openUnifiedPrintSheet() {
    const win = window.open(`/api/today/pocket-cheatsheet?format=html&timeZone=${timeZone}`, '_blank');
    win?.addEventListener('load', () => { try { win.print(); } catch { /* ignore */ } }, { once: true });
  }

  return (
    <>
      <div className="tv2-focus-actions">
        <Button variant="tonal" disabled={disabled} onClick={openUnifiedPrintSheet}>打印 A4 三折口袋卡</Button>
        <Button
          variant="outlined"
          disabled={disabled}
          aria-expanded={open}
          onClick={() => setState(open ? 'closed' : 'loading')}
        >
          {open ? '收起勾选' : '勾选或拍回完整纸卡'}
        </Button>
      </div>
      {loading && <p role="status">正在读取完整纸卡…</p>}
      {state === 'error' && (
        <p role="alert" data-save-state={card?.stale ? 'expired' : 'rejected'}>
          {card?.stale
            ? '纸卡或授权已过期，暂时无法核对最新内容。旧提交不会自动补发，请收起后再试。'
            : '口袋卡暂时打不开，请收起后再试。'}
        </p>
      )}
      {state === 'ready' && !loading && recovery && (
        <p role="alert" data-save-state="expired">
          {recovery === 'cleared'
            ? '纸卡或授权已更新，原待确认提交已过期，旧勾选已清空。'
            : '已重新核对，纸卡未变，勾选已保留；旧提交不再沿用。'}
          请先核对已有笔记，避免重复保存。
        </p>
      )}
      {/* 同一页重新取卡时，只在整张纸卡完全一致时恢复草稿。 */}
      {card && (
        <PocketEditor
          key={card.version}
          sheet={card.sheet}
          visible={state === 'ready' && !card.stale}
          onReview={() => setRecovery(undefined)}
          onStale={() => {
            clearPendingPocketStore();
            setCard(current => current?.version === card.version ? { ...current, stale: true } : current);
          }}
        />
      )}
    </>
  );
}

function PocketEditor({ sheet, visible, onReview, onStale }: {
  sheet: PocketCheatSheetData;
  visible: boolean;
  onReview: () => void;
  onStale: () => void;
}) {
  const [marks, setMarks] = useState<readonly PocketCardMarkPayload[]>([]);
  const [saving, setSaving] = useState(false);
  const [saveStatus, setSaveStatus] = useState<PocketSaveStatus | null>(null);
  const [photo, setPhoto] = useState<PocketReadings | string>();
  const [scanning, setScanning] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (!visible) {
      setScanning(false);
      setPhoto(undefined);
    }
    return () => pending.current?.abort();
  }, [visible]);

  if (!visible) return null;
  const rows = sheet.panels.flatMap(panel => panel.items);
  if (!rows.length) return <p role="status">完整纸卡暂无可勾选的条目。</p>;
  const resolvedZone = sheet.timeZone?.trim() || browserTimeZone();
  const cardFingerprint = pocketCardFingerprint(sheet, resolvedZone);
  const canonicalMarks = normalizePocketMarks(marks);
  const matchingPendingId = findPendingPocketRequestId(cardFingerprint, canonicalMarks);
  const checked = marks.filter(item => item.mark === 'checked').length;

  const suggestions = rows.flatMap(({ code, title }): PocketCardMarkPayload[] => {
    const mark = photo instanceof Map && photo.get(code);
    if ((mark !== 'checked' && mark !== 'flagged') || marks.some(item => item.code === code)) return [];
    return [{ code, topic: title, mark }];
  });

  function discardPhoto() {
    pending.current?.abort();
    pending.current = null;
    setPhoto(undefined);
    setScanning(false);
  }

  async function scan(file: File) {
    if (saving || scanning) return;
    discardPhoto();
    const request = new AbortController();
    pending.current = request;
    setSaveStatus(null);
    setScanning(true);
    const result = await readPocketPhoto(file, sheet, request.signal).catch(() => 'unknown' as const);
    if (request.signal.aborted) return;
    setScanning(false);
    setPhoto(result === 'unknown'
      ? '没读清纸卡。请缩小图片或重拍整卡（建议 1200 万像素，最多 25 MB），也可手动勾选。'
      : result === 'mismatch'
        ? '日期、版次或编号不符。请核对纸卡，或手动勾选。'
        : result);
  }

  function edit(next: SetStateAction<readonly PocketCardMarkPayload[]>) {
    onReview();
    setSaveStatus(null);
    setMarks(next);
  }

  function toggle({ code, title }: typeof rows[number], mark: PocketCardMarkPayload['mark']) {
    edit(previous => {
      const rest = previous.filter(item => item.code !== code);
      const same = previous.some(item => item.code === code && item.mark === mark);
      return same ? rest : [...rest, { code, topic: title, mark }];
    });
  }

  async function save() {
    if (!canonicalMarks.length || saving || scanning) return;
    onReview();
    setSaving(true);
    setSaveStatus(null);
    let reqId: string | undefined;
    try {
      const existingReqId = findPendingPocketRequestId(cardFingerprint, canonicalMarks);
      if (existingReqId) {
        reqId = existingReqId;
      } else {
        reqId = submissionId();
        const wm = bindDeletionWatermark(reqId) || observedDeletionWatermark();
        rememberPendingPocketRequestId(cardFingerprint, canonicalMarks, reqId, wm);
      }
      const receipt = await reconcilePocketCard(sheet, canonicalMarks, reqId);
      const flagged = canonicalMarks.filter(m => m.mark === 'flagged');
      const notes = Array.isArray(receipt.notesCreated) && receipt.notesCreated.length === flagged.length &&
        receipt.flaggedCount === flagged.length && new Set(receipt.notesCreated.map(n => n?.id)).size === flagged.length
        ? flagged.flatMap(({ code, topic }) => {
          const matches = receipt.notesCreated.filter(n => n?.code === code && n.topic === topic);
          const note = matches[0];
          return matches.length === 1 && isUlid(note?.id) && Number.isSafeInteger(note.rev) && note.rev > 0
            ? [{ id: note.id, label: `${code} · ${topic} · 待复盘笔记` }] : [];
        }) : [];
      const ack = receipt.acknowledgment;
      if (receipt.stabilizedCount > 0 && ack && isUlid(ack.id) && Number.isSafeInteger(ack.rev) && ack.rev > 0 &&
        !notes.some(n => n.id === ack.id)) notes.push({ id: ack.id, label: '已看完汇总' });
      forgetPendingPocketRequestId(cardFingerprint, canonicalMarks, reqId);
      if (!mounted.current) return;
      discardPhoto();
      setMarks([]);
      setSaveStatus({
        phase: 'saved',
        notes,
        message: receipt.summary || `已保存，稳了 ${receipt.stabilizedCount} 项，待复盘 ${receipt.flaggedCount} 项。`,
      });
    } catch (error) {
      if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
        clearPendingPocketStore();
        if (mounted.current) {
          setSaveStatus({
            phase: 'expired',
            message: '访问权限已变更，本次未继续提交。勾选已保留，请重新确认权限后再打开纸卡。',
          });
        }
        return;
      }
      if (
        error instanceof ApiError && (
          (error.status === 409 &&
            (error.code === 'deletion_watermark_stale' || error.code === 'pocket_sheet_stale')) ||
          error.status === 410
        )
      ) {
        // 旧请求不能换绑删除水位。同步并重取整卡，待本人核对后再发起新提交。
        clearPendingPocketStore();
        if (mounted.current) onStale();
        return;
      }
      if (!reqId) {
        if (mounted.current) {
          setSaveStatus({
            phase: 'rejected',
            message: `${formatLearnerError(error, '暂时无法准备提交。')}勾选已保留，请核对后重试。`,
          });
        }
        return;
      }
      const uncertain = !(error instanceof ApiError) ||
        error.status === 0 || error.status === 408 || error.status >= 500;
      if (uncertain) {
        if (mounted.current) {
          setSaveStatus({
            phase: 'uncertain',
            message: '暂时无法确认保存结果（服务端可能已写入）。勾选已保留，核对后重试不会重复记笔记。',
          });
        }
        return;
      }
      if (error.status !== 429) forgetPendingPocketRequestId(cardFingerprint, canonicalMarks, reqId);
      if (mounted.current) {
        setSaveStatus({
          phase: 'rejected',
          message: `${formatLearnerError(error)}勾选已保留，请核对后重试。`,
        });
      }
    } finally {
      if (mounted.current) setSaving(false);
    }
  }

  return (
    <div className="tv2-cheatsheet-preview">
      <h3>完整纸卡 · {rows.length} 项</h3>
      <p className="tv2-muted">按纸面编号核对，再点同一标记可取消。保存后会写入个人笔记，不改变掌握情况。</p>
      <div className="tv2-photo-actions">
        <CaptureInputs disabled={saving || scanning} onFiles={files => void scan(files[0]!)} />
        {!!suggestions.length && (
          <Button
            variant="outlined"
            size="sm"
            disabled={saving}
            onClick={() => edit([...marks, ...suggestions])}
          >
            采用未选项的清晰标记（{suggestions.length}）
          </Button>
        )}
        {(photo || scanning) && (
          <Button variant="text" size="sm" disabled={saving} onClick={discardPhoto}>
            {scanning ? '取消识别' : '关闭拍回提示'}
          </Button>
        )}
      </div>
      <p className="tv2-muted">
        {sheet.generatedDate} · 版次 {sheet.version?.slice(0, 10)} · 照片仅在本机识别，不上传、不保存。
      </p>
      {scanning && <p role="status">正在核对纸卡编号和标记…</p>}
      {typeof photo === 'string' && <p role="alert">{photo}</p>}
      {photo instanceof Map && (
        <p role="status">
          已对上 {photo.size} / {rows.length} 项。可逐项点选或采用清晰标记，核对后只保存选中项。
        </p>
      )}
      <ul className="tv2-pocket-rows">
        {rows.map(row => {
          const reading = photo instanceof Map ? photo.get(row.code) : undefined;
          const current = marks.find(item => item.code === row.code)?.mark;
          return (
            <li key={row.code}>
              <div>
                <strong>{row.code} · {row.title}</strong>
                <p className="tv2-muted">{row.detail}</p>
                {photo instanceof Map && (
                  <strong>
                    {reading === 'checked' || reading === 'flagged'
                      ? `拍回建议 · ${reading === 'checked' ? '稳了' : '待复盘'}（${
                          !current ? '待确认' : current === reading ? '已选' : '以手选为准'
                        }）`
                      : reading === 'blank'
                        ? '纸面未标记'
                        : reading === 'conflict'
                          ? '标记冲突，请手选'
                          : '漏拍或模糊，请手选'}
                  </strong>
                )}
              </div>
              <div className="tv2-focus-chips" role="group" aria-label={`${row.code} ${row.title}`}>
                {(['checked', 'flagged'] as const).map(kind => (
                  <Button
                    key={kind}
                    size="sm"
                    variant={current === kind ? 'filled' : 'outlined'}
                    aria-pressed={current === kind}
                    disabled={saving}
                    onClick={() => toggle(row, kind)}
                  >
                    {kind === 'checked' ? '✓ 稳了' : '? 待复盘'}
                  </Button>
                ))}
              </div>
            </li>
          );
        })}
      </ul>
      <div className="tv2-focus-actions">
        <Button size="sm" loading={saving} disabled={!marks.length || scanning} onClick={() => void save()}>
          {matchingPendingId ? `重试确认保存（已选 ${marks.length} 项）` : `保存勾选（已选 ${marks.length} 项）`}
        </Button>
        <Button variant="text" size="sm" disabled={saving || !marks.length} onClick={() => edit([])}>
          清空本次选择
        </Button>
      </div>
      {saveStatus ? (
        <p
          role={saveStatus.phase === 'saved' ? 'status' : 'alert'}
          data-save-state={saveStatus.phase}
          className="tv2-muted"
        >
          {saveStatus.message}
          {saveStatus.notes?.map(note => (
            <a key={note.id} className="tonal-button" href={'/notes?id=' + encodeURIComponent(note.id)}
              target="_blank" rel="noopener" style={{ whiteSpace: 'normal', overflowWrap: 'anywhere' }}>
              {note.label}（新标签页）
            </a>
          ))}
        </p>
      ) : matchingPendingId ? (
        <p role="status" data-save-state="uncertain" className="tv2-muted">
          当前勾选与上次未确认提交一致，重试将沿用原请求核对，不会重复记笔记。
        </p>
      ) : (
        <p role="status" className="tv2-muted">稳了 {checked} 项 · 待复盘 {marks.length - checked} 项</p>
      )}
    </div>
  );
}
