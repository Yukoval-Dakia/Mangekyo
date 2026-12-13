// @vitest-environment happy-dom
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { mountComponent } from './__tests__/dom-harness';
import * as transport from './api';
import { MaterialOriginal, type IntakeMetadata } from './intake';

afterEach(() => { vi.restoreAllMocks(); });

const saved: IntakeMetadata = {
  id: 'A'.repeat(26), title: '物理草图', revision: 1, purposePreset: 'save_only',
  text: '', fullText: null, characterCount: 0, truncated: false, corrected: false,
  original: { name: 'sketch.png', mediaType: 'image/png', size: 100, sha256: 'a'.repeat(64) },
  extraction: {
    method: 'learner', status: 'failed', error: '按所选用途仅保留原件，未安排识别。',
    warnings: [], pages: null, truncated: false, characterCount: 0,
  },
  intakeStatus: 'ready', canRetryVision: false,
};

async function savedPhotoText(visionRecipient?: string) {
  vi.spyOn(transport, 'api').mockImplementation(async path => path === '/intake/options' ? { visionRecipient } : { items: [] });
  const view = await mountComponent(<MaterialOriginal id={saved.id} receipt={saved} />);
  try {
    return view.container.textContent;
  } finally {
    await view.unmount();
  }
}

it.each([
  '127.0.0.1', 'localhost', '[::1]', '::1', '0.0.0.0', '10.1.2.3', '172.31.1.2', '192.168.2.1', '169.254.1.2',
  '[fd01::1]', '[fe80::1]', 'gateway.local',
])('MAN-329 旧版识别提示不显示 %s 或内部路由', async host => {
  const text = await savedPhotoText(`${host} · auto/vision-v4.1-flash`);
  expect(text).toContain('会用当前设置的图片识别模型读取原件。');
  expect(text).not.toContain(host);
  expect(text).not.toContain('auto/');
});

it.each([
  ['当前设置的图片识别模型（vision-v4.1-flash）', '会用当前设置的图片识别模型（vision-v4.1-flash）读取原件。'],
  ['vision.example.org · auto/reader', '会把原件发送到 vision.example.org，由 reader 识别。'],
  ['[2606:4700::1] · reader', '会把原件发送到 [2606:4700::1]，由 reader 识别。'],
  [undefined, '暂时无法识别图片'],
])('MAN-329 按识别设置 %s 说明原件去向或不可用状态', async (recipient, expected) => {
  expect(await savedPhotoText(recipient)).toContain(expected);
});

it.each([
  { pageCount: 1, intakeStatus: 'ready' },
  { pageCount: 3, intakeStatus: 'ready' },
  { pageCount: 1, intakeStatus: 'failed' },
] as const)('仅保存 $pageCount 页照片（回执 $intakeStatus）时，每个原图页签都说明未安排识别', fields => {
  const receipt = { ...saved, ...fields };
  const { pageCount } = receipt;
  const html = renderToStaticMarkup(<MaterialOriginal id={receipt.id} receipt={receipt} />);
  for (let page = 1; page <= pageCount; page++) {
    const label = pageCount === 1 ? '原图' : `第 ${page} 页`;
    expect(html).toContain(`aria-label="${label}（仅存原图）"`);
  }
  expect(html.match(/data-tone="neutral">仅存原图/g)).toHaveLength(pageCount);
  expect(html).not.toContain('识别失败');
  expect(html).not.toContain('识别中');
  expect(html).not.toContain('没有自动识别出文字');
  expect(html).toContain('原件已保存');
  expect(html).toContain('用于学习并识别');
});

it.each(['vision', 'vision_llm'] as const)('%s 识别失败时保留红色页签、重试和补字引导', method => {
  const receipt: IntakeMetadata = {
    ...saved, purposePreset: 'learning', intakeStatus: 'failed', canRetryVision: true, retryableVisionPages: [1],
    extraction: { ...saved.extraction, method, error: '无法读取图片' },
  };
  const html = renderToStaticMarkup(<MaterialOriginal id={receipt.id} receipt={receipt} />);
  expect(html).toContain('aria-label="原图（识别失败）"');
  expect(html).toContain('data-tone="danger">识别失败');
  expect(html).toContain('重试第 1 页');
  expect(html).toContain('没有自动识别出文字');
  expect(html).toContain('手动补充或更正文字');
});
