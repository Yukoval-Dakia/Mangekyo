import { normalizeKnowledgeName } from '@mangekyo/module-content/views/knowledge-entity';
import type { IntakeDocument } from './intake-document.ts';

const labels = {
  board_or_notes: '课堂板书与笔记', error_trace: '报错排障', single_question: '单道题目', lecture_excerpt: '讲义节选',
  public_longform: '公开长文', spoken_confusion: '口述困惑',
} as const;
export type CaptureFragmentKind = keyof typeof labels;
export type CaptureReceiptConceptEntry = { id: string; title: string; aliases?: readonly string[] };
export type CaptureReceiptConcept = { id: string | null; title: string; isNewTopic: boolean };
export type CaptureBook = { id: string; title: string; rev: number; sticky: boolean; blockId: string };
type CaptureReceiptAction =
  | { kind: 'practice_focus' | 'link_concept_bundle' | 'companion_decompose'; label: string }
  | { kind: 'merge_textbook'; label: string; autonomy: 'green_l1' | 'yellow_l2'; pageId: string | null; pageRev: number | null };
type ReceiptDocument = Pick<IntakeDocument, 'purposePreset' | 'title' | 'learnerNote' | 'original' | 'extraction'>;
const normalized = (name: string) => normalizeKnowledgeName(name).replace(/\s+/gu, '');

export function classifyCaptureFragment(input: {
  text: string; learnerNote: string; title: string; mediaType: string;
}): CaptureFragmentKind {
  const { text, learnerNote, title, mediaType } = input;
  if (/^\s*https?:\/\/\S+\s*$/i.test(text || title)) return 'public_longform';
  const content = [text, learnerNote, title].join('\n').normalize('NFKC');
  if (/\b(?:\w*error|\w*exception|traceback)\b|\bat\s+[\w$.<>]+\s*\(|报错|堆栈|崩溃|错误码/i.test(content)) return 'error_trace';
  if (/^\s*第?\s*[0-9一二三四五六七八九十]+\s*[题.、)]|\([A-D]\)|下列|求证|求解|已知.+求/m.test(content)) return 'single_question';
  if (/讲义|课件|板书|知识点[:：]|定理|公式推导|例\s*\d+|小结|本章|教材|PPT|幻灯/i.test(content)) return 'lecture_excerpt';
  if (/我不懂|不理解|搞不懂|没听懂|不会|困惑|为什么|想不通|没明白/.test(content)) return 'spoken_confusion';
  if (text.length > 1200) return 'public_longform';
  if (/[?？]\s*$|证明|计算|化简|\b[xynk]\s*=|△|≈|≤|≥|∫|√/m.test(content)) return 'single_question';
  if (text.length > 300) return 'public_longform';
  return mediaType.startsWith('text/') || learnerNote ? 'spoken_confusion' : 'lecture_excerpt';
}

export function matchCaptureConcept(text: string, title: string, concepts: readonly CaptureReceiptConceptEntry[]): CaptureReceiptConcept {
  const haystack = normalized(title) + '\n' + normalized(text);
  let best: { entry: CaptureReceiptConceptEntry; length: number; at: number } | undefined;
  for (const entry of concepts) {
    for (const name of [entry.title, ...(entry.aliases ?? [])]) {
      const needle = normalized(name);
      if (!needle) continue;
      const at = haystack.indexOf(needle);
      if (at < 0) continue;
      if (!best || needle.length > best.length || (needle.length === best.length && at < best.at)) {
        best = { entry, length: needle.length, at };
      }
    }
  }
  if (best) return { id: best.entry.id, title: best.entry.title, isNewTopic: false };
  const line = text.split('\n', 1)[0]?.replace(/^[#>*\s—·:：-]+/, '').trim();
  const seed = (line && line.length <= 40 ? line : '') || title.trim() || '待归类新主题';
  return { id: null, title: seed.slice(0, 24).toWellFormed(), isNewTopic: true };
}

export function captureActions(
  kind: CaptureFragmentKind, concept: CaptureReceiptConcept, book?: CaptureBook,
): readonly [CaptureReceiptAction, ...CaptureReceiptAction[]] {
  if (kind === 'board_or_notes') return [{ kind: 'companion_decompose', label: '带着笔记问同伴' }];
  if (kind === 'single_question' || kind === 'error_trace') return [
    { kind: 'practice_focus', label: kind === 'error_trace' ? '立刻排这一处' : '立刻练这一处' },
    { kind: 'link_concept_bundle', label: '收进概念包' },
  ];
  return [
    {
      kind: 'merge_textbook', label: `并入《${book?.title ?? concept.title}》活教材`,
      autonomy: book?.sticky ? 'yellow_l2' : 'green_l1', pageId: book?.id ?? null, pageRev: book?.rev ?? null,
    },
    { kind: 'companion_decompose', label: '带进同伴拆解' },
  ];
}

export function buildCaptureLearnabilityReceipt(input: {
  learningUse: boolean; document: ReceiptDocument; concepts?: readonly CaptureReceiptConceptEntry[];
  linked?: CaptureReceiptConceptEntry; book?: CaptureBook;
}) {
  if (!input.learningUse || (input.document.purposePreset ?? 'save_only') !== 'learning') {
    return {
      state: 'saved_only', canUpgradeToLearning: input.document.purposePreset === 'save_only'
        && !input.document.title.startsWith('【考后封存】'),
      fragmentKind: null, matchedConcept: null, extractionPending: false, suggestedActions: [],
    } as const;
  }
  const { title, learnerNote = '', extraction, original } = input.document;
  const extractionPending = extraction.status === 'pending';
  // 首包只看开头，长文和扫描件不阻塞交入。
  const text = extraction.text.slice(0, 8192);
  const fragmentKind = extraction.artifactKind === 'board_or_notes' ? 'board_or_notes'
    : extraction.drafts?.questions.length === 1 ? 'single_question'
    : classifyCaptureFragment({ text, learnerNote, title, mediaType: original.mediaType });
  const matchedConcept = input.linked
    ? { id: input.linked.id, title: input.linked.title, isNewTopic: false }
    : matchCaptureConcept([text, learnerNote].filter(Boolean).join('\n'), title, input.concepts ?? []);
  return {
    state: 'learning', canUpgradeToLearning: false, fragmentKind, fragmentLabel: labels[fragmentKind], matchedConcept,
    linked: !!input.linked, extractionPending, suggestedActions: captureActions(fragmentKind, matchedConcept, input.book),
  } as const;
}
export type CaptureLearnabilityReceipt = ReturnType<typeof buildCaptureLearnabilityReceipt>;
