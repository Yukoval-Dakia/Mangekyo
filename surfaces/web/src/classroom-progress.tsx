import { useEffect, useRef, useState } from 'react';
import { api } from './api';
import type { AiActivity } from './shell/aiActivity';
import { Button, LoadingIndicator, SurfaceCard } from './ui';

export type ClassroomPhase = 'understand' | 'prepare' | 'present';

const PHASES: { id: ClassroomPhase; label: string }[] = [
  { id: 'understand', label: '理解你的学习目标、规划步骤' },
  { id: 'prepare', label: '准备讲解例题与直观图解' },
  { id: 'present', label: '整理讲义，即将呈现' },
];

export function useElapsedSeconds(active: boolean, resetKey?: string) {
  const [elapsed, setElapsed] = useState(0);
  const start = useRef<number>(Date.now());
  useEffect(() => {
    start.current = Date.now();
    setElapsed(0);
    if (!active) return;
    const timer = window.setInterval(() => setElapsed(Math.floor((Date.now() - start.current) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [active, resetKey]);
  return elapsed;
}

export function formatElapsed(seconds: number) {
  if (seconds < 60) return `已用时 ${seconds} 秒`;
  const minutes = Math.floor(seconds / 60), rest = seconds % 60;
  return rest ? `已用时 ${minutes} 分 ${rest} 秒` : `已用时 ${minutes} 分钟`;
}

export function useTeachingActivity(active: boolean, intervalMs = 5000) {
  const [activity, setActivity] = useState<AiActivity>();
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        const next = await api<AiActivity>('/ai/activity', { signal: controller.signal });
        if (!controller.signal.aborted) setActivity(next);
      } catch { if (!controller.signal.aborted) setActivity(undefined); }
      if (!controller.signal.aborted) timer = setTimeout(read, intervalMs);
    }
    void read();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [active, intervalMs]);
  return activity;
}

export function inferPhase(activity: AiActivity | undefined, hasTurns: boolean): { current: ClassroomPhase; detail: string } {
  const tasks = activity ? activity.running.filter(item => item.kind === 'teaching' || item.slotType?.includes('Feedback')) : [];
  if (tasks.some(item => item.state === 'blocked')) return { current: 'prepare', detail: '备课已暂停，可打开学习进度查看处理办法。' };
  if ((activity?.recentTools.length ?? 0) > 0 || hasTurns) return { current: 'present', detail: '讲解内容已就绪，正在整理讲义与图解。' };
  if (tasks.length > 0) {
    const state = tasks[0]!.state === 'running' ? '正在进行' : '排队准备中';
    return { current: 'prepare', detail: `备课${state}，正在准备讲解例题与直观图解。` };
  }
  return { current: 'understand', detail: '同伴正在阅读你的主题并安排这节课的节奏。' };
}

function ElapsedBadge({ active, resetKey }: { active: boolean; resetKey?: string | undefined }) {
  return <span className="classroom-progress-elapsed tnum">{formatElapsed(useElapsedSeconds(active, resetKey))}</span>;
}

export function ClassroomGenerationProgress({ active, resetKey, hasTurns, onOpenAiActivity }: {
  active: boolean; resetKey?: string; hasTurns?: boolean; onOpenAiActivity?: (() => void) | undefined;
}) {
  const activity = useTeachingActivity(active);
  const { current, detail } = inferPhase(activity, Boolean(hasTurns));
  const currentIndex = PHASES.findIndex(phase => phase.id === current);
  return (
    <SurfaceCard className="classroom-progress" role="status" aria-live="polite">
      <div className="classroom-progress-head">
        <LoadingIndicator inline label="教研团正在备课" />
        <ElapsedBadge active={active} resetKey={resetKey} />
      </div>
      <ol className="classroom-progress-steps">
        {PHASES.map((phase, index) => (
          <li key={phase.id} data-state={index < currentIndex ? 'done' : index === currentIndex ? 'current' : 'todo'}>{phase.label}</li>
        ))}
      </ol>
      <p className="classroom-progress-detail">{detail} 首次备课通常需要 1–2 分钟，就绪后会立即呈现。</p>
      {onOpenAiActivity && <Button variant="text" size="sm" className="classroom-progress-link" onClick={onOpenAiActivity}>查看实时备课进度</Button>}
    </SurfaceCard>
  );
}
