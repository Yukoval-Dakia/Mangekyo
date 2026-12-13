const wordPattern = /^[a-z]+(?:['’][a-z]+)?$/u;

export function text(input: unknown, label: string, limit: number): string {
  if (typeof input !== 'string' || !input.trim() || input.length > limit || !input.isWellFormed() || input.includes('\0'))
    throw new Error(`${label}无效。`);
  return input.trim();
}

export function record(input: unknown, label = '词汇记录格式'): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error(label + '无效。');
  return input as Record<string, unknown>;
}

export function normalizeWord(input: unknown): string {
  const word = text(input, '词形', 40).toLowerCase();
  if (!wordPattern.test(word)) throw new Error('首版只支持英文单词。');
  return word;
}
