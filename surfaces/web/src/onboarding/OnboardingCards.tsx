import { useState, type FormEvent } from 'react';
import type { OnboardingInterviewDraft, OnboardingRunResult } from '../api';
import { Icon } from '../icons';
import { Button, Chip, Disclosure, isImeComposing, SurfaceCard } from '../ui';

const CAMPAIGN_LABELS: Readonly<Record<OnboardingInterviewDraft['campaign'], string>> = {
  steady: '稳步推进',
  sprint: '考前冲刺',
  recovery: '轻负恢复',
};

const WEEKDAY_NAMES = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const;

export function campaignLabel(campaign: OnboardingInterviewDraft['campaign']): string {
  return CAMPAIGN_LABELS[campaign] ?? '稳步推进';
}

export function formatRestWeekdays(days: readonly number[]): string {
  const valid = [...new Set(days.filter(d => Number.isInteger(d) && d >= 0 && d <= 6))].sort((a, b) => a - b);
  if (!valid.length) return '暂未固定休息日，随时可调';
  return `每${valid.map(d => WEEKDAY_NAMES[d]!).join('、')}`;
}

export function daysUntilExam(examDate: string, baseDate: string): number | null {
  const parse = (iso: string) => {
    const [y, m, d] = iso.split('-').map(Number);
    return y && m && d ? Date.UTC(y, m - 1, d) : null;
  };
  const target = parse(examDate);
  const base = parse(baseDate);
  return target !== null && base !== null ? Math.round((target - base) / 86_400_000) : null;
}

export function DraftPreviewCard({
  draft,
  currentDate,
  committing,
  disabled,
  onConfirm,
}: {
  draft: OnboardingInterviewDraft;
  currentDate: string;
  committing: boolean;
  disabled: boolean;
  onConfirm: () => void;
}) {
  return (
    <SurfaceCard as="section" tone="primary" className="ob-draft-card" aria-label="你的起步学习方案">
      <div className="ob-draft-head">
        <div className="ob-draft-badges">
          <Chip tone="sage">方案预览 · 尚未写入</Chip>
          <Chip>{campaignLabel(draft.campaign)}</Chip>
          <Chip>每日约 {draft.dailyMinutes} 分钟</Chip>
        </div>
        <h2>你的起步学习方案</h2>
        <p className="ob-draft-goal">{draft.goalText}</p>
      </div>

      <div className="ob-draft-grid">
        <div className="ob-draft-cell">
          <span className="ob-draft-label">聚焦学科</span>
          <div className="ob-draft-tags">
            {draft.subjects.map(subject => (
              <Chip key={subject} tone="sage">{subject}</Chip>
            ))}
          </div>
        </div>
        <div className="ob-draft-cell">
          <span className="ob-draft-label">每周休整</span>
          <span className="ob-draft-value">{formatRestWeekdays(draft.restWeekdays)}</span>
        </div>
      </div>

      {draft.exams.length > 0 && (
        <ul className="ob-exam-list" aria-label="考试节点">
          {draft.exams.map((exam, idx) => {
            const delta = daysUntilExam(exam.date, currentDate);
            const countdown = delta === null
              ? null
              : delta > 0
                ? `还有 ${delta} 天`
                : delta === 0
                  ? '就在今天'
                  : `已过 ${Math.abs(delta)} 天`;
            return (
              <li key={`${exam.date}-${exam.title}-${idx}`} className="ob-exam-item">
                <div className="ob-exam-meta">
                  <strong>{exam.title}</strong>
                  <span>{exam.date}</span>
                  <span>{exam.subjects.join('、') || '范围待确认'}</span>
                </div>
                {countdown && (
                  <Chip tone={delta !== null && delta >= 0 && delta <= 14 ? 'amber' : 'info'}>{countdown}</Chip>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {draft.honestyNote && <p className="ob-draft-note">{draft.honestyNote}</p>}

      <div className="ob-draft-actions">
        <Button
          variant="filled"
          size="lg"
          loading={committing}
          disabled={disabled}
          trailingIcon={<Icon name="arrow" />}
          onClick={onConfirm}
        >
          确认并开始建档
        </Button>
        <p className="ob-draft-hint">哪里想调整，直接在下面告诉我就可以。</p>
      </div>
    </SurfaceCard>
  );
}

export function SetupSuccessCard({
  result,
  undoSecondsLeft,
  undoing,
  onUndo,
  onNavigate,
}: {
  result: OnboardingRunResult;
  undoSecondsLeft: number;
  undoing: boolean;
  onUndo: () => void;
  onNavigate?: ((href: string) => void) | undefined;
}) {
  return (
    <SurfaceCard as="section" tone="lowest" className="ob-success-card" aria-label="建档完成">
      <div className="ob-draft-badges">
        <Chip tone="sage">已写入学习空间</Chip>
      </div>
      <h2>你的起步学习空间建好了</h2>
      <div className="ob-success-stats">
        <Chip tone="sage">{result.applied.disciplineCount} 门学科</Chip>
        <Chip tone="info">{result.applied.conceptCount} 个核心概念</Chip>
        <Chip>{result.applied.questionCount} 道起步摸底题</Chip>
      </div>
      {result.applied.subjects && <p>已建档：{result.applied.subjects.join('、')}</p>}
      {!!result.applied.awaitingQuestions?.length && <p>已建档，暂未排题：{result.applied.awaitingQuestions.join('、')}</p>}
      {result.honestyNote && <p className="ob-draft-note">{result.honestyNote}</p>}
      <div className="ob-success-actions">
        <Button variant="filled" href={result.links.today} onNavigate={onNavigate} trailingIcon={<Icon name="arrow" />}>
          去今天
        </Button>
        <Button variant="tonal" href={result.links.graph} onNavigate={onNavigate}>看知识图谱</Button>
        <Button variant="tonal" href={result.links.bank} onNavigate={onNavigate}>去做摸底题</Button>
      </div>
      {undoSecondsLeft > 0 && (
        <div className="ob-undo-row">
          <span>刚建好的档案如有偏差，10 秒内可一键撤回。</span>
          <Button variant="text" size="sm" loading={undoing} onClick={onUndo}>
            撤回刚才的建档（{undoSecondsLeft}s）
          </Button>
        </div>
      )}
    </SurfaceCard>
  );
}

export function OfflineStarterCard({
  committing,
  onOpenSettings,
  onNavigate,
  onSubmitOffline,
}: {
  committing: boolean;
  onOpenSettings?: (() => void) | undefined;
  onNavigate?: ((href: string) => void) | undefined;
  onSubmitOffline: (goalText: string) => void;
}) {
  const [goal, setGoal] = useState('');

  function submit(e: FormEvent) {
    e.preventDefault();
    const cleaned = goal.trim();
    if (committing || cleaned.length < 2) return;
    onSubmitOffline(cleaned);
  }

  return (
    <SurfaceCard as="section" tone="low" className="ob-nomodel-card" aria-label="模型连接引导">
      <div className="ob-nomodel-copy">
        <h2>先连接一个 AI 模型，即可和教研团对话建档</h2>
        <p>连接模型后，教研团会通过一两句聊天帮你梳理学科、考期和起步摸底题，确认前不会改动你的记录。</p>
      </div>
      <div className="ob-draft-actions">
        {onOpenSettings ? (
          <Button variant="filled" icon={<Icon name="settings" />} onClick={onOpenSettings}>去设置连接模型</Button>
        ) : (
          <Button variant="filled" icon={<Icon name="settings" />} href="/me?section=models" onNavigate={onNavigate}>
            去设置连接模型
          </Button>
        )}
      </div>
      <Disclosure variant="inline" summary="暂不连模型，写一句目标先离线起步">
        <form className="ob-offline-form" onSubmit={submit}>
          <textarea
            className="ob-offline-input"
            rows={2}
            maxLength={400}
            value={goal}
            disabled={committing}
            aria-label="一句话离线学习目标"
            placeholder="例如：这周想把高二物理的电磁感应基础理顺"
            onChange={e => setGoal(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter' && isImeComposing(e)) e.preventDefault();
            }}
          />
          <div className="ob-draft-actions">
            <Button variant="tonal" type="submit" loading={committing} disabled={committing || goal.trim().length < 2}>
              先离线建个最小起点
            </Button>
          </div>
        </form>
      </Disclosure>
    </SurfaceCard>
  );
}
