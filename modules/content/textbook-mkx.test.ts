import { expect, it } from 'vitest';
import { parseTextbookBlockBody } from './views/asset-contract.ts';
import { assetSummary } from './views/asset-display.ts';
import { parseSavePage } from './views/textbook-edits.ts';
import { extractBlockSummaryText, projectElasticTextbook } from './views/textbook-elastic.ts';
import { shelfExcerpt } from './views/textbook-view.ts';

const source = '<Stage><Circle cx={1} cy={1} r={1}/></Stage>';
const fallback = '两杆速度趋同';
const diagram = { kind: 'mkx', source, fallback } as const;
const save = (content: unknown) => parseSavePage({
  ref: 'current_page', expected_rev: 1, patch: [{ op: 'replace_block', target: 'lab', content }],
});

it('validates the same bounded presentation contract on creation and revision', () => {
  expect(parseTextbookBlockBody(diagram)).toEqual(diagram);
  expect(save(diagram)).toMatchObject({ edits: [{ body: diagram }] });
  for (const change of [
    { source: ' ' }, { fallback: '' }, { fallback: source }, { fallback: '图'.repeat(1001) }, { title: '<Sim/>' },
    { source: '<Card>' + '图'.repeat(5500) + '</Card>' }, { source: '<script/>' }, { source: '<Form/>' },
    { source: '<Sim>fetch("x")</Sim>' }, { source: '<Card>答案：3</Card>' }, { source: '<Card title="答案：3"/>' },
    { source: '<Sim>const gradingKey = {expected:3}</Sim>' }, { source: '<Card>@calc_1</Card>' },
    { source: '<Card>assessment_contract</Card>' }, { assessment_contract: {} }, { gradingKey: {} }, { bridgeState: {} },
  ]) {
    const body = { ...diagram, ...change };
    expect(() => parseSavePage({ title: '双杆', blocks: [{ id: 'lab', parentId: null, body }] })).toThrow();
    expect(() => save(body)).toThrow();
  }
});

it('uses only fallback in chapter previews, public assets and steady/pre-exam summaries', () => {
  const text = ['```mkx fallback="' + fallback + '"', '<Stage>[pin:伪图钉]</Stage>', '```'].join('\n');
  for (const body of [diagram, { kind: 'text', text }] as const) {
    const page = { title: '电磁感应与动量', blocks: [{ id: 'lab', parentId: null, body }] };
    expect(assetSummary(page)).toBe(fallback);
    expect(shelfExcerpt(page.blocks)).toBe(fallback);
    expect(extractBlockSummaryText(body)).toBe(fallback);
    for (const preExamCalmShield of [true, false]) {
      const projection = projectElasticTextbook({
        page, asOf: '2026-01-01T00:00:00Z', preExamCalmShield,
        masteryByBlock: { lab: [{ conceptId: 'momentum', state: 'steady' }] },
      });
      expect(projection.blocks[0]?.collapsedInvariantLine).toContain(fallback);
      expect(JSON.stringify(projection)).not.toMatch(/<Stage|mkx|伪图钉/);
    }
  }
});
