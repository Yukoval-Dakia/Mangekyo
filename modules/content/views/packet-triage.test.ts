import { expect, it } from 'vitest';
import { runPacketTriage } from './packet-triage.ts';

it('clusters layout and OCR variants without masking changed quantities, conditions or errata', () => {
  const stem = '已知物体沿直线运动，初速度为12.5米每秒，求经过10秒后的位移。';
  const items = [
    '1. ' + stem, '２、' + stem.replace('物体', '物 体\n'), stem.replace('速度', '速速度'),
    stem.replace('12.5', '12.6'), stem.replace('12.5', '-12.5'), stem.replace('后', '前'), stem, stem,
  ].map((text, i) => ({ id: String(i), stem: text, referenceAnswer: i === 6 ? 'B' : 'A' }));
  const input = {
    packetId: 'p', title: 'set', items,
    verifierResults: { '7': { missingCondition: true, evidenceTrace: 'source' } },
  };
  const result = runPacketTriage(input);
  expect(result.selective.map(row => row.duplicateOfId)).toEqual([null, '0', '0', null, null, null, null]);
  expect(result.selective.map(row => row.clusterSize)).toEqual([3, 3, 3, 1, 1, 1, 1]);
  const vectors = items.map((item, i) => ({ ...item, embedding: i === 2 ? [0, 1] : [1, 0] }));
  expect(runPacketTriage({ ...input, items: vectors }).selective[2]?.duplicateOfId).toBeNull();
  expect(result.errataMines.map(row => row.id)).toEqual(['7']);
  expect(result.selective[2]?.similarity).toBeLessThan(1);
  expect(runPacketTriage({ ...input, shingleThreshold: 1 }).selective[2]?.duplicateOfId).toBeNull();
});

it('does not read decimals, exponents or a label prefix as interchangeable item numbers', () => {
  const items = ['1.5 + x²', '2.5+x²', '1.5+x2', '1.5+x²'].map((stem, i) => ({
    stem, id: String(i), numberLabel: stem.slice(0, 2),
  }));
  const rows = runPacketTriage({ packetId: 'p', title: 'set', items }).selective;
  expect(rows.map(row => row.duplicateOfId)).toEqual([null, null, null, '0']);
});

it.each([
  ['2、3的最大公约数是多少？', '4、3的最大公约数是多少？'],
  ['1、2、3的平均数是多少？', '5、2、3的平均数是多少？'],
  ['１、 ２、３的平均数是多少？', '５、 ２、３的平均数是多少？'],
])('keeps the first quantity in %s distinct from %s', (a, b) => {
  const items = [a, b].map((stem, i) => ({ stem, id: String(i), numberLabel: `第${i + 1}题` }));
  const rows = runPacketTriage({ packetId: 'p', title: 'set', items }).selective;
  expect(rows.map(row => row.duplicateOfId)).toEqual([null, null]);
});
