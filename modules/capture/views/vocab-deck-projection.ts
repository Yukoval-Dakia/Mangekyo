import type { FactId, Outcome } from '@mangekyo/kernel';
import type { ExtractionValue } from '../extraction-pipeline.ts';
import type { Block, SourceEnvelope } from '../source.ts';

export interface ProjectedVocabEntry {
  readonly key: string;
  readonly term: string;
  readonly meaning: string;
  readonly lang?: string;
  readonly reading?: string;
  readonly example?: string;
}

export interface ProjectedVocabDeck {
  readonly sourceId: FactId;
  readonly title: string;
  readonly lang: string;
  readonly entries: readonly ProjectedVocabEntry[];
  readonly entryCount: number;
  readonly mediaCount: number;
}

function parseEntryBlock(block: Block): ProjectedVocabEntry | null {
  if (block.body.status !== 'known' || !block.body.text.trim()) return null;
  try {
    const parsed = JSON.parse(block.body.text) as Record<string, unknown>;
    const key = typeof parsed.key === 'string' ? parsed.key : block.body.itemId ?? block.id;
    const term = typeof parsed.term === 'string' ? parsed.term : '';
    const meaning = typeof parsed.meaning === 'string' ? parsed.meaning : '';
    if (!term) return null;
    return {
      key,
      term,
      meaning,
      ...(typeof parsed.lang === 'string' ? { lang: parsed.lang } : {}),
      ...(typeof parsed.reading === 'string' ? { reading: parsed.reading } : {}),
      ...(typeof parsed.example === 'string' ? { example: parsed.example } : {}),
    };
  } catch {
    return null;
  }
}

export function projectVocabDeckFromSource(
  sourceId: FactId,
  source: SourceEnvelope,
  extraction?: Outcome<ExtractionValue> | null,
): ProjectedVocabDeck {
  if (source.kind !== 'anki') throw new Error('只有 Anki 来源可以投影为词书。');
  const blocks = extraction?.kind === 'value' && extraction.value.blocks.length > 0
    ? extraction.value.blocks
    : source.unit.blocks;
  const entries: ProjectedVocabEntry[] = [];
  let lang = 'en';
  for (const block of blocks) {
    const entry = parseEntryBlock(block);
    if (entry) {
      if (entry.lang) lang = entry.lang;
      entries.push(entry);
    }
  }
  return {
    sourceId,
    title: source.unit.title,
    lang,
    entries,
    entryCount: entries.length,
    mediaCount: source.originals.length,
  };
}
