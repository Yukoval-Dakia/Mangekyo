import { expect, it } from 'vitest';
import {
  HOMING_WINDOW_MS, matchRecentFragments, projectRecentHomedFragments, recentLearningFragments,
} from './recent-fragment-homing.ts';

const now = Date.parse('2026-12-12T12:00:00Z');
const grant = ['storage', 'teaching'];
const concept = {
  id: 'speed', title: '速度', aliases: ['velocity'], linkedIds: new Set(['a', 'doc']),
  absorbedIds: new Set<string>(), discipline: '物理',
};
const material = (id: string, age = 0, other = {}) => ({
  id, type: 'activity.textMaterial', purpose: grant,
  data: { title: id === 'a' ? '黑板' : '速度例题', text: '位移与时间', savedAt: new Date(now - age).toISOString(), ...other },
});
const first = material('a', HOMING_WINDOW_MS);
const last = material('b');
const doc = { id: 'doc', type: 'activity.intakeDocument', purpose: grant, data: { materialId: 'b', purposePreset: 'learning' } };
type Input = Parameters<typeof recentLearningFragments>[0] extends ReadonlyMap<string, infer T> ? T : never;
function project(rows: Input[], target = concept) {
  const recent = recentLearningFragments(new Map(rows.map(row => [row.id, row])), now);
  return projectRecentHomedFragments(matchRecentFragments([target], recent).get(target.id));
}

it('MAN-129 两端都包含，双重关联和交入凭据只计一次，按交入时间升序', () => {
  expect(project([last, doc, first])?.items.map(i => i.id)).toEqual(['a', 'b']);
  expect(project([last, doc])).toBeNull();
  expect(project([last, material('a', HOMING_WINDOW_MS + 1)])).toBeNull();
  expect(project([first, material('b', -1)])).toBeNull();
  expect(project([first, last], { ...concept, absorbedIds: new Set(['b']) })).toBeNull();
  expect(project([first, material('b', 0, { handledAt: '2026-12-12' })])).toBeNull();
  expect(project([first, material('b', 0, { subject: '化学' })])).toBeNull();
  expect(project([first, material('b', 0, { title: 'Velocity 例题' })])).not.toBeNull();
});

it('无边的同名概念不跨学科猜测', () => {
  const rows = recentLearningFragments(new Map([['b', last]]), now);
  expect(matchRecentFragments([concept, { ...concept, id: 'reaction', discipline: '化学' }], rows).size).toBe(0);
});

it.each([
  { purposePreset: 'save_only' }, { purposePreset: 'turn_only' }, { privacyProfile: 'turn-only:abc' },
  { retention: 'ephemeral_24h' }, { revoked: true }, { archived: true }, { tombstoned: true },
  { expiresAt: new Date(now).toISOString() }, { expiresAtMs: now - 1 }, { turnOnly: true },
])('不读取隐私原件内容 %j', flags => {
  const hidden = {
    ...last, data: {
      ...last.data, ...flags,
      get title(): string { throw new Error('读取了标题'); },
      get text(): string { throw new Error('读取了正文'); },
    },
  };
  expect(project([first, hidden, doc])).toBeNull();
});
it('没有教学授权、凭据未明确获准或原件已撤权都不归束', () => {
  for (const purpose of [['storage'], ['teaching', 'turn-only:abc'], ['teaching', 'ephemeral_24h']]) {
    expect(project([first, { ...last, purpose }, doc])).toBeNull();
  }
  for (const purposePreset of [undefined, 'save_only', 'turn_only', 'ephemeral_24h']) {
    expect(project([first, last, { ...doc, data: { materialId: 'b', purposePreset } }])).toBeNull();
  }
  expect(project([first, { ...last, archived: true }, doc])).toBeNull();
  expect(project([first, { ...last, revoked: true }, doc])).toBeNull();
  expect(project([first, { ...last, tombstoned: true }, doc])).toBeNull();
  expect(project([first, doc])).toBeNull();
});

it('口述采用已确认的原话，跳过推测与补注', () => {
  const voice = {
    id: 'v', type: 'capture.source', purpose: grant, data: {
      recordedAt: new Date(now).toISOString(), kind: 'voice', transcriptConfirmed: true,
      unit: { title: '速度困惑', blocks: [
        { body: { status: 'known', layer: 'annotation', text: '补注' } },
        { body: { status: 'known', layer: 'source', text: '为什么有方向？' } },
      ] },
    },
  };
  expect(project([first, voice])?.items[1]).toMatchObject({ title: '速度困惑', excerpt: '为什么有方向？', kind: '口述' });
});
