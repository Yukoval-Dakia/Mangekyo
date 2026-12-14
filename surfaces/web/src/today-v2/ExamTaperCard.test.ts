import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Dictation } from '../classroom-voice';
import { latestKey } from '../deletion-watermark';
import * as offlineOutbox from '../offline/offline-outbox';
import {
  encodeWav, formatSpeechTimer, SPEECH_CHUNK_SECONDS, SPEECH_MAX_SECONDS, SPEECH_TARGET_RATE,
  SpeechDictationButton, stitchTranscriptChunks, transcribeWavChunk,
} from '../shared/SpeechControls';
import {
  ExamTaperCard, reconcilePocketCard, verbalizeRecapForTts, type ExamTaperCardData,
} from './ExamTaperCard';
import { fetchTodayPlanWithRecovery, sanitizeLastOpenedAt } from './today-plan';
import { persistCommuteBookmark } from './TodayCommuteAudio';

const quietData: ExamTaperCardData = {
  stage: 'quiet',
  date: '2026-12-10',
  title: '物理期末',
  stableTopics: ['牛顿第二定律'],
  pocketTopics: ['电磁感应', '动量守恒'],
  pocketNotes: [{ id: 'cause', tag: '错因结晶', title: '楞次定律', detail: '先看磁通量的变化方向。' }],
  reviews: [],
};

describe('MAN-59: ExamTaperCard, commute bookmark persistence & unified 60s cloud ASR', () => {
  const storage = new Map<string, string>();

  beforeEach(() => {
    storage.clear();
    storage.set(latestKey, '3');
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => void storage.set(k, v),
      removeItem: (k: string) => void storage.delete(k),
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('renders unified ExamTaperCard without duplicate print portal and posts pocket reconciliation marks', async () => {
    const html = renderToStaticMarkup(createElement(ExamTaperCard, { data: quietData }));
    expect(html).toContain('打印 A4 三折口袋卡');
    expect(html).toContain('勾选或拍回已看完的防雷卡');
    expect(html).not.toContain('exam-taper-print');

    expect(verbalizeRecapForTts('由 $\\frac{v^2}{R}$ 推导出 $a \\leq g$')).not.toMatch(/[$\\^{}]/);
    expect(html).toContain('先看磁通量的变化方向。');
    expect(html).toContain('楞次定律');

    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      stabilizedCount: 1, flaggedCount: 1,
      notesCreated: [{ id: 'n1', rev: 1, code: 'PK-01', topic: '电磁感应' }],
      summary: '已确认 1 项已稳要点，并将 1 项待复盘条目写入整理夹。',
    }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const receipt = await reconcilePocketCard([
      { code: 'PK-01', topic: '电磁感应', mark: 'flagged' },
      { code: 'PK-02', topic: '动量守恒', mark: 'checked' },
    ], 'req-taper-1');
    expect(receipt).toMatchObject({ stabilizedCount: 1, flaggedCount: 1 });
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/today/pocket-cheatsheet/reconcile',
      expect.objectContaining({ method: 'POST' }),
    );
    const sentBody = JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body));
    expect(sentBody).toMatchObject({ requestId: 'req-taper-1', marks: expect.any(Array) });
  });

  it('persists commute audio bookmarks to POST /api/organizer/notes online and enqueues to offline-outbox when offline', async () => {
    Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: 'note-bm-1', rev: 1 }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const enqueueSpy = vi.spyOn(offlineOutbox, 'enqueue').mockResolvedValue(undefined);

    const onlineReceipt = await persistCommuteBookmark(
      { segmentId: 's1', title: '电磁感应转折', spokenText: '先判断磁通量增加还是减少。' },
      { requestId: 'bm-online-1', deletionWatermark: '3' },
    );
    expect(onlineReceipt).toEqual({ status: 'saved', title: '通勤书签 · 电磁感应转折', noteId: 'note-bm-1' });
    expect(fetchMock).toHaveBeenCalledWith('/api/organizer/notes', expect.objectContaining({ method: 'POST' }));
    const body = JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body));
    expect(body).toMatchObject({
      requestId: 'bm-online-1',
      title: '通勤书签 · 电磁感应转折',
      markdown: '先判断磁通量增加还是减少。',
      body: '先判断磁通量增加还是减少。',
      deletionWatermark: '3',
    });
    expect(enqueueSpy).not.toHaveBeenCalled();

    const offlineReceipt = await persistCommuteBookmark(
      { segmentId: 's2', title: '动量守恒前提', spokenText: '系统合外力为零。' },
      { offline: true, requestId: 'bm-offline-1', deletionWatermark: '3' },
    );
    expect(offlineReceipt).toEqual({ status: 'queued', title: '通勤书签 · 动量守恒前提' });
    expect(enqueueSpy).toHaveBeenCalledWith({
      kind: 'material', id: 'bm-offline-1', title: '通勤书签 · 动量守恒前提', text: '系统合外力为零。',
    });
  });

  it('supports 60s sequential 15s WAV chunks under 1 MiB, stitches editable draft, enforces carePause, and unifies Dictation', async () => {
    expect(SPEECH_MAX_SECONDS).toBe(60);
    expect(SPEECH_CHUNK_SECONDS).toBe(15);
    expect(formatSpeechTimer(0)).toBe('0:00 / 1:00');
    expect(formatSpeechTimer(15)).toBe('0:15 / 1:00');
    expect(formatSpeechTimer(65)).toBe('1:00 / 1:00');

    // A full 15s WAV chunk at 16 kHz must stay comfortably below the 983,040 base64 / 1 MiB JSON cap
    const fifteenSec = new Float32Array(SPEECH_TARGET_RATE * SPEECH_CHUNK_SECONDS);
    const b64 = await encodeWav(fifteenSec, SPEECH_TARGET_RATE);
    expect(b64.length).toBeLessThan(700_000);

    const posted: Record<string, unknown>[] = [];
    const chunks = ['第一段讲清楚条件，', '第二段说明反例，', '第三段核对单位，', '第四段总结结论。'];
    const stitchedParts: string[] = [];
    const controller = new AbortController();
    for (let i = 0; i < 4; i++) {
      const piece = await transcribeWavChunk(new Float32Array(1600), SPEECH_TARGET_RATE, {
        chunkIndex: i,
        signal: controller.signal,
        watermark: '3',
        checkCarePause: async () => false,
        postTranscribe: async payload => {
          posted.push(payload);
          return { text: chunks[i]! };
        },
      });
      stitchedParts.push(piece);
    }
    expect(posted).toHaveLength(4);
    expect(posted.map(p => p.chunkIndex)).toEqual([0, 1, 2, 3]);
    expect(posted.every(p => p.retainAudio === false && p.purpose === 'turn_only' && p.maxDurationSeconds === 60)).toBe(true);
    expect(stitchTranscriptChunks(stitchedParts)).toBe('第一段讲清楚条件，第二段说明反例，第三段核对单位，第四段总结结论。');
    expect(stitchTranscriptChunks(['Newton', 'second law'])).toBe('Newton second law');

    // carePause hard-aborts before posting
    const blockedPost = vi.fn(async () => ({ text: 'should never run' }));
    await expect(
      transcribeWavChunk(new Float32Array(1600), SPEECH_TARGET_RATE, {
        chunkIndex: 0,
        signal: controller.signal,
        watermark: '3',
        checkCarePause: async () => true,
        postTranscribe: blockedPost,
      }),
    ).rejects.toThrow('照护暂停期间可继续打字。');
    expect(blockedPost).not.toHaveBeenCalled();

    // Dictation delegates to unified cloud SpeechDictationButton (zero browser SpeechRecognition)
    const dictationHtml = renderToStaticMarkup(createElement(Dictation, { append: () => {} }));
    expect(dictationHtml).toContain('cl-dictation');
    expect(dictationHtml).toContain('开始口述（最长 60 秒）');
    const composerHtml = renderToStaticMarkup(createElement(SpeechDictationButton, { append: () => {}, disabled: false, send: null }));
    expect(composerHtml).toContain('companion-composer-bar');
    expect(composerHtml).toContain('开始口述（最长 60 秒）');
  });

  it('MAN-130: renders calm empty state with disabled print button when ExamTaperCard has no pocket topics', () => {
    const emptyHtml = renderToStaticMarkup(createElement(ExamTaperCard, {
      data: { ...quietData, pocketNotes: [], pocketTopics: [], stableTopics: [] },
    }));
    expect(emptyHtml).toContain('近期暂无需要特别防雷的错因，安心休息即可。');
    expect(emptyHtml).not.toContain('核销');
    expect(emptyHtml).toMatch(/<button[^>]*disabled=""[^>]*>勾选或拍回已看完的防雷卡<\/button>/);
    expect(emptyHtml).toMatch(/<button[^>]*disabled=""[^>]*>打印 A4 三折口袋卡<\/button>/);
  });

  it('MAN-130: sanitizes future lastOpenedAt and self-heals on HTTP 400 without bricking /today', async () => {
    const nowMs = Date.parse('2026-12-08T15:30:00.000Z');
    expect(sanitizeLastOpenedAt('2026-12-08T15:30:05.000Z', nowMs)).toBeNull();
    expect(sanitizeLastOpenedAt('2026-12-08T16:30:00.000Z', nowMs)).toBeNull();
    expect(sanitizeLastOpenedAt('invalid-date', nowMs)).toBeNull();
    expect(sanitizeLastOpenedAt('2026-12-08T10:00:00.000Z', nowMs)).toBe('2026-12-08T10:00:00.000Z');

    storage.set('mangekyo:today-last-open', '2026-12-08T15:30:05.000Z');
    const seenUrls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      seenUrls.push(url);
      if (url.includes('lastOpenedAt=')) {
        return new Response(JSON.stringify({ error: '上次打开时间无效。' }), {
          status: 400, headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({
        day: '2026-12-08', items: [], protectedItems: [], rules: [], alternatives: [], totalMinutes: 0,
        openedAt: '2026-12-08T15:30:00.000Z',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetchMock);

    const params = new URLSearchParams({ mode: 'any', timeZone: 'Asia/Shanghai', lastOpenedAt: '2026-12-08T15:30:05.000Z' });
    let cleared = false;
    const plan = await fetchTodayPlanWithRecovery(params, new AbortController().signal, () => { cleared = true; });
    expect(plan.day).toBe('2026-12-08');
    expect(cleared).toBe(true);
    expect(storage.has('mangekyo:today-last-open')).toBe(false);
    expect(seenUrls).toHaveLength(2);
    expect(seenUrls[0]).toContain('lastOpenedAt=');
    expect(seenUrls[1]).not.toContain('lastOpenedAt=');
  });
});
