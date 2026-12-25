import { ULID_RE } from './mastery.ts';
import type { Witness } from './memory-evidence.ts';
import { playbook, playbookValidUntil, type Playbook } from './playbook.ts';

export const pacingReminderScope = 'exam-pacing-reminder';

export function projectPacingReminder(value: unknown, now: number) {
  try {
    const entry = playbook(value, { allowStatus: true });
    const prefix = `${pacingReminderScope}:`;
    const paperId = entry.strategyId.slice(prefix.length);
    const expires = playbookValidUntil(entry);
    const [witness] = entry.evidence_refs;
    const [line] = entry.action_how;
    if (!entry.strategyId.startsWith(prefix) || !ULID_RE.test(paperId) || entry.dedup_meta.origin !== 'learner_explicit') return;
    if (entry.polarity !== 'effective' || (entry.status !== 'candidate' && entry.status !== 'verified')) return;
    if (!line || !witness || entry.evidence_refs.length !== 1 || (expires && Date.parse(expires) <= now)) return;
    return { paperId, witness };
  } catch {
    return;
  }
}

// 旧记录仅有自由文本，不能从中推断题号、先后或分数。
export function pacingOpeningLine(day: string | undefined, recovered: boolean) {
  const origin = day ? `${day} 交的卷里` : '以前的一次整卷里';
  return recovered
    ? `${origin}，你先跳过，回头再做时拿到了分。`
    : `${origin}，你记下了先跳过、留待回看的做法。`;
}

export function buildPacingReminderPlaybook(
  paperId: string, positive: { position: number; summaryLabel: string }, witness: Witness,
): Playbook {
  return playbook({
    version: 1,
    strategyId: `${pacingReminderScope}:${paperId}`,
    scope: { context: '整卷配速 · 本人在复盘页选择带走的经验' },
    preconditions: ['开整卷、尚未开始作答时'],
    trigger_when: ['打开整卷类练习或模拟卷'],
    action_how: [`原卷第 ${positive.position} 题${positive.summaryLabel}`],
    counterexamples: [],
    exit_conditions: ['本人撤回、依据失效或经验到期时停止提醒'],
    evidence_refs: [witness],
    dedup_meta: { origin: 'learner_explicit', mergeCount: 0, conflictsWith: [] },
    governance: {},
    reflection: { rationale: '本人选择把已奏效的配速经验带到下一场。', metric: '下一场是否复现', evidence_refs: [witness] },
  });
}
