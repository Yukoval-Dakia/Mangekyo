import { describe, expect, it } from 'vitest';
import { factId, learnerId, type FactId, type FactSnapshot, type Json, type Revision, type Tick } from '@mangekyo/kernel';
import { foldArchetypeClusters } from '@mangekyo/module-content/views/archetype-folding';
import { foldingInputsFromSnapshots } from './archetype-folding-input.ts';
import { computeFireCredit, projectFireFreshnessEdges } from './fire-credit.ts';
import { applyStrategicBlankDimming, projectCrossDomainMotifs, projectExamDayDecay, projectKnowledgeGraphHubs } from './knowledge-graph-motif.ts';

const id = (tail: string): FactId => factId(`01KMAN11P000000000000000${tail}`);
const learner = learnerId('01KMAN11000000000000000099');
const snap = (fid: FactId, type: string, value: Json): FactSnapshot =>
  ({ ref: { learner, id: fid, rev: 1 as Revision }, type, value, purpose: ['teaching'], accessEpoch: '0' as Tick });
describe('MAN-11 plan: preserved passthrough, FIRe encompasses, motif hub & exam decay', () => {
  it('preserves archetype invariants from snapshots into foldArchetypeClusters', () => {
    const [archId, q1, q2, e1, e2] = [id('01'), id('02'), id('03'), id('04'), id('05')];
    const use = (fid: FactId) => ({ id: fid, rev: 1, accessEpoch: '0' });
    const snapshots=new Map<string,FactSnapshot>([[archId,snap(archId,'content.asset',{kind:'archetype',title:'动量守恒母题',aliases:[],merged_into:null,tags:['invariant:合外力为零'],blocks:[{id:'b1',parentId:null,body:{kind:'text',text:'不变条件：系统动量矢量守恒'}}],})],[q1,snap(q1,'content.asset',{kind:'question',title:'弹性碰撞旧作',promptBlockId:'p1',blocks:[{id:'p1',parentId:null,body:{kind:'text',text:'两球弹性碰撞'}}]})],[q2,snap(q2,'content.asset',{kind:'question',title:'完全非弹性碰撞旧作',promptBlockId:'p1',blocks:[{id:'p1',parentId:null,body:{kind:'text',text:'两球粘连共速'}}]})],[e1,snap(e1,'content.knowledgeEdge',{kind:'instance_of',from:{kind:'question',sourceUse:use(q1)},to:{kind:'archetype',sourceUse:use(archId)},sourceUses:[use(q1),use(archId)],scope:'归属'})],[e2,snap(e2,'content.knowledgeEdge',{kind:'variant_of',from:{kind:'question',sourceUse:use(q1)},to:{kind:'question',sourceUse:use(q2)},sourceUses:[use(q1),use(q2)],scope:'对照',variant:{familyId:'mom',relation:'single_condition',preserved:['水平光滑无外力'],changed:['动能是否守恒'],spoilsNext:'none'}})],]);
    const folded = foldArchetypeClusters(foldingInputsFromSnapshots(snapshots));
    expect(folded.cards[0]?.preservedInvariants).toEqual(['合外力为零', '水平光滑无外力', '系统动量矢量守恒']);
    expect(folded.contrastPairs?.[0]?.changedCondition).toBe('动能是否守恒');
  });
  it('propagates FIRe credit on encompasses only (never shares_motif, never promotes to observed)', () => {
    const edges=[{edgeId:'e-enc',fromConceptId:'adv',toConceptId:'base',kind:'encompasses'as const,verified:true,weight:0.8},{edgeId:'e-motif',fromConceptId:'adv',toConceptId:'bio',kind:'shares_motif'as const,verified:true,weight:1},];
    const summary=computeFireCredit({edges,pendingReviews:{base:1,bio:1},evidence:[{submissionId:'s1',conceptId:'adv',outcome:'correct',helpLevel:'independent',stepIds:['建模']}],});
    expect(summary.credits.map(c => [c.prereqConceptId, c.promotesToObserved])).toEqual([['base', false]]);
    expect(projectFireFreshnessEdges(summary, edges)).toMatchObject([{ edgeId: 'e-enc', kind: 'encompasses', promotesToObserved: false }]);
  });
  it('enforces cross-domain motif gates, hub filters, exam decay calm shield, and strategic blank dimming', () => {
    const hubs=projectKnowledgeGraphHubs([{id:'c1',entityKind:'concept'as const},{id:'a1',entityKind:'archetype'as const},{id:'m1',entityKind:'method'as const},],'archetype');
    expect([hubs.counts, hubs.nodes.map(n => n.id)]).toEqual([{ all: 3, concept: 1, archetype: 1, method: 1 }, ['a1']]);

    const motifs=projectCrossDomainMotifs([{id:'phy',title:'RC 充放电',entityKind:'archetype',discipline:'物理',notesCount:2},{id:'bio',title:'血糖负反馈',entityKind:'archetype',discipline:'生物',independentCount:1},{id:'empty',title:'未学经济学',entityKind:'concept',discipline:'经济',notesCount:0},],[{id:'ok',kind:'shares_motif',fromId:'phy',toId:'bio',motifBridge:{sharedSkeleton:'指数趋近稳态',analogyBreakdown:'生理存在激素饱和阈值',disciplines:['物理','生物']}},{id:'no-break',kind:'shares_motif',fromId:'phy',toId:'bio',motifBridge:{sharedSkeleton:'稳态',analogyBreakdown:' ',disciplines:['物理','生物']}},{id:'ungrounded',kind:'shares_motif',fromId:'phy',toId:'empty',motifBridge:{sharedSkeleton:'均衡',analogyBreakdown:'经济含预期博弈',disciplines:['物理','经济']}},],);
    expect([motifs.preseededCatalogCount,motifs.motifs.length,motifs.rejected.map(r=>[r.edgeId,r.reason])]).toEqual([0,1,[['no-break','missing_analogy_breakdown'],['ungrounded','insufficient_grounded_disciplines']],]);

    const decay=projectExamDayDecay([{id:'n1',title:'导数',status:'steady',retrievability:0.9,crossingAt:'2026-12-10T00:00:00Z'},{id:'n2',title:'未测',status:'unknown',retrievability:null},{id:'n3',title:'压轴放弃',status:'fragile',retrievability:0.4,strategicState:'capped'},],'2026-12-15T00:00:00Z','2026-12-05T00:00:00Z',);
    expect([decay.calmShieldActive, decay.crossingBeforeTargetCount, decay.nodes[1]?.projectedRetrievability]).toEqual([false, 1, null]);
    const shield = projectExamDayDecay([{ id: 'n1', title: '导数', status: 'fading', retrievability: 0.65 }], '2026-12-06T12:00:00Z', '2026-12-05T00:00:00Z');
    expect([shield.calmShieldActive, shield.alertTone]).toEqual([true, 'calm']);
    const dimmed = applyStrategicBlankDimming([{ id: 'n3' }, { id: 'n1' }], [{ scopeId: 'n3', tier: 'capped' }]);
    expect(dimmed).toMatchObject([{ visualRole: 'strategic_blank', dimmed: true, strategicLabel: '战略留白' }, { visualRole: 'active', dimmed: false }]);
  });
  it('MAN-171 refuses to invent stabilityDays: missing真值 yields honest null projection, never 21/7/3 pseudo-precision', () => {
    const honest = projectExamDayDecay(
      [
        { id: 'steady', title: '已稳但无真值', status: 'steady', retrievability: 0.9 },
        { id: 'fading', title: '回落但无真值', status: 'fading', retrievability: 0.75 },
        { id: 'fragile', title: '薄弱但无真值', status: 'fragile', retrievability: 0.5 },
      ],
      '2026-12-15T00:00:00Z', '2026-12-05T00:00:00Z',
    );
    expect(honest.nodes.map(n => [n.id, n.projectedRetrievability, n.projectedStatus, n.willCrossBeforeTarget])).toEqual([
      ['steady', null, 'unknown', false], ['fading', null, 'unknown', false], ['fragile', null, 'unknown', false],
    ]);
    expect([honest.crossingBeforeTargetCount, honest.alertTone]).toEqual([0, 'calm']);
  });
  it('MAN-171 keeps the honest crossingAt back-derivation and explicit stabilityDays passthrough untouched', () => {
    const derived = projectExamDayDecay(
      [{ id: 'n1', title: '导数', status: 'steady', retrievability: 0.9, crossingAt: '2026-12-10T00:00:00Z' }],
      '2026-12-15T00:00:00Z', '2026-12-05T00:00:00Z',
    );
    expect([derived.nodes[0]?.projectedRetrievability, derived.nodes[0]?.projectedStatus]).toEqual([0.5, 'fragile']);
    const explicit = projectExamDayDecay(
      [{ id: 'n1', title: '导数', status: 'steady', retrievability: 0.9, crossingAt: '2026-12-10T00:00:00Z', stabilityDays: 40 }],
      '2026-12-15T00:00:00Z', '2026-12-05T00:00:00Z',
    );
    expect([explicit.nodes[0]?.projectedRetrievability, explicit.nodes[0]?.projectedStatus]).toEqual([0.75, 'fading']);
    const subThreshold = projectExamDayDecay(
      [{ id: 'n1', title: '导数', status: 'steady', retrievability: 0.6, crossingAt: '2026-12-10T00:00:00Z' }],
      '2026-12-15T00:00:00Z', '2026-12-05T00:00:00Z',
    );
    expect(subThreshold.nodes[0]?.projectedRetrievability).toBeNull();
  });
});
