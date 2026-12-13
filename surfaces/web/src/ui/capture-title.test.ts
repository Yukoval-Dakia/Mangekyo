import { expect, it } from 'vitest';
import { suggestedCaptureTitle } from './UnifiedCaptureSheet.tsx';

it('粘贴笔记仅取第一行，去掉 H1 中的引用、强调和行内代码标记', () => {
  const text = '\n\r\n> # **高二生物** > *错因* `总结` #\r\n## 一、神经调节\n1. **个体**';
  expect(suggestedCaptureTitle(text)).toBe('高二生物 错因 总结');
  expect(suggestedCaptureTitle('实验观察\n# 第二行')).toBe('实验观察');
  expect(suggestedCaptureTitle('https://example.org/#section')).toBe('https://example.org/#section');
});

it('合行笔记在下一个标题前结束，正文与截断公式不进入标题', () => {
  const text = String.raw`# 电磁感应与楞次定律课堂笔记（高二物理）## 核心定律1. 法拉第电磁感应定律：$E = -n\frac{\De`;
  expect(suggestedCaptureTitle(text)).toBe('电磁感应与楞次定律课堂笔记（高二物理）');
  expect(suggestedCaptureTitle(String.raw`**电动势** $E = -n\frac{\De`)).toBe('电动势');
  expect(suggestedCaptureTitle('## **功率** $P=UI$ 随笔')).toBe('功率 随笔');
  expect(suggestedCaptureTitle(String.raw`**公式** $$E = -n\frac{\De`)).toBe('公式');
  expect(suggestedCaptureTitle('**笔记** ## 另一节')).toBe('笔记');
});
