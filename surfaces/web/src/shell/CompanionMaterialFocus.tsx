import { Chip, ConnectedGroup, Disclosure, SurfaceCard } from '../ui';
import { materialPath, type Material } from '../workspace';

const EXCERPT_LIMIT = 3000;
const SPLIT_SEPS = ['\n\n', '\n', '。', '！', '？', '. ', '! ', '? ', '；', '; ', ' '];

function splitChunk(text: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; ) {
    const rem = text.length - i;
    const win = rem <= EXCERPT_LIMIT ? '' : text.slice(i, i + EXCERPT_LIMIT);
    const sepCut = win ? SPLIT_SEPS.reduce((b, s) => {
      const k = win.lastIndexOf(s);
      return k >= EXCERPT_LIMIT * 0.55 ? Math.max(b, k + s.length) : b;
    }, 0) : 0;
    const cut = rem <= EXCERPT_LIMIT ? rem : (sepCut ||
      ((text.codePointAt(i + EXCERPT_LIMIT - 1) ?? 0) > 0xffff ? EXCERPT_LIMIT - 1 : EXCERPT_LIMIT));
    const piece = text.slice(i, i + cut).trim();
    if (piece) out.push(piece);
    i += cut;
  }
  return out;
}
export function materialSections(raw: string): { text: string; label: string }[] {
  const text = raw.trim();
  if (!text) return [];
  if (text.length <= EXCERPT_LIMIT) return [{ text, label: '整份材料' }];
  const pieces = text.split(/\n\s*\n|(?=\n\s*#{1,6}\s+)/).map(p => p.trim()).filter(Boolean).flatMap(p =>
    (p.length <= EXCERPT_LIMIT ? [p] : splitChunk(p)));
  const merged = pieces.reduce<string[]>((acc, p) => {
    const last = acc.at(-1);
    if (last && last.length + 2 + p.length <= 1800) acc[acc.length - 1] = `${last}\n\n${p}`;
    else acc.push(p);
    return acc;
  }, []);
  return merged.map((body, i) => {
    const clean = (body.split('\n').find(l => l.trim())?.trim() ?? '').replace(/^#{1,6}\s+/,
      '').replace(/[*_`>#]/g, '').replace(/\s+/g, ' ').trim();
    const prefix = i === 0 ? '开头' : `第 ${i + 1} 段`;
    return { text: body, label: clean ? `${prefix} · ${clean.slice(0, 28)}${clean.length > 28 ? '…' : ''}` : prefix };
  });
}

export function CompanionMaterialFocus({
  source, prepare, sections, activeExcerptIndex, setExcerptIndex, disabled, recipient,
}: {
  source: Material;
  prepare: boolean;
  sections: ReturnType<typeof materialSections>;
  activeExcerptIndex: number;
  setExcerptIndex: (index: number) => void;
  disabled: boolean;
  recipient: string | null;
}) {
  const excerpt = sections[activeExcerptIndex];
  const sourcePicker = sections.length > 1 ? (
    <ConnectedGroup ariaLabel="想重点讨论哪一段？" size="sm" className="material-focus-picker" roving
      value={String(activeExcerptIndex)} onChange={value => setExcerptIndex(Number(value))}
      options={sections.map(({ label }, i) => ({ value: String(i), label, disabled }))} />
  ) : <p className="field-help">{excerpt ? '这份材料会一起带给同伴。' : '这份材料暂时没有可读正文，可以先打开原文查看。'}</p>;
  return (
    <SurfaceCard tone="low" pad="compact" className="source-focus">
      <div className="material-focus-heading">
        <div><h2>{prepare ? '从材料备课' : '带着材料提问'}</h2><a href={materialPath(source.id)}>{source.title}</a></div>
        {excerpt && <Chip tone="sage">{sections.length > 1 ? `第 ${activeExcerptIndex + 1} 段` : '整份材料'}</Chip>}
      </div>
      {sourcePicker}
      {excerpt && <Disclosure className="material-focus-preview" variant="inline" summary="看看将一起发送的摘录"><p>{excerpt.text}</p></Disclosure>}
      <p className="field-help">摘录会发送给{recipient ?? '所选模型'}并保存在这次对话中。</p>
    </SurfaceCard>
  );
}
