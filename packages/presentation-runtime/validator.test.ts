import { describe, expect, it } from 'vitest';
import {
  artifactLimits,
  bool,
  choice,
  id as idSchema,
  list,
  literal,
  num,
  obj,
  union,
  word,
  type Artifact,
} from '@mangekyo/contracts/presentation';
import {
  checkBudget,
  checkShape,
  classifyArtifactPedagogicalRole,
  drawingStroke,
  submittedInputIds,
  validateArtifact,
  validateInteractiveArtifactV1,
} from './validator.ts';

function makeValidV1Artifact(overrides: Partial<Artifact> = {}): Artifact {
  return {
    version: 1,
    id: 'art-v1',
    revision: 'r1',
    title: '杠杆平衡实验',
    fallback: '调节力臂观察力矩变化',
    sections: [
      {
        id: 'sec-main',
        title: '探索区',
        layout: 'stack',
        nodes: [
          { kind: 'text', id: 'intro', text: '拖动滑块改变力臂长度。' },
          { kind: 'steps', id: 'guide', items: ['先预测结果', '再拖动验证'] },
          { kind: 'range', id: 'arm', label: '力臂', unit: 'cm', values: [1, 2, 3], initial: 0 },
          { kind: 'curve', id: 'torque', label: '力矩', source: 'arm', unit: 'N·m', values: [2, 4, 6] },
          {
            kind: 'compare',
            id: 'cmp',
            label: '预测对比',
            source: 'arm',
            unit: 'N·m',
            learnerCurve: { label: '你的预测', values: [2, 3, 6] },
            verifiedCurve: { label: '核验曲线', values: [2, 4, 6] },
            lockPrediction: true,
          },
          {
            kind: 'scene',
            id: 'fig',
            label: '示意图',
            description: '显示力臂与读数',
            width: 320,
            height: 200,
            objects: [
              { kind: 'polygon', id: 'tri', points: [{ x: 0, y: 0 }, { x: 20, y: 0 }, { x: 10, y: 20 }], fill: 'ink', stroke: 'none' },
              { kind: 'line', id: 'bar', points: [{ x: 10, y: 10 }, { x: 100, y: 10 }], stroke: 'ink' },
              {
                kind: 'rect',
                id: 'weight',
                x: { source: 'arm', values: [10, 20, 30] },
                y: 20,
                width: 12,
                height: { source: 'arm', values: [5, 10, 15] },
                fill: 'liquid',
                stroke: 'ink',
              },
              { kind: 'label', id: 'lbl', x: 5, y: 5, text: '支点' },
              { kind: 'reading', id: 'rd', x: 30, y: 30, source: 'arm' },
              { kind: 'stepTarget', id: 'st', x: 40, y: 40, label: '加一格', source: 'arm' },
            ],
          },
          { kind: 'stepControl', id: 'sc', label: '单步前进', target: 'st' },
          {
            kind: 'selection',
            id: 'beats-a',
            label: '节拍 A',
            layout: 'beats',
            items: [{ id: 'b1', label: '1' }, { id: 'b2', label: '2' }],
            tail: '',
            selected: ['b1'],
          },
          {
            kind: 'selection',
            id: 'beats-b',
            label: '节拍 B',
            layout: 'beats',
            items: [{ id: 'b3', label: '1' }, { id: 'b4', label: '2' }],
            tail: '',
            selected: [],
          },
          { kind: 'listen', id: 'aud', label: '试听', lanes: ['beats-a', 'beats-b'], bpm: 120 },
          { kind: 'note', id: 'memo', label: '笔记' },
          { kind: 'asset', id: 'pic', label: '配图', assetId: 'img-1', media: 'image' },
          { kind: 'shadow', id: 'read-aloud', label: 'Force times lever arm equals torque.', lang: 'en-US' },
          { kind: 'action', id: 'act-submit', label: '提交', inputs: ['arm', 'beats-a', 'memo'], intent: 'submit' },
        ],
      },
    ],
    interaction: {
      version: 1,
      logic: { id: 'prediction-phase', revision: 'r1' },
      inputs: [{ id: 'phase', values: ['predict', 'experiment'] }],
      operations: [{ target: 'cmp', input: 'phase', equals: 'experiment', unavailable: '先提交预测' }],
    },
    ...overrides,
  };
}

describe('checkShape', () => {
  it('validates primitives, enums, literals, arrays, objects, and oneOf variants', () => {
    expect(checkShape(literal('ok'), 'ok', 'v')).toBeUndefined();
    expect(checkShape(literal('ok'), 'no', 'v')).toContain('expected ok');

    expect(checkShape(choice('a', 'b'), 'a', 'v')).toBeUndefined();
    expect(checkShape(choice('a', 'b'), 'c', 'v')).toContain('expected a|b');
    expect(checkShape(choice('a', 'b'), 123, 'v')).toContain('expected a|b');

    expect(checkShape(bool, true, 'v')).toBeUndefined();
    expect(checkShape(bool, 'true', 'v')).toContain('expected boolean');

    expect(checkShape(num(0, 10), 5, 'v')).toBeUndefined();
    expect(checkShape(num(0, 10), Number.NaN, 'v')).toContain('outside permitted range');
    expect(checkShape(num(0, 10), 11, 'v')).toContain('outside permitted range');

    expect(checkShape(word(4), 'abcd', 'v')).toBeUndefined();
    expect(checkShape(word(4), '', 'v')).toContain('invalid text');
    expect(checkShape(word(4), 'abcde', 'v')).toContain('invalid text');
    expect(checkShape(idSchema, 'BadId', 'v')).toContain('invalid text');

    const arrSchema = list(num(1, 5), 2, 1);
    expect(checkShape(arrSchema, [1, 2], 'v')).toBeUndefined();
    expect(checkShape(arrSchema, [], 'v')).toContain('invalid list length');
    expect(checkShape(arrSchema, [1, 2, 3], 'v')).toContain('invalid list length');
    expect(checkShape(arrSchema, [1, 9], 'v')).toContain('v[1]');

    const objSchema = {
      ...obj({ req: word(8) }),
      properties: { req: word(8), opt: bool },
      required: ['req'],
    };
    expect(checkShape(objSchema, { req: 'hi' }, 'v')).toBeUndefined();
    expect(checkShape(objSchema, 'nope', 'v')).toContain('expected object');
    expect(checkShape(objSchema, { req: 'hi', extra: 1 }, 'v')).toContain('unexpected property extra');
    expect(checkShape(objSchema, {}, 'v')).toContain('missing req');
    expect(checkShape(objSchema, { req: 'hi', opt: 'bad' }, 'v')).toContain('v.opt');

    const variantSchema = union(
      obj({ kind: literal('a'), x: num(0, 1) }),
      obj({ kind: literal('b'), y: bool }),
    );
    expect(checkShape(variantSchema, { kind: 'a', x: 1 }, 'v')).toBeUndefined();
    expect(checkShape(variantSchema, { kind: 'a', x: 9 }, 'v')).toContain('v.x');
    expect(checkShape(variantSchema, { kind: 'z' }, 'v')).toContain('does not match');
  });
});

describe('checkBudget', () => {
  it('enforces nesting, nodes, objects, points, assets, textUnits, and values limits', () => {
    expect(checkBudget({ ok: true })).toBeUndefined();

    // Nesting > 24
    let deep: unknown = 'leaf';
    for (let i = 0; i < 26; i++) deep = { next: deep };
    expect(checkBudget(deep)).toContain('nesting budget');

    // Nodes budget
    expect(checkBudget({ nodes: Array.from({ length: artifactLimits.nodes + 1 }, () => 1) })).toContain('nodes budget');

    // Objects budget
    expect(checkBudget({ objects: Array.from({ length: artifactLimits.objects + 1 }, () => 1) })).toContain('objects budget');

    // Points via curve.values and compare curves
    expect(checkBudget({ kind: 'curve', values: Array.from({ length: artifactLimits.points + 1 }, () => 0) })).toContain('points budget');
    expect(
      checkBudget({
        kind: 'compare',
        learnerCurve: { values: Array.from({ length: 2050 }, () => 0) },
        verifiedCurve: { values: Array.from({ length: 2050 }, () => 1) },
      }),
    ).toContain('points budget');

    // Assets budget (>4)
    expect(
      checkBudget(Array.from({ length: artifactLimits.assets + 1 }, () => ({ kind: 'asset' }))),
    ).toContain('assets budget');

    // Text units budget
    expect(checkBudget('x'.repeat(artifactLimits.textUnits + 1))).toContain('textUnits budget');

    // Values budget
    expect(checkBudget(Array.from({ length: artifactLimits.values + 1 }, () => 0))).toContain('values budget');
  });
});

describe('drawingStroke', () => {
  it('extracts a single visible public stroke and rejects invalid shapes', () => {
    const validStroke: Artifact = {
      version: 1,
      id: 'stroke-1',
      revision: 'r1',
      title: '第一笔',
      fallback: '画一条直线',
      drawingId: 'draw-1',
      sections: [
        {
          id: 's1',
          title: '画布',
          layout: 'stack',
          nodes: [
            {
              kind: 'scene',
              id: 'sc1',
              label: '笔画',
              description: '从左到右',
              width: 200,
              height: 200,
              objects: [{ kind: 'line', id: 'l1', points: [{ x: 0, y: 0 }, { x: 100, y: 100 }], stroke: 'ink' }],
            },
          ],
        },
      ],
    };
    const extracted = drawingStroke(validStroke);
    expect(extracted?.line.id).toBe('l1');
    expect(validateArtifact(validStroke).ok).toBe(true);

    const { drawingId: _omitDrawingId, ...withoutDrawingId } = validStroke;
    expect(drawingStroke(withoutDrawingId)).toBeUndefined();
    expect(
      drawingStroke({
        ...validStroke,
        sections: [
          {
            ...validStroke.sections[0]!,
            nodes: [
              {
                ...(validStroke.sections[0]!.nodes[0] as Extract<Artifact['sections'][0]['nodes'][0], { kind: 'scene' }>),
                objects: [{ kind: 'line', id: 'l1', points: [{ x: 0, y: 0 }, { x: 100, y: 100 }], stroke: 'none' }],
              },
            ],
          },
        ],
      }),
    ).toBeUndefined();

    // Invalid drawingId artifact fails validateArtifact
    const badDrawing = makeValidV1Artifact({ drawingId: 'draw-bad' });
    const res = validateArtifact(badDrawing);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('drawingId requires one scene');
  });
});

describe('validateArtifact, classifyArtifactPedagogicalRole, validateInteractiveArtifactV1, submittedInputIds', () => {
  it('accepts a complete valid v1 artifact and classifies roles + submitted inputs', () => {
    const art = makeValidV1Artifact();
    expect(validateArtifact(art)).toEqual({ ok: true, view: art });
    expect(classifyArtifactPedagogicalRole(art)).toBe('graded_practice');
    expect(validateInteractiveArtifactV1(art).ok).toBe(true);
    expect([...submittedInputIds(art)]).toEqual(['arm', 'beats-a', 'memo']);
  });

  it('distinguishes intuition_demo from graded_practice and rejects non-answerable v1 interactive', () => {
    const demo: Artifact = {
      version: 1,
      id: 'demo-1',
      revision: 'r1',
      title: '演示',
      fallback: '纯演示',
      sections: [
        {
          id: 's1',
          title: '说明',
          layout: 'stack',
          nodes: [{ kind: 'text', id: 't1', text: '仅展示概念' }],
        },
      ],
    };
    expect(validateArtifact(demo).ok).toBe(true);
    expect(classifyArtifactPedagogicalRole(demo)).toBe('intuition_demo');
    expect(submittedInputIds(demo).size).toBe(0);
    const v1Check = validateInteractiveArtifactV1(demo);
    expect(v1Check.ok).toBe(false);
    if (!v1Check.ok) expect(v1Check.error).toContain('answerable selection or range');
  });

  it('rejects duplicate IDs and invalid host interaction gates', () => {
    const dup = makeValidV1Artifact();
    dup.sections[0]!.nodes.push({ kind: 'text', id: 'intro', text: 'dup' });
    const dupRes = validateArtifact(dup);
    expect(dupRes.ok).toBe(false);
    if (!dupRes.ok) expect(dupRes.error).toContain('duplicate ID intro');

    const dupHostInput = makeValidV1Artifact({
      interaction: {
        version: 1,
        logic: { id: 'prediction-phase', revision: 'r1' },
        inputs: [{ id: 'phase', values: ['a', 'a'] }],
        operations: [],
      },
    });
    expect(validateArtifact(dupHostInput).ok).toBe(false);

    const badGateTarget = makeValidV1Artifact({
      interaction: {
        version: 1,
        logic: { id: 'prediction-phase', revision: 'r1' },
        inputs: [{ id: 'phase', values: ['predict', 'experiment'] }],
        operations: [{ target: 'intro', input: 'phase', equals: 'experiment', unavailable: 'locked' }],
      },
    });
    expect(validateArtifact(badGateTarget).ok).toBe(false);
  });

  it('rejects invalid bindings on range, action, curve, compare, selection, scene, stepControl, and listen', () => {
    // Non-increasing range
    const badRange = makeValidV1Artifact();
    (badRange.sections[0]!.nodes[2] as { values: number[] }).values = [1, 3, 2];
    expect(validateArtifact(badRange).ok).toBe(false);

    // Action pointing to text node
    const badAction = makeValidV1Artifact();
    (badAction.sections[0]!.nodes[13] as { inputs: string[] }).inputs = ['intro'];
    expect(validateArtifact(badAction).ok).toBe(false);

    // Compare with identical curves
    const identicalCompare = makeValidV1Artifact();
    (identicalCompare.sections[0]!.nodes[4] as { learnerCurve: { values: number[] } }).learnerCurve.values = [2, 4, 6];
    expect(validateArtifact(identicalCompare).ok).toBe(false);

    // Missing stepControl target
    const badStep = makeValidV1Artifact();
    (badStep.sections[0]!.nodes[6] as { target: string }).target = 'missing-target';
    expect(validateArtifact(badStep).ok).toBe(false);

    // Selection with unknown selected id
    const badSel = makeValidV1Artifact();
    (badSel.sections[0]!.nodes[7] as { selected: string[] }).selected = ['ghost'];
    expect(validateArtifact(badSel).ok).toBe(false);

    // Scene rect negative height
    const badRect = makeValidV1Artifact();
    const sceneNode = badRect.sections[0]!.nodes[5] as Extract<Artifact['sections'][0]['nodes'][0], { kind: 'scene' }>;
    (sceneNode.objects[2] as { height: number }).height = -5;
    expect(validateArtifact(badRect).ok).toBe(false);

    // Listen with duplicate lanes
    const badListen = makeValidV1Artifact();
    (badListen.sections[0]!.nodes[9] as { lanes: string[] }).lanes = ['beats-a', 'beats-a'];
    expect(validateArtifact(badListen).ok).toBe(false);
  });
});
