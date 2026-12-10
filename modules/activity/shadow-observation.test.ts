import { describe, expect, it } from 'vitest';
import { artifactAudioResult, audioAssetIds, findAudioAsset } from './views/shadow-observation.ts';
import { shadowObservationInput, shadowObservationFactId } from './views/shadow-observation-values.ts';

const view = { version: 1, id: 'v', revision: 'r1', title: '示范', fallback: 'The river is cold.', sections: [{ id: 's1', title: '段', layout: 'stack', nodes: [{ kind: 'text', id: 'n1', text: '先听示范。' }, { kind: 'asset', id: 'n-audio', label: 'The river is cold.', assetId: 'demo_river', media: 'audio' }, { kind: 'asset', id: 'n-image', label: '图', assetId: 'demo_image', media: 'image' }] }] };

describe('shadow observation references', () => {
  it('只认作品视图里的音频块，并把标签当原句', () => {
    expect(findAudioAsset(view, 'n-audio')).toEqual({ assetId: 'demo_river', label: 'The river is cold.' });
    expect(findAudioAsset(view, 'n-image')).toBeUndefined();
    expect(findAudioAsset(view, 'n-missing')).toBeUndefined();
    expect([...audioAssetIds(view)]).toEqual(['demo_river']);
  });

  it('文字锚定的 shadow 节点可跟读：无 assetId，事实仍不落明文原句之外的任何资产引用', () => {
    const shadowView = { sections: [{ nodes: [{ kind: 'shadow', id: 'n-shadow', label: 'The river is cold.', lang: 'en-US' }] }] };
    const node = findAudioAsset(shadowView, 'n-shadow');
    expect(node).toEqual({ label: 'The river is cold.' });
    expect(node).not.toHaveProperty('assetId');
    expect(JSON.stringify(node)).not.toContain('assetId');
    expect([...audioAssetIds(shadowView)]).toEqual([]);
  });

  it('省略作品版本时按当前版本固定；其他字段必填', () => {
    expect(shadowObservationInput({ mountId: 'M', nodeId: 'n-audio', note: ' 重音靠后 ' })).toEqual({ mountId: 'M', nodeId: 'n-audio', note: '重音靠后' });
    expect(shadowObservationInput({ mountId: 'M', mountRev: 3, nodeId: 'n', note: '' })).toMatchObject({ mountRev: 3, note: '' });
    expect(() => shadowObservationInput({ mountId: 'M', nodeId: 'n', note: 'x'.repeat(241) })).toThrow('240');
    expect(() => shadowObservationInput({ mountId: 'M', mountRev: 0, nodeId: 'n', note: '' })).toThrow('版本');
    expect(() => shadowObservationInput({ mountId: 'M', nodeId: 'n', note: '', extra: 'x' })).toThrow('多余字段');
    expect(() => shadowObservationInput({ mountId: 'M', nodeId: 'n', note: '', sentence: 'The river is cold.' })).toThrow('多余字段');
  });

  it('观察按挂载与音频块确定身份；示范音回执只接受音频类型', () => {
    expect(shadowObservationFactId('M', 'n-audio')).toBe(shadowObservationFactId('M', 'n-audio'));
    expect(shadowObservationFactId('M', 'n-audio')).not.toBe(shadowObservationFactId('M', 'n-other'));
    expect(artifactAudioResult({ mediaType: 'audio/wav', data: 'UklGRQ==' })).toEqual({ mediaType: 'audio/wav', data: 'UklGRQ==' });
    expect(artifactAudioResult({ mediaType: 'image/png', data: 'UklGRQ==' })).toBeUndefined();
    expect(artifactAudioResult({ mediaType: 'audio/wav', data: 'not base64!' })).toBeUndefined();
  });
});
