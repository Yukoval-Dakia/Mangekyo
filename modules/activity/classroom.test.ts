import { describe, expect, it } from 'vitest';
import { factId, type Revision } from '@mangekyo/kernel';
import {
  applyHandoutPatch,
  freezeHandoutArchive,
  recordHandoutQuestionAnswer,
  updateHandoutArtifactState,
} from './commands/classroom/handout.ts';
import { transitionClassroom } from './commands/classroom/transition.ts';
import { classroomPrompt, seedClassroom } from './views/classroom.ts';
import { classroomFact, classroomReply, classroomStart, classroomTurn } from './views/classroom-values.ts';
import {
  assertSafeArtifactView,
  buildHandoutFromDrafts,
  ClassroomConflict,
  ClassroomValidationError,
  handoutBlockToTextbookBlock,
  parseHandoutDocument,
  projectPublicHandout,
} from './views/classroom-handout.ts';

const sampleArtifact={version:2,id:'optics_demo',revision:'r1',title:'全反射临界角',fallback:'入射角超过临界角时发生全反射。',sections:[{id:'s1',title:'光路',layout:'stack',nodes:[{kind:'text',id:'n1',text:'拖动角度观察折射。'}]}],};

describe('Classroom 2.0 Handout domain & freeze rules', () => {
  it('投影课堂主题与时长，旧首课标记不写回事实', () => {
    const state = seedClassroom(classroomStart({ topic: '全反射', minutes: 20 }), factId('01K00000000000000000000000'));
    const prompt = classroomPrompt('start', state);
    expect(prompt).not.toContain('不内置随堂测、预测检查或答案揭示');
    expect(prompt).toContain('全反射');
    expect(prompt).toContain('20 分钟');
    expect(classroomFact({ ...state, isDay1FirstLesson: true })).toEqual(state);
    expect(classroomTurn({ mode: 'chat', evidence: [], blockId: 'blk-1' })).toMatchObject({ mode: 'chat', blockId: 'blk-1' });
    expect(classroomReply(JSON.stringify({ message: '开讲', steps: ['直觉', '真题'] })).steps).toHaveLength(2);
  });

  it('allows patching unpresented blocks while strictly freezing presented/answered/archived blocks', () => {
    const doc=buildHandoutFromDrafts([{id:'b1',kind:'explanation',title:'直觉建立',markdown:'先看现象。'},{id:'b2',kind:'question',title:'随堂真题',snapshot:{prompt:'1+1=?',kind:'short-answer'},gradingKey:{expected:'2',explanation:'基本加法。'},
        },{id:'b3',kind:'artifact',title:'互动图解',view:sampleArtifact},],{presentFirst:true},
    );

    // Anti-spoiler: public projection strips gradingKey before answering
    const pub = projectPublicHandout(doc);
    expect(pub.blocks[1]?.kind === 'question' && 'gradingKey' in pub.blocks[1]).toBe(false);

    // Patching unpresented b2/b3 succeeds
    const patched=applyHandoutPatch(doc,[{op:'insert',afterBlockId:'b1',block:{id:'b1_ext',kind:'explanation',title:'反例补讲',markdown:'注意边界条件。'}},{op:'skip',targetBlockId:'b3'},],'active',
    );
    expect(patched.handout.blocks.map(b => b.id)).toEqual(['b1', 'b1_ext', 'b2', 'b3']);
    expect(patched.handout.blocks[3]?.status).toBe('skipped');

    // Hard-reject mutating presented block b1
    expect(()=>applyHandoutPatch(patched.handout,[{op:'replace',targetBlockId:'b1',block:{kind:'explanation',title:'篡改',markdown:'x'}}],'active',
      ),
    ).toThrow(ClassroomConflict);
    expect(() => applyHandoutPatch(patched.handout, [{ op: 'delete', targetBlockId: 'b1' }], 'active')).toThrow(ClassroomConflict);

    // Answer question b2 -> freezes status='answered', then rejects insert BEFORE b2 or mutation OF b2
    const answered=recordHandoutQuestionAnswer(patched.handout,'b2',{answer:'2',submissionRef:{id:factId('01K00000000000000000000001'),rev:1 as Revision},submittedAt:'2026-12-05T00:00:00.000Z',});
    expect(answered.block.status).toBe('answered');
    expect(answered.block.answerState?.result).toBe('correct');
    expect(()=>applyHandoutPatch(answered.handout,[{op:'insert',afterBlockId:'b1',block:{kind:'explanation',title:'插队',markdown:'x'}}],'active',
      ),
    ).toThrow(ClassroomConflict);
    expect(() => applyHandoutPatch(answered.handout, [{ op: 'skip', targetBlockId: 'b2' }], 'active')).toThrow(ClassroomConflict);

    // A previously saved V2 can be archived, but neither edited nor re-created.
    const withState = answered.handout;
    expect(() => updateHandoutArtifactState(withState, 'b3', { theta: 42 })).toThrow('仅供回看');
    const block = { kind: 'artifact' as const, view: sampleArtifact, title: '历史' };
    expect(() => applyHandoutPatch(doc, [{ op: 'insert', block }], 'active')).toThrow('仅供回看');
    const archived = freezeHandoutArchive(withState, '2026-12-05T00:10:00.000Z');
    expect(archived.archivedSnapshot?.rev).toBe(withState.rev);
    expect(() => updateHandoutArtifactState(archived, 'b3', { theta: 45 })).toThrow(ClassroomConflict);
    expect(() => applyHandoutPatch(archived, [{ op: 'insert', block: { kind: 'explanation', title: '后改', markdown: 'x' } }], 'archived'),
    ).toThrow(ClassroomConflict);

    // Direct archive from active without forced extra probes
    const seeded = seedClassroom(classroomStart({ topic: '全反射', minutes: 15 }), factId('01K00000000000000000000002'), undefined, withState,
    );
    const archivedRoom = transitionClassroom(seeded, 'archive', factId('01K00000000000000000000003'));
    expect(archivedRoom.status).toBe('archived');
    expect(archivedRoom.handout?.archivedSnapshot).toBeDefined();
  });

  it('maps explanation and GenUI 2.0 artifact blocks cleanly to Textbook blocks and enforces fail-closed security & validation', () => {
    const doc=buildHandoutFromDrafts([{id:'e1',kind:'explanation',title:'要点',markdown:'核心结论。'},{id:'a1',kind:'artifact',title:'图解',view:sampleArtifact},{id:'q1',kind:'question',title:'审题检验',snapshot:{prompt:'求极值点',kind:'short-answer',masterFirst30s:{problemEye:'先看定义域',candidateOpenings:['求导'],temptingDeadEnd:{trap:'忘检验边界',retreatSignal:'端点值更大'},
          },},gradingKey:{expected:'x=1',explanation:'导数为零处。'},},]);
    expect(handoutBlockToTextbookBlock(doc.blocks[0]!).body).toMatchObject({ kind: 'text' });
    expect(handoutBlockToTextbookBlock(doc.blocks[1]!).body).toEqual({
      kind: 'interaction',
      view: expect.objectContaining({ id: 'optics_demo' }),
    });
    const withBridge = parseHandoutDocument(JSON.parse(JSON.stringify({
      ...doc, blocks: doc.blocks.map(b => b.id === 'a1' ? { ...b, bridgeState: { theta: 41.8, n: 1.5 } } : b),
    })));
    expect(() => updateHandoutArtifactState(withBridge, 'a1', { theta: 0 })).toThrow('仅供回看');
    expect(handoutBlockToTextbookBlock(withBridge.blocks[1]!).body).toMatchObject({ kind: 'interaction', view: { id: 'optics_demo' },
      bridgeState: { theta: 41.8, n: 1.5 },
    });

    // Pre-submit anti-spoiler: strips both gradingKey and snapshot.masterFirst30s until answered
    const pubBefore = projectPublicHandout(doc);
    expect(pubBefore.blocks[2]?.kind === 'question' ? pubBefore.blocks[2].snapshot.masterFirst30s : 'bad').toBeUndefined();
    const afterAnswer=recordHandoutQuestionAnswer(doc,'q1',{answer:'x=1',submissionRef:{id:factId('01K00000000000000000000009'),rev:1 as Revision},submittedAt:'2026-12-05T00:00:00.000Z',});
    const pubAfter = projectPublicHandout(afterAnswer.handout);
    expect(pubAfter.blocks[2]?.kind === 'question' ? pubAfter.blocks[2].snapshot.masterFirst30s?.problemEye : undefined).toBe('先看定义域');

    const explanation = { id: 'e', kind: 'text', text: 'eval() 的入参是一段待解释的字符串。' };
    expect(assertSafeArtifactView({ ...sampleArtifact, sections: [{ id: 's', nodes: [explanation] }] }))
      .toMatchObject({ sections: [{ nodes: [explanation] }],
    });
    expect(() => assertSafeArtifactView({ ...sampleArtifact, sections: [{ id: 's', nodes: [{ id: 'c', kind: 'micro_canvas', script: 'eval()' }] }] }),
    )
      .toThrow(/sandbox/);
    expect(() => assertSafeArtifactView({ version: 99, id: 'x', title: 'y', sections: [] })).toThrow(ClassroomValidationError);
    expect(() => assertSafeArtifactView({ ...sampleArtifact, assessment_contract: { key: 'secret' } })).toThrow(ClassroomValidationError);

    // Malformed patch ops throw ClassroomValidationError (HTTP 400), never uncaught TypeError
    expect(() => applyHandoutPatch(doc, [{ op: 'insert' } as never], 'active')).toThrow(ClassroomValidationError);
    expect(() => applyHandoutPatch(doc, [{ op: 'bogus' } as never], 'active')).toThrow(ClassroomValidationError);
    expect(() => applyHandoutPatch(doc, [{ op: 'delete' } as never], 'active')).toThrow(ClassroomValidationError);
    expect(() => applyHandoutPatch(doc, [], 'active')).toThrow(ClassroomValidationError);
  });
});
