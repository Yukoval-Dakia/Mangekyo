export const PIN_MAX = 60;
export const sanitizeThoughtPin = (text: string) =>
  [...text.replace(/[\r\n\]]+/gu, ' ').trim()].slice(0, PIN_MAX).join('');
