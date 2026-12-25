import { useEffect, useRef, useState } from 'react';
import {
  api, ApiError, formatLearnerError, getDurableJob, remember, requestId, subscribeDurableJobEvents, waitForReconnect, type DurableJobRecord,
} from './api';
import { handoutReady, prepClassroom, rejected, ROOM_ID_RE, type ClassroomSelection, type PreparedRoom } from './classroom-contract';
import { observedDeletionWatermark, subscribeDeletionWatermark } from './deletion-watermark';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import {
  CLASSROOM_DURATION_PRESETS, RHYTHM_INTENT_PRESETS, type ClassroomDurationValue, type RhythmIntentId,
} from './study-method-templates-model';

type Draft = {
  key: string; linkedTopic?: string; topic: string; minutes: ClassroomDurationValue; rhythm: RhythmIntentId;
  selection?: ClassroomSelection; effectiveMinutes?: number;
};
export type Preparation = Draft & {
  failure?: string; requestId: string; jobId?: string; retryOf?: string; roomId?: string; submitted: number; collapsed?: boolean;
  status: 'sending' | 'checking' | 'paused' | 'unknown' | 'running' | 'disconnected'
    | 'failed' | 'cancelled' | 'ready' | 'draft' | 'created';
};

const prefix = 'classroom:pending-prep:';
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

// Keep a separate handle per request, never the topic, selected records, response or error.
function persist({
  requestId, key, linkedTopic, minutes, effectiveMinutes, rhythm, submitted, jobId, retryOf, status, collapsed,
}: Preparation) {
  remember(prefix + requestId, JSON.stringify({
    key, linkedTopic, minutes, effectiveMinutes, rhythm, submitted, jobId, retryOf, collapsed, generation: observedDeletionWatermark(),
    status: status === 'paused' || status === 'failed' || status === 'cancelled' ? status : 'checking',
  }));
}

function restore(): Preparation[] {
  const items: Preparation[] = [];
  try {
    for (const name of Object.keys(localStorage)) {
      if (!name.startsWith('mangekyo:' + prefix)) continue;
      const id = name.slice(('mangekyo:' + prefix).length);
      const raw = localStorage.getItem(name);
      if (!raw || !uuid.test(id)) continue;
      let saved;
      try { saved = JSON.parse(raw); } catch { continue; }
      if (!saved || saved.generation !== observedDeletionWatermark() || typeof saved.key !== 'string'
        || !/^[0-9a-f]{64}$/.test(saved.key)
        || (saved.linkedTopic !== undefined && (typeof saved.linkedTopic !== 'string' || !/^[0-9a-f]{64}$/.test(saved.linkedTopic)))
        || !Number.isSafeInteger(saved.submitted) || !CLASSROOM_DURATION_PRESETS.some(p => p.value === saved.minutes)
        || (saved.effectiveMinutes !== undefined && saved.effectiveMinutes !== 3 && saved.effectiveMinutes !== Number(saved.minutes))
        || !RHYTHM_INTENT_PRESETS.some(p => p.value === saved.rhythm)
        || [saved.jobId, saved.retryOf].some(job => job !== undefined
          && (typeof job !== 'string' || !job.startsWith('job_') || !uuid.test(job.slice(4))))) {
        localStorage.removeItem(name);
        continue;
      }
      const { key, linkedTopic, minutes, rhythm, submitted, jobId, retryOf, status } = saved;
      const collapsed = saved.collapsed === true && (status === 'failed' || status === 'cancelled');
      items.push({
        key, linkedTopic, minutes, rhythm, submitted, jobId, retryOf, requestId: id, topic: '', collapsed,
        ...(saved.effectiveMinutes && { effectiveMinutes: saved.effectiveMinutes }),
        status: collapsed || status === 'paused' ? status : 'checking',
      });
    }
  } catch { /* Storage is optional. */ }
  return items.sort((a, b) => b.submitted - a.submitted);
}

// Keep identity stable on LAN origins without Web Crypto as well as over HTTPS.
export const preparationKey = (content: string) => bytesToHex(sha256(utf8ToBytes(content)));

export function useClassroomPreparations() {
  const [items, setItems] = useState(restore);
  const [revision, setRevision] = useState(0);
  const active = useRef(new Map<string, AbortController>());
  const posting = useRef(new Map<string, AbortController>());
  function replace(entry: Preparation) {
    setItems(prev => [entry, ...prev.filter(p => p.requestId !== entry.requestId)].sort((a, b) => b.submitted - a.submitted));
  }
  function pause(entry: Preparation) {
    active.current.get(entry.requestId)?.abort();
    active.current.delete(entry.requestId);
    posting.current.delete(JSON.stringify([entry.key, entry.minutes, entry.rhythm]));
    const paused = { ...entry, status: 'paused' as const };
    persist(paused);
    replace(paused);
  }
  function forget(entry: Preparation) {
    active.current.get(entry.requestId)?.abort();
    active.current.delete(entry.requestId);
    remember(prefix + entry.requestId, null);
    setItems(prev => prev.filter(p => p.requestId !== entry.requestId));
  }
  function dismiss(entry: Preparation) {
    // Closing a failure notice must not change the command identity of the next retry.
    if (entry.roomId || !(entry.jobId || entry.retryOf)) return forget(entry);
    const collapsed = { ...entry, collapsed: true };
    persist(collapsed);
    replace(collapsed);
  }
  function settle(entry: Preparation, status: Preparation['status'], roomId?: string) {
    const result = { ...entry, status, ...(roomId && { roomId }) };
    if (!roomId && (entry.jobId || entry.retryOf)) persist(result);
    else remember(prefix + entry.requestId, null);
    replace(result);
  }
  function finish(entry: Preparation, room: PreparedRoom | null) {
    setRevision(n => n + 1);
    if (!room || !ROOM_ID_RE.test(room.id) || room.carePause) return forget(entry);
    const status = room.handoutDegraded ? 'draft' : handoutReady(room) ? 'ready' : 'created';
    settle({ ...entry, topic: room.topic, ...(room.minutes && { effectiveMinutes: room.minutes }) }, status, room.id);
  }

  async function follow(entry: Preparation, initial?: DurableJobRecord<PreparedRoom>) {
    const controller = new AbortController();
    const id = entry.requestId;
    active.current.get(id)?.abort();
    active.current.set(id, controller);
    const { signal } = controller;
    if (!initial) {
      entry = { ...entry, status: 'checking' };
      persist(entry);
      replace(entry);
    }
    const suffix = entry.retryOf ? '?retryOf=' + encodeURIComponent(entry.retryOf) : '';
    const lookup = () => api<{ jobId: string | null; classroom?: PreparedRoom }>(
      `/classrooms/prep/${id}${suffix}`, { signal, cache: 'no-store' },
    );
    async function confirmFailure(status: 'failed' | 'cancelled', code?: string) {
      if (!signal.aborted) replace({ ...entry, status: 'checking' });
      const result = await lookup();
      if (signal.aborted) return;
      if (result.classroom) return finish(entry, result.classroom);
      if (result.jobId !== entry.jobId) return forget(entry);
      settle(code === 'external_source_unconfirmed'
        ? { ...entry, failure: '暂时无法核对课堂依据，请稍后核对材料后重试。' } : entry, status);
    }
    try {
      let jobId = initial?.id ?? entry.jobId;
      if (!jobId) {
        // The original POST may still be committing when the page is restored. Only repeat reads.
        for (const delay of [0, 1000, 4000]) {
          if (delay) await waitForReconnect(delay, signal);
          const result = await lookup();
          if (signal.aborted) return;
          if (result.classroom) return finish(entry, result.classroom);
          if (result.jobId) {
            jobId = result.jobId;
            break;
          }
        }
        if (!jobId) {
          replace({ ...entry, status: 'unknown' });
          return;
        }
      }
      entry = { ...entry, jobId };
      persist(entry);
      const job = initial ?? await getDurableJob<PreparedRoom>(jobId, signal);
      if (signal.aborted) return;
      const matches = entry.retryOf ? job.input.prepRequestId === id && job.input.retryOf === entry.retryOf : job.requestId === id;
      if (job.id !== jobId || job.kind !== 'classroom_prep' || !matches) return forget(entry);
      const { currentObject, route, studyMethodTemplateId, studyMethodTemplateVersion } = job.input;
      const selection = { currentObject, route, studyMethodTemplateId, studyMethodTemplateVersion } as ClassroomSelection;
      entry = {
        ...entry, selection, jobId, status: 'running', topic: entry.topic || String(job.input.topic),
        ...(typeof job.input.effectiveMinutes === 'number' && { effectiveMinutes: job.input.effectiveMinutes }),
      };
      if (job.status === 'failed' || job.status === 'cancelled') return await confirmFailure(job.status, job.error?.code);
      if (job.status === 'done') return finish(entry, job.result);
      replace(entry);
      let terminal = false;
      try {
        const room = await subscribeDurableJobEvents<PreparedRoom>(
          jobId, event => { terminal = event.event === 'error'; }, signal, job.lastSeq,
        );
        if (!signal.aborted) finish(entry, room);
      } catch (error) {
        if (!terminal || signal.aborted) throw error;
        const code = error instanceof ApiError ? error.code : undefined;
        await confirmFailure(code === 'cancelled' ? 'cancelled' : 'failed', code);
      }
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof ApiError && [403, 404, 410].includes(error.status)) forget(entry);
      else replace({ ...entry, status: entry.jobId ? 'disconnected' : 'unknown' });
    } finally {
      if (!signal.aborted) active.current.delete(id);
    }
  }

  useEffect(() => {
    for (const entry of items) if (entry.status !== 'paused' && !entry.collapsed) void follow(entry);
    function stop() {
      for (const controller of active.current.values()) controller.abort();
      active.current.clear();
      posting.current.clear();
    }
    const unsubscribe = subscribeDeletionWatermark(() => {
      stop();
      for (const entry of restore()) remember(prefix + entry.requestId, null);
      setItems([]);
    });
    return () => { unsubscribe(); stop(); };
  }, []);

  async function submit(draft: Draft, retry?: Preparation) {
    const key = JSON.stringify([draft.key, draft.minutes, draft.rhythm]);
    if (posting.current.has(key)) return;
    if (retry?.status === 'paused') return follow(retry);
    const id = retry?.requestId ?? requestId();
    const retryOf = retry?.jobId ?? retry?.retryOf;
    const { topic, minutes, rhythm, linkedTopic, selection } = draft;
    const entry: Preparation = {
      key: draft.key, topic, minutes, rhythm, ...(linkedTopic && { linkedTopic }), ...(selection && { selection }),
      ...(draft.effectiveMinutes && { effectiveMinutes: draft.effectiveMinutes }),
      submitted: Date.now(), requestId: id, status: 'sending', ...(retryOf && { retryOf }),
    };
    const controller = new AbortController();
    const { signal } = controller;
    posting.current.set(key, controller);
    active.current.get(id)?.abort();
    active.current.set(id, controller);
    persist(entry);
    replace(entry);
    try {
      const result = await prepClassroom({
        ...draft.selection, topic: draft.topic, minutes: draft.effectiveMinutes ?? Number(draft.minutes), ...(retryOf && { retryOf }),
      }, id, signal);
      if (signal.aborted) return;
      if (result.mode === 'ready' && result.classroom) finish(entry, result.classroom);
      else void follow(entry, result.job);
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof ApiError && error.code === 'external_source_unconfirmed') {
        settle({ ...entry, failure: error.message }, 'failed');
      } else if (rejected(error) && error instanceof ApiError && error.status !== 408 && error.code !== 'effect_outcome_unknown') {
        settle({ ...entry, failure: formatLearnerError(error) }, 'failed');
      } else void follow(entry);
    } finally {
      if (active.current.get(id) === controller) active.current.delete(id);
      if (posting.current.get(key) === controller) posting.current.delete(key);
    }
  }
  return { items, revision, submit, dismiss, pause, reconnect: follow };
}
