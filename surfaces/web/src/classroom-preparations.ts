import { useEffect, useRef, useState } from 'react';
import { api, ApiError, getDurableJob, remember, requestId, subscribeDurableJobEvents, waitForReconnect, type DurableJobRecord } from './api';
import { handoutReady, prepClassroom, rejected, ROOM_ID_RE, type Classroom } from './classroom-contract';
import { observedDeletionWatermark, subscribeDeletionWatermark } from './deletion-watermark';
import { fingerprint } from './shared/fingerprint';
import {
  CLASSROOM_DURATION_PRESETS, RHYTHM_INTENT_PRESETS, type ClassroomDurationValue, type RhythmIntentId,
} from './study-method-templates-model';

type Draft = { key: string; topic: string; minutes: ClassroomDurationValue; rhythm: RhythmIntentId };
export type Preparation = Draft & {
  requestId: string; jobId?: string; roomId?: string; submitted: number;
  status: 'sending' | 'checking' | 'unknown' | 'running' | 'disconnected' | 'failed' | 'cancelled' | 'ready' | 'draft' | 'created';
};

const prefix = 'classroom:pending-prep:';
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

// Keep a separate handle per request, never the topic, selected records, response or error.
function persist({ requestId, key, minutes, rhythm, submitted, jobId }: Preparation) {
  remember(prefix + requestId, JSON.stringify({ key, minutes, rhythm, submitted, jobId, generation: observedDeletionWatermark() }));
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
        || !Number.isSafeInteger(saved.submitted) || !CLASSROOM_DURATION_PRESETS.some(p => p.value === saved.minutes)
        || !RHYTHM_INTENT_PRESETS.some(p => p.value === saved.rhythm)
        || (saved.jobId && (typeof saved.jobId !== 'string' || !saved.jobId.startsWith('job_') || !uuid.test(saved.jobId.slice(4))))) {
        localStorage.removeItem(name);
        continue;
      }
      const { key, minutes, rhythm, submitted, jobId } = saved;
      items.push({ key, minutes, rhythm, submitted, jobId, requestId: id, topic: '', status: 'checking' });
    }
  } catch { /* Storage is optional. */ }
  return items.sort((a, b) => b.submitted - a.submitted);
}

export function usePreparationKey(content: string) {
  const [match, setMatch] = useState<{ content: string; key: string }>();
  useEffect(() => {
    let live = true;
    void fingerprint(new TextEncoder().encode(content)).then(key => {
      if (live) setMatch({ content, key });
    });
    return () => { live = false; };
  }, [content]);
  return match?.content === content ? match.key : undefined;
}

export function useClassroomPreparations() {
  const [items, setItems] = useState(restore);
  const [revision, setRevision] = useState(0);
  const active = useRef(new Map<string, AbortController>());
  const posting = useRef(new Map<string, string>());
  function replace(entry: Preparation) {
    setItems(prev => [entry, ...prev.filter(p => p.requestId !== entry.requestId)].sort((a, b) => b.submitted - a.submitted));
  }
  function dismiss(entry: Preparation) {
    active.current.get(entry.requestId)?.abort();
    active.current.delete(entry.requestId);
    remember(prefix + entry.requestId, null);
    setItems(prev => prev.filter(p => p.requestId !== entry.requestId));
  }
  function settle(entry: Preparation, status: Preparation['status'], roomId?: string) {
    remember(prefix + entry.requestId, null);
    replace({ ...entry, status, ...(roomId && { roomId }) });
  }
  function finish(entry: Preparation, room: Classroom | null) {
    setRevision(n => n + 1);
    if (!room || !ROOM_ID_RE.test(room.id) || room.carePause) return dismiss(entry);
    const status = room.handoutDegraded ? 'draft' : handoutReady(room) ? 'ready' : 'created';
    settle({ ...entry, topic: room.topic }, status, room.id);
  }

  async function follow(entry: Preparation, initial?: DurableJobRecord<Classroom>) {
    const controller = new AbortController();
    const id = entry.requestId;
    active.current.get(id)?.abort();
    active.current.set(id, controller);
    const { signal } = controller;
    if (!initial) replace({ ...entry, status: 'checking' });
    let terminal = false;
    try {
      let jobId = initial?.id ?? entry.jobId;
      if (!jobId) {
        // The original POST may still be committing when the page is restored. Only repeat reads.
        for (const delay of [0, 1000, 4000]) {
          if (delay) await waitForReconnect(delay, signal);
          const result = await api<{ jobId: string | null }>(`/classrooms/prep/${id}`, { signal, cache: 'no-store' });
          if (signal.aborted) return;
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
      const job = initial ?? await getDurableJob<Classroom>(jobId, signal);
      if (signal.aborted) return;
      if (job.id !== jobId || job.kind !== 'classroom_prep' || job.requestId !== id) return dismiss(entry);
      entry = { ...entry, jobId, status: 'running', topic: entry.topic || String(job.input.topic) };
      if (job.status === 'failed' || job.status === 'cancelled') return settle(entry, job.status);
      if (job.status === 'done') return finish(entry, job.result);
      replace(entry);
      const room = await subscribeDurableJobEvents<Classroom>(
        jobId, event => { terminal = event.event === 'error'; }, signal, job.lastSeq,
      );
      if (!signal.aborted) finish(entry, room);
    } catch (error) {
      if (signal.aborted) return;
      if (terminal) settle(entry, error instanceof ApiError && error.code === 'cancelled' ? 'cancelled' : 'failed');
      else if (error instanceof ApiError && [403, 404, 410].includes(error.status)) dismiss(entry);
      else replace({ ...entry, status: entry.jobId ? 'disconnected' : 'unknown' });
    } finally {
      if (!signal.aborted) active.current.delete(id);
    }
  }

  useEffect(() => {
    for (const entry of items) void follow(entry);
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
    const id = retry?.status === 'unknown' ? retry.requestId : requestId();
    const entry: Preparation = { ...draft, submitted: Date.now(), requestId: id, status: 'sending' };
    posting.current.set(key, id);
    if (retry && retry.requestId !== id) dismiss(retry);
    active.current.get(id)?.abort();
    active.current.delete(id);
    persist(entry);
    replace(entry);
    try {
      const result = await prepClassroom({ topic: draft.topic, minutes: Number(draft.minutes) }, id);
      if (posting.current.get(key) !== id) return;
      if (result.mode === 'ready' && result.classroom) finish(entry, result.classroom);
      else void follow(entry, result.job);
    } catch (error) {
      if (posting.current.get(key) !== id) return;
      if (rejected(error) && error instanceof ApiError && error.status !== 408 && error.code !== 'effect_outcome_unknown') {
        settle(entry, 'failed');
      } else void follow(entry);
    } finally {
      if (posting.current.get(key) === id) posting.current.delete(key);
    }
  }
  return { items, revision, submit, dismiss, reconnect: follow };
}
