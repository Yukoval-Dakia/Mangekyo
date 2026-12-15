import { useEffect, useRef, useState } from 'react';
import { ApiError, getDurableJob, requestId, subscribeDurableJobEvents, type DurableJobRecord } from './api';
import { handoutReady, prepClassroom, rejected, ROOM_ID_RE, type Classroom } from './classroom-contract';
import { subscribeDeletionWatermark } from './deletion-watermark';

type Draft = { key: string; topic: string; minutes: number };
export type Preparation = Draft & {
  requestId: string; jobId?: string; roomId?: string;
  status: 'sending' | 'unknown' | 'running' | 'disconnected' | 'failed' | 'cancelled' | 'ready' | 'draft' | 'created';
};

const pendingKey = 'classroom:pending-preparations';
// Only opaque job handles survive a page reload. Never associate a recovered job with a draft by title.
function pendingJobs(): string[] {
  try {
    const ids: unknown = JSON.parse(sessionStorage.getItem(pendingKey) ?? '[]');
    return Array.isArray(ids) ? [...new Set(ids.filter(id => typeof id === 'string' && /^job_[\da-f-]{36}$/i.test(id)))] : [];
  } catch { return []; }
}

export function useClassroomPreparations() {
  const [items, setItems] = useState<Preparation[]>([]);
  const [revision, setRevision] = useState(0);
  const active = useRef(new Map<string, AbortController>());
  const posting = useRef(new Map<string, string>());
  const replace = (entry: Preparation) => setItems(prev => [entry, ...prev.filter(p => p.requestId !== entry.requestId)]);
  const dismiss = (entry: Preparation) => setItems(prev => prev.filter(p => p.requestId !== entry.requestId));
  const saveHandles = () => {
    try { sessionStorage.setItem(pendingKey, JSON.stringify([...active.current.keys()])); } catch { /* Memory only. */ }
  };
  function finish(entry: Preparation, room: Classroom | null) {
    setRevision(n => n + 1);
    if (!room || !ROOM_ID_RE.test(room.id) || room.carePause) {
      dismiss(entry);
      return;
    }
    const status = room.handoutDegraded ? 'draft' : handoutReady(room) ? 'ready' : 'created';
    replace({ ...entry, status, roomId: room.id });
  }

  async function follow(jobId: string, known?: Preparation, initial?: DurableJobRecord<Classroom>) {
    const controller = new AbortController();
    active.current.get(jobId)?.abort();
    active.current.set(jobId, controller);
    saveHandles();
    const { signal } = controller;
    let entry = known;
    let terminal = false;
    let disconnected = false;
    try {
      const job = initial ?? await getDurableJob<Classroom>(jobId, signal);
      if (signal.aborted) return;
      if (job.id !== jobId || job.kind !== 'classroom_prep' || (known?.key && known.requestId !== job.requestId)) {
        throw new ApiError(404);
      }
      if (known && !known.key) dismiss(known);
      entry = {
        ...known, key: known?.key ?? '', requestId: job.requestId, jobId, status: 'running',
        topic: known?.topic || String(job.input.topic), minutes: known?.minutes || Number(job.input.minutes),
      };
      if (job.status === 'failed' || job.status === 'cancelled') {
        replace({ ...entry, status: job.status });
        return;
      }
      replace(entry);
      const room = job.status === 'done' ? job.result : await subscribeDurableJobEvents<Classroom>(
        jobId, event => { terminal = event.event === 'error'; }, signal, job.lastSeq,
      );
      if (!signal.aborted) finish(entry, room);
    } catch (error) {
      if (signal.aborted) return;
      if (terminal || (error instanceof ApiError && [403, 404, 410].includes(error.status))) {
        if (entry) replace({ ...entry, status: error instanceof ApiError && error.code === 'cancelled' ? 'cancelled' : 'failed' });
      } else {
        disconnected = true;
        replace(entry ? { ...entry, status: 'disconnected' }
          : { requestId: jobId, key: '', topic: '', minutes: 0, jobId, status: 'disconnected' });
        return;
      }
    } finally {
      if (!signal.aborted && !disconnected) {
        active.current.delete(jobId);
        saveHandles();
      }
    }
  }

  useEffect(() => {
    for (const id of pendingJobs()) void follow(id);
    function stop() {
      for (const controller of active.current.values()) controller.abort();
      active.current.clear();
      posting.current.clear();
    }
    const unsubscribe = subscribeDeletionWatermark(() => {
      stop();
      saveHandles();
      setItems([]);
    });
    return () => { unsubscribe(); stop(); };
  }, []);

  async function submit(draft: Draft, retry?: Preparation) {
    if (posting.current.has(draft.key)) return;
    const id = retry?.status === 'unknown' ? retry.requestId : requestId();
    const entry: Preparation = { ...draft, requestId: id, status: 'sending' };
    posting.current.set(draft.key, id);
    if (retry) dismiss(retry);
    replace(entry);
    try {
      const result = await prepClassroom({ topic: draft.topic, minutes: draft.minutes }, id);
      if (posting.current.get(draft.key) !== id) return;
      if (result.mode === 'ready' && result.classroom) finish(entry, result.classroom);
      else if (result.job?.id) void follow(result.job.id, entry, result.job);
      else replace({ ...entry, status: 'unknown' });
    } catch (error) {
      if (posting.current.get(draft.key) === id) {
        const denied = rejected(error) && error instanceof ApiError && error.status !== 408 && error.code !== 'effect_outcome_unknown';
        replace({ ...entry, status: denied ? 'failed' : 'unknown' });
      }
    } finally {
      if (posting.current.get(draft.key) === id) posting.current.delete(draft.key);
    }
  }
  return { items, revision, submit, dismiss, reconnect: (p: Preparation) => follow(p.jobId!, p) };
}
