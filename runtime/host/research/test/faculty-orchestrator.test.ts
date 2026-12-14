import { describe, expect, it, vi } from 'vitest';
import { factId, openDurableJobs } from '@mangekyo/kernel/host-api';
import { defaultStored, flatten } from '@mangekyo/executor-llm-transport/settings';
import * as authoring from '@mangekyo/teaching/authoring-shared';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { zeroEffectCircuitState, type ZeroEffectOutcome } from '@mangekyo/module-companion/views/data-entropy';
import { beatBudgetSplit } from '@mangekyo/module-companion/views/faculty-overview';
import { directiveMatchesEvent, manageStandingDirectiveCommand, standingDirective } from '@mangekyo/module-companion/views/standing-directive';
import { parseFacultyCruiseOutput, type FacultyCruiseInput } from '../../../../executors/teaching/skills/faculty-orchestrator-skill.ts';
import { facultyBlindRehearsalSkill } from '../../../../executors/teaching/skills/faculty-blind-rehearsal-skill.ts';
import { facultyRepresentationResearchSkill } from '../../../../executors/teaching/skills/faculty-representation-research-skill.ts';
import {
  dreamingAdmission, dreamingFailureCircuitState, FACULTY_CHILD_JOB_KIND, openFacultyOrchestrator,
  openStandingMandates, type DreamingFailureRecord,
} from '../faculty-orchestrator.ts';
import {
  classifyCruiseBeat, conformFlywheelStepOutcome, toOrchestratorDecisionEnvelope,
} from '../faculty-orchestrator.ts';
import { dreamingOutcomeState } from '@mangekyo/module-companion/views/dreaming-outcome';

function zeroEffects(count: number, atMs: number): ZeroEffectOutcome[] {
  return Array.from({ length: count }, (_, index) => ({ atMs: atMs - index * 1000, wroteFactCount: 0 }));
}

function failures(count: number, atMs: number): DreamingFailureRecord[] {
  return Array.from({ length: count }, (_, index) => ({ atMs: atMs - index * 1000, failed: true }));
}

describe('zero-effect breaker (two consecutive empty writebacks)', () => {
  it('opens after exactly two consecutive zero-effect outcomes and backs off exponentially', () => {
    const nowMs = 1_000_000;
    expect(zeroEffectCircuitState(zeroEffects(1, nowMs), nowMs).open).toBe(false);
    const tripped = zeroEffectCircuitState(zeroEffects(2, nowMs), nowMs);
    expect(tripped.open).toBe(true);
    expect(tripped.cooldownUntilMs).toBeGreaterThan(nowMs);
    const longer = zeroEffectCircuitState(zeroEffects(4, nowMs), nowMs);
    expect(longer.cooldownUntilMs!).toBeGreaterThanOrEqual(tripped.cooldownUntilMs!);
  });

  it('closes as soon as any run persists writes, regardless of earlier strikes', () => {
    const nowMs = 1_000_000;
    const outcomes = [{ atMs: nowMs, wroteFactCount: 1 }, ...zeroEffects(3, nowMs - 1000)];
    expect(zeroEffectCircuitState(outcomes, nowMs).open).toBe(false);
  });

  it('reopens after the cooldown expires', () => {
    const nowMs = 1_000_000;
    const tripped = zeroEffectCircuitState(zeroEffects(2, nowMs), nowMs);
    expect(zeroEffectCircuitState(zeroEffects(2, nowMs), tripped.cooldownUntilMs! + 1).open).toBe(false);
  });
});

describe('dreaming failure circuit (three consecutive failures)', () => {
  it('trips only at three consecutive failures and resets on success', () => {
    const nowMs = 1_000_000;
    expect(dreamingFailureCircuitState(failures(2, nowMs), nowMs).open).toBe(false);
    expect(dreamingFailureCircuitState(failures(3, nowMs), nowMs).open).toBe(true);
    const mixed = [{ atMs: nowMs, failed: false }, ...failures(3, nowMs - 1000)];
    expect(dreamingFailureCircuitState(mixed, nowMs).open).toBe(false);
  });
});

describe('85/15 beat budget split', () => {
  it('caps exploration at 15% for medium and slow beats', () => {
    const split = beatBudgetSplit('medium', 1);
    expect(split.explorationUsd).toBeCloseTo(0.15, 4);
    expect(split.maintenanceUsd).toBeCloseTo(0.85, 4);
    expect(beatBudgetSplit('slow', 2).explorationUsd).toBeCloseTo(0.3, 4);
  });

  it('fast beats are pure maintenance and non-positive budgets yield zero', () => {
    expect(beatBudgetSplit('fast', 1).explorationUsd).toBe(0);
    expect(beatBudgetSplit('medium', 0)).toEqual({ maintenanceUsd: 0, explorationUsd: 0 });
  });
});

describe('standing directive pre-filter', () => {
  const base = { text: '盯着课堂录音库', status: 'active' as const, directivesVersion: 1 as const, fireCount: 0 };
  it('MAN-245 区分错题和交卷范围，临考只在前三天内触发一次', () => {
    const domain = '受力分析';
    const wrong = standingDirective({ ...base, match: { kind: 'concept_mistake', domain } });
    const returned = standingDirective({ ...base, match: { kind: 'paper_returned', domain } });
    const event = { kind: 'workbook.attempt', summary: '受力分析、电场' };
    expect(directiveMatchesEvent(wrong, event)).toBe(false);
    expect(directiveMatchesEvent(wrong, { ...event, mistakes: '电场' })).toBe(false);
    expect(directiveMatchesEvent(wrong, { ...event, mistakes: domain })).toBe(true);
    expect(directiveMatchesEvent(returned, event)).toBe(true);
    expect(directiveMatchesEvent(returned, { ...event, kind: 'connector.delta' })).toBe(false);
    const kind = 'exam_approaching';
    const exam = standingDirective({ ...base, match: { kind, examDate: '2027-01-02' } });
    const due = { kind, summary: '2026-12-30' };
    expect(directiveMatchesEvent(exam, { kind, summary: '2026-12-29' })).toBe(false);
    expect(directiveMatchesEvent(exam, due)).toBe(true);
    expect(directiveMatchesEvent(exam, { kind, summary: '2027-01-02' })).toBe(false);
    expect(directiveMatchesEvent({ ...exam, lastFiredAt: '2026-12-30T00:00:00Z' }, due)).toBe(false);
  });

  it('keyword matches are lowercase-insensitive and paused directives never fire', () => {
    const keyword = standingDirective({ ...base, match: { kind: 'keywords', keywords: ['notion', '录音'] } });
    expect(directiveMatchesEvent(keyword, { kind: 'connector.delta', summary: 'Notion 新增了一条录音笔记' })).toBe(true);
    expect(directiveMatchesEvent(keyword, { kind: 'connector.delta', summary: '无关变更' })).toBe(false);
    expect(directiveMatchesEvent({ ...keyword, status: 'paused' }, { kind: 'connector.delta', summary: 'Notion 录音' })).toBe(false);
  });

  it('event_kinds matches exactly while any_delta matches everything', () => {
    const kinds = standingDirective({ ...base, match: { kind: 'event_kinds', eventKinds: ['connector.delta'] } });
    expect(directiveMatchesEvent(kinds, { kind: 'connector.delta', summary: '' })).toBe(true);
    expect(directiveMatchesEvent(kinds, { kind: 'learning.milestone', summary: '' })).toBe(false);
    const any = standingDirective({ ...base, match: { kind: 'any_delta' } });
    expect(directiveMatchesEvent(any, { kind: 'learning.milestone', summary: '' })).toBe(true);
  });
});

describe('cruise output suppression and caps', () => {
  const input: FacultyCruiseInput = {
    beat: 'medium', currentDate: '2026-12-05', nowMs: 1_000_000,
    maintenanceUsd: 0.85, explorationUsd: 0.15,
    overview: {
      pendingTodos: [], revisitCandidates: [], recentSignals: [],
      dismissedKeys: ['dismissed-key'], inquiryBacklog: [], entropyTop: [],
      activeWatches: [{ dedupKey: 'watched-key', expiresAtMs: 2_000_000 }],
      firedWatches: [],
    },
    mandateTexts: [],
  };
  const nowDecision = (key: string) => ({
    decision: 'Now', dedupKey: key, goal: '修订旧讲义', scopeKey: `scope-${key}`, budgetUsd: 0.1, rationale: '发现旧讲义与新证据矛盾',
  });

  it('only consumes committed watches and defers child mandates under zero budget', async ({ onTestFinished }) => {
    await withLearnerDatabase(studioLearner, async db => {
      const now = Date.parse('2026-12-05T00:00:00Z');
      const modules = await loadStudioTestModules('companion');
      const purpose = 'background-research';
      const { send, sendAs } = studioTestCommands(db, modules, 'cruise', purpose);
      const id = (key: string) => factId(stableId('cruise', key));
      const mandate = id('mandate');
      await send('companion.manageStandingDirective', 'mandate', {
        id: mandate, action: 'create', text: '复核推理边界', match: { kind: 'any_delta' },
      });
      for (const key of ['declined', 'child']) {
        await sendAs('companion.upsertOrchestratorWatch', key, {
          id: id(key), dedupKey: key, trigger: { kind: 'on_timer' }, fireAtMs: now - 1_000,
          expiresAtMs: now + 60_000, rationale: '到期复核边界',
        }, 'companion');
      }
      const jobs = openDurableJobs(db, {
        learner: studioLearner, handlers: { [FACULTY_CHILD_JOB_KIND]: { lane: 'bg-staff-speculative', run: async () => ({}) } },
      });
      const schedule = vi.fn(async () => false);
      const faculty = openFacultyOrchestrator({
        db, modules, jobs, flywheel: { schedule }, cruiseBudgetUsd: 0, now: () => now,
        isResearchEnabled: async () => true, loadProvider: async () => flatten(defaultStored()),
      });
      const child = { ...nowDecision('child'), targetKind: 'textbook_page', mandateId: mandate };
      const skill = vi.spyOn(authoring, 'runBackgroundSkill').mockResolvedValue({
        usage: { model: 'offline', durationMs: 1 },
        output: {
          decisions: [
            { ...child, dedupKey: 'declined', entrypoint: 'playbook-distiller' },
            { ...child, dedupKey: 'unmatched', mandateId: id('missing') },
            child,
          ],
          inquiryProposals: [],
        },
      });
      onTestFinished(() => skill.mockRestore());
      try {
        const result = await faculty.advance({
          orchestratorRef: await faculty.requestOrchestratorRef(), cruiseAtMs: now,
          wakeHint: { beat: 'fast', directiveIds: [mandate] },
        }, new AbortController().signal);
        expect(result).toEqual({ status: 'advanced', spawnedChildren: 1 });
        expect(schedule).toHaveBeenCalledWith(expect.objectContaining({ entrypoint: 'playbook-distiller', budgetUsd: 0 }));
        const host = studioHost(db);
        const status = (key: string) => host.snapshot(async tx => (await host.read(tx, purpose).fact(id(key), { mode: 'following' })).value);
        expect(await status('declined')).toMatchObject({ status: 'pending' });
        expect(await status('child')).toMatchObject({ status: 'fired' });
        expect(await status('mandate')).toMatchObject({ fireCount: 0 });
        expect(await jobs.list({ kind: FACULTY_CHILD_JOB_KIND })).toMatchObject([{
          input: { scopeKey: 'scope-child', mandateId: mandate, mandateRev: 1, budgetUsd: 0, zeroCostOnly: true },
        }]);
      } finally {
        jobs.stop();
      }
    }, { postgres: false });
  }, 20_000);

  it('suppresses decisions whose keys are dismissed or already watched', () => {
    const output = parseFacultyCruiseOutput({
      decisions: [nowDecision('dismissed-key'), nowDecision('watched-key'), nowDecision('fresh-key')],
    }, input);
    expect(output.decisions.map(decision => decision.dedupKey)).toEqual(['fresh-key']);
  });

  it('caps decisions at four and drops duplicate dedup keys', () => {
    const output = parseFacultyCruiseOutput({
      decisions: ['key-a', 'key-a', 'key-b', 'key-c', 'key-d', 'key-e'].map(nowDecision),
    }, input);
    expect(output.decisions).toHaveLength(4);
    expect(output.decisions.map(decision => decision.dedupKey)).toEqual(['key-a', 'key-b', 'key-c', 'key-d']);
  });

  it('charges the whole batch against the lane cap, including inquiry proposals', () => {
    const decisions = ['first', 'second', 'third'].map(key => ({ ...nowDecision(key), budgetUsd: 0.55 }));
    const result = parseFacultyCruiseOutput({ decisions, inquiryProposals: [
      { dedupKey: 'over-budget', kind: 'reverify_stale_exam_spec', rationale: '回查依据', suggestedSmallBudget: 0.01 },
    ] }, input);
    expect(result.decisions.map(decision => decision.decision === 'Now' && decision.budgetUsd)).toEqual([0.55, 0.30]);
    expect(result.inquiryProposals).toEqual([]);
  });
});

it('rejects a blind-review finding whose quote cannot be verified against the draft', () => {
  const input = { targetArtifactId: 'p', targetKind: 'textbook_page' as const, artifactTitle: '标题',
    artifactBody: '第一段正文', antiPatterns: [], localRubricOverlays: [] };
  const finding = { severity: 'blocker', category: 'step_skip', detail: '推导跳步', evidenceQuote: '第一段' };
  const parse = (evidenceQuote: string) => facultyBlindRehearsalSkill.parse(
    { verdict: 'pass', findings: [{ ...finding, evidenceQuote }] }, '', input,
  );
  expect(parse('第一段').verdict).toBe('rework');
  expect(() => parse('不存在的引文')).toThrow();
});

it('requires a verifiable original-source quote before approving a draft', () => {
  const input = { targetArtifactId: 'p', targetKind: 'textbook_page' as const, artifactTitle: '区间',
    artifactBody: '核对两段边界。', antiPatterns: [], localRubricOverlays: [],
    sources: [{ id: 'source', title: '原作', excerpt: '两处边界需要分别检查。' }] };
  const review = (quote: string) => facultyBlindRehearsalSkill.parse({
    verdict: 'pass', findings: [], checkedSources: [{ id: 'source', quote }],
  }, '', input);
  expect(review('核对两段边界').verdict).toBe('rework');
  expect(review('分别检查').verdict).toBe('pass');
});

describe('beat classification', () => {
  it('explicit hints win, event wakes are fast, absence is medium', () => {
    expect(classifyCruiseBeat({ beat: 'slow' })).toBe('slow');
    expect(classifyCruiseBeat({ eventKind: 'connector.delta' })).toBe('fast');
    expect(classifyCruiseBeat(undefined)).toBe('medium');
    expect(classifyCruiseBeat({})).toBe('medium');
  });
});

describe('dreaming admission', () => {
  it('zero-effect circuit wins over failure circuit and reports cooldown', () => {
    const nowMs = 1_000_000;
    const decision = dreamingAdmission({
      zeroEffectOutcomes: zeroEffects(2, nowMs),
      failures: [],
      nowMs,
    });
    expect(decision.status).toBe('skip');
    if (decision.status === 'skip') expect(decision.reason).toBe('zero_effect_circuit');
    expect(dreamingAdmission({ zeroEffectOutcomes: [], failures: [], nowMs }).status).toBe('run');
  });
});

describe('dreaming outcome window', () => {
  it('filters malformed outcomes', () => {
    expect(dreamingOutcomeState({ outcomes: 'garbage', outcomeVersion: 1 }).outcomes).toHaveLength(0);
  });
});

describe('frozen envelope conformance', () => {
  it('Now keeps the validated entrypoint and budget, Dismiss carries cooldown', () => {
    const nowEnvelope = toOrchestratorDecisionEnvelope({
      decision: 'Now', dedupKey: 'key-frozen', goal: 'g', scopeKey: 's', budgetUsd: 0.4,
      needsBlindReview: true, entrypoint: 'playbook-distiller', rationale: 'r',
    });
    expect(nowEnvelope).toMatchObject({ decision: 'Now', entrypoint: 'playbook-distiller', budgetUsd: 0.4 });
    const dismiss = toOrchestratorDecisionEnvelope({ decision: 'Dismiss', dedupKey: 'key-gone', dismissReason: '否定', coolDownDays: 30 });
    expect(dismiss).toMatchObject({ decision: 'Dismiss', dismissReason: '否定', coolDownDays: 30 });
  });

  it('step outcome drops invalid refs instead of crashing the lane crossing', () => {
    const outcome = conformFlywheelStepOutcome({
      status: 'mutated',
      wroteFactRefs: [
        { id: 'f1', rev: 2, type: 'content.textbookPage' },
        { id: 'bad', rev: 0, type: 'content.textbookPage' },
      ],
    });
    expect(outcome.wroteFactRefs).toHaveLength(1);
    expect(outcome.wroteFactRefs[0]).toMatchObject({ id: 'f1', rev: 2 });
  });
});

describe('MAN-64 faculty representation research & presentation_clarity blind review', () => {
  it('grounds representation plans in recalled craft playbooks, whitelists appliedPlaybookIds, and rejects incomplete plans', () => {
    const input = {
      topic: '递推求通项',
      mode: 'full' as const,
      mistakes: ['S_n 作差漏验 n=1'],
      craftPlaybooks: [
        {
          id: 'pb-1',
          polarity: 'effective' as const,
          verified: true,
          title: '先树状分流再步进消项',
          triggerWhen: ['多种解法混用易选错起手式'],
          actionHow: ['用 L0→L1→L2 层次决策树 + 步进演推器'],
        },
        {
          id: 'pb-anti',
          polarity: 'anti_pattern' as const,
          verified: true,
          title: '纯文本长段堆步骤',
          triggerWhen: ['多步骤变形'],
          actionHow: ['不要一口气摊平 6 行公式'],
          counterexamples: ['学生跳读末尾境界检验'],
        },
      ],
    };
    const msgs = facultyRepresentationResearchSkill.buildPrompt(input);
    expect(msgs[0]?.content).toContain('GenUI 4.0');
    expect(msgs[0]?.content).not.toMatch(/sectionLayout|data-tex|micro_canvas/);
    expect(msgs[1]?.content).toContain('先树状分流再步进消项');

    const plan = facultyRepresentationResearchSkill.parse(
      {
        cognitiveBottleneck: '学生分不清相邻差、相邻比、含 S_n 与平移法的触发特征，且易漏验 n=1。',
        informationHierarchy: ['L0 望远镜消项母思想', 'L1 四招结构分支', 'L2 变形与边界核对'],
        visualInteractiveDesign: '使用 sectionLayout:tabs 拆分层次树、题眼联动批注与步进演推 micro_canvas。',
        antiPatternsToAvoid: ['避免纯文本长段堆步骤'],
        appliedPlaybookIds: ['pb-1', 'pb-hallucinated', 'pb-anti'],
        hypothesisToTest: '独立迁移题中作差法漏验 n=1 的错误率下降。',
      },
      '',
      input,
    );
    expect(plan.appliedPlaybookIds).toEqual(['pb-1', 'pb-anti']);
    expect(plan.informationHierarchy).toHaveLength(3);
    expect(() =>
      facultyRepresentationResearchSkill.parse({ cognitiveBottleneck: '只有瓶颈', informationHierarchy: [], visualInteractiveDesign: '' }, '', input),
    ).toThrow();
  });

  it('blind rehearsal accepts presentation_clarity findings with verbatim draft quote and passes representationPlan', () => {
    const input = {
      targetArtifactId: 'p-vis',
      targetKind: 'textbook_page' as const,
      artifactTitle: '递推四招',
      artifactBody: '交互块里直接给出了答案 c=-3 并且没有分层。',
      antiPatterns: [],
      localRubricOverlays: [],
      representationPlan: {
        cognitiveBottleneck: '无法区分起手式',
        visualInteractiveDesign: '使用多 Tab 分层且严格零剧透',
      },
    };
    const msgs = facultyBlindRehearsalSkill.buildPrompt(input);
    expect(msgs[0]?.content).toContain('presentation_clarity');
    expect(msgs[1]?.content).toContain('使用多 Tab 分层且严格零剧透');
    const verdict = facultyBlindRehearsalSkill.parse(
      {
        verdict: 'pass',
        findings: [
          {
            severity: 'blocker',
            category: 'presentation_clarity',
            detail: '交互演示块提前剧透了结果且缺乏信息层次。',
            evidenceQuote: '直接给出了答案 c=-3',
          },
        ],
      },
      '',
      input,
    );
    expect(verdict.verdict).toBe('rework');
    expect(verdict.findings[0]?.category).toBe('presentation_clarity');
  });
});

it('MAN-245 同次定时巡航命中多条临考嘱托并在中断后重试时，固定嘱托集合且幂等续跑剩余嘱托', async ({ onTestFinished }) => {
  await withLearnerDatabase(studioLearner, async db => {
    const modules = await loadStudioTestModules('companion');
    const [companion] = modules;
    const { send } = studioTestCommands(db, modules, 'exam-retry', 'background-research');
    const m1 = factId(stableId('exam-mandate-1'));
    const m2 = factId(stableId('exam-mandate-2'));
    await send(manageStandingDirectiveCommand, 'exam-create-1', {
      action: 'create', id: m1, text: '考前三天检查力学错题', match: { kind: 'exam_approaching', examDate: '2027-01-02' },
    });
    await send(manageStandingDirectiveCommand, 'exam-create-2', {
      action: 'create', id: m2, text: '考前三天检查电磁易错点', match: { kind: 'exam_approaching', examDate: '2027-01-02' },
    });
    const cruiseAtMs = Date.parse('2026-12-30T12:00:00.000Z');
    const scheduled: string[] = [];
    let failSecond = true;
    const schedule = vi.fn(async (req: { readonly entrypoint: string }) => {
      if (req.entrypoint === 'concept-map-reorg' && failSecond) {
        failSecond = false;
        throw new Error('transient-temporal-error');
      }
      scheduled.push(req.entrypoint);
      return true;
    });
    const skill = vi.spyOn(authoring, 'runBackgroundSkill').mockResolvedValue({
      usage: { model: 'offline', durationMs: 1 },
      output: {
        decisions: [
          {
            decision: 'Now', dedupKey: 'exam-m1', goal: '力学考前复核', scopeKey: 'mech', budgetUsd: 0.1,
            rationale: '临考嘱托1', mandateId: m1, entrypoint: 'playbook-distiller',
          },
          {
            decision: 'Now', dedupKey: 'exam-m2', goal: '电磁考前复核', scopeKey: 'em', budgetUsd: 0.1,
            rationale: '临考嘱托2', mandateId: m2, entrypoint: 'concept-map-reorg',
          },
        ],
        inquiryProposals: [],
      },
    });
    onTestFinished(() => skill.mockRestore());
    const faculty = openFacultyOrchestrator({
      db, modules, isResearchEnabled: async () => true, flywheel: { schedule },
      loadProvider: async () => flatten(defaultStored()), now: () => cruiseAtMs,
    });
    const request = { orchestratorRef: await faculty.requestOrchestratorRef(), cruiseAtMs };
    await expect(faculty.advance(request, new AbortController().signal)).rejects.toThrow('transient-temporal-error');
    const mandates = openStandingMandates(db, companion);
    const mid = new Map((await mandates.read()).map(row => [row.id, row.directive.fireCount]));
    expect(mid.get(m1)).toBe(1);
    expect(mid.get(m2)).toBe(0);
    await expect(faculty.advance(request, new AbortController().signal)).resolves.toMatchObject({ status: 'waiting' });
    expect(skill).toHaveBeenCalledTimes(1);
    expect(scheduled).toEqual(['playbook-distiller', 'concept-map-reorg']);
    const after = new Map((await mandates.read()).map(row => [row.id, row.directive.fireCount]));
    expect(after.get(m1)).toBe(1);
    expect(after.get(m2)).toBe(1);
  }, { postgres: false });
});

it('MAN-245 临考嘱托已派生运行中子任务时，后续跨时间桶巡航不再重复选中或重复创建子任务', async ({ onTestFinished }) => {
  await withLearnerDatabase(studioLearner, async db => {
    const modules = await loadStudioTestModules('companion');
    const { send } = studioTestCommands(db, modules, 'exam-inflight', 'background-research');
    const m1 = factId(stableId('exam-inflight-mandate'));
    await send(manageStandingDirectiveCommand, 'exam-inflight-create', {
      action: 'create', id: m1, text: '考前三天整理力学错题页', match: { kind: 'exam_approaching', examDate: '2027-01-02' },
    });
    const jobs = openDurableJobs(db, {
      learner: studioLearner,
      handlers: { [FACULTY_CHILD_JOB_KIND]: { lane: 'bg-staff-speculative', run: async () => ({}) } },
    });
    const seenMandates: string[][] = [];
    const skill = vi.spyOn(authoring, 'runBackgroundSkill').mockImplementation(async (_skill, rawInput) => {
      const input = rawInput as { mandates?: readonly { id: string }[] };
      seenMandates.push((input.mandates ?? []).map(m => m.id));
      return {
        usage: { model: 'offline', durationMs: 1 },
        output: {
          decisions: input.mandates?.length
            ? [{
                decision: 'Now', dedupKey: 'exam-page', goal: '生成力学考前复核页', scopeKey: 'mech', budgetUsd: 0.1,
                rationale: '嘱托', mandateId: input.mandates[0]!.id, targetKind: 'textbook_page',
              }]
            : [],
          inquiryProposals: [],
        },
      };
    });
    onTestFinished(() => skill.mockRestore());
    const t1 = Date.parse('2026-12-30T12:00:00.000Z');
    const faculty = openFacultyOrchestrator({
      db, modules, jobs, isResearchEnabled: async () => true,
      loadProvider: async () => flatten(defaultStored()), now: () => t1,
    });
    const ref = await faculty.requestOrchestratorRef();
    const first = await faculty.advance({ orchestratorRef: ref, cruiseAtMs: t1 }, new AbortController().signal);
    expect(first).toEqual({ status: 'advanced', spawnedChildren: 1 });
    // 跨五分钟时间桶再次巡航时，原任务仍为 running，不应再将 m1 选入 mandates 或创建第二个子任务。
    const second = await faculty.advance({ orchestratorRef: ref, cruiseAtMs: t1 + 600_000 }, new AbortController().signal);
    expect(second).toMatchObject({ status: 'waiting' });
    expect(seenMandates).toEqual([[m1], []]);
    expect(await jobs.list({ kind: FACULTY_CHILD_JOB_KIND, status: 'running' })).toHaveLength(1);
    // 而可重复触发的 concept_mistake 嘱托，在前一个子任务运行中收到新事件时不应被丢弃。
    const mRepeat = factId(stableId('repeat-mistake-mandate'));
    await send(manageStandingDirectiveCommand, 'repeat-mistake-create', {
      action: 'create', id: mRepeat, text: '每次受力出错都复核', match: { kind: 'concept_mistake', domain: '受力' },
    });
    const ev1 = await faculty.advance({
      orchestratorRef: ref, wakeRef: 'wake-attempt-1', cruiseAtMs: t1 + 900_000,
      wakeHint: { beat: 'fast', eventKind: 'workbook.attempt', directiveIds: [mRepeat] },
    }, new AbortController().signal);
    const ev2 = await faculty.advance({
      orchestratorRef: ref, wakeRef: 'wake-attempt-2', cruiseAtMs: t1 + 900_000,
      wakeHint: { beat: 'fast', eventKind: 'workbook.attempt', directiveIds: [mRepeat] },
    }, new AbortController().signal);
    expect(ev1).toEqual({ status: 'advanced', spawnedChildren: 1 });
    expect(ev2).toEqual({ status: 'advanced', spawnedChildren: 1 });
    expect(await jobs.list({ kind: FACULTY_CHILD_JOB_KIND, status: 'running' })).toHaveLength(3);
  }, { postgres: false });
});

