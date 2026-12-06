export type ItemPacing = {version: 1; items: {
  questionId: string; effectiveDurationMs: number; skipped: boolean; returned: boolean;
}[]};
export type PaperTiming = {effectiveDurationMs?: number; pacing?: ItemPacing};

export function pruneWorkbookTiming(expired: (id: string) => boolean) {
  const root = 'mangekyo:workbook:pacing:';
  for (const key of Object.keys(localStorage).filter(k => k.startsWith(root))) {
    const [, sitting] = key.slice(root.length).split(':');
    if (sitting && expired(sitting)) localStorage.removeItem(key);
  }
}
