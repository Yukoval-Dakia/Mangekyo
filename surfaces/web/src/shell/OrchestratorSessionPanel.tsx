import { splitMathExcerpt } from '@mangekyo/presentation-runtime/mkx';
import { useState } from 'react';
import type { OrchestratorRotationReason, OrchestratorSessionStatus } from '../api';
import { MathLabel } from '../math-text';
import { Button, Chip, SurfaceCard, type ChipTone } from '../ui';
import type { AiOrchestratorSession } from './aiActivity';

type SessionStatusMeta = { label: string; tone: ChipTone; pulse?: boolean };
const SESSION_STATUS_META: Readonly<Record<OrchestratorSessionStatus, SessionStatusMeta>> = {
  active: { label: '活跃跟学', tone: 'sage', pulse: true },
  idle: { label: '待机休眠', tone: 'neutral' },
  paused: { label: '关怀暂停', tone: 'amber' },
  rotated: { label: '已换代', tone: 'info' },
};

const ROTATION_REASON_LABELS: Readonly<Record<OrchestratorRotationReason, string>> = {
  wake_cap: '定量上限',
  age_expired: '租期到期',
  idle_expired: '空闲过期',
  context_ceiling: '上下文水位',
  auth_changed: '撤权/隐私硬复位',
  care_pause: '关怀暂停复位',
  goal_or_directive_changed: '目标变更复位',
  model_changed: '模型切换复位',
};

const clampValue = (value: number, min: number, max: number): number =>
  Math.max(min, Math.min(max, Number.isFinite(value) ? value : min));

function formatDurationZh(ms: number): string {
  const safeMs = Math.max(0, ms);
  const totalMinutes = Math.floor(safeMs / 60_000);
  if (totalMinutes < 1) return '不足 1 分钟';
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  if (hours === 0) return `${mins} 分钟`;
  return mins > 0 ? `${hours} 小时 ${mins} 分钟` : `${hours} 小时`;
}

function formatRotationTime(atMs: number): string {
  if (!Number.isFinite(atMs) || atMs <= 0) return '';
  return new Date(atMs).toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function InlineMath({ text }: { text: string }) {
  return (
    <>
      {splitMathExcerpt(text).map((part, idx) => (
        <MathLabel key={idx} text={part} />
      ))}
    </>
  );
}

export function OrchestratorSessionPanel({
  session,
  asOf,
}: {
  session: AiOrchestratorSession;
  asOf: string;
}) {
  const [historyOpen, setHistoryOpen] = useState(false);
  const statusMeta = SESSION_STATUS_META[session.status] ?? SESSION_STATUS_META.active;
  const paused = session.status === 'paused';

  const parsedAsOf = Date.parse(asOf);
  const refMs = Number.isFinite(parsedAsOf) ? parsedAsOf : Date.now();
  const maxWakes = Math.max(1, Number.isFinite(session.maxWakes) ? session.maxWakes : 1);
  const wakeValueNow = clampValue(session.wakeCount, 0, maxWakes);
  const wakeRatio = clampValue(Math.round((wakeValueNow / maxWakes) * 100), 0, 100);
  const wakeTone = wakeRatio >= 75 ? 'amber' : 'sage';

  const ceiling = Math.max(
    1,
    Number.isFinite(session.contextCeilingPercent) ? session.contextCeilingPercent : 1,
  );
  const contextValueNow = clampValue(session.contextPercent, 0, ceiling);
  const contextFill = clampValue(Math.round((contextValueNow / ceiling) * 100), 0, 100);
  const contextTone = contextValueNow >= Math.round(ceiling * 0.75) ? 'amber' : 'sage';

  const elapsedMs = Math.max(0, refMs - session.startedAtMs);
  const maxAgeMs = Math.max(1, Number.isFinite(session.maxAgeMs) ? session.maxAgeMs : 1);
  const ageFill = clampValue(Math.round((elapsedMs / maxAgeMs) * 100), 0, 100);
  const idleElapsedMs = Math.max(0, refMs - session.lastWakeAtMs);
  const idleRemainMs = Math.max(0, session.idleTtlMs - idleElapsedMs);
  const activeAgoText = idleElapsedMs < 60_000 ? '刚刚' : `${formatDurationZh(idleElapsedMs)}前`;
  const idleSummary = paused
    ? '已暂停计次与跟进'
    : idleRemainMs === 0
      ? `${activeAgoText}活跃 · 待下次唤醒换代`
      : `${activeAgoText}活跃 · ${formatDurationZh(idleRemainMs)}后空闲换代`;

  const hypotheses = paused ? [] : session.activeHypotheses;
  const threads = paused ? [] : session.openThreads;
  const rotations = session.recentRotations;

  return (
    <section className="ai-drawer-section" aria-label={`后台教研编排 · 第 ${session.generation} 代`}>
      <div className="ai-drawer-section-head">
        <h3>后台教研编排 · 第 {session.generation} 代</h3>
        <Chip
          tone={statusMeta.tone}
          icon={statusMeta.pulse ? <span className="m3-breathe" aria-hidden="true" /> : undefined}
        >
          {statusMeta.label}
        </Chip>
      </div>
      <SurfaceCard tone="low" pad="compact">
        <div className="ai-session-card">
          <div className="ai-session-meters">
            <div className="ai-session-meter">
              <div className="ai-session-meter-head">
                <span className="ai-drawer-meta">唤醒次数</span>
                <span className="ai-session-value tnum">
                  {session.wakeCount} / {session.maxWakes}
                </span>
              </div>
              <div
                className="ai-session-bar"
                role="progressbar"
                aria-label="唤醒次数"
                aria-valuenow={wakeValueNow}
                aria-valuemin={0}
                aria-valuemax={maxWakes}
              >
                <div
                  className="ai-session-bar-fill"
                  data-tone={wakeTone}
                  style={{ width: `${wakeRatio}%` }}
                />
              </div>
            </div>

            <div className="ai-session-meter">
              <div className="ai-session-meter-head">
                <span className="ai-drawer-meta">上下文水位</span>
                <span className="ai-session-value tnum">
                  {session.contextPercent}% / {session.contextCeilingPercent}%
                </span>
              </div>
              <div
                className="ai-session-bar"
                role="progressbar"
                aria-label="上下文水位"
                aria-valuenow={contextValueNow}
                aria-valuemin={0}
                aria-valuemax={ceiling}
              >
                <div
                  className="ai-session-bar-fill"
                  data-tone={contextTone}
                  style={{ width: `${contextFill}%` }}
                />
              </div>
            </div>

            <div className="ai-session-meter">
              <div className="ai-session-meter-head">
                <span className="ai-drawer-meta">租期与空闲</span>
                <span className="ai-session-value tnum">已运行 {formatDurationZh(elapsedMs)}</span>
              </div>
              <div
                className="ai-session-bar"
                role="progressbar"
                aria-label="租期进度"
                aria-valuenow={ageFill}
                aria-valuemin={0}
                aria-valuemax={100}
              >
                <div
                  className="ai-session-bar-fill"
                  data-tone={ageFill >= 80 ? 'amber' : 'sage'}
                  style={{ width: `${ageFill}%` }}
                />
              </div>
              <span className="ai-drawer-meta">{idleSummary}</span>
            </div>
          </div>

          {paused && (
            <p className="ai-drawer-meta">
              关怀暂停已开启，后台观察假设与跟进线索已清零并隐藏。
            </p>
          )}

          {hypotheses.length > 0 && (
            <div className="ai-session-block">
              <span className="ai-session-subhead">活跃观察假设</span>
              <div className="ai-session-hypotheses" role="list" aria-label="活跃观察假设">
                {hypotheses.map(h => (
                  <div key={h.id} className="ai-session-hypothesis" role="listitem">
                    <span className="ai-session-hypothesis-text">
                      <InlineMath text={h.text} />
                    </span>
                    <div className="ai-session-hypothesis-meta">
                      <Chip tone={h.remainingGens <= 1 ? 'amber' : 'neutral'}>
                        第 {h.bornGen} 代提出 · 剩 {h.remainingGens} 代验证
                      </Chip>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {threads.length > 0 && (
            <div className="ai-session-block">
              <span className="ai-session-subhead">跟进线索</span>
              <div className="ai-session-threads" role="list" aria-label="跟进线索">
                {threads.map(thread => (
                  <Chip key={thread} tone="info">
                    {thread}
                  </Chip>
                ))}
              </div>
            </div>
          )}

          {rotations.length > 0 && (
            <div className="ai-session-block">
              <Button
                variant="text"
                size="sm"
                className="ai-session-history-toggle"
                aria-expanded={historyOpen}
                onClick={() => setHistoryOpen(open => !open)}
              >
                {historyOpen ? '收起最近轮换记录' : `查看最近轮换记录（${rotations.length}）`}
              </Button>
              {historyOpen && (
                <div className="ai-session-rotations" role="list" aria-label="最近轮换记录">
                  {rotations.map((item, idx) => (
                    <div
                      key={`${item.fromGen}-${item.toGen}-${item.atMs}-${idx}`}
                      className="ai-session-rotation"
                      role="listitem"
                    >
                      <div className="ai-session-rotation-main">
                        <strong className="tnum">
                          第 {item.fromGen} → {item.toGen} 代
                        </strong>
                        <span className="ai-drawer-meta">
                          {ROTATION_REASON_LABELS[item.reason] ?? item.reason}
                          {formatRotationTime(item.atMs) ? ` · ${formatRotationTime(item.atMs)}` : ''}
                        </span>
                      </div>
                      <Chip tone={item.hardReset ? 'amber' : 'neutral'}>
                        {item.hardReset ? '安全硬复位' : '正常换代'}
                      </Chip>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </SurfaceCard>
    </section>
  );
}
