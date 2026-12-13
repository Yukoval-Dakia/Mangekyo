export const isLinkText = (text: string) => /^https?:\/\/\S+$/i.test(text);

export function captureTextFile(text: string) {
  if (!isLinkText(text)) return new File([text], '交入文本.txt', { type: 'text/plain' });
  return new File([text], '公开链接.uri', { type: 'text/uri-list' });
}
