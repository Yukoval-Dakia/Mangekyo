import { expect, it } from 'vitest';
import { compileConceptArtifact } from './concept-visual.ts';
import { normalizeArtifact, operationLocks, validateArtifact, verifyArtifactSecurityAndBindings } from './index.ts';

const range = { kind: 'range', id: 'volume', label: '已加入', unit: 'mL', values: [0, 1, 2], initial: 0 };
const valve = { kind: 'stepTarget', id: 'valve', label: '开阀', source: 'volume', x: 80, y: 60 };
const scene = {
  kind: 'scene', id: 'apparatus', label: '器材', description: '开阀后读数。', width: 220, height: 180, objects: [valve],
};
const artifact = (version, ...nodes) => ({
  version, id: 'experiment', revision: 'r1', title: '操作实验', fallback: '记录加入的体积。',
  sections: [{ id: 'bench', title: '实验台', layout: 'stack', nodes }],
});
const interaction = {
  version: 1, logic: { id: 'experiment-phase', revision: 'r1' },
  inputs: [{ id: 'phase', values: ['predict', 'experiment'] }],
  operations: [{ target: 'volume', input: 'phase', equals: 'experiment', unavailable: '先提交预测。' }],
};

it('only a prediction from the current mount revision unlocks the experiment', () => {
  const view = { ...artifact(1, range, scene), interaction };
  expect(validateArtifact(view)).toMatchObject({ ok: true });
  const mount = { mountId: 'activity', stateRev: 2 };
  const state = {
    version: 1, ...mount, artifactId: view.id, revision: view.revision, logic: interaction.logic, inputs: { phase: 'experiment' },
  };
  expect(operationLocks(view, mount).has('volume')).toBe(true);
  expect(operationLocks(view, mount, { ...state, stateRev: 1 }).has('volume')).toBe(true);
  expect(operationLocks(view, mount, state).has('volume')).toBe(false);
});

const text = { kind: 'text', id: 'body', text: '观察图解' };
const v2 = artifact(2, text);
it.each([artifact(1, range, text), v2])('accepts standalone v$version visuals after transport', view => {
  expect(compileConceptArtifact(JSON.parse(JSON.stringify(view)))).toMatchObject({ id: view.id, version: view.version });
});

it.each([
  ['unhandled step target', artifact(1, range, scene)],
  ['host interaction', { ...artifact(1, range), interaction }],
  ['malformed bindings', { ...v2, calcBindings: {} }],
  ['answer capture', { ...v2, capture: { slots: [{ id: 'answer', label: '答案', kind: 'text' }] } }],
  ['submission', artifact(2, { id: 'send', kind: 'action', intent: 'submit', inputs: [], label: '提交' })],
])('rejects %s on concept pages', (_, view) => {
  expect(compileConceptArtifact(view)).toBeUndefined();
});

it('rejects event handlers and oversized drawings', () => {
  const unsafe = { ...scene, objects: [{ ...valve, onClick: 'run()' }] };
  expect(validateArtifact(artifact(1, range, unsafe)).ok).toBe(false);
  const scenes = Array.from({ length: 8 }, (_, i) => ({
    ...scene, id: 'scene-' + i,
    objects: Array.from({ length: 65 }, (_, j) => ({ kind: 'label', id: 'label-' + i + '-' + j, x: 1, y: 1, text: '刻度' })),
  }));
  expect(validateArtifact(artifact(1, ...scenes)).error).toMatch(/objects budget/);
});

it('rechecks sandbox scripts and rejects leaked assessment contracts', () => {
  const raw = artifact(2, {
    kind: 'micro_canvas', id: 'mc1', label: '画布', svg: '<svg><circle r="4"/></svg>', script: 'bridge.setState({ a: 1 })',
  });
  const result = normalizeArtifact(raw);
  expect(result.ok).toBe(true);
  expect(verifyArtifactSecurityAndBindings(result.view)).toEqual({ ok: true });
  result.view.sections[0].nodes[0].script = 'fetch("https://evil.example")';
  expect(verifyArtifactSecurityAndBindings(result.view).ok).toBe(false);
  expect(normalizeArtifact({ ...raw, assessment_contract: { rubric: 'secret' } }).ok).toBe(false);
});
