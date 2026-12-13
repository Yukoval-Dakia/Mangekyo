import { api } from './api';
import { observedDeletionWatermark } from './deletion-watermark';
import type { IntakeMetadata } from './intake';

export function pollIntake(id: string, update: (next: IntakeMetadata) => void) {
  const generation = observedDeletionWatermark();
  const path = `/materials/${encodeURIComponent(id)}`;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  async function poll(attempts: number) {
    if (!document.hidden) {
      const next = await api<IntakeMetadata>(path, { signal: controller.signal, cache: 'no-store' }).catch(() => null);
      if (controller.signal.aborted || observedDeletionWatermark() !== generation) return;
      if (next && next.id === id) {
        update(next);
        if (next.extraction.status !== 'pending') return;
      }
    }
    if (attempts > 1) timer = setTimeout(() => void poll(attempts - 1), attempts > 56 ? 2000 : 5000);
  }
  timer = setTimeout(() => void poll(60), 1500);
  return () => { controller.abort(); clearTimeout(timer); };
}
