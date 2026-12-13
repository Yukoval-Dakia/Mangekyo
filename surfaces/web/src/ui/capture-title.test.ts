import { expect, it } from 'vitest';
import { suggestedCaptureTitle } from './UnifiedCaptureSheet.tsx';

it('粘贴笔记仅取第一行，去掉 H1 中的引用、强调和行内代码标记', () => {
  const text = '\n\r\n> # **高二生物** > *错因* `总结` #\r\n## 一、神经调节\n1. **个体**';
  expect(suggestedCaptureTitle(text)).toBe('高二生物 错因 总结');
  expect(suggestedCaptureTitle('实验观察\n# 第二行')).toBe('实验观察');
  expect(suggestedCaptureTitle('https://example.org/#section')).toBe('https://example.org/#section');
});
