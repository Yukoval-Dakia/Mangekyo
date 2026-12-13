import { useEffect, useRef, useState } from 'react';
import { api, formatLearnerError, submissionId } from '../api';
import { bindDeletionWatermark, observedDeletionWatermark } from '../deletion-watermark';
import { cloudAudioPlayer } from '../shared/cloud-tts';
import { Button, SurfaceCard } from '../ui';
import { handleSpaNavigation } from './shared';
import { formatDayLabel, type TodayExamTaper } from './today-types';

export type ExamTaperCardData = Omit<TodayExamTaper, 'reviews'> & {
  readonly reviews: readonly { readonly title: string; readonly href: string }[];
  readonly steadyStateNote?: { readonly lines: readonly [string, string, string] } | undefined;
};
export type PocketCardMarkPayload = { readonly code: string; readonly topic: string; readonly mark: 'checked' | 'flagged' };
export type PocketReconcileReceipt = {
  readonly stabilizedCount: number; readonly flaggedCount: number;
  readonly notesCreated: readonly { readonly id: string; readonly rev: number; readonly code: string; readonly topic: string }[];
  readonly summary?: string;
};
type PocketCardRow = { readonly code: string; readonly topic: string; readonly detail: string };
type SheetApiData = {
  readonly panels?: readonly {
    readonly items: readonly { readonly id: string; readonly code?: string; readonly title: string; readonly detail: string }[];
  }[];
};

const REMINDERS = [
  '出门前确认准考证、证件、文具与到场时间。',
  '开考先扫一遍题量，给检查留出几分钟。',
  '遇到卡题先做标记，完成手边能拿稳的题再回看。',
];
const STAGES = { steady: '考前轻松复习', quiet: '考前安静回看', exam_day: '考试日 · 放松一下' };

export function SteadyStateNoteLines({ note }: { readonly note: { readonly lines: readonly [string, string, string] } | null | undefined }) {
  return !note ? null : <ul className="tv2-steady-note" aria-label="稳盘参考">{note.lines.map(line => <li key={line}>{line}</li>)}</ul>;
}

export function verbalizeRecapForTts(raw: string): string {
  return raw
    .replace(/\$\$([\s\S]*?)\$\$|\$([^$]+?)\$/g, (_m, a, b) => ` ${a ?? b} `)
    .replace(/\\(?:d|t)?frac\{([^{}]+)\}\{([^{}]+)\}/g, '$2 分之 $1')
    .replace(/\\sqrt\{([^{}]+)\}/g, '根号 $1')
    .replace(/\^\{\s*2\s*\}|\^2(?![0-9])/g, '的平方')
    .replace(/\^\{\s*3\s*\}|\^3(?![0-9])/g, '的立方')
    .replace(/->|→/g, ' 推导出 ').replace(/<=|≤/g, ' 小于等于 ').replace(/>=|≥/g, ' 大于等于 ')
    .replace(/\\[a-zA-Z]+|[$\\^{}`*_#]/g, ' ').replace(/\s+/g, ' ').trim();
}

const pocketReminder = (topic: string) => `想一想「${topic}」里容易忽略的地方，回忆一个熟悉的检查方法就好。`;

export function buildFallbackPocketItems(data: ExamTaperCardData): readonly PocketCardRow[] {
  const topics = [...new Set([...data.pocketTopics, ...data.stableTopics].map(t => t.trim()).filter(Boolean))];
  return topics.slice(0, 6).map((topic, i) => ({
    code: `PK-${String(i + 1).padStart(2, '0')}`,
    topic,
    detail: data.pocketTopics.includes(topic)
      ? pocketReminder(topic)
      : `用自己的话回想一个你已经掌握的要点：${topic}。`,
  }));
}

export async function reconcilePocketCard(marks: readonly PocketCardMarkPayload[], reqId = submissionId()): Promise<PocketReconcileReceipt> {
  const deletionWatermark = bindDeletionWatermark(reqId) || observedDeletionWatermark();
  return api<PocketReconcileReceipt>('/today/pocket-cheatsheet/reconcile', {
    method: 'POST',
    body: { requestId: reqId, deletionWatermark, marks },
  });
}

export function ExamTaperCard({ data, onNavigate }: { readonly data: ExamTaperCardData; readonly onNavigate?: ((href: string) => void) | undefined }) {
  const [speaking, setSpeaking] = useState(false);
  const [audioStatus, setAudioStatus] = useState('');
  const [reconcileOpen, setReconcileOpen] = useState(false);
  const [pocketRows, setPocketRows] = useState<readonly PocketCardRow[]>(() => buildFallbackPocketItems(data));
  const [marks, setMarks] = useState<Record<string, 'checked' | 'flagged'>>({});
  const [reconciling, setReconciling] = useState(false);
  const [reconcileStatus, setReconcileStatus] = useState('');
  const stopTimer = useRef<number | undefined>(undefined);
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const notes = data.pocketTopics.slice(0, 3).map(pocketReminder);
  const recap = [...data.stableTopics.map(topic => `用自己的话回想一个你已经掌握的要点：${topic}。`), ...notes];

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

  function openUnifiedPrintSheet() {
    const win = window.open(`/api/today/pocket-cheatsheet?format=html&timeZone=${encodeURIComponent(timeZone)}`, '_blank');
    win?.addEventListener('load', () => { try { win.print(); } catch { /* ignore */ } }, { once: true });
  }

  async function toggleReconcile() {
    const next = !reconcileOpen;
    setReconcileOpen(next);
    if (!next) return;
    try {
      const sheet = await api<SheetApiData>(`/today/pocket-cheatsheet?timeZone=${encodeURIComponent(timeZone)}`, { cache: 'no-store' });
      const loaded = (sheet.panels ?? []).flatMap(p => p.items)
        .map((item, idx) => ({ code: item.code ?? `PK-${String(idx + 1).padStart(2, '0')}`, topic: item.title, detail: item.detail }));
      if (loaded.length) setPocketRows(loaded);
    } catch { /* fallback to local taper rows */ }
  }

  async function submitReconcile() {
    const selected = pocketRows.flatMap(row => (marks[row.code] ? [{ code: row.code, topic: row.topic, mark: marks[row.code]! }] : []));
    if (!selected.length || reconciling) return;
    setReconciling(true);
    setReconcileStatus('');
    try {
      const receipt = await reconcilePocketCard(selected);
      setMarks({});
      setReconcileStatus(receipt.summary || `已保存，稳固 ${receipt.stabilizedCount} 项，待复盘 ${receipt.flaggedCount} 项已存入整理夹。`);
    } catch (error) {
      setReconcileStatus(formatLearnerError(error, '防雷卡的勾选结果还没保存，请稍后再试。'));
    } finally { setReconciling(false); }
  }

  const markedCount = Object.keys(marks).length;
  return (
    <>
      <SurfaceCard as="section" tone="low" className="tv2-focus">
        <h2>{STAGES[data.stage]}</h2>
        <p className="tv2-focus-why">{formatDayLabel(data.date)}{data.title && ` · ${data.title}`}</p>
        {data.longBreakReentry && <p className="tv2-focus-why">欢迎回来，从上次停下的地方慢慢接上就好，不用赶进度。</p>}
        <SteadyStateNoteLines note={data.steadyStateNote} />
        {data.stage === 'exam_day' && <ol>{REMINDERS.map(text => <li key={text}>{text}</li>)}</ol>}
        {data.stage === 'steady' && (
          data.reviews.length
            ? <ul>{data.reviews.map(r => <li key={r.href}><a className="tv2-inline-link" href={r.href} onClick={e => handleSpaNavigation(e, r.href, onNavigate)}>{r.title}</a></li>)}</ul>
            : !data.steadyStateNote && (
              <p className="tv2-focus-why">{notes.length ? '轻轻看一眼下面的防雷卡就好。' : '今天没有特别需要回看的地方，安心休息吧。'}</p>
            )
        )}
        {data.stage === 'quiet' && (
          <>
            <h3>已经掌握的内容</h3>
            {data.stableTopics.length
              ? <ul>{data.stableTopics.map(t => <li key={t}>{t}</li>)}</ul>
              : <p className="tv2-focus-why">{notes.length ? '可以只回看下面这张卡。' : '今天可以安心休息了。'}</p>}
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
      {data.stage !== 'exam_day' && (
        <SurfaceCard as="section" tone="lowest" className="tv2-focus">
          <h2>考前口袋防雷卡</h2>
          {notes.length > 0
            ? <ol>{notes.map(text => <li key={text}>{text}</li>)}</ol>
            : <p className="tv2-focus-why">近期暂无需要特别防雷的错因，安心休息即可。</p>}
          <div className="tv2-focus-actions">
            <Button variant="tonal" disabled={!notes.length} onClick={openUnifiedPrintSheet}>打印 A4 三折口袋卡</Button>
            <Button variant="outlined" disabled={!notes.length} onClick={() => void toggleReconcile()}>
              {reconcileOpen && notes.length ? '收起勾选' : '勾选或拍回已看完的防雷卡'}
            </Button>
          </div>
          {notes.length > 0 && reconcileOpen && (
            <div className="tv2-cheatsheet-preview" aria-label="勾选防雷卡">
              <p className="tv2-muted">对照纸面编号勾选 [✓] 稳了 或 [?] 待复盘，待复盘项将自动写入整理夹。</p>
              <ul>
                {pocketRows.map(row => (
                  <li key={row.code}>
                    <span><strong>{row.code}</strong> · {row.topic}</span>
                    <span className="tv2-focus-chips">
                      {(['checked', 'flagged'] as const).map(kind => (
                        <Button
                          key={kind} size="sm" variant={marks[row.code] === kind ? 'filled' : 'outlined'} aria-pressed={marks[row.code] === kind}
                          onClick={() => setMarks(prev => ({ ...prev, [row.code]: kind }))}
                        >{kind === 'checked' ? '[✓] 稳了' : '[?] 待复盘'}</Button>
                      ))}
                    </span>
                  </li>
                ))}
              </ul>
              <div className="tv2-focus-actions">
                <Button variant="filled" size="sm" loading={reconciling} disabled={!markedCount || reconciling} onClick={() => void submitReconcile()}>
                  保存勾选（已选 {markedCount} 项）
                </Button>
              </div>
            </div>
          )}
          {reconcileStatus && <p role="status" className="tv2-muted">{reconcileStatus}</p>}
        </SurfaceCard>
      )}
    </>
  );
}
