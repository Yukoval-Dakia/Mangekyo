import { describe, expect, it, vi } from 'vitest';
import { recallStudyCandidates } from '../../../../executors/memory-engine/retrieve.ts';
import { createPythonDeriverHost, type PythonDeriverHost } from '../../../../executors/python-deriver/host.ts';
import { factId, type Revision } from '@mangekyo/kernel/host-api';
import { deletionWatermark } from '../../../../kernel/src/lifecycle.ts';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { assetType } from '@mangekyo/module-content/views/asset-contract';
import { knowledgeEdgeType } from '@mangekyo/module-content/views/knowledge-edge';
import { questionStateId, questionStateType } from '@mangekyo/module-content/views/question-state';
import { forecastType } from '@mangekyo/module-learner/views/retention';
import { extractTodaySignalsFromC5 } from '@mangekyo/module-plan/views/today-c5-signals';
import { seedDerivationSlot, seedStudioFact } from '../../companion/test/fixtures/studio-pg.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { openIqdb } from '../iqdb.ts';
import { createLearnerContextAssembler } from '../learner-context.ts';

describe('MAN-50: iqdb cognition@6.1 ranked_probes + C5 B6 + cognitive PPR', () => {
  it('feeds graph edges, discipline kli_profile, and exam_horizon_days to cognition@6.1 and consumes ranked_probes infoGain', async () => {
    const realPy = createPythonDeriverHost();
    const captured: { deriver: string; input: Record<string, unknown> }[] = [];
    const spyHost: PythonDeriverHost = {
      async derive(deriver, input, options) {
        captured.push({ deriver, input: input as Record<string, unknown> });
        return realPy.derive(deriver, input, options);
      },
      warmup: () => realPy.warmup(),
      close: () => realPy.close(),
    };
    try {
      await withLearnerDatabase(studioLearner, async db => {
        const cHist = factId(stableId('m50-iqdb', 'c-hist'));
        const cMath = factId(stableId('m50-iqdb', 'c-math'));
        const cSub = factId(stableId('m50-iqdb', 'c-sub'));
        const q1 = factId(stableId('m50-iqdb', 'q1'));
        const q2 = factId(stableId('m50-iqdb', 'q2'));
        const eEncomp = factId(stableId('m50-iqdb', 'e-encomp'));
        const eConf = factId(stableId('m50-iqdb', 'e-conf'));
        const eT1 = factId(stableId('m50-iqdb', 'e-t1'));
        const eT2 = factId(stableId('m50-iqdb', 'e-t2'));
        const examRule = factId(stableId('m50-iqdb', 'exam'));
        const futureDate = new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10);

        await studioHost(db).lockedTx(tx =>
          tx.withLearnerWrite(async tick => {
            await seedStudioFact(tx, tick, cHist, assetType, {
              kind: 'concept', title: '近代史纲要', subject: '历史',
            }, ['storage', 'teaching']);
            await seedStudioFact(tx, tick, cMath, assetType, {
              kind: 'concept', title: '复合函数求导', subject: '数学',
            }, ['storage', 'teaching']);
            await seedStudioFact(tx, tick, cSub, assetType, {
              kind: 'concept', title: '链式求导子步骤', subject: '数学',
            }, ['storage', 'teaching']);
            const mkQ = async (id: ReturnType<typeof factId>, title: string, prompt: string) => {
              await seedStudioFact(tx, tick, id, assetType, {
                kind: 'question', title, promptBlockId: 'p1', blocks: [{ id: 'p1', parentId: null, body: { kind: 'text', text: prompt } }],
              }, ['storage', 'teaching']);
              await seedStudioFact(tx, tick, await questionStateId(id), questionStateType, {
                questionId: id, restrictions: [], last: null, recheck: 0,
              }, ['storage', 'teaching']);
            };
            await mkQ(q1, '复合函数求导练习 1', '求 sin(x^2) 的导数');
            await mkQ(q2, '近代史辨析题 1', '简述洋务运动与戊戌变法的异同');
            const mkEdge = (
              id: ReturnType<typeof factId>, kind: string, fromId: ReturnType<typeof factId>, toId: ReturnType<typeof factId>,
            ) => seedStudioFact(tx, tick, id, knowledgeEdgeType, {
              kind, from: { kind: 'concept', sourceUse: { id: fromId, rev: 1, accessEpoch: '0' } },
              to: { kind: 'concept', sourceUse: { id: toId, rev: 1, accessEpoch: '0' } },
              sourceUses: [{ id: fromId, rev: 1, accessEpoch: '0' }, { id: toId, rev: 1, accessEpoch: '0' }],
            }, ['storage', 'teaching']);
            await mkEdge(eEncomp, 'encompasses', cMath, cSub);
            await mkEdge(eConf, 'confuses_with', cHist, cMath);
            await mkEdge(eT1, 'targets_concept', q1, cMath);
            await mkEdge(eT2, 'targets_concept', q2, cHist);
            await seedStudioFact(tx, tick, examRule, 'plan.rule', {
              kind: 'exam', date: futureDate, title: '期末诊断考',
            }, ['storage', 'teaching']);
          }),
        );

        const iqdb = openIqdb(
          db, false, async () => { throw new Error('unused'); }, undefined, undefined, undefined, undefined, { pythonHost: spyHost },
        );
        const wm = await studioHost(db).snapshot(tx => deletionWatermark(tx));
        const res = await iqdb.proposals({
          requestId: 'm50-req-1',
          need: '复合函数求导与近代史纲要诊断',
          coverage: ['复合函数求导', '近代史纲要'],
          conceptIds: [cMath, cHist],
          durationMinutes: 20,
        }, wm);

        expect('selectionPlan' in res).toBe(true);
        if (!('selectionPlan' in res)) throw new Error('expected selectionPlan');
        expect(res.selectionPlan?.deriverStatus).toEqual({ kind: 'ok', methodVersion: 'cognition@6.1' });
        expect(captured).toHaveLength(1);
        expect(captured[0]!.deriver).toBe('learner/cognition@6.1');
        const cg = captured[0]!.input.concept_graph as {
          nodes: { kc_id: string; kli_profile: string }[];
          edges: { kind: string }[];
        };
        const nodeById = new Map(cg.nodes.map(n => [n.kc_id, n.kli_profile]));
        expect(nodeById.get(cHist)).toBe('memory_discrimination');
        expect(nodeById.get(cMath)).toBe('procedural_fluency');
        expect(cg.edges.map(e => e.kind).sort()).toEqual(['confuses_with', 'encompasses']);
        const constraints = captured[0]!.input.constraints as { exam_horizon_days?: number; deadlines: unknown[] };
        expect(constraints.exam_horizon_days).toBeGreaterThan(8);
        expect(constraints.deadlines.length).toBeGreaterThanOrEqual(1);

        expect(res.selectionPlan?.selected.length).toBeGreaterThanOrEqual(1);
        expect(typeof res.selectionPlan?.selected[0]?.infoGain).toBe('number');
        expect(res.selectionPlan!.selected[0]!.infoGain!).toBeGreaterThan(0);
      }, { postgres: false });
    } finally {
      await realPy.close();
    }
  });

  it('MAN-203 shares one multi-purpose scan with the watermark without spending the 160 context slots on raw turns', async () => {
    await withLearnerDatabase(studioLearner, async db => {
      const host = studioHost(db);
      await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
        await seedStudioFact(tx, tick, 'pref-visible', 'learner.preference', { text: '先画图' });
        await seedStudioFact(tx, tick, 'pref-research', 'learner.preference', { text: '补一条出处' }, ['background-research']);
        await seedStudioFact(tx, tick, 'pref-hidden', 'learner.preference', { text: '不应显示' }, ['storage']);
      }));
      await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
        for (let i = 0; i < 161; i++) {
          await seedStudioFact(tx, tick, 'turn-' + i, 'activity.studyTurn', { answer: '最近作答' });
        }
      }));
      await host.lockedTx(tx => tx.withLearnerWrite(tick =>
        seedStudioFact(tx, tick, 'private-turn', 'activity.studyTurn', { answer: '不应显示' }, ['storage']),
      ));
      await host.snapshot(async tx => {
        const queries = vi.spyOn(tx, 'query');
        const result = await createLearnerContextAssembler(tx).assemble({
          surface: 'copilot', privacyProfile: 'standard', purposeMask: ['teaching', 'background-research', 'teaching'],
          recipientCheck: async () => true, now: '2026-12-07T10:00:00Z', timeZone: 'Asia/Shanghai',
        });
        const preferences = result.blocks.find(b => b.id === 'B2')?.renderedText;
        expect(preferences).toContain('先画图');
        expect(preferences).toContain('补一条出处');
        expect(result.blocks.find(b => b.id === 'B7')?.renderedText).toContain('最近作答');
        expect(result.watermark).toMatchObject([{ stale: true, latestRawTick: '2' }]);
        expect(result.omissions).toContainEqual({ blockId: 'B2', cause: 'save_only', count: 1 });
        expect(JSON.stringify(result)).not.toContain('不应显示');
        const sharedReads = queries.mock.calls.filter(([, params]) =>
          Array.isArray(params?.[1]) && params[1].includes('learner.preference') && Array.isArray(params[2]),
        );
        expect(sharedReads).toHaveLength(1);
        expect(sharedReads[0]?.[1]?.[2]).toEqual(['teaching', 'background-research', 'all']);
      });
    }, { postgres: false });
  });

  it('injects C5 B6 runtime signals within copilot budget, triggers Today fatigue, and enforces gates', async () => {
    await withLearnerDatabase(studioLearner, async db => {
      const c1 = factId(stableId('m50-b6', 'c1'));
      const basisAtt = factId(stableId('m50-b6', 'att1'));
      const holdFact = factId(stableId('m50-b6', 'hold1'));

      await studioHost(db).lockedTx(tx =>
        tx.withLearnerWrite(async tick => {
          await seedStudioFact(tx, tick, c1, assetType, { kind: 'concept', title: '电磁感应' }, ['storage', 'teaching']);
          await seedStudioFact(tx, tick, basisAtt, 'activity.workbookAttempt', {
            paperId: stableId('m50-b6', 'p1'), submittedAt: '2026-12-07T08:00:00Z', feedback: [],
          }, ['storage', 'teaching']);
          await seedDerivationSlot(tx, tick, {
            id: stableId('m50-b6', 'cog-slot'), slotType: 'learner.cognition', slotKey: 'global',
            deriver: 'learner/cognition@6.1', pending: 'none',
            value: {
              kind: 'value',
              value: {
                method_version: 'cognition@6.1',
                stopping_signal: {
                  stop_recommended: true, reason: 'fatigue_early_stop', fatigue_kind: 'rush',
                  due_count: 1, high_uncertainty_count: 2, exam_urgent_count: 1,
                },
                beliefs_v2: [{
                  kc_id: c1, state: 'observed', probability: 0.78, r_now: 0.76,
                  control_state: { cramming_risk: true, dominant_error_stage: 'modeling', exam_urgency: 0.6 },
                  env_policy: {
                    knowledge_form: 'procedure', local_scale: 'expanded', micro_response: 'hint',
                    explanation_depth: 'minimal_contrast', representation_shift: true, action: 'representation_shift',
                  },
                }],
              },
            },
            manifest: {
              version: 1, learner: studioLearner, purpose: 'teaching', gatherTick: tick,
              inputs: [{ kind: 'fact', id: basisAtt, rev: 1 as Revision, accessEpoch: '0', mode: 'following' }],
            },
          });
        }),
      );

      const now = '2026-12-07T10:00:00.000Z';
      const [copilotCtx, todayCtx, turnOnlyCtx] = await studioHost(db).snapshot(async tx => {
        const asm = createLearnerContextAssembler(tx);
        return Promise.all([
          asm.assemble({
            surface: 'copilot', privacyProfile: 'standard', purposeMask: ['teaching'],
            recipientCheck: async () => true, now, timeZone: 'Asia/Shanghai',
          }),
          asm.assemble({
            surface: 'today', privacyProfile: 'standard', purposeMask: ['teaching'],
            recipientCheck: async () => true, now, timeZone: 'Asia/Shanghai',
          }),
          asm.assemble({
            surface: 'copilot', privacyProfile: 'turn_only', purposeMask: ['teaching'],
            recipientCheck: async () => true, now, timeZone: 'Asia/Shanghai',
          }),
        ]);
      });

      const b6Copilot = copilotCtx.blocks.find(b => b.id === 'B6');
      expect(b6Copilot).toBeDefined();
      const b6Text = b6Copilot!.items.map(i => i.text).join('\n');
      expect(b6Text).toContain('fatigue_early_stop');
      expect(b6Text).toContain('cramming_risk');
      expect(b6Text).toContain('dominant_error_stage');
      expect(b6Text).toContain('env_policy');
      expect(b6Copilot!.estimatedTokens).toBeLessThanOrEqual(150);

      const todaySignals = extractTodaySignalsFromC5(todayCtx);
      expect(todaySignals.fatigue).toEqual({ kind: 'rush' });
      expect(todaySignals.cognitionCues.length).toBeGreaterThanOrEqual(4);

      expect(turnOnlyCtx.blocks.find(b => b.id === 'B6')?.items ?? []).toEqual([]);

      // Memory hold on basis fact blocks B6 cognition leak and logs held omission.
      await studioHost(db).lockedTx(tx =>
        tx.withLearnerWrite(async tick => {
          await seedStudioFact(tx, tick, holdFact, 'companion.memoryHold', {
            held: true, target: basisAtt, reason: '隐私暂存',
          }, ['storage', 'teaching']);
        }),
      );
      const heldCtx = await studioHost(db).snapshot(tx =>
        createLearnerContextAssembler(tx).assemble({
          surface: 'copilot', privacyProfile: 'standard', purposeMask: ['teaching'],
          recipientCheck: async () => true, now, timeZone: 'Asia/Shanghai',
        }),
      );
      expect(heldCtx.blocks.find(b => b.id === 'B6')?.items ?? []).toEqual([]);
      expect(extractTodaySignalsFromC5(heldCtx).fatigue).toBeNull();
      expect(heldCtx.omissions.some(o => o.blockId === 'B6' && o.cause === 'held')).toBe(true);
    }, { postgres: false });
  });

  it('only carries a recognized subtype from a projected forecast that recommends a fatigue stop', async () => {
    await withLearnerDatabase(studioLearner, async db => {
      const host = studioHost(db);
      const basis = factId(stableId('m182-forecast', 'attempt'));
      const base = { stop_recommended: true, reason: 'fatigue_early_stop' };
      const cases = [
        { signal: { ...base, fatigue_kind: 'slow' }, fatigue: { kind: 'slow' } },
        { signal: base, fatigue: null },
        { signal: { ...base, fatigue_kind: 'other' }, fatigue: null },
        { signal: { ...base, reason: 'all_clear', fatigue_kind: 'rush' }, fatigue: null },
        { signal: { ...base, stop_recommended: false, fatigue_kind: 'rush' }, fatigue: null },
      ];
      await host.lockedTx(tx => tx.withLearnerWrite(tick => seedStudioFact(tx, tick, basis, assetType, {
        kind: 'concept', title: '受力分析',
      }, ['storage', 'teaching'])));
      for (const [index, { signal, fatigue }] of cases.entries()) {
        const id = stableId('m182-forecast', String(index));
        await host.lockedTx(tx => tx.withLearnerWrite(tick => seedDerivationSlot(tx, tick, {
          id, slotType: forecastType, slotKey: id, deriver: 'learner/retention-forecast@1', pending: 'none',
          value: {
            kind: 'value',
            value: { method: { id: 'cognition', version: '6.1' }, estimate: { stoppingSignal: signal } },
          },
          manifest: {
            version: 1, learner: studioLearner, purpose: 'teaching', gatherTick: tick,
            inputs: [{ kind: 'fact', id: basis, rev: 1 as Revision, accessEpoch: '0', mode: 'following' }],
          },
        })));
        const context = await host.snapshot(tx => createLearnerContextAssembler(tx).assemble({
          surface: 'today', privacyProfile: 'standard', purposeMask: ['teaching'],
          recipientCheck: async () => true, now: '2026-12-07T10:00:00Z', timeZone: 'Asia/Shanghai',
        }));
        expect(extractTodaySignalsFromC5(context).fatigue).toEqual(fatigue);
      }
    }, { postgres: false });
  });

  it('recallStudyCandidates auto-consumes effective cognition@6.1 slots for 15-step cognitive PPR and skips held slots', async () => {
    await withLearnerDatabase(studioLearner, async db => {
      const anchor = factId(stableId('m50-ppr', 'anchor'));
      const solid = factId(stableId('m50-ppr', 'solid'));
      const fragile = factId(stableId('m50-ppr', 'fragile'));
      const eSolid = factId(stableId('m50-ppr', 'e-solid'));
      const eFrag = factId(stableId('m50-ppr', 'e-frag'));

      await studioHost(db).lockedTx(tx =>
        tx.withLearnerWrite(async tick => {
          await seedStudioFact(tx, tick, anchor, assetType, { kind: 'concept', title: '力学综合' }, ['storage', 'teaching']);
          await seedStudioFact(tx, tick, solid, assetType, { kind: 'concept', title: '稳固子概念' }, ['storage', 'teaching']);
          await seedStudioFact(tx, tick, fragile, assetType, { kind: 'concept', title: '遗忘高危子概念' }, ['storage', 'teaching']);
          const mkE = (id: ReturnType<typeof factId>, toId: ReturnType<typeof factId>) =>
            seedStudioFact(tx, tick, id, knowledgeEdgeType, {
              kind: 'encompasses',
              from: { kind: 'concept', sourceUse: { id: anchor, rev: 1, accessEpoch: '0' } },
              to: { kind: 'concept', sourceUse: { id: toId, rev: 1, accessEpoch: '0' } },
              sourceUses: [{ id: anchor, rev: 1, accessEpoch: '0' }, { id: toId, rev: 1, accessEpoch: '0' }],
            }, ['storage', 'teaching']);
          await mkE(eSolid, solid);
          await mkE(eFrag, fragile);
          await seedDerivationSlot(tx, tick, {
            id: stableId('m50-ppr', 'fc-solid'), slotType: forecastType, slotKey: solid,
            deriver: 'learner/retention-forecast@1', pending: 'none',
            value: {
              kind: 'value',
              value: {
                method: { id: 'cognition', version: '6.1' },
                input: { target: { dimensions: { kcId: solid } } },
                estimate: { kind: 'probabilistic', probability: 0.95, masteryProb: 0.96, controlState: { cramming_risk: false } },
              },
            },
            manifest: {
              version: 1, learner: studioLearner, purpose: 'teaching', gatherTick: tick,
              inputs: [{ kind: 'fact', id: solid, rev: 1 as Revision, accessEpoch: '0', mode: 'following' }],
            },
          });
          await seedDerivationSlot(tx, tick, {
            id: stableId('m50-ppr', 'fc-fragile'), slotType: forecastType, slotKey: fragile,
            deriver: 'learner/retention-forecast@1', pending: 'none',
            value: {
              kind: 'value',
              value: {
                method: { id: 'cognition', version: '6.1' },
                input: { target: { dimensions: { kcId: fragile } } },
                estimate: {
                  kind: 'probabilistic', probability: 0.22, masteryProb: 0.30,
                  controlState: { cramming_risk: true, exam_urgency: 0.8 },
                },
              },
            },
            manifest: {
              version: 1, learner: studioLearner, purpose: 'teaching', gatherTick: tick,
              inputs: [{ kind: 'fact', id: fragile, rev: 1 as Revision, accessEpoch: '0', mode: 'following' }],
            },
          });
        }),
      );

      const titles: Record<string, string> = { [anchor]: '力学综合', [solid]: '稳固子概念', [fragile]: '遗忘高危子概念' };
      const recalled = await studioHost(db).snapshot(tx =>
        recallStudyCandidates(tx, { query: '', anchors: [anchor] }, {
          held: new Set<string>(),
          openCandidate: async () => undefined,
          openNode: async id => titles[id] ? {
            id, concept: true, label: titles[id], witnesses: [{ id, rev: 1, epoch: '0', type: assetType }],
          } : undefined,
          openEdge: async id => [{ id, rev: 1, epoch: '0', type: knowledgeEdgeType }],
        }),
      );
      expect(recalled.ppr.steps).toBe(15);
      expect(recalled.ppr.maxRowSumError).toBeLessThan(1e-12);
      expect(recalled.items.length).toBeGreaterThanOrEqual(2);
      // Fragile neighbor must rank strictly ahead of equidistant solid neighbor via cognition@6.1 PPR weights!
      expect(recalled.items[0]!.concepts).toContain(fragile);
    }, { postgres: false });
  });
});
