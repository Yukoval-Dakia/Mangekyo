import {
  commandId, factId, iterateObjectCatalog, listEffectReceipts, readObjectCatalog, readRecordedCommand, stableId,
  type DbTransaction, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import type { workbookPresentation } from '@mangekyo/module-activity/views/workbook-presentation-values';
import type { WorkbookAttemptView, WorkbookSourceQuestionRef } from '@mangekyo/module-activity/views/workbook-values';
import { readCarePause } from '@mangekyo/module-companion/views/care-pause';
import { bypassType, mistakeCrystalType, recordBypass, strategicBypass } from '@mangekyo/module-companion/views/mistake-crystal-def';
import { knowledgeEdgeType, openKnowledgeWalkEdge, readKnowledgeUse } from '@mangekyo/module-content/views/knowledge-edge';
import { listKnowledgeEdgeCandidateIds } from '@mangekyo/module-content/views/knowledge-edge-candidates';
import { isKnowledgeUnavailable, openKnowledgeQuestion } from '@mangekyo/module-content/views/knowledge-reads';
import { detectSafetyFallback } from '@mangekyo/module-learner/views/autonomy-fading';
import { campaignArcType, normalizeCampaignArcPhase, resolveCampaignArc } from '@mangekyo/module-plan/views/campaign-arc';
import { localRollingDay } from '@mangekyo/module-plan/views/rolling-load';
import { planRuleType } from '@mangekyo/module-plan/views/rules';
import { extractStrategicStateFromFacts } from '@mangekyo/module-plan/views/strategic-alignment';
import { projectStuckReorientation, type StuckReorientationInput } from '@mangekyo/module-plan/views/stuck-reorientation';
import { triagePolicyType, type TriagePolicy } from '@mangekyo/module-plan/views/triage-policy';
import { asRecord, trimmedStr } from '@mangekyo/module-plan/views/validation';
import { bindStudioSessionEffectWriter, RequestError, storageRead, teachingRead, type studioHost } from '../core/index.ts';
import { recordGreenAction } from '../knowledge/kb-gardening.ts';
import { createKnowledgeGraphAccess } from '../knowledge/source-read.ts';

type Display = Extract<ReturnType<typeof workbookPresentation>, { kind: 'question' }>;
type Anchor = NonNullable<StuckReorientationInput['anchor']>;
const label = 'workbook-reorientation';
const stale = () => new RequestError(409, '本题状态已更新，请重新打开。');

async function readAnchor(tx: ReadTransaction, source: WorkbookSourceQuestionRef, policy: TriagePolicy) {
  const access = createKnowledgeGraphAccess(tx, teachingRead(tx), 'teaching');
  const kinds = ['instance_of', 'canonical_archetype', 'targets_concept'];
  const candidates = await listKnowledgeEdgeCandidateIds(
    tx, knowledgeEdgeType, 'teaching', kinds, JSON.stringify([source]), 'outbound', false,
  );
  const matches = new Map<string, Anchor>();
  for (const { id } of candidates.rows) {
    try {
      const edge = await openKnowledgeWalkEdge(access, factId(id), { mode: 'following', classifyMalformed: true });
      if (!edge || edge.projected.from.blockId || edge.projected.to.blockId) continue;
      const { from, to } = edge.projected;
      if (from.kind !== 'question' || from.sourceUse.id !== source.id || from.sourceUse.rev !== source.rev) continue;
      if (to.kind !== 'archetype' && to.kind !== 'concept') continue;
      if (!policy.entries.some(entry => entry.scopeId === to.sourceUse.id)) continue;
      if (!await openKnowledgeQuestion(access, from.sourceUse)) continue;
      const facts = await Promise.all(edge.original.sourceUses.map(use => readKnowledgeUse(access, use)));
      if (!(await Promise.all(facts.map(access.verifyFact))).every(Boolean)) continue;
      const target = await readKnowledgeUse(access, to.sourceUse);
      const title = trimmedStr(asRecord(target.value).title);
      matches.set(to.sourceUse.id, { id: to.sourceUse.id, title, kind: to.kind });
    } catch (error) {
      if (!isKnowledgeUnavailable(access, error)) throw error;
    }
  }
  const anchors = [...matches.values()];
  const families = anchors.filter(a => a.kind === 'archetype');
  const preferred = families.length ? families : anchors;
  return preferred.length === 1 ? preferred[0]! : null;
}

function consecutiveFailures(attempts: readonly WorkbookAttemptView[], item: string, revision: number) {
  let failures = 0;
  for (const attempt of attempts) {
    if (attempt.paperRev !== revision || attempt.correctedItemIds?.includes(item)) break;
    const outcome = attempt.assessments.find(a => a.questionId === item)?.verdict
      ?? attempt.feedback.find(f => f.questionId === item)?.result;
    if (outcome !== 'incorrect') break;
    failures++;
  }
  return failures;
}

async function latestBypass(tx: ReadTransaction, questionId: string) {
  for await (const row of iterateObjectCatalog(tx, {
    types: [bypassType, mistakeCrystalType], purpose: 'storage', order: 'created_desc', pageSize: 32,
  })) {
    if (asRecord(row.data).questionId !== questionId) continue;
    const bypass = strategicBypass(row.data);
    if (!bypass.withdrawn) return Date.parse(bypass.at);
  }
  return null;
}

export async function readStuckContext(
  tx: ReadTransaction, display: Display, timeZone: string, source: WorkbookSourceQuestionRef, attempts: readonly WorkbookAttemptView[],
) {
  const item = display.items[0]!;
  const ref = display.attemptRef;
  if (!ref || attempts[0]?.id !== ref.id || attempts[0].rev !== ref.rev) return;
  const failures = consecutiveFailures(attempts, item, display.paper.rev);
  if (!failures) return;
  const now = new Date();
  const local = localRollingDay(now.toISOString(), timeZone);
  if (!local) return;
  const localHour = Number(local.slice(11, 13)) + Number(local.slice(14)) / 60;
  const care = await readCarePause(storageRead(tx), factId(stableId('care-pause', tx.learner)), now.getTime());
  const rows = await readObjectCatalog(tx, {
    types: [campaignArcType, triagePolicyType, planRuleType, 'plan.goal', 'activity.studyGoal'],
    purpose: 'storage', order: 'changed_desc',
  });
  const facts = rows.map(r => ({ ...r, data: asRecord(r.data) }));
  const state = extractStrategicStateFromFacts(facts, []);
  const campaign = facts.find(r => r.type === planRuleType && r.data.kind === 'campaign');
  const manualOverride = normalizeCampaignArcPhase(state.manualOverride ?? campaign?.data.campaign);
  const campaignArc = resolveCampaignArc({
    now: now.toISOString(), timeZone, manualOverride, exams: state.exams, dormantScopes: state.dormantScopes,
  });
  const deadlines = facts.filter(r => r.type === 'plan.goal' || r.type === 'activity.studyGoal')
    .flatMap(({ data }) => [data.examDate, data.deadline, data.targetDate])
    .map(date => Date.parse(trimmedStr(date)) - now.getTime()).filter(ms => ms >= 0);
  const guard = {
    localHour, carePaused: care.active, consecutiveFailures: failures,
    hoursToExam: deadlines.length ? Math.min(...deadlines) / 3_600_000 : null,
  };
  if (detectSafetyFallback(guard) !== 'failure_slope' || !state.triagePolicy.entries.length) return;
  const anchor = await readAnchor(tx, source, state.triagePolicy);
  if (!anchor) return;
  const day = local.slice(0, 10);
  const ownerId = stableId(label, tx.learner, day);
  const shown = await listEffectReceipts(tx, { ownerKind: 'session', ownerId, labels: [label] });
  const episode = stableId(label, display.paper.id, item, ref.id, String(ref.rev));
  const bypassedAt = await latestBypass(tx, source.id);
  return {
    episode, ownerId, shown, questionId: factId(source.id), now, local,
    input: { anchor, triagePolicy: state.triagePolicy, campaignArc, guard, now: now.getTime(), bypassedAt },
  };
}

type Context = NonNullable<Awaited<ReturnType<typeof readStuckContext>>>;

// 与既有前台题面展示回执共用学习者写锁，只登记不含题目正文的展示键。
export async function offerReorientation(tx: DbTransaction, context: Context) {
  const { input, shown, ownerId, episode } = context;
  const view = projectStuckReorientation({
    ...input, shownToday: shown.length, visible: shown.some(row => row.step_key === episode),
  });
  if (!view) return;
  const token = stableId(ownerId, episode, input.anchor.id, view.line);
  await bindStudioSessionEffectWriter(tx, ownerId)(episode, label, { episode }, { token });
  return { ...view, token };
}

export async function saveBypass(
  tx: DbTransaction, context: Context | undefined, token: unknown, handle: ReturnType<ReturnType<typeof studioHost>['boundHandler']>,
) {
  if (!context || typeof token !== 'string') throw stale();
  const { questionId, ownerId, episode, input, shown, now } = context;
  const offer = shown.find(row => row.step_key === episode);
  if (!offer || asRecord(offer.result).token !== token) throw stale();
  const view = projectStuckReorientation({ ...input, shownToday: shown.length - 1, visible: false });
  if (!view || stableId(ownerId, episode, input.anchor.id, view.line) !== token) throw stale();
  const id = factId(stableId('strategic-bypass', token));
  if (await readRecordedCommand(tx, commandId(id))) throw stale();
  const at = now.toISOString();
  const receipt = await handle({
    id: commandId(id), actor: 'companion', purpose: 'storage', type: recordBypass,
    input: { id, action: 'strategic_bypass', data: { kind: 'strategic_bypass', questionId, at } },
  });
  if (receipt.state !== 'done' || receipt.wrote[0]?.id !== id) throw stale();
  const undo_token = await recordGreenAction(tx, token, {
    actionId: `green:bypass:${id}`, actionKind: 'strategic_bypass', targetId: id, targetKind: 'crystal',
    title: `先绕开，记一笔 · ${context.local.slice(5).replace('T', ' ')}`, reason: '单题放行', preview: { crystalId: id },
    undo: { kind: 'undo_crystal', crystalId: id, priorRev: null },
  }, [receipt], at);
  return { recorded: true, undo_token };
}
