import { expect, it } from 'vitest';
import {
  conceptMaterialSection, projectConceptEvolutionCompression, type EvolutionEvidence,
} from './concept-evolution-compression.ts';

const grant = { purpose: ['storage', 'teaching'] };
const page = (id: string, month = '2026-03'): EvolutionEvidence => ({
  ...grant, at: month + '-01T10:00:00Z', ref: { id, title: '讲义' + id, kind: 'textbook', rev: 2, blockId: 'b' },
  summary: '比较相同时间的位移。第二句话。',
});
const project = (...rows: EvolutionEvidence[]) => projectConceptEvolutionCompression('速度', rows);
function compressed(...rows: EvolutionEvidence[]) {
  const view = project(...rows);
  if (view.mode !== 'compressed') throw new Error('应当激活压缩卡');
  return view;
}

it('counts distinct sources or calendar months, never duplicate links, invalid dates or the number of questions', () => {
  const a = page('a');
  const b = page('b');
  const question = { ...grant, ref: { id: 'q', title: '速度题', kind: 'question' as const } };
  expect(project(a, b, a, question, { ...b, at: '2026-02-31T00:00:00Z' })).toEqual({ mode: 'compact' });
  expect(compressed(a, b, page('c')).active).toHaveLength(3);
  const history = compressed({ ...question, at: a.at }, { ...question, at: page('b', '2025-03').at });
  expect(history.steps.map(step => step.month)).toEqual(['2025-03', '2026-03']);
  expect(history.idea).toEqual({ text: null, canEditInPlace: false });
});

it('keeps the first sentence verbatim and targets the actual pinned block or the fallback textbook', () => {
  const a = page('a', '2025-12');
  const b = page('b');
  expect(compressed(a, b).idea).toEqual({ text: '比较相同时间的位移。', canEditInPlace: true, target: b.ref });
  expect(compressed({ ...a, pin: '先看方向！只看大小会错。' }, b).idea).toMatchObject({ text: '先看方向！', target: a.ref });
  const note: EvolutionEvidence = { ...grant, ref: { id: 'n', title: '我的笔记', kind: 'source' }, pin: '先规定正方向。' };
  expect(compressed(a, b, note).idea).toMatchObject({ text: note.pin, target: b.ref });
});

it('compares explicit symbols and scopes, preserving both citations and at most three ordered steps', () => {
  const rows = ['v', 'u', 'V', 'w', 'x'].map((symbol, i) => ({
    ...page(symbol, '2026-0' + (i + 1)), materialKind: i === 0 ? 'official_syllabus' as const : 'teacher_ppt' as const,
    section: conceptMaterialSection('速度', `速度（${symbol}）：位移与时间之比。考纲：${i ? '选考' : '必考'}。`),
  }));
  const view = compressed(...rows.reverse());
  expect(view.steps).toHaveLength(3);
  const months = view.steps.map(step => step.month);
  expect(months).toEqual([...months].sort());
  expect(view.steps.find(s => s.kind === 'scope')?.text).toContain('必考 ↔ 选考');
  expect(view.steps.find(s => s.kind === 'notation')?.text).toContain('v · 位移与时间之比');
  for (const step of view.steps.filter(s => s.kind !== 'milestone')) {
    expect(step.refs.map(r => r.id)).toEqual(['v', 'x']);
    expect(step.refs.every(r => r.blockId === 'b')).toBe(true);
  }
  expect([...view.settled, ...view.active]).toHaveLength(5);
  expect(conceptMaterialSection('速度', '有人说这题必考。')).toBeUndefined();
});

it('keeps an old mistake active after a guided correction, settles it after independent success and reopens on relapse', () => {
  const old = page('old', '2025-12');
  const mistake: EvolutionEvidence = {
    ...grant, questionId: 'q', ref: { kind: 'mistake', title: '月考', id: 'p#1', paperId: 'p' }, at: old.at, outcome: 'incorrect',
  };
  const question: EvolutionEvidence = {
    ...grant, questionId: 'q', ref: { kind: 'question', id: 'q', title: '速度题' }, at: page('new').at, outcome: 'correct',
  };
  expect(compressed(old, mistake, question).active).toEqual([old.ref, mistake.ref, question.ref]);
  const success = { ...question, independent: true };
  expect(compressed(success, old, mistake, page('new')).settled).toEqual([old.ref, mistake.ref, question.ref]);
  expect(compressed(success, old, { ...mistake, at: page('r', '2026-04').at }).active).toContainEqual(mistake.ref);
});

it.each([
  { purpose: ['storage'] }, { purpose: ['teaching', 'turn_only'] }, { purposePreset: 'save_only' },
  { d06Tier: 'save_only' }, { purposePreset: 'turn_only' }, { purposePreset: 'ephemeral_24h' }, { revoked: true }, { tombstoned: true },
])('drops private evidence before counting, sentence selection, reconciliation and history: %j', denied => {
  const privateRow = { ...page('secret', '2022-01'), ...denied, pin: '不可读' };
  expect(project(page('a'), page('b'), privateRow)).toEqual({ mode: 'compact' });
  const rows = [page('a'), page('b'), page('c')];
  expect(project(...rows, privateRow)).toEqual(project(...rows));
});

it('links separate definition and scope passages, without assuming that missing scope means required', () => {
  const block = (id: string, blockId: string, text: string): EvolutionEvidence => ({
    ...page(id), ref: { ...page(id).ref, blockId }, section: conceptMaterialSection('速度', text),
  });
  const a = block('a', 'definition', '速度（v）：位移与时间之比。');
  const b = block('b', 'symbol', '速度（u）：位移与时间之比。');
  const c = block('c', 'exam', '考纲：选考。');
  expect(compressed(a, b, c).steps.some(step => step.kind === 'scope')).toBe(false);
  const { steps } = compressed(a, b, c, block('a', 'scope', '考纲：不考。'));
  expect(steps.find(step => step.kind === 'scope')?.refs.map(ref => ref.blockId)).toEqual(['exam', 'scope']);
  expect(steps.find(step => step.kind === 'notation')?.refs.map(ref => ref.blockId)).toEqual(['definition', 'symbol']);
});
