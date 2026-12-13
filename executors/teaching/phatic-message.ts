// A closed vocabulary of complete phrases, with no free-text arguments.
// An unspecified language or unfamiliar phrase provides no evidence about exposure.
const greetings = new Set([
  '你好', '您好', '嗨', '哈喽', '早安', '早上好', '中午好', '下午好', '晚上好', '晚安',
  '只打个招呼', '打个招呼', '跟你打个招呼', '好久不见',
  'hello', 'hello there', 'hi', 'hi there', 'hey', 'good morning', 'good afternoon', 'good evening',
  'just saying hello', 'nice to meet you', 'long time no see',
]);
const courtesies = new Set([
  '谢谢', '多谢', '不客气', '再见', '回头见', '稍后练习', '待会儿见',
  'thanks', 'thank you', 'you are welcome', "you're welcome", 'goodbye', 'bye', 'see you later',
  'have a good day', 'have a nice day', 'best wishes', 'take care',
]);
const wishes = new Set([
  '万事如意', '一切顺利', '心想事成', '身体健康', '天天开心', '学习顺利', '周末愉快', '新年快乐',
]);

export function isPhaticMessage(text: string) {
  if (text.length > 160) return false;
  const phrases = text.normalize('NFKC').trim().toLowerCase()
    .replace(/[’]/gu, "'").split(/[,.!?;、。\n]+/u).map(phrase => phrase.trim()).filter(Boolean);
  return phrases.length > 0 && phrases.every(phrase => greetings.has(phrase) || courtesies.has(phrase) ||
    wishes.has(phrase.replace(/^祝(?:你|您|大家)?/u, '')));
}

const acknowledgments = new Set([
  '懂了', '我懂了', '懂了懂了', '明白了', '我明白了', '搞懂了', '搞明白了', '理解了', '我理解了',
  '原来如此', '原来是这样', '好的过', '好的,过', '好的,我懂了', '好的,懂了', '好的,明白了', '知道了', '了解了', '一看就懂', '我会了',
  'got it', 'i got it', 'i get it', 'i understand', 'understood', 'makes sense', 'gotcha', 'all clear',
]);
const assertions = new Set([
  '完全懂了', '我完全懂了', '我肯定会了', '我已经会了', '我都懂了', '已经掌握了', '我已经掌握了',
  '完全掌握了', '我完全掌握了', '肯定没错', '一定没错', '这题我会', '我确定', 'i am sure',
]);

// No arbitrary suffixes. A numeric assertion can be compared with the authorized, graded item.
function closurePhrase(text: string) {
  return text.normalize('NFKC').toLowerCase().trim().replace(/[!。.~…\s]+$/u, '')
    .replace(/^(?:嗯+|哦+|噢+|好的(?=懂|明白|我)|ok(?=,))[,\s]*/u, '').replace(/\s+/gu, ' ');
}

export function assertedNumber(text: string) {
  return /^(?:我确定|我肯定|答案一定|答案肯定)(?:答案)?是\s*([+-]?\d+(?:\.\d+)?)$/u.exec(closurePhrase(text))?.[1];
}

export function isConfidentAssertion(text: string) {
  return text.length <= 32 && (assertions.has(closurePhrase(text)) || assertedNumber(text) !== undefined);
}

export function isPrematureClosureSignal(text: string) {
  if (text.length > 48) return false;
  const phrase = closurePhrase(text);
  if (isConfidentAssertion(text) || acknowledgments.has(phrase)) return true;
  const parts = phrase.replace(/(?:换下一个|换一题|过|看下一题|下一题|下一个)吧?$/u, '')
    .split(/[,、。.!;；]+/u).map(part => part.trim()).filter(Boolean);
  while (parts.length > 1 && /^(?:嗯+|哦+|噢+|好的|ok|原来如此)$/u.test(parts[0]!)) parts.shift();
  if (parts.length !== 1) return false;
  const core = parts[0]!.replace(/^原来如此(?=我|懂|明白|理解)/u, '');
  return acknowledgments.has(core) || assertions.has(core);
}
