import { describe, expect, it } from 'vitest';
import { isPhaticMessage, isPrematureClosureSignal } from './phatic-message.ts';

describe('closed phatic exchanges', () => {
  it.each([
    '只打个招呼',
    '你好，稍后练习。',
    '祝你万事如意！',
    '晚上好，祝您一切顺利。',
    'Good morning! Have a nice day.',
  ])('recognizes complete greetings and courtesy phrases in %j', text => {
    expect(isPhaticMessage(text)).toBe(true);
  });

  it.each([
    'Berapa hasil dari dua puluh dikali sepuluh?',
    'Hasilnya adalah dua ratus.',
    '你好，计算结果是十四。',
    'Hello! The product is forty two.',
    '祝你万事如意！1120994590877500',
    'See you later https://example.test/answer',
    '你好 <answer>九</answer>',
    '',
  ])('keeps unrecognized content unclassified in %j', text => {
    expect(isPhaticMessage(text)).toBe(false);
  });
});

it.each(['懂了', '嗯，明白了！', '原来如此', '好的过', '好的，过', 'Got it.', '我完全掌握了', '我确定答案是-2.5'])(
  '完整短语才识别为收口 %s', text => expect(isPrematureClosureSignal(text)).toBe(true),
);
it.each(['懂了？', '还没懂了', '懂了，但为什么要除以 x？', '明白了，因为两段距离相等，所以时间跟速度成反比。', 'got it, what if x=0?', '不会'])(
  '保留解释与追问 %s', text => expect(isPrematureClosureSignal(text)).toBe(false),
);

it.each(['哦原来如此，我懂了，换下一个吧', '嗯、我懂了、过吧', '原来如此。理解了。看下一题', '我懂了,下一题吧'])(
  '复合口语收口 %s', text => expect(isPrematureClosureSignal(text)).toBe(true),
);
it.each(['我懂了，因为速度减半，过吧', '哦，我懂了，举例说明一下', '懂了,为什么？', '我懂了，x=2.5，下一题吧', '换下一个吧'])(
  '不吞掉实质内容或单纯换题 %s', text => expect(isPrematureClosureSignal(text)).toBe(false),
);
