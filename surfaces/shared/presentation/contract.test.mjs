import { test } from 'vitest';
import assert from 'node:assert/strict';
import { normalizeArtifact, operationLocks, presentationCatalog, validateArtifact, verifyArtifactSecurityAndBindings } from './index.ts';

const artifact = {
  version: 1, id: 'experiment', revision: 'r1', title: '操作实验', fallback: '记录加入的体积。',
  sections: [{ id: 'bench', title: '实验台', layout: 'stack', nodes: [
    { kind: 'range', id: 'volume', label: '已加入', unit: 'mL', values: [0, 1, 2], initial: 0 },
    { kind: 'scene', id: 'apparatus', label: '器材', description: '开阀后读数。', width: 220, height: 180,
      objects: [{ kind: 'stepTarget', id: 'valve', label: '开阀', source: 'volume', x: 80, y: 60 }] },
    { kind: 'action', id: 'record', label: '记录读数', intent: 'explore', inputs: ['volume'] },
  ] }],
  interaction: {
    version: 1, logic: { id: 'experiment-phase', revision: 'r1' },
    inputs: [{ id: 'phase', values: ['predict', 'experiment'] }],
    operations: [{ target: 'volume', input: 'phase', equals: 'experiment', unavailable: '先提交预测。' }],
  },
};

test('the generated experiment and its catalog survive JSON round trips', () => {
  const view = JSON.parse(JSON.stringify(artifact));
  assert.deepEqual(validateArtifact(view), { ok: true, view });
  assert.deepEqual(JSON.parse(JSON.stringify(presentationCatalog.schema)), presentationCatalog.schema);
});

test('the host unlocks the same experiment after accepting the prediction', () => {
  const mount = { mountId: 'activity', stateRev: 2 };
  const state = {
    version: 1, ...mount, artifactId: artifact.id, revision: artifact.revision,
    logic: artifact.interaction.logic, inputs: { phase: 'experiment' },
  };
  assert.equal(operationLocks(artifact, mount).has('volume'), true);
  assert.equal(operationLocks(artifact, mount, { ...state, stateRev: 1 }).has('volume'), true);
  assert.equal(operationLocks(artifact, mount, state).has('volume'), false);
});

test('malformed and oversized drawings are rejected before rendering', () => {
  const invalid = structuredClone(artifact);
  invalid.sections[0].nodes[1].objects[0].onClick = 'run()';
  assert.equal(validateArtifact(invalid).ok, false);
  const oversized = structuredClone(artifact);
  const scene = oversized.sections[0].nodes[1];
  oversized.sections[0].nodes.push(...Array.from({ length: 8 }, (_, index) => ({
    ...scene, id: 'scene-' + index,
    objects: Array.from({ length: 65 }, (_, object) => ({
      kind: 'label', id: 'label-' + index + '-' + object, x: 1, y: 1, text: '刻度',
    })),
  })));
  assert.match(validateArtifact(oversized).error, /objects budget/);
});

test('compare node enforces shared range, prediction gate and points budget', () => {
  const cmp = structuredClone(artifact);
  cmp.sections[0].nodes.push({
    kind: 'compare', id: 'counter', label: '均速反例', source: 'volume', unit: 'km/h',
    learnerCurve: { label: '直接平均', values: [45, 45, 45] },
    verifiedCurve: { label: '时间加权', values: [45, 50, 52] }, lockPrediction: true,
  });
  assert.equal(validateArtifact(cmp).ok, false);
  cmp.interaction.operations.push({ target: 'counter', input: 'phase', equals: 'experiment', unavailable: '先锁预测。' });
  assert.equal(validateArtifact(cmp).ok, true);
  const mount = { mountId: 'm1', stateRev: 1 };
  const state = { version: 1, ...mount, artifactId: cmp.id, revision: cmp.revision, logic: cmp.interaction.logic, inputs: { phase: 'experiment' } };
  assert.equal(operationLocks(cmp, mount).has('counter'), true);
  assert.equal(operationLocks(cmp, mount, state).has('counter'), false);
  const same = structuredClone(cmp); same.sections[0].nodes.at(-1).verifiedCurve.values = [45, 45, 45];
  assert.equal(validateArtifact(same).ok, false);
  const huge = structuredClone(cmp); huge.sections[0].nodes.at(-1).learnerCurve.values = Array(4097).fill(1);
  assert.match(validateArtifact(huge).error, /points budget/);
});

test('GenUI 2.0 normalizeArtifact and verifyArtifactSecurityAndBindings enforce v2 contract and CSP', () => {
  const sha = 'a'.repeat(64);
  const raw = {
    id: 'epiphany-v2', title: '二次函数图像', extraMeta: 'ignored',
    predictGate: { prompt: '先预测开口方向', skippable: true },
    calcBindings: [{ handle: '@calc_pts', artifactId: 'a1', artifactRev: 1, outputSha256: sha, producer: 'python_calculation_sandbox', mediaKind: 'series_json', frozenAtIso: '2026-12-05T00:00:00Z' }],
    sections: [{
      id: 'sec1', title: '探索', layout: 'stack', nodes: [
        { kind: 'topology', id: 'g1', label: '概念图', layout: 'dag', nodes: [{ id: 'n1', label: '顶点' }], edges: [] },
        { kind: 'linkedText', id: 't1', label: '精读', format: 'prose', paragraphs: ['开口向上'], segments: [{ spanId: 's1', text: '开口' }] },
        { kind: 'micro_canvas', id: 'mc1', label: '实验画布', svg: '<svg><circle r="4"/></svg>', script: 'bridge.setState({ a: 1 })', calcHandles: ['@calc_pts'] },
      ],
    }],
  };
  const norm = normalizeArtifact(raw);
  assert.equal(norm.ok, true);
  assert.equal(norm.view.version, 2);
  assert.equal(norm.view.sections[0].nodes[0].kind, 'graph');
  assert.equal(norm.view.sections[0].nodes[1].kind, 'annotatedText');
  assert.ok(norm.warnings.length >= 4);
  assert.deepEqual(verifyArtifactSecurityAndBindings(norm.view), { ok: true });
  assert.equal(normalizeArtifact({ ...raw, assessment_contract: { rubric: 'secret' } }).ok, false);
  const badCsp = structuredClone(norm.view);
  badCsp.sections[0].nodes[2].script = 'fetch("https://evil.example")';
  assert.equal(verifyArtifactSecurityAndBindings(badCsp).ok, false);
  const badCoords = structuredClone(norm.view);
  badCoords.sections[0].nodes[0].nodes[0].x = 10;
  assert.equal(verifyArtifactSecurityAndBindings(badCoords).ok, false);
});
